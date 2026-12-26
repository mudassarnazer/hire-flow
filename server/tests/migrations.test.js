import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BASELINE_TABLES,
  BASELINE_VERSION,
  MIGRATION_LOCK_ID,
  applyPendingMigrations,
  assertNoTransactionControlStatements,
  baselineExistingDatabase,
  computeMigrationChecksum,
  getMigrationStatus,
  loadMigrationFiles,
} from '../src/utils/migrations.js';

test('001_baseline_schema.sql loads and matches verified hireflow_dev schema objects', async () => {
  const files = await loadMigrationFiles();
  assert.ok(files.length >= 1);

  const baseline = files[0];
  assert.equal(baseline.version, BASELINE_VERSION);
  assert.match(baseline.sql, /^BEGIN;/m);
  assert.match(baseline.sql, /^COMMIT;/m);

  // Verify dependency creation order: users before students/companies, companies before jobs, students+jobs before applications
  const usersIdx = baseline.sql.indexOf('CREATE TABLE public.users');
  const studentsIdx = baseline.sql.indexOf('CREATE TABLE public.students');
  const companiesIdx = baseline.sql.indexOf('CREATE TABLE public.companies');
  const jobsIdx = baseline.sql.indexOf('CREATE TABLE public.jobs');
  const applicationsIdx = baseline.sql.indexOf('CREATE TABLE public.applications');

  assert.ok(usersIdx !== -1 && studentsIdx > usersIdx && companiesIdx > usersIdx);
  assert.ok(jobsIdx > companiesIdx);
  assert.ok(applicationsIdx > studentsIdx && applicationsIdx > jobsIdx);

  // Verify exact key constraints, types, defaults, and indexes observed in hireflow_dev
  const expectedFragments = [
    'user_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL',
    'email character varying(255) NOT NULL',
    'password_hash text NOT NULL',
    'role character varying(20) NOT NULL',
    'CONSTRAINT users_pkey PRIMARY KEY (user_id)',
    'CONSTRAINT users_email_key UNIQUE (email)',
    "CONSTRAINT users_role_check CHECK (role IN ('student', 'company', 'admin'))",
    'CREATE INDEX idx_users_email ON public.users USING btree (email);',
    'student_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL',
    'cgpa numeric(3,2)',
    'CONSTRAINT students_pkey PRIMARY KEY (student_id)',
    'CONSTRAINT students_user_id_key UNIQUE (user_id)',
    'CONSTRAINT students_user_id_fkey FOREIGN KEY (user_id)',
    'CONSTRAINT students_cgpa_check CHECK (cgpa >= 0 AND cgpa <= 10)',
    'company_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL',
    'company_name character varying(150) NOT NULL',
    'CONSTRAINT companies_pkey PRIMARY KEY (company_id)',
    'CONSTRAINT companies_user_id_key UNIQUE (user_id)',
    'CONSTRAINT companies_user_id_fkey FOREIGN KEY (user_id)',
    'job_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL',
    'CONSTRAINT jobs_pkey PRIMARY KEY (job_id)',
    'CONSTRAINT jobs_company_id_fkey FOREIGN KEY (company_id)',
    'application_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL',
    "status character varying(30) DEFAULT 'Pending'",
    'CONSTRAINT applications_pkey PRIMARY KEY (application_id)',
    'CONSTRAINT applications_student_id_job_id_key UNIQUE (student_id, job_id)',
    'CONSTRAINT applications_student_id_fkey FOREIGN KEY (student_id)',
    'CONSTRAINT applications_job_id_fkey FOREIGN KEY (job_id)',
    "CONSTRAINT applications_status_check CHECK (status IN ('Pending', 'Shortlisted', 'Selected', 'Rejected'))",
    'ON UPDATE NO ACTION ON DELETE NO ACTION',
  ];

  for (const fragment of expectedFragments) {
    assert.ok(
      baseline.sql.includes(fragment),
      `Expected baseline migration to include: ${fragment}`
    );
  }
});

