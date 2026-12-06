import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENTRY = path.resolve(__dirname, '../src/server.js');

function buildTestEnv(overrides = {}) {
  return parseEnv({
    NODE_ENV: 'test',
    PORT: '5000',
    CLIENT_ORIGIN: 'http://localhost:5173',
    PGHOST: 'localhost',
    PGPORT: '5432',
    PGDATABASE: 'hireflow_dev',
    PGUSER: 'postgres',
    PGPASSWORD: 'placeholder-test-value',
    ...overrides,
  });
}

test('GET /api/v1/health returns 200 and connected database status without sensitive details', async () => {
  const app = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
  });

  const res = await request(app).get('/api/v1/health');

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.status, 'ok');
  assert.equal(res.body.service, 'hire-flow-api');
  assert.equal(res.body.database, 'connected');
  assert.ok(typeof res.body.timestamp === 'string');

  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes('hireflow_dev'), false);
  assert.equal(serialized.includes('postgres'), false);
  assert.equal(serialized.includes('5432'), false);
});

test('GET /api/v1/health returns 503 degraded when database check throws', async () => {
  const app = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => {
      const err = new Error('password authentication failed for user "postgres" at 127.0.0.1:5432');
      err.code = '28P01';
      throw err;
    },
  });

  const res = await request(app).get('/api/v1/health');

  assert.equal(res.status, 503);
  assert.equal(res.body.success, false);
  assert.equal(res.body.status, 'degraded');
  assert.equal(res.body.database, 'unavailable');

  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes('password'), false);
  assert.equal(serialized.includes('28P01'), false);
  assert.equal(serialized.includes('127.0.0.1'), false);
});

test('Security headers and strict CORS allowlist behave as configured', async () => {
  const app = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
  });

  const allowed = await request(app)
    .get('/api/v1/health')
    .set('Origin', 'http://localhost:5173');

  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['x-powered-by'], undefined);
  assert.equal(allowed.headers['x-content-type-options'], 'nosniff');
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');

  const blocked = await request(app)
    .get('/api/v1/health')
    .set('Origin', 'https://untrusted.example.com');

  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.success, false);
  assert.equal(blocked.body.error.code, 'CORS_ERROR');
  assert.equal(blocked.headers['access-control-allow-origin'], undefined);
});

test('Unknown routes return 404 JSON error', async () => {
  const app = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
  });

  const res = await request(app).get('/api/v1/nonexistent');

  assert.equal(res.status, 404);
  assert.deepEqual(res.body, {
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found',
    },
  });
});

test('Malformed JSON returns 400 INVALID_JSON and oversized JSON (>100kb) returns 413', async () => {
  const app = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
    registerTestRoutes(expressApp) {
      expressApp.post('/api/v1/_test/echo', (req, res) => {
        res.json({ received: true, keys: Object.keys(req.body || {}) });
      });
    },
  });

  const invalidJsonRes = await request(app)
    .post('/api/v1/_test/echo')
    .set('Content-Type', 'application/json')
    .send('{"broken":');

  assert.equal(invalidJsonRes.status, 400);
  assert.equal(invalidJsonRes.body.error.code, 'INVALID_JSON');

  const largeString = 'a'.repeat(110 * 1024);
  const largeRes = await request(app)
    .post('/api/v1/_test/echo')
    .send({ payload: largeString });

  assert.equal(largeRes.status, 413);
  assert.equal(largeRes.body.error.code, 'PAYLOAD_TOO_LARGE');
});

test('Centralized error handler formats Zod validation errors and hides stack/SQL in production', async () => {
  const prodLikeApp = createApp({
    env: buildTestEnv({ NODE_ENV: 'production' }),
    dbHealthCheck: async () => true,
  });

  // Confirm test-only route hook is ignored when NODE_ENV !== 'test'
  const blockedHook = await request(prodLikeApp).get('/api/v1/_test/boom');
  assert.equal(blockedHook.status, 404);

  const testApp = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
    registerTestRoutes(expressApp) {
      expressApp.post('/api/v1/_test/validate', (req, res, next) => {
        try {
          z.object({ email: z.string().email() }).parse(req.body);
          res.json({ ok: true });
        } catch (err) {
          next(err);
        }
      });

      expressApp.get('/api/v1/_test/pg-fail', (_req, _res, next) => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1:5432 SELECT * FROM users');
        err.code = 'ECONNREFUSED';
        next(err);
      });

      expressApp.get('/api/v1/_test/boom', (_req, _res, next) => {
        next(new Error('Unexpected internal secret failure'));
      });
    },
  });

  const valRes = await request(testApp)
    .post('/api/v1/_test/validate')
    .send({ email: 'not-an-email' });
  assert.equal(valRes.status, 400);
  assert.equal(valRes.body.error.code, 'VALIDATION_ERROR');
  assert.equal(valRes.body.error.details[0].field, 'email');

  const pgRes = await request(testApp).get('/api/v1/_test/pg-fail');
  assert.equal(pgRes.status, 503);
  assert.equal(pgRes.body.error.code, 'DATABASE_UNAVAILABLE');
  assert.equal(JSON.stringify(pgRes.body).includes('SELECT * FROM users'), false);

  const boomRes = await request(testApp).get('/api/v1/_test/boom');
  assert.equal(boomRes.status, 500);
  assert.equal(boomRes.body.error.code, 'INTERNAL_SERVER_ERROR');
  assert.equal(boomRes.body.error.stack, undefined);
  assert.equal(JSON.stringify(boomRes.body).includes('Unexpected internal secret failure'), false);

  // Also verify production error handler never leaks stack or internal details in HTTP response
  const prodErrorApp = createApp({
    env: buildTestEnv(),
    dbHealthCheck: async () => true,
    registerTestRoutes(expressApp) {
      expressApp.get('/api/v1/_test/prod-boom', (_req, _res, next) => {
        next(new Error('Sensitive DB password=supersecret'));
      });
    },
  });
  const prodRes = await request(prodErrorApp).get('/api/v1/_test/prod-boom');
  assert.equal(prodRes.status, 500);
  assert.equal(prodRes.body.error.message, 'Internal server error');
  assert.equal(JSON.stringify(prodRes.body).includes('supersecret'), false);
});

test('Server process fails fast on missing configuration when launched directly', () => {
  const result = spawnSync(process.execPath, [SERVER_ENTRY], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HIREFLOW_ENV_FILE: path.join(__dirname, 'nonexistent.env'),
    },
    encoding: 'utf8',
    timeout: 5000,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Configuration error/);
});
