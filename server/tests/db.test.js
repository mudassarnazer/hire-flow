import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createDbPool,
  checkDatabaseHealth,
  closeDbPool,
  getSafeDbDiagnosticContext,
} from '../src/config/db.js';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';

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
