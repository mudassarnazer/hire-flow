<#
.SYNOPSIS
  Fail-closed pre-flight verification for Stage 05 integration test connections.

.DESCRIPTION
  Verifies that TEST_MIGRATION_* and TEST_APP_* environment variables both
  target `hireflow_scratch` with distinct PostgreSQL roles (`hireflow_migrator`
  and `hireflow_app`). Never prints passwords or connection strings, never reads
  `server/.env`, and does not execute migrations or integration tests.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$nodeScript = @'
import pg from 'pg';

const FORBIDDEN = new Set(['hireflow', 'hireflow_dev', 'postgres', 'template0', 'template1']);

function parseConfig(prefix) {
  const url = process.env[`${prefix}_DATABASE_URL`];
  if (url) {
    const parsed = new URL(url);
    const db = parsed.pathname.replace(/^\/+/, '').trim();
    return { connectionString: url, expectedDb: db };
  }
  const host = process.env[`${prefix}_PGHOST`];
  const port = Number(process.env[`${prefix}_PGPORT`] || 5432);
  const database = process.env[`${prefix}_PGDATABASE`];
  const user = process.env[`${prefix}_PGUSER`];
  const password = process.env[`${prefix}_PGPASSWORD`];
  if (!host || !database || !user || !password) {
    throw new Error(`Missing ${prefix}_DATABASE_URL or ${prefix}_PG* variables`);
  }
  return { host, port, database, user, password, expectedDb: database };
}

function assertSafeDb(dbName, label) {
  if (!dbName || FORBIDDEN.has(dbName.toLowerCase()) || dbName !== 'hireflow_scratch') {
    throw new Error(`ABORTED: ${label} resolved to '${dbName || 'unset'}'; only 'hireflow_scratch' is permitted.`);
  }
}

const migCfg = parseConfig('TEST_MIGRATION');
const appCfg = parseConfig('TEST_APP');
assertSafeDb(migCfg.expectedDb, 'TEST_MIGRATION');
assertSafeDb(appCfg.expectedDb, 'TEST_APP');

const migPool = new pg.Pool({ ...migCfg, max: 1, connectionTimeoutMillis: 5000 });
const appPool = new pg.Pool({ ...appCfg, max: 1, connectionTimeoutMillis: 5000 });

try {
  const migRes = await migPool.query('SELECT current_database() AS db, current_user AS role');
  const appRes = await appPool.query('SELECT current_database() AS db, current_user AS role');

  const migDb = migRes.rows[0]?.db;
  const migRole = migRes.rows[0]?.role;
  const appDb = appRes.rows[0]?.db;
  const appRole = appRes.rows[0]?.role;

  assertSafeDb(migDb, 'TEST_MIGRATION current_database()');
  assertSafeDb(appDb, 'TEST_APP current_database()');

  if (migRole === appRole) {
    throw new Error(`ABORTED: Migration and runtime roles must be distinct (both are '${migRole}').`);
  }
  if (migRole !== 'hireflow_migrator' || appRole !== 'hireflow_app') {
    throw new Error(`ABORTED: Unexpected roles (migration='${migRole}', app='${appRole}').`);
  }

  console.log(`PASS: TEST_MIGRATION -> db=${migDb}, role=${migRole}`);
  console.log(`PASS: TEST_APP       -> db=${appDb}, role=${appRole}`);
} finally {
  await appPool.end().catch(() => {});
  await migPool.end().catch(() => {});
}
'@

$serverDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $serverDir
try {
  $nodeScript | & node --input-type=module -
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
} finally {
  Pop-Location
}
