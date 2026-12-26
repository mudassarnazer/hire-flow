import pg from 'pg';

const { Pool } = pg;

function resolveSslConfig(explicitSsl, connectionUrl) {
  if (explicitSsl === true) {
    return { rejectUnauthorized: true };
  }
  if (explicitSsl === false) {
    return false;
  }
  if (connectionUrl) {
    try {
      const parsed = new URL(connectionUrl);
      const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
      const ssl = parsed.searchParams.get('ssl')?.trim().toLowerCase();
      if (
        (sslmode && ['require', 'verify-ca', 'verify-full', 'prefer', 'allow'].includes(sslmode)) ||
        ssl === 'true' ||
        ssl === '1'
      ) {
        return { rejectUnauthorized: true };
      }
    } catch {
      return false;
    }
  }
  return false;
}

function buildPool(baseConfig, connectionConfig, logLabel = 'db') {
  const pool = new Pool({
    ...baseConfig,
    ...connectionConfig,
  });

  // Prevent unhandled EventEmitter errors from crashing the process on idle client drops.
  pool.on('error', (err) => {
    console.error(`[${logLabel}] Unexpected idle PostgreSQL client error:`, err.code || err.name);
  });

  return pool;
}

function extractSafeConnectionContext({
  url,
  host,
  port,
  database,
  user,
  urlSourceName,
  pgSourceName,
  meta,
}) {
  if (url) {
    const parsed = new URL(url);
    return {
      configSource: urlSourceName,
      envFilePath: meta?.envFilePath || null,
      envFileLoaded: Boolean(meta?.envFileLoaded),
      preExistingKeys: meta?.preExistingKeys || [],
      host: parsed.hostname || null,
      port: parsed.port ? Number(parsed.port) : 5432,
      database: parsed.pathname ? parsed.pathname.replace(/^\//, '') : null,
      username: parsed.username ? decodeURIComponent(parsed.username) : null,
    };
  }

  return {
    configSource: pgSourceName,
    envFilePath: meta?.envFilePath || null,
    envFileLoaded: Boolean(meta?.envFileLoaded),
    preExistingKeys: meta?.preExistingKeys || [],
    host: host || null,
    port: port || 5432,
    database: database || null,
    username: user || null,
  };
}

/**
 * Create a bounded PostgreSQL runtime connection pool from validated runtime settings.
 * Explicit `ssl` (`{ rejectUnauthorized: true }` when `DB_SSL=true`, otherwise `false`)
 * takes precedence over URL `?sslmode=` query parameters.
 *
 * @param {Readonly<Record<string, unknown>>} env
 * @returns {pg.Pool}
 */
export function createDbPool(env) {
  const hasUrl = Boolean(env?.DATABASE_URL);
  const hasPgFields = Boolean(env?.PGHOST && env?.PGDATABASE && env?.PGUSER && env?.PGPASSWORD);
  if (!hasUrl && !hasPgFields) {
    throw new Error('Missing runtime PostgreSQL connection configuration');
  }

  const baseConfig = {
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
    query_timeout: env.DB_QUERY_TIMEOUT_MS,
    statement_timeout: env.DB_QUERY_TIMEOUT_MS,
    allowExitOnIdle: false,
    ssl: resolveSslConfig(env.DB_SSL, env.DATABASE_URL),
  };

  const connectionConfig = hasUrl
    ? { connectionString: env.DATABASE_URL }
    : {
        host: env.PGHOST,
        port: env.PGPORT || 5432,
        database: env.PGDATABASE,
        user: env.PGUSER,
        password: env.PGPASSWORD,
      };

  return buildPool(baseConfig, connectionConfig, 'db');
}

/**
 * Create an isolated single-client PostgreSQL pool for schema migrations.
 * Strictly requires migration-specific credentials and never falls back to runtime PG* or DATABASE_URL.
 * Explicit `ssl` (`{ rejectUnauthorized: true }` when `MIGRATION_DB_SSL=true` or inherited `DB_SSL=true`,
 * otherwise `false`) takes precedence over URL `?sslmode=` query parameters.
 *
 * @param {Readonly<Record<string, unknown>>} migrationEnv
 * @returns {pg.Pool}
 */
export function createMigrationPool(migrationEnv) {
  const hasUrl = Boolean(migrationEnv?.MIGRATION_DATABASE_URL);
  const hasPgFields = Boolean(
    migrationEnv?.MIGRATION_PGHOST &&
      migrationEnv?.MIGRATION_PGDATABASE &&
      migrationEnv?.MIGRATION_PGUSER &&
      migrationEnv?.MIGRATION_PGPASSWORD
  );
  if (!hasUrl && !hasPgFields) {
    throw new Error(
      'Missing migration PostgreSQL connection configuration; runtime credentials are not permitted'
    );
  }

  const queryTimeoutMs = migrationEnv.MIGRATION_QUERY_TIMEOUT_MS ?? 60000;
  const baseConfig = {
    max: 1,
    connectionTimeoutMillis: migrationEnv.MIGRATION_CONNECTION_TIMEOUT_MS ?? 10000,
    idleTimeoutMillis: 10000,
    query_timeout: queryTimeoutMs,
    statement_timeout: queryTimeoutMs,
    allowExitOnIdle: false,
    ssl: resolveSslConfig(migrationEnv.DB_SSL, migrationEnv.MIGRATION_DATABASE_URL),
  };

  const connectionConfig = hasUrl
    ? { connectionString: migrationEnv.MIGRATION_DATABASE_URL }
    : {
        host: migrationEnv.MIGRATION_PGHOST,
        port: migrationEnv.MIGRATION_PGPORT || 5432,
        database: migrationEnv.MIGRATION_PGDATABASE,
        user: migrationEnv.MIGRATION_PGUSER,
        password: migrationEnv.MIGRATION_PGPASSWORD,
      };

  return buildPool(baseConfig, connectionConfig, 'migrate-db');
}

/**
 * Return non-secret PostgreSQL runtime connection target metadata for diagnostics.
 * Never returns passwords or full connection strings.
 *
 * @param {Readonly<Record<string, unknown>>} env
 */
export function getSafeDbDiagnosticContext(env) {
  return extractSafeConnectionContext({
    url: env.DATABASE_URL,
    host: env.PGHOST,
    port: env.PGPORT,
    database: env.PGDATABASE,
    user: env.PGUSER,
    urlSourceName: 'DATABASE_URL',
    pgSourceName: 'PG*',
    meta: env.__diagnosticMeta,
  });
}

/**
 * Return non-secret PostgreSQL migration connection target metadata for diagnostics.
 * Never returns passwords or full connection strings.
 *
 * @param {Readonly<Record<string, unknown>>} migrationEnv
 */
export function getSafeMigrationDiagnosticContext(migrationEnv) {
  return extractSafeConnectionContext({
    url: migrationEnv.MIGRATION_DATABASE_URL,
    host: migrationEnv.MIGRATION_PGHOST,
    port: migrationEnv.MIGRATION_PGPORT,
    database: migrationEnv.MIGRATION_PGDATABASE,
    user: migrationEnv.MIGRATION_PGUSER,
    urlSourceName: 'MIGRATION_DATABASE_URL',
    pgSourceName: 'MIGRATION_PG*',
    meta: migrationEnv.__diagnosticMeta,
  });
}

/**
 * Verify PostgreSQL connectivity with a minimal parameterized/constant query.
 * Returns a boolean without leaking infrastructure or credential details.
 *
 * @param {pg.Pool} pool
 * @returns {Promise<boolean>}
 */
export async function checkDatabaseHealth(pool) {
  const result = await pool.query('SELECT $1::int AS ok', [1]);
  return result.rows?.[0]?.ok === 1;
}

/**
 * Gracefully drain and close all PostgreSQL pool connections.
 *
 * @param {pg.Pool | null | undefined} pool
 * @returns {Promise<void>}
 */
export async function closeDbPool(pool) {
  if (pool) {
    await pool.end();
  }
}
