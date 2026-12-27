<#
.SYNOPSIS
  Read-only PostgreSQL 19 readiness verification for `hireflow_scratch`
  (HIRE-FLOW Day 09 Stage 05.6).

.DESCRIPTION
  - Connects exclusively to `hireflow_scratch` via `psql.exe` inside a
    read-only transaction (`BEGIN READ ONLY; ... COMMIT;`).
  - Never reads `server/.env`, never prints passwords or connection strings,
    and makes zero modifications to database objects, roles, or privileges.
  - Inspects `pg_catalog` views and `aclexplode()` directly to distinguish
    PUBLIC ACL entries from privileges inherited through ownership or roles.
#>
[CmdletBinding()]
param(
  [string]$DbHost = 'localhost',
  [int]$Port = 5432,
  [string]$Database = 'hireflow_scratch',
  [string]$AdminUser = 'postgres',
  [string]$PsqlPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# 1. Fail-closed database allowlist (only hireflow_scratch is permitted)
$ForbiddenDatabases = @('hireflow', 'hireflow_dev', 'postgres', 'template0', 'template1')
if ([string]::IsNullOrWhiteSpace($Database) -or ($ForbiddenDatabases -contains $Database.ToLowerInvariant()) -or ($Database -ne 'hireflow_scratch')) {
  throw "ABORTED: Refusing target database '$Database'. Only 'hireflow_scratch' is permitted."
}

# 2. Locate psql.exe
if ([string]::IsNullOrWhiteSpace($PsqlPath)) {
  $cmd = Get-Command psql -ErrorAction SilentlyContinue
  if ($cmd) {
    $PsqlPath = $cmd.Source
  } elseif (Test-Path 'C:\Program Files\PostgreSQL\19\bin\psql.exe') {
    $PsqlPath = 'C:\Program Files\PostgreSQL\19\bin\psql.exe'
  } else {
    throw 'psql.exe not found in PATH or C:\Program Files\PostgreSQL\19\bin\psql.exe. Pass -PsqlPath explicitly.'
  }
}

function Invoke-ReadOnlyPsql {
  param(
    [Parameter(Mandatory = $true)][string]$Sql
  )
  $wrappedSql = "BEGIN READ ONLY;`n$Sql`nCOMMIT;"
  $args = @(
    '-h', $DbHost,
    '-p', $Port.ToString(),
    '-d', $Database,
    '-U', $AdminUser,
    '-w',
    '-X',
    '-v', 'ON_ERROR_STOP=1',
    '-t', '-A',
    '-F', '|',
    '-c', $wrappedSql
  )
  $output = & $PsqlPath @args 2>&1
  if ($LASTEXITCODE -ne 0) {
    $msg = ($output | Out-String).Trim()
    throw "psql read-only query failed (exit $LASTEXITCODE): $msg"
  }
  return ($output | Out-String).Trim()
}

$results = New-Object System.Collections.Generic.List[object]

# 3. Secure credential handling (never read .env, never echo secret)
$previousPgPassword = $env:PGPASSWORD
$hadPgPassword = Test-Path Env:PGPASSWORD
$promptedPassword = $false
try {
  if ([string]::IsNullOrWhiteSpace($env:PGPASSWORD)) {
    $securePw = Read-Host -Prompt "Enter PostgreSQL password for admin user '$AdminUser' (target: $Database)" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePw)
    try {
      $plainPw = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
      if ([string]::IsNullOrEmpty($plainPw)) {
        throw 'Empty password supplied; aborting.'
      }
      $env:PGPASSWORD = $plainPw
      $promptedPassword = $true
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
      $plainPw = $null
    }
  }

  # 4. Live connected database guard inside a read-only transaction
  $ident = Invoke-ReadOnlyPsql -Sql "SELECT pg_catalog.current_database(), current_user;"
  $identLines = @($ident -split "`r?`n" | Where-Object { $_ -match '\|' })
  if ($identLines.Count -eq 0) {
    throw 'ABORTED: Failed to verify connected database identity.'
  }
  $identParts = $identLines[0] -split '\|', 2
  if ($identParts[0] -ne 'hireflow_scratch') {
    throw "ABORTED: Connected database '$($identParts[0])' is not 'hireflow_scratch'."
  }

  # 5. Comprehensive read-only catalog + aclexplode() verification
  $verificationSql = @"
WITH
  ctx AS (
    SELECT
      pg_catalog.current_database() AS db,
      current_user AS caller
  ),
  roles AS (
    SELECT
      r.oid,
      r.rolname,
      r.rolcanlogin,
      r.rolsuper,
      r.rolcreatedb,
      r.rolcreaterole,
      r.rolbypassrls
    FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('hireflow_migrator', 'hireflow_app')
  ),
  mig_role AS (SELECT oid FROM roles WHERE rolname = 'hireflow_migrator'),
  app_role AS (SELECT oid FROM roles WHERE rolname = 'hireflow_app'),
  memberships AS (
    SELECT pg_catalog.count(*) AS cnt
    FROM pg_catalog.pg_auth_members m
    JOIN roles r ON r.oid = m.member OR r.oid = m.roleid
  ),
  db_rec AS (
    SELECT d.datdba, d.datacl
    FROM pg_catalog.pg_database d
    WHERE d.datname = 'hireflow_scratch'
  ),
  db_acl AS (
    SELECT
      (SELECT pg_catalog.pg_get_userbyid(datdba) FROM db_rec) AS owner,
      (SELECT datacl IS NULL FROM db_rec) AS acl_is_null,
      COALESCE(BOOL_OR(a.grantee = 0::oid), false) AS pub_any,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM mig_role) AND a.privilege_type = 'CONNECT'), false) AS mig_conn_acl,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'CONNECT'), false) AS app_conn_acl,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'CREATE'), false) AS app_create_acl
    FROM db_rec
    LEFT JOIN LATERAL pg_catalog.aclexplode(db_rec.datacl) a ON true
  ),
  schema_rec AS (
    SELECT n.oid, n.nspowner, n.nspacl
    FROM pg_catalog.pg_namespace n
    WHERE n.nspname = 'public'
  ),
  schema_acl AS (
    SELECT
      (SELECT pg_catalog.pg_get_userbyid(nspowner) FROM schema_rec) AS owner,
      (SELECT nspacl IS NULL FROM schema_rec) AS acl_is_null,
      COALESCE(BOOL_OR(a.grantee = 0::oid), false) AS pub_any,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM mig_role) AND a.privilege_type = 'USAGE'), false) AS mig_usage_acl,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM mig_role) AND a.privilege_type = 'CREATE'), false) AS mig_create_acl,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'USAGE'), false) AS app_usage_acl,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'CREATE'), false) AS app_create_acl
    FROM schema_rec
    LEFT JOIN LATERAL pg_catalog.aclexplode(schema_rec.nspacl) a ON true
  ),
  mig002_state AS (
    SELECT
      (pg_catalog.to_regclass('public.user_sessions') IS NOT NULL) AS sessions_exists,
      (pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL) AS tracking_exists
  ),
  def_tbl_acl AS (
    SELECT
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'SELECT'), false) AS app_sel,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'INSERT'), false) AS app_ins,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'UPDATE'), false) AS app_upd,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'DELETE'), false) AS app_del,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role)), false) AS app_any
    FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE d.defaclrole = (SELECT oid FROM mig_role)
      AND d.defaclnamespace = (SELECT oid FROM schema_rec)
      AND d.defaclobjtype = 'r'
  ),
  def_seq_acl AS (
    SELECT
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role) AND a.privilege_type = 'USAGE'), false) AS app_usage,
      COALESCE(BOOL_OR(a.grantee = (SELECT oid FROM app_role)), false) AS app_any
    FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE d.defaclrole = (SELECT oid FROM mig_role)
      AND d.defaclnamespace = (SELECT oid FROM schema_rec)
      AND d.defaclobjtype = 'S'
  ),
  baseline_tbls AS (
    SELECT
      pg_catalog.count(*) FILTER (
        WHERE c.relname IN ('applications', 'companies', 'jobs', 'students', 'users')
      ) AS baseline_count,
      pg_catalog.count(*) FILTER (
        WHERE c.relname IN ('applications', 'companies', 'jobs', 'students', 'users')
          AND pg_catalog.pg_get_userbyid(c.relowner) <> 'hireflow_migrator'
      ) AS non_migrator_owners
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = (SELECT oid FROM schema_rec)
      AND c.relkind = 'r'
  )
