import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createDbPool, createMigrationPool, closeDbPool } from '../../src/config/db.js';
import { applyPendingMigrations, MIGRATION_LOCK_ID } from '../../src/utils/migrations.js';

const FORBIDDEN_DATABASES = new Set(['hireflow', 'hireflow_dev', 'postgres', 'template0', 'template1']);
const SAMPLE_ARGON2ID_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$c29tZXNhbHR2YWx1ZQ$c29tZWhhc2h2YWx1ZTEyMzQ1Njc4OTAxMjM0NTY';
const SAMPLE_ARGON2ID_HASH_2 =
  '$argon2id$v=19$m=65536,t=3,p=1$b3RoZXJzYWx0dmFsdWU$b3RoZXJoYXNodmFsdWUxMjM0NTY3ODkwMTIzNDU2';

function extractDatabaseNameFromUrl(url) {
  if (!url) return null;
  const parsed = new URL(url);
  return parsed.pathname.replace(/^\/+/, '').trim() || null;
}

function assertSafeScratchDatabaseName(dbName, label) {
  if (!dbName || FORBIDDEN_DATABASES.has(dbName.toLowerCase())) {
    throw new Error(
      `Refusing to run integration tests against forbidden or missing database (${label}=${dbName || 'unset'}). Provide an isolated scratch database.`
    );
  }
}

function buildScratchConfigs() {
  const hasMigUrl = Boolean(process.env.TEST_MIGRATION_DATABASE_URL);
  const hasMigPg = Boolean(
    process.env.TEST_MIGRATION_PGHOST &&
      process.env.TEST_MIGRATION_PGDATABASE &&
      process.env.TEST_MIGRATION_PGUSER &&
      process.env.TEST_MIGRATION_PGPASSWORD
  );
  const hasAppUrl = Boolean(process.env.TEST_APP_DATABASE_URL);
  const hasAppPg = Boolean(
    process.env.TEST_APP_PGHOST &&
      process.env.TEST_APP_PGDATABASE &&
      process.env.TEST_APP_PGUSER &&
      process.env.TEST_APP_PGPASSWORD
  );

  if ((!hasMigUrl && !hasMigPg) || (!hasAppUrl && !hasAppPg)) {
    throw new Error(
      'Missing isolated scratch database credentials: set TEST_MIGRATION_DATABASE_URL (or TEST_MIGRATION_PG*) and TEST_APP_DATABASE_URL (or TEST_APP_PG*).'
    );
  }

  const migDb = hasMigUrl
    ? extractDatabaseNameFromUrl(process.env.TEST_MIGRATION_DATABASE_URL)
    : process.env.TEST_MIGRATION_PGDATABASE;
  const appDb = hasAppUrl
    ? extractDatabaseNameFromUrl(process.env.TEST_APP_DATABASE_URL)
    : process.env.TEST_APP_PGDATABASE;

  assertSafeScratchDatabaseName(migDb, 'migration_db');
  assertSafeScratchDatabaseName(appDb, 'app_db');
  if (migDb !== appDb) {
    throw new Error(`Scratch migration DB (${migDb}) and app DB (${appDb}) must match`);
  }

  const migrationEnv = hasMigUrl
    ? {
        MIGRATION_DATABASE_URL: process.env.TEST_MIGRATION_DATABASE_URL,
        MIGRATION_QUERY_TIMEOUT_MS: 60000,
      }
    : {
        MIGRATION_PGHOST: process.env.TEST_MIGRATION_PGHOST,
        MIGRATION_PGPORT: Number(process.env.TEST_MIGRATION_PGPORT || 5432),
        MIGRATION_PGDATABASE: process.env.TEST_MIGRATION_PGDATABASE,
        MIGRATION_PGUSER: process.env.TEST_MIGRATION_PGUSER,
        MIGRATION_PGPASSWORD: process.env.TEST_MIGRATION_PGPASSWORD,
        MIGRATION_QUERY_TIMEOUT_MS: 60000,
      };

  const appEnv = hasAppUrl
    ? {
        DATABASE_URL: process.env.TEST_APP_DATABASE_URL,
        DB_POOL_MAX: 5,
        DB_CONNECTION_TIMEOUT_MS: 5000,
        DB_IDLE_TIMEOUT_MS: 10000,
        DB_QUERY_TIMEOUT_MS: 5000,
      }
    : {
        PGHOST: process.env.TEST_APP_PGHOST,
        PGPORT: Number(process.env.TEST_APP_PGPORT || 5432),
        PGDATABASE: process.env.TEST_APP_PGDATABASE,
        PGUSER: process.env.TEST_APP_PGUSER,
        PGPASSWORD: process.env.TEST_APP_PGPASSWORD,
        DB_POOL_MAX: 5,
        DB_CONNECTION_TIMEOUT_MS: 5000,
        DB_IDLE_TIMEOUT_MS: 10000,
        DB_QUERY_TIMEOUT_MS: 5000,
      };

  return { migrationEnv, appEnv, expectedDb: migDb };
}

