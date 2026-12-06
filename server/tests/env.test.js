import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from '../src/config/env.js';

const BASE_ENV = {
  NODE_ENV: 'test',
  PORT: '5000',
  CLIENT_ORIGIN: 'http://localhost:5173',
  PGHOST: 'localhost',
  PGPORT: '5432',
  PGDATABASE: 'hireflow_dev',
  PGUSER: 'postgres',
  PGPASSWORD: 'placeholder-test-value',
};

test('parseEnv accepts valid PG* configuration and normalizes defaults', () => {
  const env = parseEnv(BASE_ENV);

  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.PORT, 5000);
  assert.equal(env.CLIENT_ORIGIN, 'http://localhost:5173');
  assert.equal(env.PGDATABASE, 'hireflow_dev');
  assert.equal(env.DB_SSL, false);
  assert.equal(env.DB_POOL_MAX, 10);
  assert.equal(env.DB_CONNECTION_TIMEOUT_MS, 5000);
  assert.equal(env.DB_QUERY_TIMEOUT_MS, 5000);
  assert.ok(Object.isFrozen(env));
});

test('parseEnv accepts valid DATABASE_URL without individual PG* fields', () => {
  const env = parseEnv({
    NODE_ENV: 'development',
    CLIENT_ORIGIN: 'http://localhost:5173/',
    DATABASE_URL: 'postgresql://user:testpass@localhost:5432/hireflow_dev',
  });

  assert.equal(env.CLIENT_ORIGIN, 'http://localhost:5173');
  assert.match(env.DATABASE_URL, /^postgresql:\/\//);
});

test('parseEnv rejects wildcard CLIENT_ORIGIN', () => {
  assert.throws(
    () => parseEnv({ ...BASE_ENV, CLIENT_ORIGIN: '*' }),
    /CLIENT_ORIGIN/
  );
});

test('parseEnv rejects missing CLIENT_ORIGIN', () => {
  const { CLIENT_ORIGIN: _ignored, ...withoutOrigin } = BASE_ENV;
  assert.throws(() => parseEnv(withoutOrigin), /CLIENT_ORIGIN/);
});

test('parseEnv rejects missing database credentials and does not leak secrets', () => {
  assert.throws(
    () =>
      parseEnv({
        NODE_ENV: 'development',
        CLIENT_ORIGIN: 'http://localhost:5173',
      }),
    /DATABASE_URL/
  );
});

test('parseEnv rejects non-postgres DATABASE_URL without echoing its value', () => {
  const fakeSecretUri = 'mysql://admin:supersecretvalue123@db.internal:3306/prod';
  assert.throws(
    () =>
      parseEnv({
        NODE_ENV: 'development',
        CLIENT_ORIGIN: 'http://localhost:5173',
        DATABASE_URL: fakeSecretUri,
      }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes('supersecretvalue123'), false);
      return true;
    }
  );
});

test('parseEnv rejects template placeholder PGPASSWORD and DATABASE_URL passwords', () => {
  assert.throws(
    () => parseEnv({ ...BASE_ENV, PGPASSWORD: 'CHANGE_ME' }),
    /placeholder/i
  );

  assert.throws(
    () =>
      parseEnv({
        NODE_ENV: 'development',
        CLIENT_ORIGIN: 'http://localhost:5173',
        DATABASE_URL: 'postgresql://postgres:CHANGE_ME@localhost:5432/hireflow_dev',
      }),
    /placeholder/i
  );
});