SELECT '1. Current database is hireflow_scratch',
       CASE WHEN db = 'hireflow_scratch' THEN 'PASS' ELSE 'FAIL' END,
       'db=' || db || ', caller=' || caller
FROM ctx

UNION ALL
SELECT '2. Database owner is hireflow_migrator',
       CASE WHEN owner = 'hireflow_migrator' THEN 'PASS' ELSE 'FAIL' END,
       'owner=' || COALESCE(owner, 'missing')
FROM db_acl

UNION ALL
SELECT '3. Required roles exist with LOGIN',
       CASE
         WHEN (SELECT pg_catalog.count(*) FROM roles) = 2
          AND NOT EXISTS (SELECT 1 FROM roles WHERE NOT rolcanlogin)
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'found=' || (SELECT pg_catalog.count(*) FROM roles)
FROM ctx

UNION ALL
SELECT '4. Role least-privilege attributes (' || rolname || ')',
       CASE
         WHEN rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'login=' || rolcanlogin || ', super=' || rolsuper || ', createdb=' || rolcreatedb
         || ', createrole=' || rolcreaterole || ', bypassrls=' || rolbypassrls
FROM roles

UNION ALL
SELECT '5. Zero role memberships',
       CASE WHEN cnt = 0 THEN 'PASS' ELSE 'FAIL' END,
       'membership_count=' || cnt
