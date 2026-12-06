# HIRE-FLOW PostgreSQL Migrations

This directory holds version-controlled SQL migrations for HIRE-FLOW.

## Baseline Migration

- [`001_baseline_schema.sql`](./001_baseline_schema.sql): Exact snapshot of the existing `hireflow_dev` `public` schema (`users`, `students`, `companies`, `jobs`, `applications`, and `idx_users_email`), captured read-only from PostgreSQL 19.
- **Do not edit `001_baseline_schema.sql` after baselining.** Any future schema adjustments (e.g., `students.cgpa` precision, case-insensitive email uniqueness, `TIMESTAMPTZ` columns, or `ON DELETE` rules) must go into `002_*.sql` and later migrations.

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

## Workflow 1: Initialize a Fresh Database (e.g., `hireflow_test` or new environment)

1. Create an empty PostgreSQL database (never run against an existing populated DB):
   ```sql
   CREATE DATABASE hireflow_fresh;
   ```
2. Point `server/.env` (or environment variables) to the fresh database.
3. Apply all pending migrations:
   ```powershell
   npm --prefix server run migrate:up
   ```
   This creates `public.schema_migrations` if missing, executes `001_baseline_schema.sql` inside a transaction, and records its filename + SHA-256 checksum.

---

## Workflow 2: Baseline an Existing Database (`hireflow_dev`)

For an already-populated database where `users`, `students`, `companies`, `jobs`, and `applications` already exist:

1. **Do NOT run `001_baseline_schema.sql`** against `hireflow_dev`.
2. Record the baseline safely without modifying existing tables or rows:
   ```powershell
   npm --prefix server run migrate:baseline
   ```
   This verifies that all five baseline tables already exist, creates `public.schema_migrations` (`IF NOT EXISTS`), and inserts `001_baseline_schema.sql` with its SHA-256 checksum (`ON CONFLICT (version) DO NOTHING`).
3. Check status at any time (read-only):
   ```powershell
   npm --prefix server run migrate:status
   ```
4. Future migrations (`002_*.sql`, etc.) can then be applied cleanly with `npm --prefix server run migrate:up`.