test('computeMigrationChecksum normalizes CRLF and LF identically', () => {
  const lf = 'SELECT 1;\nSELECT 2;\n';
  const crlf = 'SELECT 1;\r\nSELECT 2;\r\n';
  assert.equal(computeMigrationChecksum(lf), computeMigrationChecksum(crlf));
});

test('baselineExistingDatabase records 001 without executing baseline DDL', async () => {
  const executedSql = [];
  let hasMigrationsTable = false;
  const inserted = [];

  const mockDb = {
    async query(sql, params) {
      executedSql.push(sql);
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: BASELINE_TABLES.map((table_name) => ({ table_name })) };
      }
      if (sql.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations')) {
        hasMigrationsTable = true;
        return { rows: [] };
      }
      if (sql.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ exists: hasMigrationsTable }] };
      }
      if (sql.includes('FROM public.schema_migrations')) {
        return { rows: inserted };
      }
      if (sql.includes('INSERT INTO public.schema_migrations')) {
        inserted.push({ version: params[0], checksum: params[1], applied_at: '2026-12-07T00:00:00Z' });
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  const first = await baselineExistingDatabase(mockDb);
  assert.equal(first.status, 'baselined');
  assert.equal(first.version, BASELINE_VERSION);
  assert.equal(inserted.length, 1);
  assert.equal(
    executedSql.some((s) => s.includes('CREATE TABLE public.users')),
    false
  );

  // Idempotent second baseline call
  const second = await baselineExistingDatabase(mockDb);
  assert.equal(second.status, 'already_baselined');

  // Status check confirms checksum matches
  const status = await getMigrationStatus(mockDb);
  assert.equal(status[0].applied, true);
  assert.equal(status[0].checksumMatch, true);
});

test('baselineExistingDatabase refuses to baseline if expected tables are missing', async () => {
  const mockDb = {
    async query(sql) {
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: [{ table_name: 'users' }] };
      }
      return { rows: [] };
    },
  };

  await assert.rejects(
    () => baselineExistingDatabase(mockDb),
    /missing expected baseline tables/
  );
});

test('applyPendingMigrations rejects checksum drift on previously applied migrations', async () => {
  const mockPool = {
    async connect() {
      return {
        release() {},
        async query(sql) {
          if (sql.includes("to_regclass('public.schema_migrations')")) {
            return { rows: [{ exists: true }] };
          }
          if (sql.includes('FROM public.schema_migrations')) {
            return {
              rows: [
                {
                  version: BASELINE_VERSION,
                  checksum: 'drifted-checksum',
                  applied_at: '2026-12-07T00:00:00Z',
                },
              ],
            };
          }
          return { rows: [] };
        },
      };
    },
  };

  await assert.rejects(
    () => applyPendingMigrations(mockPool),
    /Checksum mismatch/
  );
});

