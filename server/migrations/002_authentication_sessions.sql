-- HIRE-FLOW Authentication & Session Management Migration (002_authentication_sessions.sql)
-- Target Engine: PostgreSQL 19.0
-- Execution Role: hireflow_migrator (owner of public tables/sequences/functions)
-- Runtime Role: hireflow_app (least-privilege SECURITY DEFINER execution only on auth)
--
-- IMPORTANT:
-- - Do NOT include BEGIN/COMMIT/ROLLBACK; the migration runner owns the transaction.
-- - Do NOT run as hireflow_app; run via `npm --prefix server run migrate:up` as hireflow_migrator.
-- - Uses built-in pg_catalog.gen_random_uuid() and pg_catalog.sha256(bytea); no extensions required.

-- ============================================================================
-- 1. PRE-MIGRATION ASSERTIONS (Fail fast if live data violates invariants)
-- ============================================================================
DO $$
DECLARE
  v_dup_count bigint;
  v_unnorm_count bigint;
  v_bad_roles bigint;
BEGIN
  SELECT pg_catalog.count(*) - pg_catalog.count(DISTINCT pg_catalog.lower(pg_catalog.btrim(email)))
    INTO v_dup_count
    FROM public.users;
  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Pre-migration assertion failed: % duplicate normalized email(s) found in public.users', v_dup_count;
  END IF;

  SELECT pg_catalog.count(*)
    INTO v_unnorm_count
    FROM public.users
   WHERE email::text <> pg_catalog.lower(pg_catalog.btrim(email::text))
      OR pg_catalog.length(pg_catalog.btrim(email::text)) = 0;
  IF v_unnorm_count > 0 THEN
    RAISE EXCEPTION 'Pre-migration assertion failed: % unnormalized or empty email(s) found in public.users', v_unnorm_count;
  END IF;

  SELECT pg_catalog.count(*)
    INTO v_bad_roles
    FROM public.users
   WHERE role NOT IN ('student', 'company', 'admin');
  IF v_bad_roles > 0 THEN
    RAISE EXCEPTION 'Pre-migration assertion failed: % unexpected role(s) found in public.users', v_bad_roles;
  END IF;

  IF pg_catalog.to_regclass('public.user_sessions') IS NOT NULL THEN
    RAISE EXCEPTION 'Pre-migration assertion failed: public.user_sessions already exists';
  END IF;
END $$;

-- ============================================================================
-- 2. PRIVILEGE HARDENING (Must precede new table/function creation)
-- ============================================================================
-- Revoke unsafe default privileges that previously auto-granted arwd/rU to hireflow_app
ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public
  REVOKE ALL ON TABLES FROM hireflow_app;

ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM hireflow_app;

ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- Revoke ALL existing broad table-level privileges on public.users from PUBLIC and hireflow_app.
-- Direct runtime access to public.users is removed; all auth reads/writes use SECURITY DEFINER functions.
REVOKE ALL ON TABLE public.users FROM PUBLIC, hireflow_app;

