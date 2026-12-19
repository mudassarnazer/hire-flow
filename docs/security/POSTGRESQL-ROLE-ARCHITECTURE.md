# PostgreSQL Least-Privilege Role Architecture

## 1. Purpose

HIREFLOW separates database permissions between application runtime operations and schema migration operations. This reduces the impact of a compromised application process and prevents normal API operations from modifying database structure.

## 2. Database Roles

### hireflow_app

Purpose: Application runtime.

Permissions:
- CONNECT to the hireflow_dev database.
- USAGE on the public schema.
- SELECT, INSERT, UPDATE and DELETE on users, students, companies, jobs and applications.
- USAGE and SELECT on the five application identity sequences.

Restrictions:
- No access to schema_migrations.
- No schema CREATE permission.
- No table ownership.
- No PostgreSQL superuser or administrative privileges.

### hireflow_migrator

Purpose: Controlled database migration operations.

Permissions:
- CONNECT and TEMP on the database.
- USAGE and CREATE on the public schema.
- Ownership of application tables and schema_migrations.
- Ownership of the five identity sequences.
- Default privileges configured to grant future application table and sequence access to hireflow_app.

## 3. Ownership

The following tables are owned by hireflow_migrator:

- users
- students
- companies
- jobs
- applications
- schema_migrations

The five application identity sequences are also owned by the migration role.

## 4. Credential Separation

The backend uses separate configuration and connection paths:

- Runtime: loadEnv() and createDbPool().
- Migration: loadMigrationEnv() and createMigrationPool().

Migration credentials must not fall back to runtime credentials.

The runtime application process should receive only runtime credentials. Migration credentials should be restricted to controlled deployment or migration operations.

## 5. Security Verification

The Day 08 cutover verification reported:

- Runtime connected as hireflow_app.
- Migration connection authenticated as hireflow_migrator.
- Runtime access to schema_migrations was denied.
- Runtime DDL execution was denied.
- Migration role could read migration metadata.
- Baseline migration checksum matched.
- Backend test suite: 40 passed, 0 failed.

## 6. Operational Rules

1. Never commit server/.env.
2. Never expose database credentials in logs or source control.
3. Review pending migrations before applying them.
4. Grant new runtime permissions explicitly when new tables or sequences are introduced.
5. Keep migration credentials separate from production runtime credentials.
6. Revalidate role permissions when the database schema changes.
7. For authentication (`002_authentication_sessions.sql`), `hireflow_app` has zero direct table access to `users` and `user_sessions` (enforced via `REVOKE ALL` and `RESTRICTIVE` deny-all RLS) and interacts only via `SECURITY DEFINER` `auth_*` functions with `SET search_path = pg_catalog`. Default privileges for `hireflow_migrator` no longer auto-grant table/sequence/function access to `hireflow_app` or `PUBLIC`.

## 7. Security Boundary

The runtime role is intended for application data access. The migration role is intended for controlled schema and migration operations.

This separation is a database-level security boundary, not a replacement for API authentication, authorization, input validation, or object-level access control.
