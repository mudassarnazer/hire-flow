import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createDbPool, createMigrationPool, closeDbPool } from '../../src/config/db.js';
import {
  BASELINE_TABLES,
  BASELINE_VERSION,
  MIGRATION_LOCK_ID,
  applyPendingMigrations,
  baselineExistingDatabase,
  loadMigrationFiles,
} from '../../src/utils/migrations.js';

const EXPECTED_SCRATCH_DB = 'hireflow_scratch';
const EXPECTED_MIGRATION_ROLE = 'hireflow_migrator';
const EXPECTED_APP_ROLE = 'hireflow_app';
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
  if (!dbName || FORBIDDEN_DATABASES.has(dbName.toLowerCase()) || dbName !== EXPECTED_SCRATCH_DB) {
    throw new Error(
      `Refusing to run integration tests against '${dbName || 'unset'}' (${label}). Only '${EXPECTED_SCRATCH_DB}' is permitted.`
    );
  }
}

async function assertLiveScratchGuards(migrationPool, appPool) {
  const [migCheck, appCheck] = await Promise.all([
    migrationPool.query('SELECT current_database() AS db, current_user AS role'),
    appPool.query('SELECT current_database() AS db, current_user AS role'),
  ]);

  const migDb = migCheck.rows[0]?.db;
  const migRole = migCheck.rows[0]?.role;
  const appDb = appCheck.rows[0]?.db;
  const appRole = appCheck.rows[0]?.role;

  assertSafeScratchDatabaseName(migDb, 'migration current_database()');
  assertSafeScratchDatabaseName(appDb, 'app current_database()');

  if (!migRole || !appRole || migRole === appRole) {
    throw new Error(
      `Refusing to run integration tests: migration role ('${migRole || 'unset'}') and app role ('${appRole || 'unset'}') must be distinct.`
    );
  }
  if (migRole !== EXPECTED_MIGRATION_ROLE) {
    throw new Error(
      `Refusing to run integration tests: expected migration role '${EXPECTED_MIGRATION_ROLE}', got '${migRole}'.`
    );
  }
  if (appRole !== EXPECTED_APP_ROLE) {
    throw new Error(
      `Refusing to run integration tests: expected app role '${EXPECTED_APP_ROLE}', got '${appRole}'.`
    );
  }
}

/**
 * Safely initialize `001_baseline_schema.sql` on an empty `hireflow_scratch` database
 * without modifying `001_baseline_schema.sql` or bypassing `schema_migrations` checksums.
 * Executed as `hireflow_migrator` so all baseline tables are owned by `hireflow_migrator`.
 */