test('loadMigrationFiles rejects duplicate numeric prefixes', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-dup-'));
  try {
    await fs.writeFile(path.join(tempDir, '001_init.sql'), 'SELECT 1;');
    await fs.writeFile(path.join(tempDir, '001_other.sql'), 'SELECT 2;');

    await assert.rejects(
      () => loadMigrationFiles(tempDir),
      /Duplicate migration prefix/
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations acquires advisory lock, runs pending migration, and releases lock on failure', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-run-'));
  const queries = [];

  try {
    await fs.writeFile(path.join(tempDir, '002_add_notes.sql'), 'SELECT 1;');

    const mockPool = {
      async connect() {
        return {
          release() {},
          async query(sql, params) {
            queries.push({ sql, params });
            if (sql.includes("to_regclass('public.schema_migrations')")) {
              return { rows: [{ exists: true }] };
            }
            if (sql.includes('FROM public.schema_migrations')) {
              return { rows: [] };
            }
            if (sql === 'SELECT 1;') {
              throw new Error('simulated migration error');
            }
            return { rows: [] };
          },
        };
      },
    };

    await assert.rejects(
      () => applyPendingMigrations(mockPool, tempDir),
      /simulated migration error/
    );

    assert.ok(queries.some((q) => q.sql.includes('pg_advisory_lock') && q.params?.[0] === MIGRATION_LOCK_ID));
    assert.ok(queries.some((q) => q.sql === 'BEGIN'));
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK'));
    assert.ok(queries.some((q) => q.sql.includes('pg_advisory_unlock') && q.params?.[0] === MIGRATION_LOCK_ID));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations commits DDL and schema_migrations atomically on success', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-ok-'));
  const queries = [];
  const applied = [];

  try {
    const sql = 'CREATE TABLE public.example_ok (id bigint PRIMARY KEY);';
    await fs.writeFile(path.join(tempDir, '002_example_ok.sql'), sql);

    const mockPool = {
      async connect() {
        return {
          release() {},
          async query(q, params) {
            queries.push(q);
            if (q.includes("to_regclass('public.schema_migrations')")) return { rows: [{ exists: true }] };
            if (q.includes('FROM public.schema_migrations')) return { rows: applied };
            if (q.includes('INSERT INTO public.schema_migrations')) {
              applied.push({ version: params[0], checksum: params[1], applied_at: '2026-12-19T00:00:00Z' });
            }
            return { rows: [] };
          },
        };
      },
    };

    await applyPendingMigrations(mockPool, tempDir);

    const beginIdx = queries.indexOf('BEGIN');
    const ddlIdx = queries.indexOf(sql);
    const trackIdx = queries.findIndex((q) => q.includes('INSERT INTO public.schema_migrations'));
    const commitIdx = queries.indexOf('COMMIT');

    assert.ok(beginIdx !== -1 && ddlIdx > beginIdx && trackIdx > ddlIdx && commitIdx > trackIdx);
    assert.equal(queries.includes('ROLLBACK'), false);
    assert.equal(applied.length, 1);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations rolls back DDL when schema_migrations tracking insert fails', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-track-fail-'));
  const queries = [];

  try {
    await fs.writeFile(path.join(tempDir, '002_track_fail.sql'), 'CREATE TABLE public.t1 (id int);');

    const mockPool = {
      async connect() {
        return {
          release() {},
          async query(q) {
            queries.push(q);
            if (q.includes("to_regclass('public.schema_migrations')")) return { rows: [{ exists: true }] };
            if (q.includes('FROM public.schema_migrations')) return { rows: [] };
            if (q.includes('INSERT INTO public.schema_migrations')) {
              throw new Error('simulated tracking failure');
            }
            return { rows: [] };
          },
        };
      },
    };

    await assert.rejects(() => applyPendingMigrations(mockPool, tempDir), /simulated tracking failure/);
    assert.ok(queries.includes('BEGIN'));
    assert.ok(queries.includes('ROLLBACK'));
    assert.equal(queries.includes('COMMIT'), false);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations rejects transaction-control statements in pending migrations while allowing already-applied baseline', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-tx-reject-'));

  try {
    const baselineSql = 'BEGIN;\nCREATE TABLE public.users (id int);\nCOMMIT;\n';
    await fs.writeFile(path.join(tempDir, '001_baseline_schema.sql'), baselineSql);
    await fs.writeFile(path.join(tempDir, '002_bad_tx.sql'), 'BEGIN;\nCREATE TABLE public.bad (id int);\nCOMMIT;\n');

    const baselineChecksum = computeMigrationChecksum(baselineSql);

    const mockPool = {
      async connect() {
        return {
          release() {},
          async query(q) {
            if (q.includes("to_regclass('public.schema_migrations')")) return { rows: [{ exists: true }] };
            if (q.includes('FROM public.schema_migrations')) {
              return { rows: [{ version: '001_baseline_schema.sql', checksum: baselineChecksum, applied_at: '2026-12-06T00:00:00Z' }] };
            }
            return { rows: [] };
          },
        };
      },
    };

    await assert.rejects(
      () => applyPendingMigrations(mockPool, tempDir),
      /must not contain transaction-control statements/
    );

    // Dollar-quoted PL/pgSQL BEGIN/END blocks must be allowed
    assert.doesNotThrow(() =>
      assertNoTransactionControlStatements(
        'DO $$ BEGIN RAISE NOTICE \'ok\'; END $$; CREATE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN NULL; END; $$;',
        '002_ok.sql'
      )
    );
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations serializes concurrent runners via advisory lock and avoids duplicate execution', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-concurrent-'));
  let lockHeld = false;
  const waitQueue = [];
  const applied = [];
  let ddlExecutions = 0;

  try {
    await fs.writeFile(path.join(tempDir, '002_concurrent.sql'), 'CREATE TABLE public.c1 (id int);');

    const mockPool = {
      async connect() {
        return {
          release() {},
          async query(q, params) {
            if (q.includes('pg_advisory_lock')) {
              if (lockHeld) {
                await new Promise((resolve) => waitQueue.push(resolve));
              }
              lockHeld = true;
              return { rows: [] };
            }
            if (q.includes('pg_advisory_unlock')) {
              lockHeld = false;
              const next = waitQueue.shift();
              if (next) next();
              return { rows: [] };
            }
            if (q.includes("to_regclass('public.schema_migrations')")) return { rows: [{ exists: true }] };
            if (q.includes('FROM public.schema_migrations')) return { rows: [...applied] };
            if (q === 'CREATE TABLE public.c1 (id int);') {
              ddlExecutions += 1;
              await new Promise((resolve) => setTimeout(resolve, 25));
              return { rows: [] };
            }
            if (q.includes('INSERT INTO public.schema_migrations')) {
              applied.push({ version: params[0], checksum: params[1], applied_at: '2026-12-19T00:00:00Z' });
              return { rows: [] };
            }
            return { rows: [] };
          },
        };
      },
    };

    await Promise.all([
      applyPendingMigrations(mockPool, tempDir),
      applyPendingMigrations(mockPool, tempDir),
    ]);

    assert.equal(ddlExecutions, 1);
    assert.equal(applied.length, 1);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('applyPendingMigrations releases pool client and skips unlock when pg_advisory_lock fails', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hireflow-mig-lock-fail-'));
  let checkedOut = false;
  let shouldFailLock = true;
  let unlockCalls = 0;
  let appliedCount = 0;

  try {
    await fs.writeFile(path.join(tempDir, '002_lock_recovery.sql'), 'CREATE TABLE public.l1 (id int);');

    const singleClientPool = {
      async connect() {
        if (checkedOut) {
          throw new Error('Pool exhausted: previous client was leaked');
        }
        checkedOut = true;
        return {
          release() {
            checkedOut = false;
          },
          async query(q) {
            if (q.includes('pg_advisory_lock')) {
              if (shouldFailLock) {
                throw new Error('simulated lock acquisition failure');
              }
              return { rows: [] };
            }
            if (q.includes('pg_advisory_unlock')) {
              unlockCalls += 1;
              return { rows: [] };
            }
            if (q.includes("to_regclass('public.schema_migrations')")) {
              return { rows: [{ exists: true }] };
            }
            if (q.includes('FROM public.schema_migrations')) {
              return { rows: [] };
            }
            if (q.includes('INSERT INTO public.schema_migrations')) {
              appliedCount += 1;
              return { rows: [] };
            }
            return { rows: [] };
          },
        };
      },
    };

    await assert.rejects(
      () => applyPendingMigrations(singleClientPool, tempDir),
      /simulated lock acquisition failure/
    );
    assert.equal(checkedOut, false, 'Client must be released when pg_advisory_lock fails');
    assert.equal(unlockCalls, 0, 'pg_advisory_unlock must not be called when lock was not acquired');

    // Subsequent migration attempt must be able to acquire the single pool client and succeed
    shouldFailLock = false;
    await applyPendingMigrations(singleClientPool, tempDir);
    assert.equal(checkedOut, false);
    assert.equal(unlockCalls, 1);
    assert.equal(appliedCount, 1);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