-- Explicitly revoke any prior default-privilege grants on migration metadata table
-- (created by the migration runner before this migration's ALTER DEFAULT PRIVILEGES runs).
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, hireflow_app;
  END IF;
END $$;

-- ============================================================================
-- 3. HARDEN public.users (Activation, suspension, password change, normalized email)
-- ============================================================================
ALTER TABLE public.users
  ADD COLUMN is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN suspended_at timestamp with time zone NULL,
  ADD COLUMN password_changed_at timestamp with time zone NULL;

ALTER TABLE public.users
  ADD CONSTRAINT users_email_normalized_check
    CHECK (email::text = pg_catalog.lower(pg_catalog.btrim(email::text))),
  ADD CONSTRAINT users_email_nonempty_check
    CHECK (pg_catalog.length(pg_catalog.btrim(email::text)) > 0),
  ADD CONSTRAINT users_suspension_consistency_check
    CHECK (
      (is_active = true AND suspended_at IS NULL)
      OR (is_active = false AND suspended_at IS NOT NULL)
    );

-- Case-insensitive, whitespace-trimmed uniqueness index
CREATE UNIQUE INDEX uq_users_email_normalized
  ON public.users USING btree (pg_catalog.lower(pg_catalog.btrim(email::text)));

-- ============================================================================
-- 4. CREATE public.user_sessions AND INDEXES
-- ============================================================================
CREATE TABLE public.user_sessions (
  session_id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  user_id bigint NOT NULL,
  token_hash text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at timestamp with time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
  idle_expires_at timestamp with time zone NOT NULL,
  absolute_expires_at timestamp with time zone NOT NULL,
  revoked_at timestamp with time zone NULL,
  revoked_reason text NULL,
  ip_address inet NULL,
  user_agent text NULL,
  CONSTRAINT user_sessions_pkey PRIMARY KEY (session_id),
  CONSTRAINT user_sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT user_sessions_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES public.users (user_id) ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT user_sessions_token_hash_format_check
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT user_sessions_expiry_order_check
    CHECK (idle_expires_at > created_at AND absolute_expires_at >= idle_expires_at),
  CONSTRAINT user_sessions_last_seen_check
    CHECK (last_seen_at >= created_at)
);

CREATE INDEX idx_user_sessions_user_id
  ON public.user_sessions USING btree (user_id);

CREATE INDEX idx_user_sessions_active_user
  ON public.user_sessions USING btree (user_id, absolute_expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX idx_user_sessions_absolute_expires_at
  ON public.user_sessions USING btree (absolute_expires_at);

-- Defense-in-depth: ensure runtime has zero direct table privileges on user_sessions
REVOKE ALL ON TABLE public.user_sessions FROM PUBLIC, hireflow_app;

-- ============================================================================
-- 5. ROW-LEVEL SECURITY (RLS) — Fail-closed direct access denial
-- ============================================================================
-- Do NOT rely on user-settable GUCs (such as app.current_user_id) for identity.
-- Direct table access for hireflow_app on users and user_sessions is denied;
-- all auth and session operations are mediated by SECURITY DEFINER functions.
-- Do NOT FORCE RLS so hireflow_migrator-owned SECURITY DEFINER functions can
-- authenticate across users.
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY users_deny_direct
  ON public.users
  AS RESTRICTIVE
  FOR ALL
  TO hireflow_app
  USING (false)
  WITH CHECK (false);

CREATE POLICY user_sessions_deny_direct
  ON public.user_sessions
  AS RESTRICTIVE
  FOR ALL
  TO hireflow_app
  USING (false)
  WITH CHECK (false);

-- ============================================================================
-- 6. SECURITY DEFINER AUTHENTICATION & SESSION FUNCTIONS
--    - SET search_path = pg_catalog (strictly pinned, no public in search_path)
--    - All objects and built-ins fully schema-qualified
--    - Owned by hireflow_migrator; EXECUTE revoked from PUBLIC
-- ============================================================================

-- 6.1 Lookup user credentials for Argon2id password verification at login
CREATE OR REPLACE FUNCTION public.auth_lookup_user_for_login(
  p_email text
)
RETURNS TABLE (
  user_id bigint,
  email character varying(255),
  password_hash text,
  role character varying(20),
  is_active boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_norm_email text;
BEGIN
  v_norm_email := pg_catalog.lower(pg_catalog.btrim(p_email));
  IF v_norm_email IS NULL OR pg_catalog.length(v_norm_email) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT u.user_id, u.email, u.password_hash, u.role, u.is_active
    FROM public.users AS u
   WHERE pg_catalog.lower(pg_catalog.btrim(u.email::text)) = v_norm_email
   LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_user_for_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_lookup_user_for_login(text) TO hireflow_app;

-- 6.2 Atomic registration of user + role-specific profile (blocks admin self-registration)
CREATE OR REPLACE FUNCTION public.auth_register_user(
  p_email text,
  p_password_hash text,
  p_role character varying(20),
  p_full_name character varying(100) DEFAULT NULL,
  p_branch character varying(50) DEFAULT NULL,
  p_cgpa numeric(3,2) DEFAULT NULL,
  p_company_name character varying(150) DEFAULT NULL,
  p_website text DEFAULT NULL
)
RETURNS TABLE (
  user_id bigint,
  email character varying(255),
  role character varying(20),
  is_active boolean,
  created_at timestamp without time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_norm_email text;
  v_user_id bigint;
  v_email character varying(255);
  v_role character varying(20);
  v_is_active boolean;
  v_created_at timestamp without time zone;
BEGIN
  v_norm_email := pg_catalog.lower(pg_catalog.btrim(p_email));
  IF v_norm_email IS NULL OR pg_catalog.length(v_norm_email) = 0 THEN
    RAISE EXCEPTION 'Email must not be empty' USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL
     OR pg_catalog.length(pg_catalog.btrim(p_password_hash)) = 0
     OR p_password_hash <> pg_catalog.btrim(p_password_hash)
     OR p_password_hash !~ '^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+$' THEN
    RAISE EXCEPTION 'Password hash must be a valid Argon2id PHC string' USING ERRCODE = '22023';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('student', 'company') THEN
    RAISE EXCEPTION 'Invalid self-registration role' USING ERRCODE = '22023';
  END IF;

  IF p_role = 'student' AND (p_full_name IS NULL OR pg_catalog.length(pg_catalog.btrim(p_full_name)) = 0) THEN
    RAISE EXCEPTION 'Student full_name is required for student registration' USING ERRCODE = '22023';
  END IF;

  IF p_role = 'company' AND (p_company_name IS NULL OR pg_catalog.length(pg_catalog.btrim(p_company_name)) = 0) THEN
    RAISE EXCEPTION 'Company name is required for company registration' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.users (email, password_hash, role)
  VALUES (v_norm_email, p_password_hash, p_role)
  RETURNING
    public.users.user_id,
    public.users.email,
    public.users.role,
    public.users.is_active,
    public.users.created_at
  INTO v_user_id, v_email, v_role, v_is_active, v_created_at;

  IF p_role = 'student' THEN
    INSERT INTO public.students (user_id, full_name, branch, cgpa)
    VALUES (v_user_id, pg_catalog.btrim(p_full_name), pg_catalog.btrim(p_branch), p_cgpa);
  ELSE
    INSERT INTO public.companies (user_id, company_name, website)
    VALUES (v_user_id, pg_catalog.btrim(p_company_name), pg_catalog.btrim(p_website));
  END IF;

  RETURN QUERY SELECT v_user_id, v_email, v_role, v_is_active, v_created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_register_user(text, text, character varying, character varying, character varying, numeric, character varying, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_register_user(text, text, character varying, character varying, character varying, numeric, character varying, text) TO hireflow_app;

-- 6.3 Create a database-backed session bound to verified user credentials and strict TTL caps
CREATE OR REPLACE FUNCTION public.auth_create_session(
  p_user_id bigint,
  p_password_hash text,
  p_raw_token text,
  p_idle_ttl interval DEFAULT interval '30 minutes',
  p_absolute_ttl interval DEFAULT interval '7 days',
  p_ip_address inet DEFAULT NULL,
  p_user_agent text DEFAULT NULL
)
RETURNS TABLE (
  session_id uuid,
  idle_expires_at timestamp with time zone,
  absolute_expires_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now timestamp with time zone := CURRENT_TIMESTAMP;
  v_max_idle_ttl CONSTANT interval := interval '2 hours';
  v_max_absolute_ttl CONSTANT interval := interval '30 days';
  v_idle_exp timestamp with time zone;
  v_abs_exp timestamp with time zone;
  v_token_hash text;
  v_verified boolean := false;
BEGIN
  IF p_raw_token IS NULL
     OR pg_catalog.length(p_raw_token) < 32
     OR p_raw_token !~ '^[A-Za-z0-9._~+/=-]{32,512}$' THEN
    RAISE EXCEPTION 'Session token must be a well-formed token of at least 32 characters' USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR pg_catalog.length(pg_catalog.btrim(p_password_hash)) = 0 THEN
    RAISE EXCEPTION 'Credential verification required to create session' USING ERRCODE = '42501';
  END IF;

  IF p_idle_ttl <= interval '0 seconds'
     OR p_idle_ttl > v_max_idle_ttl
     OR p_absolute_ttl < p_idle_ttl
     OR p_absolute_ttl > v_max_absolute_ttl THEN
    RAISE EXCEPTION 'Session TTL exceeds server-side policy bounds' USING ERRCODE = '22023';
  END IF;

  SELECT true
    INTO v_verified
    FROM public.users AS u
   WHERE u.user_id = p_user_id
     AND u.password_hash = p_password_hash
     AND u.is_active = true
     AND u.suspended_at IS NULL;

  IF v_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Cannot create session: invalid credentials or inactive user' USING ERRCODE = '42501';
  END IF;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_raw_token, 'UTF8')),
    'hex'
  );
  v_idle_exp := v_now + p_idle_ttl;
  v_abs_exp := v_now + p_absolute_ttl;

  RETURN QUERY
  INSERT INTO public.user_sessions (
    user_id,
    token_hash,
    created_at,
    last_seen_at,
    idle_expires_at,
    absolute_expires_at,
    ip_address,
    user_agent
  )
  VALUES (
    p_user_id,
    v_token_hash,
    v_now,
    v_now,
    v_idle_exp,
    v_abs_exp,
    p_ip_address,
    p_user_agent
  )
  RETURNING
    public.user_sessions.session_id,
    public.user_sessions.idle_expires_at,
    public.user_sessions.absolute_expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_create_session(bigint, text, text, interval, interval, inet, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_create_session(bigint, text, text, interval, interval, inet, text) TO hireflow_app;

-- 6.4 Validate active session and slide idle expiration (capped at absolute_expires_at and max idle TTL)
CREATE OR REPLACE FUNCTION public.auth_validate_and_touch_session(
  p_raw_token text,
  p_idle_ttl interval DEFAULT interval '30 minutes'
)
RETURNS TABLE (
  session_id uuid,
  user_id bigint,
  email character varying(255),
  role character varying(20),
  idle_expires_at timestamp with time zone,
  absolute_expires_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now timestamp with time zone := CURRENT_TIMESTAMP;
  v_max_idle_ttl CONSTANT interval := interval '2 hours';
  v_token_hash text;
BEGIN
  IF p_raw_token IS NULL
     OR p_raw_token !~ '^[A-Za-z0-9._~+/=-]{32,512}$' THEN
    RETURN;
  END IF;

  IF p_idle_ttl <= interval '0 seconds' OR p_idle_ttl > v_max_idle_ttl THEN
    RAISE EXCEPTION 'Idle TTL outside server-side policy bounds' USING ERRCODE = '22023';
  END IF;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_raw_token, 'UTF8')),
    'hex'
  );

  RETURN QUERY
  UPDATE public.user_sessions AS s
     SET last_seen_at = v_now,
         idle_expires_at = LEAST(v_now + p_idle_ttl, s.absolute_expires_at)
    FROM public.users AS u
   WHERE s.user_id = u.user_id
     AND s.token_hash = v_token_hash
     AND s.revoked_at IS NULL
     AND s.idle_expires_at > v_now
     AND s.absolute_expires_at > v_now
     AND u.is_active = true
     AND u.suspended_at IS NULL
  RETURNING
    s.session_id,
    u.user_id,
    u.email,
    u.role,
    s.idle_expires_at,
    s.absolute_expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_validate_and_touch_session(text, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_validate_and_touch_session(text, interval) TO hireflow_app;

-- 6.5 Revoke a single session by its raw token
CREATE OR REPLACE FUNCTION public.auth_revoke_session(
  p_raw_token text,
  p_reason text DEFAULT 'logout'
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_token_hash text;
  v_updated integer;
BEGIN
  IF p_raw_token IS NULL
     OR p_raw_token !~ '^[A-Za-z0-9._~+/=-]{32,512}$' THEN
    RETURN false;
  END IF;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_raw_token, 'UTF8')),
    'hex'
  );

  UPDATE public.user_sessions AS s
     SET revoked_at = CURRENT_TIMESTAMP,
         revoked_reason = COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'logout')
   WHERE s.token_hash = v_token_hash
     AND s.revoked_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_revoke_session(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_revoke_session(text, text) TO hireflow_app;

-- 6.6 Revoke all active sessions belonging to the authenticated session's owner
--     (Derives user_id strictly from a valid session token; never trusts caller-supplied user_id)
CREATE OR REPLACE FUNCTION public.auth_revoke_all_user_sessions(
  p_raw_token text,
  p_reason text DEFAULT 'revoke_all'
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now timestamp with time zone := CURRENT_TIMESTAMP;
  v_token_hash text;
  v_user_id bigint;
  v_updated bigint;
BEGIN
  IF p_raw_token IS NULL
     OR p_raw_token !~ '^[A-Za-z0-9._~+/=-]{32,512}$' THEN
    RETURN 0;
  END IF;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_raw_token, 'UTF8')),
    'hex'
  );

  SELECT s.user_id
    INTO v_user_id
    FROM public.user_sessions AS s
    JOIN public.users AS u ON u.user_id = s.user_id
   WHERE s.token_hash = v_token_hash
     AND s.revoked_at IS NULL
     AND s.idle_expires_at > v_now
     AND s.absolute_expires_at > v_now
     AND u.is_active = true
     AND u.suspended_at IS NULL;

  IF v_user_id IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE public.user_sessions AS s
     SET revoked_at = v_now,
         revoked_reason = COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'revoke_all')
   WHERE s.user_id = v_user_id
     AND s.revoked_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_revoke_all_user_sessions(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_revoke_all_user_sessions(text, text) TO hireflow_app;

-- 6.7 Atomically change password for the authenticated session's owner and revoke all sessions
--     (Derives user_id strictly from a valid session token; never trusts caller-supplied user_id)
CREATE OR REPLACE FUNCTION public.auth_change_password(
  p_raw_token text,
  p_new_password_hash text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now timestamp with time zone := CURRENT_TIMESTAMP;
  v_token_hash text;
  v_user_id bigint;
BEGIN
  IF p_raw_token IS NULL
     OR p_raw_token !~ '^[A-Za-z0-9._~+/=-]{32,512}$' THEN
    RETURN false;
  END IF;

  IF p_new_password_hash IS NULL
     OR pg_catalog.length(pg_catalog.btrim(p_new_password_hash)) = 0
     OR p_new_password_hash <> pg_catalog.btrim(p_new_password_hash)
     OR p_new_password_hash !~ '^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/=_-]+\$[A-Za-z0-9+/=_-]+$' THEN
    RAISE EXCEPTION 'New password hash must be a valid Argon2id PHC string' USING ERRCODE = '22023';
  END IF;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_raw_token, 'UTF8')),
    'hex'
  );

  SELECT s.user_id
    INTO v_user_id
    FROM public.user_sessions AS s
    JOIN public.users AS u ON u.user_id = s.user_id
   WHERE s.token_hash = v_token_hash
     AND s.revoked_at IS NULL
     AND s.idle_expires_at > v_now
     AND s.absolute_expires_at > v_now
     AND u.is_active = true
     AND u.suspended_at IS NULL;

  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.users AS u
     SET password_hash = p_new_password_hash,
         password_changed_at = v_now
   WHERE u.user_id = v_user_id
     AND u.is_active = true
     AND u.suspended_at IS NULL;

  UPDATE public.user_sessions AS s
     SET revoked_at = v_now,
         revoked_reason = 'password_changed'
   WHERE s.user_id = v_user_id
     AND s.revoked_at IS NULL;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_change_password(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_change_password(text, text) TO hireflow_app;