test('PostgreSQL 19 integration: Migration 002 security invariants on isolated scratch database', async () => {
  const { migrationEnv, appEnv, expectedDb } = buildScratchConfigs();
  const migrationPool = createMigrationPool(migrationEnv);
  const appPool = createDbPool(appEnv);

  try {
    // Verify live connected database name before any setup or cleanup
    const dbCheck = await migrationPool.query('SELECT current_database() AS db, current_user AS role');
    const actualDb = dbCheck.rows[0]?.db;
    assertSafeScratchDatabaseName(actualDb, 'current_database()');
    assert.equal(actualDb, expectedDb);

    // 1. Migration 002 applies successfully after baseline 001
    await applyPendingMigrations(migrationPool);

    // 2. Re-running the migration is a no-op
    await applyPendingMigrations(migrationPool);

    // 3. Runtime role cannot access schema_migrations
    for (const stmt of [
      'SELECT * FROM public.schema_migrations',
      "INSERT INTO public.schema_migrations (version, checksum) VALUES ('999_evil.sql', 'abc')",
      "UPDATE public.schema_migrations SET checksum = 'evil'",
      'DELETE FROM public.schema_migrations',
    ]) {
      await assert.rejects(() => appPool.query(stmt), /permission denied/i);
    }

    // 4. Runtime role cannot directly access protected user/session tables
    for (const stmt of [
      'SELECT * FROM public.users',
      'SELECT * FROM public.user_sessions',
      "UPDATE public.users SET role = 'admin'",
      'DELETE FROM public.user_sessions',
    ]) {
      await assert.rejects(() => appPool.query(stmt), /permission denied/i);
    }

    // 5. Runtime role cannot perform DDL
    await assert.rejects(
      () => appPool.query('CREATE TABLE public.rogue_table (id int)'),
      /permission denied/i
    );

    // 6. PUBLIC cannot execute authentication functions
    const pubPriv = await migrationPool.query(`
      SELECT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS can_exec
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname LIKE 'auth\\_%' ESCAPE '\\'
    `);
    assert.ok(pubPriv.rows.length >= 7);
    assert.equal(pubPriv.rows.some((r) => r.can_exec), false);

    // 7. Registration creates user and profile atomically
    const emailStudent = `student.${crypto.randomUUID()}@example.com`;
    const regStudent = await appPool.query(
      `SELECT * FROM public.auth_register_user($1, $2, 'student', 'Test Student', 'CSE', 8.75, NULL, NULL)`,
      [emailStudent, SAMPLE_ARGON2ID_HASH]
    );
    assert.equal(regStudent.rows.length, 1);
    const studentUserId = regStudent.rows[0].user_id;

    // 8. Failed profile creation rolls back the user insert
    const emailBadCgpa = `badcgpa.${crypto.randomUUID()}@example.com`;
    await assert.rejects(
      () =>
        appPool.query(
          `SELECT * FROM public.auth_register_user($1, $2, 'student', 'Bad CGPA', 'CSE', -1.00, NULL, NULL)`,
          [emailBadCgpa, SAMPLE_ARGON2ID_HASH]
        ),
      /students_cgpa_check/i
    );
    const rolledBack = await appPool.query(
      `SELECT * FROM public.auth_lookup_user_for_login($1)`,
      [emailBadCgpa]
    );
    assert.equal(rolledBack.rows.length, 0);

    // 9. Admin self-registration is rejected
    await assert.rejects(
      () =>
        appPool.query(
          `SELECT * FROM public.auth_register_user($1, $2, 'admin', NULL, NULL, NULL, NULL, NULL)`,
          [`admin.${crypto.randomUUID()}@example.com`, SAMPLE_ARGON2ID_HASH]
        ),
      /Invalid self-registration role/i
    );

    // 10. Duplicate normalized emails are rejected
    await assert.rejects(
      () =>
        appPool.query(
          `SELECT * FROM public.auth_register_user($1, $2, 'student', 'Dup Student', 'ECE', 7.50, NULL, NULL)`,
          [`  ${emailStudent.toUpperCase()}  `, SAMPLE_ARGON2ID_HASH]
        ),
      (err) => err.code === '23505'
    );

    // 11. Suspended users cannot validate or create sessions
    const tok1 = crypto.randomBytes(32).toString('hex');
    await appPool.query(
      `SELECT * FROM public.auth_create_session($1, $2, $3)`,
      [studentUserId, SAMPLE_ARGON2ID_HASH, tok1]
    );
    await migrationPool.query(
      `UPDATE public.users SET is_active = false, suspended_at = CURRENT_TIMESTAMP WHERE user_id = $1`,
      [studentUserId]
    );
    const suspendedValidate = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tok1]
    );
    assert.equal(suspendedValidate.rows.length, 0);

    await migrationPool.query(
      `UPDATE public.users SET is_active = true, suspended_at = NULL WHERE user_id = $1`,
      [studentUserId]
    );

    // 12. Session revocation and expiry work correctly
    const validRes = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tok1]
    );
    assert.equal(validRes.rows.length, 1);

    const revoked = await appPool.query(
      `SELECT public.auth_revoke_session($1, 'test_logout') AS ok`,
      [tok1]
    );
    assert.equal(revoked.rows[0].ok, true);
    const afterRevoke = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tok1]
    );
    assert.equal(afterRevoke.rows.length, 0);

    // Expired session check
    const tokExp = crypto.randomBytes(32).toString('hex');
    await appPool.query(
      `SELECT * FROM public.auth_create_session($1, $2, $3, interval '10 minutes', interval '1 hour')`,
      [studentUserId, SAMPLE_ARGON2ID_HASH, tokExp]
    );
    await migrationPool.query(
      `UPDATE public.user_sessions SET idle_expires_at = created_at + interval '1 second' WHERE user_id = $1 AND revoked_at IS NULL`,
      [studentUserId]
    );
    // Force past idle expiry by shifting created_at/idle_expires_at back
    await migrationPool.query(
      `UPDATE public.user_sessions SET created_at = CURRENT_TIMESTAMP - interval '1 hour', last_seen_at = CURRENT_TIMESTAMP - interval '1 hour', idle_expires_at = CURRENT_TIMESTAMP - interval '5 minutes' WHERE user_id = $1 AND revoked_at IS NULL`,
      [studentUserId]
    );
    const expiredRes = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokExp]
    );
    assert.equal(expiredRes.rows.length, 0);

    // 13. Password changes revoke previous sessions
    const tokPw1 = crypto.randomBytes(32).toString('hex');
    const tokPw2 = crypto.randomBytes(32).toString('hex');
    await appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
      studentUserId,
      SAMPLE_ARGON2ID_HASH,
      tokPw1,
    ]);
    await appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
      studentUserId,
      SAMPLE_ARGON2ID_HASH,
      tokPw2,
    ]);
    const pwChanged = await appPool.query(
      `SELECT public.auth_change_password($1, $2) AS ok`,
      [tokPw1, SAMPLE_ARGON2ID_HASH_2]
    );
    assert.equal(pwChanged.rows[0].ok, true);
    const checkPw2 = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokPw2]
    );
    assert.equal(checkPw2.rows.length, 0);

    // 14. Advisory-lock acquisition failure releases the client
    const lockHolder = await migrationPool.connect();
    try {
      await lockHolder.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

      const timeoutMigrationPool = createMigrationPool({
        ...migrationEnv,
        MIGRATION_QUERY_TIMEOUT_MS: 500,
      });
      try {
        await assert.rejects(() => applyPendingMigrations(timeoutMigrationPool));
        // Release the lock and verify the single-client pool is not leaked
        await lockHolder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
        await applyPendingMigrations(timeoutMigrationPool);
      } finally {
        await closeDbPool(timeoutMigrationPool);
      }
    } finally {
      await lockHolder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
      lockHolder.release();
    }
  } finally {
    await closeDbPool(appPool);
    await closeDbPool(migrationPool);
  }
});