async function ensureScratchBaselineInitialized(migrationPool) {
  const client = await migrationPool.connect();
  let lockAcquired = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    lockAcquired = true;

    const tablesRes = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    const existingTables = new Set((tablesRes.rows || []).map((r) => r.table_name));
    const presentBaselineTables = BASELINE_TABLES.filter((t) => existingTables.has(t));

    if (presentBaselineTables.length === 0) {
      const files = await loadMigrationFiles();
      const baseline = files.find((f) => f.version === BASELINE_VERSION);
      if (!baseline) {
        throw new Error(`Baseline migration ${BASELINE_VERSION} not found`);
      }

      try {
        await client.query(baseline.sql);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    } else if (presentBaselineTables.length !== BASELINE_TABLES.length) {
      const missing = BASELINE_TABLES.filter((t) => !existingTables.has(t));
      throw new Error(
        `Partial baseline schema detected in ${EXPECTED_SCRATCH_DB}; missing tables: ${missing.join(', ')}`
      );
    }

    await baselineExistingDatabase(client);
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    }
    client.release();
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
  const { migrationEnv, appEnv } = buildScratchConfigs();
  const migrationPool = createMigrationPool(migrationEnv);
  const appPool = createDbPool(appEnv);
  const createdUserIds = [];
  let liveGuardsPassed = false;

  try {
    // Verify live connected database names and distinct roles on both pools before any setup or mutation
    await assertLiveScratchGuards(migrationPool, appPool);
    liveGuardsPassed = true;

    // 1. Initialize baseline 001 (preserving exact SQL/checksum) if fresh, then apply Migration 002
    await ensureScratchBaselineInitialized(migrationPool);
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

    // 7. Registration creates user and profile atomically (student & company)
    const emailStudent = `student.${crypto.randomUUID()}@example.com`;
    const regStudent = await appPool.query(
      `SELECT * FROM public.auth_register_user($1, $2, 'student', 'Test Student', 'CSE', 8.75, NULL, NULL)`,
      [emailStudent, SAMPLE_ARGON2ID_HASH]
    );
    assert.equal(regStudent.rows.length, 1);
    const studentUserId = regStudent.rows[0].user_id;
    createdUserIds.push(studentUserId);

    const emailCompany = `company.${crypto.randomUUID()}@example.com`;
    const regCompany = await appPool.query(
      `SELECT * FROM public.auth_register_user($1, $2, 'company', NULL, NULL, NULL, 'Acme Corp', 'https://acme.example.com')`,
      [emailCompany, SAMPLE_ARGON2ID_HASH]
    );
    assert.equal(regCompany.rows.length, 1);
    assert.equal(regCompany.rows[0].role, 'company');
    const companyUserId = regCompany.rows[0].user_id;
    createdUserIds.push(companyUserId);

    // 7b. Login lookup normalizes email and returns expected user record
    const loginLookup = await appPool.query(
      `SELECT * FROM public.auth_lookup_user_for_login($1)`,
      [`  ${emailStudent.toUpperCase()}  `]
    );
    assert.equal(loginLookup.rows.length, 1);
    assert.equal(loginLookup.rows[0].user_id, studentUserId);
    assert.equal(loginLookup.rows[0].password_hash, SAMPLE_ARGON2ID_HASH);
    assert.equal(loginLookup.rows[0].is_active, true);

    const unknownLookup = await appPool.query(
      `SELECT * FROM public.auth_lookup_user_for_login($1)`,
      [`missing.${crypto.randomUUID()}@example.com`]
    );
    assert.equal(unknownLookup.rows.length, 0);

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

    const emailBadCompany = `badco.${crypto.randomUUID()}@example.com`;
    await assert.rejects(
      () =>
        appPool.query(
          `SELECT * FROM public.auth_register_user($1, $2, 'company', NULL, NULL, NULL, '   ', NULL)`,
          [emailBadCompany, SAMPLE_ARGON2ID_HASH]
        ),
      (err) => err.code === '22023'
    );
    const rolledBackCo = await appPool.query(
      `SELECT * FROM public.auth_lookup_user_for_login($1)`,
      [emailBadCompany]
    );
    assert.equal(rolledBackCo.rows.length, 0);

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

    const tokSuspendedCreate = crypto.randomBytes(32).toString('hex');
    await assert.rejects(
      () =>
        appPool.query(
          `SELECT * FROM public.auth_create_session($1, $2, $3)`,
          [studentUserId, SAMPLE_ARGON2ID_HASH, tokSuspendedCreate]
        ),
      (err) => err.code === '42501'
    );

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
    // Force past idle expiry by shifting created_at/last_seen_at/idle_expires_at back
    await migrationPool.query(
      `UPDATE public.user_sessions SET created_at = CURRENT_TIMESTAMP - interval '1 hour', last_seen_at = CURRENT_TIMESTAMP - interval '1 hour', idle_expires_at = CURRENT_TIMESTAMP - interval '5 minutes' WHERE user_id = $1 AND revoked_at IS NULL`,
      [studentUserId]
    );
    const expiredRes = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokExp]
    );
    assert.equal(expiredRes.rows.length, 0);

    // 12a-1. Absolute session expiry (respecting user_sessions_expiry_order_check: absolute_expires_at >= idle_expires_at)
    const fnDefRes = await migrationPool.query(`
      SELECT pg_catalog.pg_get_functiondef(p.oid) AS fn_def
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'auth_validate_and_touch_session'
    `);
    assert.equal(fnDefRes.rows.length, 1);
    const normalizedFnDef = fnDefRes.rows[0].fn_def.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
    assert.match(
      normalizedFnDef,
      /\bWHERE\b[\s\S]*?(?:\bWHERE\b|\bAND\b)\s+(?:[a-z_][a-z0-9_]*\.)?absolute_expires_at\s*>\s*(?:v_now|CURRENT_TIMESTAMP|pg_catalog\.now\(\)|now\(\))[\s\S]*?\bRETURNING\b/i,
      'Expected auth_validate_and_touch_session() WHERE clause to enforce absolute_expires_at > v_now'
    );

    const tokAbsExp = crypto.randomBytes(32).toString('hex');
    const absCreated = await appPool.query(
      `SELECT * FROM public.auth_create_session($1, $2, $3, interval '10 minutes', interval '1 hour')`,
      [studentUserId, SAMPLE_ARGON2ID_HASH, tokAbsExp]
    );
    const absSessionId = absCreated.rows[0].session_id;

    // Schema invariant: absolute_expires_at cannot be moved to the past while idle_expires_at remains in the future
    await assert.rejects(
      () =>
        migrationPool.query(
          `UPDATE public.user_sessions SET absolute_expires_at = CURRENT_TIMESTAMP - interval '1 minute' WHERE session_id = $1`,
          [absSessionId]
        ),
      (err) => err.code === '23514'
    );

    await migrationPool.query(
      `UPDATE public.user_sessions
          SET created_at = CURRENT_TIMESTAMP - interval '10 minutes',
              last_seen_at = CURRENT_TIMESTAMP - interval '10 minutes',
              idle_expires_at = CURRENT_TIMESTAMP - interval '2 minutes',
              absolute_expires_at = CURRENT_TIMESTAMP - interval '1 minute'
        WHERE session_id = $1`,
      [absSessionId]
    );
    const absExpiredRes = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokAbsExp]
    );
    assert.equal(absExpiredRes.rows.length, 0);

    // 12a-2. Sliding idle expiry advances on touch and caps at absolute_expires_at
    const tokSlideCap = crypto.randomBytes(32).toString('hex');
    const slideCreated = await appPool.query(
      `SELECT * FROM public.auth_create_session($1, $2, $3, interval '2 minutes', interval '5 minutes')`,
      [studentUserId, SAMPLE_ARGON2ID_HASH, tokSlideCap]
    );
    const slideSessionId = slideCreated.rows[0].session_id;

    await migrationPool.query(
      `UPDATE public.user_sessions
          SET created_at = CURRENT_TIMESTAMP - interval '4 minutes',
              last_seen_at = CURRENT_TIMESTAMP - interval '3 minutes',
              idle_expires_at = CURRENT_TIMESTAMP + interval '1 minute',
              absolute_expires_at = CURRENT_TIMESTAMP + interval '2 minutes'
        WHERE session_id = $1`,
      [slideSessionId]
    );
    const beforeSlide = await migrationPool.query(
      `SELECT idle_expires_at, absolute_expires_at FROM public.user_sessions WHERE session_id = $1`,
      [slideSessionId]
    );

    const touchedSlide = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1, interval '10 minutes')`,
      [tokSlideCap]
    );
    assert.equal(touchedSlide.rows.length, 1);

    const afterSlide = await migrationPool.query(
      `SELECT idle_expires_at, absolute_expires_at FROM public.user_sessions WHERE session_id = $1`,
      [slideSessionId]
    );
    const beforeIdleMs = new Date(beforeSlide.rows[0].idle_expires_at).getTime();
    const afterIdleMs = new Date(afterSlide.rows[0].idle_expires_at).getTime();
    const afterAbsMs = new Date(afterSlide.rows[0].absolute_expires_at).getTime();
    assert.ok(afterIdleMs > beforeIdleMs, 'Expected idle_expires_at to advance on touch');
    assert.ok(afterIdleMs <= afterAbsMs, 'Expected idle_expires_at to remain capped at absolute_expires_at');

    // 12b. Logout-all revokes all active sessions for the token owner without affecting other users
    const tokAll1 = crypto.randomBytes(32).toString('hex');
    const tokAll2 = crypto.randomBytes(32).toString('hex');
    const tokCompany = crypto.randomBytes(32).toString('hex');
    await appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
      studentUserId,
      SAMPLE_ARGON2ID_HASH,
      tokAll1,
    ]);
    await appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
      studentUserId,
      SAMPLE_ARGON2ID_HASH,
      tokAll2,
    ]);
    await appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
      companyUserId,
      SAMPLE_ARGON2ID_HASH,
      tokCompany,
    ]);

    const revokedAll = await appPool.query(
      `SELECT public.auth_revoke_all_user_sessions($1, 'test_logout_all') AS revoked_count`,
      [tokAll1]
    );
    assert.equal(Number(revokedAll.rows[0].revoked_count), 2);

    const checkAll1 = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokAll1]
    );
    const checkAll2 = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokAll2]
    );
    const checkCompanyStillValid = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokCompany]
    );
    assert.equal(checkAll1.rows.length, 0);
    assert.equal(checkAll2.rows.length, 0);
    assert.equal(checkCompanyStillValid.rows.length, 1);

    const revokedAllAgain = await appPool.query(
      `SELECT public.auth_revoke_all_user_sessions($1, 'test_logout_all') AS revoked_count`,
      [tokAll1]
    );
    assert.equal(Number(revokedAllAgain.rows[0].revoked_count), 0);

    // 13. Password changes update hash and revoke all previous sessions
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
    const checkPw1 = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokPw1]
    );
    const checkPw2 = await appPool.query(
      `SELECT * FROM public.auth_validate_and_touch_session($1)`,
      [tokPw2]
    );
    assert.equal(checkPw1.rows.length, 0);
    assert.equal(checkPw2.rows.length, 0);

    const afterPwLookup = await appPool.query(
      `SELECT * FROM public.auth_lookup_user_for_login($1)`,
      [emailStudent]
    );
    assert.equal(afterPwLookup.rows[0].password_hash, SAMPLE_ARGON2ID_HASH_2);

    const tokAfterPw = crypto.randomBytes(32).toString('hex');
    await assert.rejects(
      () =>
        appPool.query(`SELECT * FROM public.auth_create_session($1, $2, $3)`, [
          studentUserId,
          SAMPLE_ARGON2ID_HASH,
          tokAfterPw,
        ]),
      (err) => err.code === '42501'
    );
    const sessionAfterPw = await appPool.query(
      `SELECT * FROM public.auth_create_session($1, $2, $3)`,
      [studentUserId, SAMPLE_ARGON2ID_HASH_2, tokAfterPw]
    );
    assert.equal(sessionAfterPw.rows.length, 1);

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
    if (liveGuardsPassed && createdUserIds.length > 0) {
      await migrationPool
        .query('DELETE FROM public.user_sessions WHERE user_id = ANY($1::bigint[])', [createdUserIds])
        .catch(() => {});
      await migrationPool
        .query('DELETE FROM public.students WHERE user_id = ANY($1::bigint[])', [createdUserIds])
        .catch(() => {});
      await migrationPool
        .query('DELETE FROM public.companies WHERE user_id = ANY($1::bigint[])', [createdUserIds])
        .catch(() => {});
      await migrationPool
        .query('DELETE FROM public.users WHERE user_id = ANY($1::bigint[])', [createdUserIds])
        .catch(() => {});
    }
    await closeDbPool(appPool);
    await closeDbPool(migrationPool);
  }
});
