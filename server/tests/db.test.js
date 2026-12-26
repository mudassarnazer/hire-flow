import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  createDbPool,
  createMigrationPool,
  checkDatabaseHealth,
  closeDbPool,
  getSafeDbDiagnosticContext,
  getSafeMigrationDiagnosticContext,
} from '../src/config/db.js';
import { createApp } from '../src/app.js';
import { parseEnv, parseMigrationEnv } from '../src/config/env.js';
import { redactSensitiveText } from '../src/utils/errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATE_SCRIPT = path.resolve(__dirname, '../scripts/migrate.js');

const TEST_ENV = parseEnv({
  NODE_ENV: 'test',
  PORT: '5000',
  CLIENT_ORIGIN: 'http://localhost:5173',
  PGHOST: 'localhost',
  PGPORT: '5432',
  PGDATABASE: 'hireflow_dev',
  PGUSER: 'postgres',
  PGPASSWORD: 'placeholder-test-value',
  DB_POOL_MAX: '7',
  DB_CONNECTION_TIMEOUT_MS: '3000',
  DB_IDLE_TIMEOUT_MS: '15000',
  DB_QUERY_TIMEOUT_MS: '4000',
});

test('createDbPool configures bounded pool and timeouts without exposing credentials', async () => {
  const pool = createDbPool(TEST_ENV);

  try {
    assert.equal(pool.options.max, 7);
    assert.equal(pool.options.connectionTimeoutMillis, 3000);
    assert.equal(pool.options.idleTimeoutMillis, 15000);
    assert.equal(pool.options.query_timeout, 4000);
    assert.equal(pool.options.statement_timeout, 4000);
    assert.equal(pool.options.ssl, false);
  } finally {
    await closeDbPool(pool);
  }
});

test('checkDatabaseHealth issues parameterized SELECT query and returns true on ok=1', async () => {
  const calls = [];
  const fakePool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [{ ok: 1 }] };
    },
  };

  const healthy = await checkDatabaseHealth(fakePool);
  assert.equal(healthy, true);
  assert.deepEqual(calls, [{ sql: 'SELECT $1::int AS ok', params: [1] }]);
});

