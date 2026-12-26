<#
.SYNOPSIS
  Idempotent, fail-closed setup and security verification for the isolated
  PostgreSQL 19 `hireflow_scratch` database (HIRE-FLOW Day 09 Stage 05).

.DESCRIPTION
  - Connects ONLY to `hireflow_scratch` using an authenticated PostgreSQL
    administrator role (prompted securely if PGPASSWORD is not set).
  - Never reads `server/.env`, never prints passwords or connection strings,
    never recreates existing roles or resets passwords, and refuses any
    database other than `hireflow_scratch`.
  - In `Verify` mode (default), performs read-only security checks.
  - In `SetupAndVerify` mode, applies only missing required database/schema/
    default privileges inside a transaction, then runs all verification checks.
#>
[CmdletBinding()]
param(
  [ValidateSet('Verify', 'SetupAndVerify')]
  [string]$Mode = 'Verify',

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

# 2. Locate psql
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

function Invoke-PsqlQuery {
  param(
    [Parameter(Mandatory = $true)][string]$Sql
  )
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
    '-c', $Sql
  )
  $output = & $PsqlPath @args 2>&1
  if ($LASTEXITCODE -ne 0) {
    $msg = ($output | Out-String).Trim()
    throw "psql query failed (exit $LASTEXITCODE): $msg"
  }
  return ($output | Out-String).Trim()
}

$results = New-Object System.Collections.Generic.List[object]
function Add-CheckResult {
  param([string]$Name, [bool]$Passed, [string]$Detail)
  $results.Add([pscustomobject]@{
    Check  = $Name
    Status = if ($Passed) { 'PASS' } else { 'FAIL' }
    Detail = $Detail
  })
}

# 3. Secure credential handling (never read .env, never echo secret)
$previousPgPassword = $env:PGPASSWORD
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

  # 4. Verify live connected database before any read/write operation
  $ident = Invoke-PsqlQuery -Sql "SELECT current_database(), current_user, pg_catalog.version();"
  $identParts = $ident -split '\|', 3
  if ($identParts.Count -lt 2 -or $identParts[0] -ne 'hireflow_scratch') {
    throw "ABORTED: Connected database '$($identParts[0])' is not 'hireflow_scratch'."
  }
  Add-CheckResult -Name 'Connected database guard' -Passed $true -Detail "db=$($identParts[0]), admin_role=$($identParts[1])"

  # 5. Pre-check: verify both required roles already exist (never recreate roles or reset passwords)
  $rolesRaw = Invoke-PsqlQuery -Sql @"
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
  FROM pg_catalog.pg_roles
 WHERE rolname IN ('hireflow_migrator', 'hireflow_app')
 ORDER BY rolname;
