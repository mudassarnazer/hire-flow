# HIRE-FLOW PostgreSQL Migrations

This directory holds version-controlled SQL migrations for HIRE-FLOW.

## Baseline Migration

- [`001_baseline_schema.sql`](./001_baseline_schema.sql): Exact snapshot of the existing `hireflow_dev` `public` schema (`users`, `students`, `companies`, `jobs`, `applications`, and `idx_users_email`), captured read-only from PostgreSQL 19.
- **Do not edit `001_baseline_schema.sql` after baselining.** Any future schema adjustments (e.g., `students.cgpa` precision, case-insensitive email uniqueness, `TIMESTAMPTZ` columns, or `ON DELETE` rules) must go into `002_*.sql` and later migrations.
- **Runner-owned transactions:** New migration files (`002_*.sql` and later) must **not** contain top-level `BEGIN`, `COMMIT`, `ROLLBACK`, or `SAVEPOINT` statements. `applyPendingMigrations()` exclusively owns `BEGIN`/`COMMIT`/`ROLLBACK` under `pg_advisory_lock(849201734)` so DDL and `public.schema_migrations` commit or roll back atomically.

### Observed Schema Notes (Preserved Faithfully in `001`)

1. `students.cgpa` is `numeric(3,2)` with `CHECK (cgpa >= 0 AND cgpa <= 10)` (note: `10.00` would overflow `numeric(3,2)`, max `9.99`, until widened in a future migration).
2. `users` has both `users_email_key` (`UNIQUE (email)`) and a non-unique `idx_users_email` index on `email`.
3. All five foreign keys use PostgreSQL default `ON UPDATE NO ACTION ON DELETE NO ACTION`.
4. `users.created_at`, `jobs.created_at`, `applications.status`, and `applications.applied_at` are nullable (`YES`) with defaults as defined in `hireflow_dev`.
5. No views, triggers, or custom functions exist in `public`.

---

## Migration Tracking

Migrations are tracked in a dedicated table `public.schema_migrations`:

```sql
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

This table is isolated from `users`, `students`, `companies`, `jobs`, and `applications`, so introducing it does not alter existing tables or rows.

---

## Role Separation & Environment Configuration

Migrations and the runtime API use **separate least-privilege PostgreSQL roles** and **separate environment variables**:

| Concern | PostgreSQL Role | Environment Variables | Privileges |
|---|---|---|---|
| API runtime (`src/server.js`) | `hireflow_app` | `DATABASE_URL` or `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` | `CONNECT`, schema `USAGE`, table `SELECT`/`INSERT`/`UPDATE`/`DELETE`, sequence `USAGE` (no DDL, no `schema_migrations`) |
| Migration CLI (`scripts/migrate.js`) | `hireflow_migrator` | `MIGRATION_DATABASE_URL` or `MIGRATION_PGHOST`/`MIGRATION_PGPORT`/`MIGRATION_PGDATABASE`/`MIGRATION_PGUSER`/`MIGRATION_PGPASSWORD` | Non-superuser owner of `public` tables/sequences & `schema_migrations`, schema `USAGE`/`CREATE` |

- `scripts/migrate.js` uses `loadMigrationEnv()` and `createMigrationPool()`, which **never** fall back to runtime `DATABASE_URL` or `PG*` credentials.
- Both `DATABASE_URL` and `MIGRATION_DATABASE_URL` must include a `postgres://` or `postgresql://` scheme, username, non-placeholder password, hostname, and database name.
- Runtime servers do not need (and in production should not receive) `MIGRATION_*` variables.
- Migration queries default to `MIGRATION_QUERY_TIMEOUT_MS=60000` (separate from runtime's `DB_QUERY_TIMEOUT_MS=5000`).
- **TLS / SSL behavior**: `DB_SSL` (runtime) and `MIGRATION_DB_SSL` (migrations, defaulting to `DB_SSL`) pass an explicit `ssl` option (`{ rejectUnauthorized: true }` when `true`, or `false` when `false`) to `pg.Pool`. Because an explicit `ssl: false` overrides `?sslmode=` query parameters in connection URLs, set `DB_SSL=true` / `MIGRATION_DB_SSL=true` whenever TLS is required (such as non-local or managed PostgreSQL). Keeping the default `false` is intended only for local development over `localhost` without TLS.

---

## Workflow 1: Initialize a Fresh Database (e.g., `hireflow_test` or new environment)

1. Create an empty PostgreSQL database and provision `hireflow_migrator` and `hireflow_app` (including `ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hireflow_app` and `GRANT USAGE ON SEQUENCES TO hireflow_app` **before** running `001_baseline_schema.sql`).
2. Configure `MIGRATION_*` credentials for `hireflow_migrator` in `server/.env` (or environment variables).
3. Apply all pending migrations:
   ```powershell
   npm --prefix server run migrate:up
   ```
   This creates `public.schema_migrations` if missing, executes `001_baseline_schema.sql` inside a transaction, and records its filename + SHA-256 checksum.

---

## Workflow 2: Baseline an Existing Database (`hireflow_dev`)

For an already-populated database where `users`, `students`, `companies`, `jobs`, and `applications` already exist:

1. **Do NOT run `001_baseline_schema.sql`** against `hireflow_dev`.
2. Provision `hireflow_migrator` (transferring ownership of existing tables/sequences) and `hireflow_app` (granting runtime CRUD + sequence `USAGE` + `ALTER DEFAULT PRIVILEGES` for future tables).
3. Configure `MIGRATION_*` credentials in `server/.env` (never committed).
4. Record the baseline safely without modifying existing tables or rows:
   ```powershell
   npm --prefix server run migrate:baseline
   ```
   This verifies that all five baseline tables already exist, creates `public.schema_migrations` (`IF NOT EXISTS`), and inserts `001_baseline_schema.sql` with its SHA-256 checksum (`ON CONFLICT (version) DO NOTHING`).
5. Check status at any time (read-only):
   ```powershell
   npm --prefix server run migrate:status
   ```
6. Future migrations (`002_*.sql`, etc.) can then be applied cleanly with `npm --prefix server run migrate:up`.
