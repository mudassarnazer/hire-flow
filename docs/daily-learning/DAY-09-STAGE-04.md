# DAY 09, STAGE 4 — Finalize Authentication Migration 002 (Security Remediated)

**Project:** HIREFLOW  
**Target Migration:** [002_authentication_sessions.sql](file:///C:/Users/mudas/Documents/HIRE-FLOW/server/migrations/002_authentication_sessions.sql)  
**Migration Runner:** [migrations.js](file:///C:/Users/mudas/Documents/HIRE-FLOW/server/src/utils/migrations.js)  
**Stage 3 Baseline:** [DAY-09-STAGE-03.md](file:///C:/Users/mudas/Documents/HIRE-FLOW/docs/daily-learning/DAY-09-STAGE-03.md)  
**Execution Status:** **NOT EXECUTED** (remediated and verified via offline/mocked tests; awaiting explicit approval)

---

## 1. Security Remediation Summary

Following the initial Stage 4 draft, a security remediation pass was completed across `002_authentication_sessions.sql` and `server/src/utils/migrations.js`:

1. **`SECURITY DEFINER` Hardening (Priority 1):**
   - All 7 `auth_*` functions now pin `SET search_path = pg_catalog` (removing `public` from `search_path`).
   - All tables, columns, and built-in functions (`pg_catalog.lower`, `pg_catalog.btrim`, `pg_catalog.length`, `pg_catalog.encode`, `pg_catalog.sha256`, `pg_catalog.convert_to`, `pg_catalog.gen_random_uuid`) are fully schema-qualified.
   - Zero dynamic SQL (`EXECUTE`) is used.
   - `EXECUTE` is revoked from `PUBLIC` and granted exclusively to `hireflow_app`.
2. **Identity & Authorization Binding (Priority 2):**
   - `auth_create_session` requires `(p_user_id, p_password_hash, p_raw_token, ...)` and verifies `u.password_hash = p_password_hash AND u.is_active = true AND u.suspended_at IS NULL`, preventing arbitrary `user_id` session minting.
   - `auth_revoke_all_user_sessions(p_raw_token, p_reason)` and `auth_change_password(p_raw_token, p_new_password_hash)` derive `user_id` strictly from a validated active session token—never trusting caller-supplied `user_id`.
   - `auth_register_user` restricts self-registration to `('student', 'company')`, blocking `'admin'` escalation.
3. **RLS & Direct Table Access Removal (Priority 3):**
   - Removed the user-settable `app.current_user_id` GUC mechanism and removed direct `SELECT` on `public.users` from `hireflow_app`.
   - Both `public.users` and `public.user_sessions` have `REVOKE ALL ... FROM PUBLIC, hireflow_app`, `ENABLE ROW LEVEL SECURITY`, and `AS RESTRICTIVE` deny-all policies (`USING (false) WITH CHECK (false)`).
4. **Atomic Registration (Priority 4):**
   - `auth_register_user` atomically inserts into `public.users` and the corresponding `public.students` or `public.companies` profile table within a single function call; any constraint or validation failure rolls back both.
5. **Runner-Owned Transactions (Priority 5):**
   - Removed `managesOwnTx` from [migrations.js](file:///C:/Users/mudas/Documents/HIRE-FLOW/server/src/utils/migrations.js). The runner now exclusively owns `BEGIN`, `COMMIT`, and `ROLLBACK`, committing DDL and `public.schema_migrations` atomically.
   - Added `assertNoTransactionControlStatements()` to reject top-level `BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT` in pending migrations (while preserving already-applied `001_baseline_schema.sql`).
   - Removed `BEGIN;` and `COMMIT;` from `002_authentication_sessions.sql`.
6. **Session & Password Safety (Priority 6):**
   - Session tokens require `>= 32` characters (generated in Node.js via `crypto.randomBytes(32).toString('hex')` — 256-bit entropy) and are never persisted raw; only `pg_catalog.sha256` hex digests are stored.
   - Strict server-side TTL caps enforced inside DB functions: `idle_ttl <= 2 hours`, `absolute_ttl <= 30 days`.
   - Application-layer passwords use Argon2id; `auth_change_password` atomically updates `password_hash`, `password_changed_at`, and revokes all active sessions.

---

## 2. Privilege Matrix (Before vs. After Migration 002)

| Object / Capability | `hireflow_app` (Before) | `hireflow_app` (After 002) | `hireflow_migrator` | `PUBLIC` (After 002) |
|---|---|---|---|---|
| `public.users` (all columns) | `SELECT, INSERT, UPDATE, DELETE` | **NONE** (RLS `USING (false)`) | Owner (`ALL`) | **NONE** |
| `public.user_sessions` (all columns) | N/A (would have been `arwd`) | **NONE** (RLS `USING (false)`) | Owner (`ALL`) | **NONE** |
| `public.auth_*` functions (`SECURITY DEFINER`) | N/A | `EXECUTE` | Owner (`EXECUTE`) | **NONE** |
| `public.schema_migrations` | **NONE** | **NONE** | Owner (`ALL`) | **NONE** |
| Future tables/sequences created by `hireflow_migrator` | Auto `arwd` / `rU` | **NONE** (explicit grant required) | Owner | **NONE** |
| Future functions created by `hireflow_migrator` | Auto `EXECUTE` via `PUBLIC` | **NONE** (explicit grant required) | Owner | **NONE** |

---

## 3. Execution Order

`applyPendingMigrations()` acquires `pg_advisory_lock(849201734)`, validates `001_baseline_schema.sql` checksum, verifies `002_authentication_sessions.sql` has no top-level transaction-control statements, opens `BEGIN`, executes `002_authentication_sessions.sql` in order:

1. Pre-migration `DO $$` data/schema assertions.
2. `ALTER DEFAULT PRIVILEGES ... REVOKE ALL` on tables, sequences, and functions.
3. `REVOKE ALL ON TABLE public.users FROM PUBLIC, hireflow_app`.
4. `ALTER TABLE public.users` (activation/suspension/password-change columns, normalization `CHECK` constraints, `uq_users_email_normalized`).
5. `CREATE TABLE public.user_sessions` + indexes + `REVOKE ALL ON TABLE public.user_sessions FROM PUBLIC, hireflow_app`.
6. Enable RLS + `AS RESTRICTIVE` deny-all policies on `users` and `user_sessions`.
7. Create all 7 `SECURITY DEFINER` (`SET search_path = pg_catalog`) functions + `REVOKE ALL ... FROM PUBLIC` + `GRANT EXECUTE ... TO hireflow_app`.
8. Runner inserts `002_authentication_sessions.sql` + SHA-256 checksum into `public.schema_migrations` and executes `COMMIT` (or `ROLLBACK` on any failure).

---

## 4. Automated Test Coverage & Results

Test files:
- [migrations.test.js](file:///C:/Users/mudas/Documents/HIRE-FLOW/server/tests/migrations.test.js) — atomic commit, DDL rollback, tracking-insert failure rollback, transaction-control rejection, already-applied baseline preservation, and concurrent advisory-lock serialization.
- [auth_migration_security.test.js](file:///C:/Users/mudas/Documents/HIRE-FLOW/server/tests/auth_migration_security.test.js) — static SQL hardening checks (`SET search_path = pg_catalog`, no dynamic SQL, default privilege revocation, no GUC-based RLS, `RESTRICTIVE` deny-all policies, TTL caps) and behavioral security contract tests (role escalation blocked, atomic profile creation, cross-user session creation/revocation/password-change blocked, raw token never stored).

---

## 5. Residual Risks

1. **Application Layer Integration:** Backend auth routes/services must be implemented to call `auth_*` functions and use Argon2id + `crypto.randomBytes(32).toString('hex')` before enabling login/registration endpoints.
2. **Admin Session Revocation:** `auth_revoke_all_user_sessions` intentionally restricts revocation to the authenticated session's own user. When administrative user-suspension endpoints are built, a dedicated `auth_admin_suspend_user` / `auth_admin_revoke_sessions` function verifying an active `'admin'` session will be needed.
3. **Session Pruning:** Expired/revoked rows in `public.user_sessions` will require a periodic cleanup job run by `hireflow_migrator` or a dedicated `SECURITY DEFINER` cleanup function.

---

## 6. Recommendation

**READY** — `002_authentication_sessions.sql` and `migrations.js` are hardened, tested, and verified against `hireflow_dev` read-only status (`001` checksum intact, `002` pending).

**Awaiting explicit user approval before executing `npm --prefix server run migrate:up`.**