FROM memberships

UNION ALL
SELECT '6. Database CONNECT privileges (aclexplode)',
       CASE
         WHEN (owner = 'hireflow_migrator' OR mig_conn_acl) AND app_conn_acl AND NOT app_create_acl
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'migrator_owner=' || (owner = 'hireflow_migrator') || ', migrator_conn_acl=' || mig_conn_acl
         || ', app_conn_acl=' || app_conn_acl || ', app_create_acl=' || app_create_acl
FROM db_acl

UNION ALL
SELECT '7. PUBLIC database privileges (aclexplode)',
       CASE WHEN NOT acl_is_null AND NOT pub_any THEN 'PASS' ELSE 'FAIL' END,
       'datacl_is_null=' || acl_is_null || ', public_acl_entries=' || pub_any
FROM db_acl

UNION ALL
SELECT '8. Public schema owner is hireflow_migrator',
       CASE WHEN owner = 'hireflow_migrator' THEN 'PASS' ELSE 'FAIL' END,
       'owner=' || COALESCE(owner, 'missing')
FROM schema_acl

UNION ALL
SELECT '9. PUBLIC schema privileges (aclexplode)',
       CASE WHEN NOT acl_is_null AND NOT pub_any THEN 'PASS' ELSE 'FAIL' END,
       'nspacl_is_null=' || acl_is_null || ', public_acl_entries=' || pub_any
FROM schema_acl

UNION ALL
SELECT '10. Schema privileges for migrator and app (aclexplode)',
       CASE
         WHEN (owner = 'hireflow_migrator' OR (mig_usage_acl AND mig_create_acl))
          AND mig_usage_acl AND mig_create_acl
          AND app_usage_acl AND NOT app_create_acl
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'migrator_uc=' || mig_usage_acl || '/' || mig_create_acl
         || ', app_uc=' || app_usage_acl || '/' || app_create_acl
FROM schema_acl

UNION ALL
SELECT '11. Default table privileges for hireflow_app (' || CASE WHEN m.sessions_exists THEN 'post-002' ELSE 'pre-002' END || ')',
       CASE
         WHEN (NOT m.sessions_exists AND t.app_sel AND t.app_ins AND t.app_upd AND t.app_del)
           OR (m.sessions_exists AND NOT t.app_any)
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'sel=' || t.app_sel || ', ins=' || t.app_ins || ', upd=' || t.app_upd || ', del=' || t.app_del || ', any=' || t.app_any
FROM mig002_state m CROSS JOIN def_tbl_acl t

UNION ALL
SELECT '12. Default sequence privileges for hireflow_app (' || CASE WHEN m.sessions_exists THEN 'post-002' ELSE 'pre-002' END || ')',
       CASE
         WHEN (NOT m.sessions_exists AND s.app_usage)
           OR (m.sessions_exists AND NOT s.app_any)
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'usage=' || s.app_usage || ', any=' || s.app_any
FROM mig002_state m CROSS JOIN def_seq_acl s

UNION ALL
SELECT '13. Baseline schema state (0 or 5 owned by hireflow_migrator)',
       CASE
         WHEN (baseline_count = 0 OR baseline_count = 5) AND non_migrator_owners = 0
           THEN 'PASS'
         ELSE 'FAIL'
       END,
       'baseline_count=' || baseline_count || ', non_migrator_owners=' || non_migrator_owners
FROM baseline_tbls

UNION ALL
SELECT '14. Migration 002 state (read-only)',
       'PASS',
       'user_sessions_exists=' || sessions_exists || ', schema_migrations_exists=' || tracking_exists
FROM mig002_state;
"@

  $rawRows = Invoke-ReadOnlyPsql -Sql $verificationSql
  foreach ($line in ($rawRows -split "`r?`n")) {
    if ($line -notmatch '\|') { continue }
    $parts = $line -split '\|', 3
    if ($parts.Count -eq 3) {
      $results.Add([pscustomobject]@{
        Check  = $parts[0]
        Status = $parts[1]
        Detail = $parts[2]
      })
    }
  }
} finally {
  if ($promptedPassword -or -not $hadPgPassword) {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  } else {
    $env:PGPASSWORD = $previousPgPassword
  }
}

Write-Host "`n=== HIRE-FLOW Scratch DB Read-Only Readiness Verification ==="
$results | Format-Table -AutoSize

$failed = @($results | Where-Object { $_.Status -ne 'PASS' })
if ($results.Count -lt 14 -or $failed.Count -gt 0) {
  Write-Error "VERIFICATION FAILED: $($failed.Count) check(s) failed (total checks=$($results.Count))."
  exit 1
}

Write-Host 'OVERALL VERDICT: PASS' -ForegroundColor Green
exit 0
