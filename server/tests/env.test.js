import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadEnv,
  loadMigrationEnv,
  parseEnv,
  parseMigrationEnv,
} from '../src/config/env.js';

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

test('parseEnv strips migration credentials from runtime config', () => {
  const env = parseEnv({
    ...BASE_ENV,
    PGUSER: 'hireflow_app',
    MIGRATION_DATABASE_URL: 'postgresql://hireflow_migrator:migrator-secret@localhost:5432/hireflow_dev',
    MIGRATION_PGUSER: 'hireflow_migrator',
    MIGRATION_PGPASSWORD: 'migrator-secret',
  });

  assert.equal(env.PGUSER, 'hireflow_app');
  assert.equal('MIGRATION_DATABASE_URL' in env, false);
  assert.equal('MIGRATION_PGUSER' in env, false);
  assert.equal('MIGRATION_PGPASSWORD' in env, false);
});

test('parseMigrationEnv accepts MIGRATION_PG* or MIGRATION_DATABASE_URL without CLIENT_ORIGIN', () => {
  const pgEnv = parseMigrationEnv({
    MIGRATION_PGHOST: 'localhost',
    MIGRATION_PGDATABASE: 'hireflow_dev',
    MIGRATION_PGUSER: 'hireflow_migrator',
    MIGRATION_PGPASSWORD: 'migrator-test-password',
  });

  assert.equal(pgEnv.MIGRATION_PGUSER, 'hireflow_migrator');
  assert.equal(pgEnv.MIGRATION_PGPORT, 5432);
  assert.equal(pgEnv.MIGRATION_CONNECTION_TIMEOUT_MS, 10000);
  assert.equal(pgEnv.MIGRATION_QUERY_TIMEOUT_MS, 60000);
  assert.equal(pgEnv.DB_SSL, false);
  assert.ok(Object.isFrozen(pgEnv));

  const urlEnv = parseMigrationEnv({
    MIGRATION_DATABASE_URL: 'postgresql://hireflow_migrator:migrator-test-password@localhost:5432/hireflow_dev',
    MIGRATION_DB_SSL: 'true',
    MIGRATION_QUERY_TIMEOUT_MS: '120000',
  });

  assert.match(urlEnv.MIGRATION_DATABASE_URL, /^postgresql:\/\//);
  assert.equal(urlEnv.DB_SSL, true);
  assert.equal(urlEnv.MIGRATION_QUERY_TIMEOUT_MS, 120000);
});

test('parseMigrationEnv never falls back to runtime DATABASE_URL or PG* credentials', () => {
  assert.throws(
    () =>
      parseMigrationEnv({
        NODE_ENV: 'production',
        CLIENT_ORIGIN: 'http://localhost:5173',
        DATABASE_URL: 'postgresql://hireflow_app:app-secret@localhost:5432/hireflow_dev',
        PGHOST: 'localhost',
        PGPORT: '5432',
        PGDATABASE: 'hireflow_dev',
        PGUSER: 'hireflow_app',
        PGPASSWORD: 'app-secret',
      }),
    /MIGRATION_DATABASE_URL/
  );
});

test('parseMigrationEnv rejects placeholder passwords without echoing secrets', () => {
  assert.throws(
    () =>
      parseMigrationEnv({
        MIGRATION_PGHOST: 'localhost',
        MIGRATION_PGDATABASE: 'hireflow_dev',
        MIGRATION_PGUSER: 'hireflow_migrator',
        MIGRATION_PGPASSWORD: 'CHANGE_ME',
      }),
    /placeholder/i
  );

  const badUrl = 'mysql://hireflow_migrator:supersecret999@db.local:3306/hireflow_dev';
  assert.throws(
    () => parseMigrationEnv({ MIGRATION_DATABASE_URL: badUrl }),
    (err) => {
      assert.equal(err.message.includes('supersecret999'), false);
      return /MIGRATION_DATABASE_URL/.test(err.message);
    }
  );
});

test('parseEnv rejects partial or credential-less DATABASE_URL without leaking secrets', () => {
  const partialRuntimeUrls = [
    'postgresql://hireflow_app@localhost:5432/hireflow_dev',
    'postgresql://:secretpw999@localhost:5432/hireflow_dev',
    'postgresql://hireflow_app:secretpw999@/hireflow_dev',
    'postgresql://hireflow_app:secretpw999@localhost:5432',
    'postgresql://hireflow_app:secretpw999@localhost:5432/',
  ];

  for (const url of partialRuntimeUrls) {
    assert.throws(
      () =>
        parseEnv({
          NODE_ENV: 'development',
          CLIENT_ORIGIN: 'http://localhost:5173',
          DATABASE_URL: url,
        }),
      (err) => {
        assert.equal(err.message.includes('secretpw999'), false);
        assert.match(err.message, /DATABASE_URL/);
        return true;
      }
    );
  }
});

test('parseMigrationEnv rejects partial or credential-less MIGRATION_DATABASE_URL without leaking secrets', () => {
  const partialMigrationUrls = [
    'postgresql://hireflow_migrator@localhost:5432/hireflow_dev',
    'postgresql://:migsecret999@localhost:5432/hireflow_dev',
    'postgresql://hireflow_migrator:migsecret999@/hireflow_dev',
    'postgresql://hireflow_migrator:migsecret999@localhost:5432',
    'postgresql://hireflow_migrator:migsecret999@localhost:5432/',
  ];

  for (const url of partialMigrationUrls) {
    assert.throws(
      () => parseMigrationEnv({ MIGRATION_DATABASE_URL: url }),
      (err) => {
        assert.equal(err.message.includes('migsecret999'), false);
        assert.match(err.message, /MIGRATION_DATABASE_URL/);
        return true;
      }
    );
  }
});

test('parseMigrationEnv rejects placeholder passwords inside MIGRATION_DATABASE_URL', () => {
  for (const placeholder of ['CHANGE_ME', 'your_password', 'replace_me']) {
    assert.throws(
      () =>
        parseMigrationEnv({
          MIGRATION_DATABASE_URL: `postgresql://hireflow_migrator:${placeholder}@localhost:5432/hireflow_dev`,
        }),
      /placeholder/i
    );
  }
});

test('parseMigrationEnv rejects partial MIGRATION_PG* configuration', () => {
  assert.throws(
    () =>
      parseMigrationEnv({
        MIGRATION_PGUSER: 'hireflow_migrator',
        MIGRATION_PGPASSWORD: 'migrator-test-password',
      }),
    /MIGRATION_DATABASE_URL/
  );
});

test('loadEnv and loadMigrationEnv isolate credentials when sharing a temporary .env file', () => {
  const trackedKeys = [
    'NODE_ENV',
    'PORT',
    'CLIENT_ORIGIN',
    'DATABASE_URL',
    'PGHOST',
    'PGPORT',
    'PGDATABASE',
    'PGUSER',
    'PGPASSWORD',
    'DB_SSL',
    'MIGRATION_DATABASE_URL',
    'MIGRATION_PGHOST',
    'MIGRATION_PGPORT',
    'MIGRATION_PGDATABASE',
    'MIGRATION_PGUSER',
    'MIGRATION_PGPASSWORD',
    'MIGRATION_DB_SSL',
    'HIREFLOW_ENV_FILE',
  ];

  const snapshot = Object.fromEntries(trackedKeys.map((k) => [k, process.env[k]]));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hireflow-env-isolation-'));

  const clearTracked = () => {
    for (const key of trackedKeys) {
      delete process.env[key];
    }
  };

  try {
    const dualEnvPath = path.join(tempDir, 'dual.env');
    fs.writeFileSync(
      dualEnvPath,
      [
        'NODE_ENV=test',
        'PORT=5050',
        'CLIENT_ORIGIN=http://localhost:5173',
        'PGHOST=localhost',
        'PGPORT=5432',
        'PGDATABASE=hireflow_dev',
        'PGUSER=hireflow_app',
        'PGPASSWORD=app-temp-password',
        'MIGRATION_PGHOST=localhost',
        'MIGRATION_PGPORT=5432',
        'MIGRATION_PGDATABASE=hireflow_dev',
        'MIGRATION_PGUSER=hireflow_migrator',
        'MIGRATION_PGPASSWORD=migrator-temp-password',
      ].join('\n'),
      'utf8'
    );

    clearTracked();
    const runtimeEnv = loadEnv(dualEnvPath);
    assert.equal(runtimeEnv.PGUSER, 'hireflow_app');
    assert.equal('MIGRATION_PGUSER' in runtimeEnv, false);
    assert.equal('MIGRATION_PGPASSWORD' in runtimeEnv, false);

    clearTracked();
    const migrationEnv = loadMigrationEnv(dualEnvPath);
    assert.equal(migrationEnv.MIGRATION_PGUSER, 'hireflow_migrator');
    assert.equal('PGUSER' in migrationEnv, false);
    assert.equal('PGPASSWORD' in migrationEnv, false);
    assert.equal('CLIENT_ORIGIN' in migrationEnv, false);

    const runtimeOnlyEnvPath = path.join(tempDir, 'runtime-only.env');
    fs.writeFileSync(
      runtimeOnlyEnvPath,
      [
        'NODE_ENV=test',
        'CLIENT_ORIGIN=http://localhost:5173',
        'PGHOST=localhost',
        'PGDATABASE=hireflow_dev',
        'PGUSER=hireflow_app',
        'PGPASSWORD=app-temp-password',
      ].join('\n'),
      'utf8'
    );

    clearTracked();
    assert.throws(() => loadMigrationEnv(runtimeOnlyEnvPath), /MIGRATION_DATABASE_URL/);
  } finally {
    clearTracked();
    for (const [key, value] of Object.entries(snapshot)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('parseEnv and parseMigrationEnv respect URL SSL parameters unless explicitly overridden', () => {
  const urlRequireRuntime = parseEnv({
    NODE_ENV: 'production',
    CLIENT_ORIGIN: 'https://app.example.com',
    DATABASE_URL: 'postgresql://hireflow_app:secret123@db.example.com:5432/hireflow?sslmode=require',
  });
  assert.equal(urlRequireRuntime.DB_SSL, true);

  const explicitDevOverrideRuntime = parseEnv({
    NODE_ENV: 'development',
    CLIENT_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://hireflow_app:secret123@localhost:5432/hireflow_dev?sslmode=require',
    DB_SSL: 'false',
  });
  assert.equal(explicitDevOverrideRuntime.DB_SSL, false);

  const urlRequireMigration = parseMigrationEnv({
    MIGRATION_DATABASE_URL:
      'postgresql://hireflow_migrator:migsecret123@db.example.com:5432/hireflow?sslmode=verify-full',
  });
  assert.equal(urlRequireMigration.DB_SSL, true);

  const explicitMigrationOverride = parseMigrationEnv({
    MIGRATION_DATABASE_URL:
      'postgresql://hireflow_migrator:migsecret123@localhost:5432/hireflow_dev?sslmode=require',
    MIGRATION_DB_SSL: 'false',
  });
  assert.equal(explicitMigrationOverride.DB_SSL, false);
});
