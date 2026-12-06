import pg from 'pg';

const { Pool } = pg;

/**
 * Create a bounded PostgreSQL connection pool from validated environment settings.
 *
 * @param {Readonly<Record<string, unknown>>} env
 * @returns {pg.Pool}
 */
export function createDbPool(env) {
  const baseConfig = {
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
    query_timeout: env.DB_QUERY_TIMEOUT_MS,
    statement_timeout: env.DB_QUERY_TIMEOUT_MS,
    allowExitOnIdle: false,
    ssl: env.DB_SSL ? { rejectUnauthorized: true } : false,
  };

  const connectionConfig = env.DATABASE_URL
    ? { connectionString: env.DATABASE_URL }
    : {
        host: env.PGHOST,
        port: env.PGPORT,
        database: env.PGDATABASE,
        user: env.PGUSER,
        password: env.PGPASSWORD,
      };

  const pool = new Pool({
    ...baseConfig,
    ...connectionConfig,
  });

  // Prevent unhandled EventEmitter errors from crashing the process on idle client drops.
  pool.on('error', (err) => {
    console.error('[db] Unexpected idle PostgreSQL client error:', err.code || err.name);
  });

  return pool;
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
