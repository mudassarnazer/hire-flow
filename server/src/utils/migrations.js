import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
export const BASELINE_VERSION = '001_baseline_schema.sql';
export const MIGRATION_LOCK_ID = 849201734;
export const BASELINE_TABLES = Object.freeze([
  'applications',
  'companies',
  'jobs',
  'students',
  'users',
]);

/**
 * Compute normalized SHA-256 checksum for a migration SQL string (LF line-endings).
 *
 * @param {string} sql
 * @returns {string}
 */
export function computeMigrationChecksum(sql) {
  const normalized = String(sql).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Load and sort numbered SQL migration files (`NNN_*.sql`) from disk.
 *
 * @param {string} [migrationsDir=DEFAULT_MIGRATIONS_DIR]
 * @returns {Promise<Array<{ version: string, filePath: string, sql: string, checksum: string }>>}
 */
export async function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && /^\d{3}_.+\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const seenPrefixes = new Set();
  const migrations = [];
  for (const version of sqlFiles) {
    const prefix = version.slice(0, 3);
    if (seenPrefixes.has(prefix)) {
      throw new Error(`Duplicate migration prefix detected: ${prefix} (${version})`);
    }
    seenPrefixes.add(prefix);

    const filePath = path.join(migrationsDir, version);
    const sql = await fs.readFile(filePath, 'utf8');
    migrations.push({
      version,
      filePath,
      sql,
      checksum: computeMigrationChecksum(sql),
    });
  }
  return migrations;
}

/**
 * Ensure the isolated `public.schema_migrations` tracking table exists.
 * Never alters existing application tables or records.
 *
 * @param {{ query: Function }} db
 */
export async function ensureMigrationsTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

/**
 * Read applied migrations from `public.schema_migrations` if the table exists.
 *
 * @param {{ query: Function }} db
 * @returns {Promise<Array<{ version: string, checksum: string, applied_at: unknown }>>}
 */
