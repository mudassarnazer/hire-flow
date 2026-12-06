import { loadEnv } from './config/env.js';
import {
  createDbPool,
  checkDatabaseHealth,
  closeDbPool,
  getSafeDbDiagnosticContext,
} from './config/db.js';
import { createApp } from './app.js';

let env;
try {
  env = loadEnv();
} catch (err) {
  console.error('[startup] Configuration error:', err.message);
  process.exit(1);
}

const pool = createDbPool(env);
const app = createApp({
  env,
  dbHealthCheck: () => checkDatabaseHealth(pool),
});

const server = app.listen(env.PORT, () => {
  console.log(`[server] HIRE-FLOW API listening on port ${env.PORT} (${env.NODE_ENV})`);
});

const dbDiagContext =
  env.NODE_ENV !== 'production' ? getSafeDbDiagnosticContext(env) : undefined;

// Perform non-blocking startup database connectivity check without exposing credentials.
checkDatabaseHealth(pool)
  .then((ok) => {
    if (ok) {
      if (dbDiagContext) {
        console.log('[db] PostgreSQL connection verified', dbDiagContext);
      } else {
        console.log('[db] PostgreSQL connection verified');
      }
    } else {
      console.warn(
        '[db] PostgreSQL health check returned unexpected result',
        dbDiagContext || ''
      );
    }
  })
  .catch((err) => {
    const errorCode = err?.code || err?.name || 'UNKNOWN';
    if (dbDiagContext) {
      console.warn('[db] Initial PostgreSQL check failed:', {
        ...dbDiagContext,
        errorCode,
      });
    } else {
      console.warn('[db] Initial PostgreSQL check failed:', errorCode);
    }
  });

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[server] Received ${signal}. Shutting down gracefully...`);

  server.close(async (closeErr) => {
    if (closeErr) {
      console.error('[server] Error closing HTTP server:', closeErr.message);
    }
    try {
      await closeDbPool(pool);
      console.log('[db] PostgreSQL pool closed');
      process.exit(closeErr ? 1 : 0);
    } catch (dbErr) {
      console.error('[db] Error closing PostgreSQL pool:', dbErr?.code || dbErr?.message);
      process.exit(1);
    }
  });

  // Force exit if connections hang beyond 10 seconds
  const forceTimer = setTimeout(() => {
    console.error('[server] Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
  forceTimer.unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