test('HTTP server binds with valid config, serves /api/v1/health, and closes cleanly', async () => {
  const app = createApp({
    env: TEST_ENV,
    dbHealthCheck: async () => true,
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    const res = await fetch(`http://127.0.0.1:${address.port}/api/v1/health`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.database, 'connected');
  } finally {
    await new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test('getSafeDbDiagnosticContext reports non-secret connection metadata and never leaks passwords', () => {
  const pgCtx = getSafeDbDiagnosticContext(TEST_ENV);
  assert.equal(pgCtx.configSource, 'PG*');
  assert.equal(pgCtx.host, 'localhost');
  assert.equal(pgCtx.port, 5432);
  assert.equal(pgCtx.database, 'hireflow_dev');
  assert.equal(pgCtx.username, 'postgres');
  assert.equal(JSON.stringify(pgCtx).includes('placeholder-test-value'), false);

  const urlEnv = parseEnv({
    NODE_ENV: 'test',
    CLIENT_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://dbuser:verysecret999@db.local:5433/hireflow_dev',
  });
  const urlCtx = getSafeDbDiagnosticContext(urlEnv);
  assert.equal(urlCtx.configSource, 'DATABASE_URL');
  assert.equal(urlCtx.host, 'db.local');
  assert.equal(urlCtx.port, 5433);
  assert.equal(urlCtx.database, 'hireflow_dev');
  assert.equal(urlCtx.username, 'dbuser');
  assert.equal(JSON.stringify(urlCtx).includes('verysecret999'), false);
});

test('createMigrationPool isolates migration credentials and timeouts from runtime pools', async () => {
  const migrationEnv = parseMigrationEnv({
    MIGRATION_PGHOST: 'localhost',
    MIGRATION_PGPORT: '5432',
    MIGRATION_PGDATABASE: 'hireflow_dev',
    MIGRATION_PGUSER: 'hireflow_migrator',
    MIGRATION_PGPASSWORD: 'migrator-test-password',
    MIGRATION_CONNECTION_TIMEOUT_MS: '12000',
    MIGRATION_QUERY_TIMEOUT_MS: '45000',
  });

  const pool = createMigrationPool(migrationEnv);
  try {
    assert.equal(pool.options.max, 1);
    assert.equal(pool.options.connectionTimeoutMillis, 12000);
    assert.equal(pool.options.query_timeout, 45000);
    assert.equal(pool.options.statement_timeout, 45000);
    assert.equal(pool.options.user, 'hireflow_migrator');
    assert.equal(pool.options.database, 'hireflow_dev');
    assert.equal(pool.options.ssl, false);
  } finally {
    await closeDbPool(pool);
  }

  const migDiag = getSafeMigrationDiagnosticContext(migrationEnv);
  assert.equal(migDiag.configSource, 'MIGRATION_PG*');
  assert.equal(migDiag.username, 'hireflow_migrator');
  assert.equal(JSON.stringify(migDiag).includes('migrator-test-password'), false);
});

test('createDbPool and createMigrationPool refuse cross-role credential fallback', () => {
  const migrationOnlyEnv = parseMigrationEnv({
    MIGRATION_DATABASE_URL: 'postgresql://hireflow_migrator:secret-mig@localhost:5432/hireflow_dev',
  });

  assert.throws(() => createMigrationPool(TEST_ENV), /runtime credentials are not permitted/i);
  assert.throws(() => createDbPool(migrationOnlyEnv), /Missing runtime PostgreSQL/i);
});

test('migrate CLI fails fast when only runtime credentials are provided', () => {
  const result = spawnSync(process.execPath, [MIGRATE_SCRIPT, 'status'], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HIREFLOW_ENV_FILE: path.join(__dirname, 'nonexistent.env'),
      CLIENT_ORIGIN: 'http://localhost:5173',
      PGHOST: 'localhost',
      PGPORT: '5432',
      PGDATABASE: 'hireflow_dev',
      PGUSER: 'hireflow_app',
      PGPASSWORD: 'runtime-only-password',
    },
    encoding: 'utf8',
    timeout: 5000,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /MIGRATION_DATABASE_URL/);
  assert.equal(result.stderr.includes('runtime-only-password'), false);
});

test('createMigrationPool configures options and safe diagnostics from MIGRATION_DATABASE_URL', async () => {
  const migrationUrlEnv = parseMigrationEnv({
    MIGRATION_DATABASE_URL:
      'postgresql://hireflow_migrator:migrator-url-secret@db.local:5433/hireflow_dev',
    MIGRATION_DB_SSL: 'true',
    MIGRATION_CONNECTION_TIMEOUT_MS: '8000',
    MIGRATION_QUERY_TIMEOUT_MS: '30000',
  });

  const pool = createMigrationPool(migrationUrlEnv);
  try {
    assert.equal(pool.options.max, 1);
    assert.equal(pool.options.connectionTimeoutMillis, 8000);
    assert.equal(pool.options.query_timeout, 30000);
    assert.equal(pool.options.statement_timeout, 30000);
    assert.equal(pool.options.connectionString, migrationUrlEnv.MIGRATION_DATABASE_URL);
    assert.deepEqual(pool.options.ssl, { rejectUnauthorized: true });
  } finally {
    await closeDbPool(pool);
  }

  const diag = getSafeMigrationDiagnosticContext(migrationUrlEnv);
  assert.equal(diag.configSource, 'MIGRATION_DATABASE_URL');
  assert.equal(diag.host, 'db.local');
  assert.equal(diag.port, 5433);
  assert.equal(diag.database, 'hireflow_dev');
  assert.equal(diag.username, 'hireflow_migrator');
  assert.equal(JSON.stringify(diag).includes('migrator-url-secret'), false);
});

test('createMigrationPool never inherits ambient runtime process.env.PG* credentials', async () => {
  const keys = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'DATABASE_URL'];
  const snapshot = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  try {
    process.env.PGHOST = 'ambient-runtime-host';
    process.env.PGPORT = '5499';
    process.env.PGDATABASE = 'ambient_runtime_db';
    process.env.PGUSER = 'hireflow_app';
    process.env.PGPASSWORD = 'ambient-runtime-password';
    process.env.DATABASE_URL = 'postgresql://hireflow_app:ambient-runtime-password@ambient:5432/db';

    const migPgEnv = parseMigrationEnv({
      MIGRATION_PGHOST: 'localhost',
      MIGRATION_PGPORT: '5432',
      MIGRATION_PGDATABASE: 'hireflow_dev',
      MIGRATION_PGUSER: 'hireflow_migrator',
      MIGRATION_PGPASSWORD: 'migrator-explicit-password',
    });

    const pgPool = createMigrationPool(migPgEnv);
    try {
      assert.equal(pgPool.options.host, 'localhost');
      assert.equal(pgPool.options.port, 5432);
      assert.equal(pgPool.options.database, 'hireflow_dev');
      assert.equal(pgPool.options.user, 'hireflow_migrator');
      assert.equal(pgPool.options.password, 'migrator-explicit-password');
    } finally {
      await closeDbPool(pgPool);
    }

    const migUrlEnv = parseMigrationEnv({
      MIGRATION_DATABASE_URL:
        'postgresql://hireflow_migrator:migrator-url-secret@db.internal:5432/hireflow_dev',
    });
    const urlPool = createMigrationPool(migUrlEnv);
    try {
      assert.equal(
        urlPool.options.connectionString,
        'postgresql://hireflow_migrator:migrator-url-secret@db.internal:5432/hireflow_dev'
      );
      assert.equal(urlPool.options.user, undefined);
      assert.equal(urlPool.options.password, undefined);
    } finally {
      await closeDbPool(urlPool);
    }
  } finally {
    for (const key of keys) {
      if (snapshot[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = snapshot[key];
      }
    }
  }
});

test('redactSensitiveText scrubs PostgreSQL URIs and password fragments', () => {
  const raw =
    'Connection failed for postgresql://hireflow_migrator:supersecret@db.local:5432/hireflow_dev MIGRATION_PGPASSWORD=anothersecret';
  const redacted = redactSensitiveText(raw);

  assert.equal(redacted.includes('supersecret'), false);
  assert.equal(redacted.includes('anothersecret'), false);
  assert.match(redacted, /postgresql:\/\/\[REDACTED\]/);
  assert.match(redacted, /password=\[REDACTED\]/);
});

test('createDbPool and createMigrationPool resolve URL SSL vs explicit SSL precedence', async () => {
  const runtimeUrlSslEnv = parseEnv({
    NODE_ENV: 'production',
    CLIENT_ORIGIN: 'https://app.example.com',
    DATABASE_URL: 'postgresql://hireflow_app:secret123@db.example.com:5432/hireflow?sslmode=require',
  });
  const runtimeUrlSslPool = createDbPool(runtimeUrlSslEnv);
  try {
    assert.deepEqual(runtimeUrlSslPool.options.ssl, { rejectUnauthorized: true });
  } finally {
    await closeDbPool(runtimeUrlSslPool);
  }

  const runtimeExplicitOffEnv = parseEnv({
    NODE_ENV: 'development',
    CLIENT_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://hireflow_app:secret123@localhost:5432/hireflow_dev?sslmode=require',
    DB_SSL: 'false',
  });
  const runtimeExplicitOffPool = createDbPool(runtimeExplicitOffEnv);
  try {
    assert.equal(runtimeExplicitOffPool.options.ssl, false);
  } finally {
    await closeDbPool(runtimeExplicitOffPool);
  }

  const migrationUrlSslPool = createMigrationPool({
    MIGRATION_DATABASE_URL:
      'postgresql://hireflow_migrator:migsecret123@db.example.com:5432/hireflow?ssl=true',
  });
  try {
    assert.deepEqual(migrationUrlSslPool.options.ssl, { rejectUnauthorized: true });
  } finally {
    await closeDbPool(migrationUrlSslPool);
  }
});