export async function getAppliedMigrations(db) {
  const existsRes = await db.query(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`
  );
  if (!existsRes.rows?.[0]?.exists) {
    return [];
  }

  const rowsRes = await db.query(
    `SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC`
  );
  return rowsRes.rows || [];
}

/**
 * Inspect migration status without modifying the database.
 *
 * @param {{ query: Function }} db
 * @param {string} [migrationsDir=DEFAULT_MIGRATIONS_DIR]
 */
export async function getMigrationStatus(db, migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const files = await loadMigrationFiles(migrationsDir);
  const appliedRows = await getAppliedMigrations(db);
  const appliedMap = new Map(appliedRows.map((row) => [row.version, row]));

  return files.map((file) => {
    const applied = appliedMap.get(file.version);
    return {
      version: file.version,
      checksum: file.checksum,
      applied: Boolean(applied),
      checksumMatch: applied ? applied.checksum === file.checksum : null,
      appliedAt: applied?.applied_at || null,
    };
  });
}

/**
 * Safely baseline an already-existing database by recording `001_baseline_schema.sql`
 * in `public.schema_migrations` without executing baseline DDL.
 *
 * @param {{ query: Function }} db
 * @param {string} [migrationsDir=DEFAULT_MIGRATIONS_DIR]
 */
export async function baselineExistingDatabase(db, migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const files = await loadMigrationFiles(migrationsDir);
  const baseline = files.find((f) => f.version === BASELINE_VERSION);
  if (!baseline) {
    throw new Error(`Baseline migration ${BASELINE_VERSION} not found`);
  }

  const tablesRes = await db.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  );
  const existingTables = new Set((tablesRes.rows || []).map((r) => r.table_name));
  const missingTables = BASELINE_TABLES.filter((t) => !existingTables.has(t));
  if (missingTables.length > 0) {
    throw new Error(
      `Cannot baseline database: missing expected baseline tables (${missingTables.join(', ')})`
    );
  }

  await ensureMigrationsTable(db);

  const existingApplied = await getAppliedMigrations(db);
  const existingBaseline = existingApplied.find((row) => row.version === BASELINE_VERSION);
  if (existingBaseline) {
    if (existingBaseline.checksum !== baseline.checksum) {
      throw new Error(
        `Checksum mismatch for already-baselined migration ${BASELINE_VERSION}`
      );
    }
    return { status: 'already_baselined', version: BASELINE_VERSION };
  }

  await db.query(
    `INSERT INTO public.schema_migrations (version, checksum)
     VALUES ($1, $2)
     ON CONFLICT (version) DO NOTHING`,
    [baseline.version, baseline.checksum]
  );

  return { status: 'baselined', version: BASELINE_VERSION };
}

const TRANSACTION_CONTROL_PATTERN =
  /(?:^|;)\s*(BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION|COMMIT(?:\s+(?:WORK|TRANSACTION|PREPARED))?|ROLLBACK(?:\s+(?:WORK|TRANSACTION|PREPARED|TO\s+(?:SAVEPOINT\s+)?[A-Za-z_][A-Za-z0-9_$]*))?|SAVEPOINT\s+[A-Za-z_][A-Za-z0-9_$]*|RELEASE\s+(?:SAVEPOINT\s+)?[A-Za-z_][A-Za-z0-9_$]*|PREPARE\s+TRANSACTION|END(?:\s+(?:WORK|TRANSACTION))?)\b/i;

/**
 * Strip SQL comments, single-quoted literals, and dollar-quoted blocks so only
 * top-level SQL statements remain for transaction-control inspection.
 *
 * @param {string} sql
 * @returns {string}
 */
export function stripSqlCommentsAndLiterals(sql) {
  const input = String(sql);
  let out = '';
  let i = 0;

  while (i < input.length) {
    // Line comment: -- ... \n
    if (input[i] === '-' && input[i + 1] === '-') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }

    // Block comment: /* ... */ (supports nesting)
    if (input[i] === '/' && input[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < input.length && depth > 0) {
        if (input[i] === '/' && input[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (input[i] === '*' && input[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal: '...'
    if (input[i] === "'") {
      i += 1;
      while (i < input.length) {
        if (input[i] === "'" && input[i + 1] === "'") {
          i += 2;
        } else if (input[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Dollar-quoted block: $tag$ ... $tag$
    if (input[i] === '$') {
      const match = input.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        const tag = match[0];
        const endIdx = input.indexOf(tag, i + tag.length);
        if (endIdx === -1) {
          break;
        }
        i = endIdx + tag.length;
        out += ' ';
        continue;
      }
    }

    out += input[i];
    i += 1;
  }

  return out;
}

/**
 * Reject migration files containing top-level transaction-control statements.
 * The migration runner exclusively owns BEGIN/COMMIT/ROLLBACK.
 *
 * @param {string} sql
 * @param {string} version
 */
export function assertNoTransactionControlStatements(sql, version) {
  const topLevelSql = stripSqlCommentsAndLiterals(sql);
  const match = topLevelSql.match(TRANSACTION_CONTROL_PATTERN);
  if (match) {
    throw new Error(
      `Migration ${version} must not contain transaction-control statements (${match[1].trim().toUpperCase()}); the migration runner owns transactions`
    );
  }
}

/**
 * Apply pending SQL migrations in deterministic order inside a dedicated client.
 * Verifies checksums of already-applied migrations first.
 *
 * @param {{ connect: Function }} pool
 * @param {string} [migrationsDir=DEFAULT_MIGRATIONS_DIR]
 */
export async function applyPendingMigrations(pool, migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const files = await loadMigrationFiles(migrationsDir);
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    lockAcquired = true;

    await ensureMigrationsTable(client);
    const appliedRows = await getAppliedMigrations(client);
    const appliedMap = new Map(appliedRows.map((row) => [row.version, row]));

    for (const file of files) {
      const existing = appliedMap.get(file.version);
      if (existing) {
        if (existing.checksum !== file.checksum) {
          throw new Error(`Checksum mismatch for applied migration ${file.version}`);
        }
        continue;
      }

      assertNoTransactionControlStatements(file.sql, file.version);

      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query(
          `INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)`,
          [file.version, file.checksum]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    }
    client.release();
  }
}