"@
  $roleLines = @($rolesRaw -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($roleLines.Count -ne 2) {
    throw "ABORTED: Expected both 'hireflow_migrator' and 'hireflow_app' to exist; found $($roleLines.Count) role(s). Create missing roles manually without elevated privileges."
  }

  # 6. Pre-check: verify database ownership is hireflow_migrator
  $dbOwner = Invoke-PsqlQuery -Sql "SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = 'hireflow_scratch';"
  if ($dbOwner -ne 'hireflow_migrator') {
    throw "ABORTED: Database 'hireflow_scratch' owner is '$dbOwner', expected 'hireflow_migrator'."
  }

  # 7. Idempotent Setup (only if -Mode SetupAndVerify)
  if ($Mode -eq 'SetupAndVerify') {
    $setupSql = @"
BEGIN;

REVOKE ALL ON DATABASE hireflow_scratch FROM PUBLIC;
GRANT CONNECT ON DATABASE hireflow_scratch TO hireflow_migrator, hireflow_app;

ALTER SCHEMA public OWNER TO hireflow_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO hireflow_migrator;
GRANT USAGE ON SCHEMA public TO hireflow_app;

DO \$\$
BEGIN
  -- Apply baseline 001 runtime default privileges only before Migration 002 hardens them
  IF pg_catalog.to_regclass('public.user_sessions') IS NULL THEN
    ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hireflow_app;
    ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public
      GRANT USAGE ON SEQUENCES TO hireflow_app;
  END IF;
END \$\$;

COMMIT;
"@
    $null = Invoke-PsqlQuery -Sql $setupSql
  }

  # 8. Security Verification Checks
  # 8a. Role attributes
  foreach ($line in $roleLines) {
    $cols = $line -split '\|'
    $rName = $cols[0]
    $ok = ($cols[1] -eq 't' -and $cols[2] -eq 'f' -and $cols[3] -eq 'f' -and $cols[4] -eq 'f' -and $cols[5] -eq 'f')
    Add-CheckResult -Name "Role attributes ($rName)" -Passed $ok -Detail "login=$($cols[1]), super=$($cols[2]), createdb=$($cols[3]), createrole=$($cols[4]), bypassrls=$($cols[5])"
  }

  # 8b. Role memberships (must be 0)
  $memberCount = Invoke-PsqlQuery -Sql @"
SELECT pg_catalog.count(*)
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles r ON r.oid = m.member OR r.oid = m.roleid
 WHERE r.rolname IN ('hireflow_migrator', 'hireflow_app');
"@
  Add-CheckResult -Name 'Role memberships' -Passed ($memberCount -eq '0') -Detail "membership_count=$memberCount"

  # 8c. Database ownership & privileges
  Add-CheckResult -Name 'Database ownership' -Passed ($dbOwner -eq 'hireflow_migrator') -Detail "owner=$dbOwner"

  $dbPrivs = Invoke-PsqlQuery -Sql @"
SELECT
  pg_catalog.has_database_privilege('public', 'hireflow_scratch', 'CONNECT'),
  pg_catalog.has_database_privilege('public', 'hireflow_scratch', 'CREATE'),
  pg_catalog.has_database_privilege('hireflow_migrator', 'hireflow_scratch', 'CONNECT'),
  pg_catalog.has_database_privilege('hireflow_app', 'hireflow_scratch', 'CONNECT'),
  pg_catalog.has_database_privilege('hireflow_app', 'hireflow_scratch', 'CREATE');
"@
  $dp = $dbPrivs -split '\|'
  $dbPrivOk = ($dp[0] -eq 'f' -and $dp[1] -eq 'f' -and $dp[2] -eq 't' -and $dp[3] -eq 't' -and $dp[4] -eq 'f')
  Add-CheckResult -Name 'Database privileges' -Passed $dbPrivOk -Detail "public_conn=$($dp[0]), public_create=$($dp[1]), migrator_conn=$($dp[2]), app_conn=$($dp[3]), app_create=$($dp[4])"

  # 8d. Schema public ownership & privileges
  $schemaPrivs = Invoke-PsqlQuery -Sql @"
SELECT
  pg_catalog.pg_get_userbyid(n.nspowner),
  pg_catalog.has_schema_privilege('public', 'public', 'USAGE'),
  pg_catalog.has_schema_privilege('public', 'public', 'CREATE'),
  pg_catalog.has_schema_privilege('hireflow_migrator', 'public', 'USAGE'),
  pg_catalog.has_schema_privilege('hireflow_migrator', 'public', 'CREATE'),
  pg_catalog.has_schema_privilege('hireflow_app', 'public', 'USAGE'),
  pg_catalog.has_schema_privilege('hireflow_app', 'public', 'CREATE')
  FROM pg_catalog.pg_namespace n
 WHERE n.nspname = 'public';
"@
  $sp = $schemaPrivs -split '\|'
  $schemaOk = ($sp[0] -eq 'hireflow_migrator' -and $sp[1] -eq 'f' -and $sp[2] -eq 'f' -and $sp[3] -eq 't' -and $sp[4] -eq 't' -and $sp[5] -eq 't' -and $sp[6] -eq 'f')
  Add-CheckResult -Name 'Schema public ownership & ACL' -Passed $schemaOk -Detail "owner=$($sp[0]), public_usage=$($sp[1]), public_create=$($sp[2]), migrator_uc=$($sp[3])/$($sp[4]), app_uc=$($sp[5])/$($sp[6])"

  # 8e. Default privileges check (pre-002 vs post-002 aware)
  $mig002Applied = (Invoke-PsqlQuery -Sql "SELECT pg_catalog.to_regclass('public.user_sessions') IS NOT NULL;") -eq 't'
  $defAcl = Invoke-PsqlQuery -Sql @"
SELECT
  COALESCE(BOOL_OR(d.defaclobjtype = 'r' AND d.defaclacl::text LIKE '%hireflow_app=arwd%'), false),
  COALESCE(BOOL_OR(d.defaclobjtype = 'S' AND d.defaclacl::text LIKE '%hireflow_app=U%'), false)
  FROM pg_catalog.pg_default_acl d
  JOIN pg_catalog.pg_roles r ON r.oid = d.defaclrole
  JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
 WHERE r.rolname = 'hireflow_migrator'
   AND n.nspname = 'public';
"@
  $da = $defAcl -split '\|'
  if (-not $mig002Applied) {
    $defOk = ($da[0] -eq 't' -and $da[1] -eq 't')
    Add-CheckResult -Name 'Default privileges (pre-002 baseline)' -Passed $defOk -Detail "tables_arwd=$($da[0]), seq_usage=$($da[1])"
  } else {
    $defOk = ($da[0] -eq 'f' -and $da[1] -eq 'f')
    Add-CheckResult -Name 'Default privileges (post-002 hardened)' -Passed $defOk -Detail "tables_arwd=$($da[0]), seq_usage=$($da[1])"
  }
} finally {
  if ($promptedPassword) {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  } else {
    $env:PGPASSWORD = $previousPgPassword
  }
}

Write-Host "`n=== HIRE-FLOW Scratch DB Security Verification ($Mode) ==="
$results | Format-Table -AutoSize

$failed = @($results | Where-Object { $_.Status -eq 'FAIL' })
if ($failed.Count -gt 0) {
  Write-Error "VERIFICATION FAILED: $($failed.Count) check(s) failed."
  exit 1
}

Write-Host 'OVERALL VERDICT: PASS' -ForegroundColor Green
exit 0
