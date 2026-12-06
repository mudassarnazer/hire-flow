import { Router } from 'express';

/**
 * Create health check router (`GET /api/v1/health`).
 * Exposes minimal operational & database connectivity status without sensitive details.
 *
 * @param {{ dbHealthCheck: () => Promise<boolean> }} deps
 */
export function createHealthRouter({ dbHealthCheck }) {
  const router = Router();

  router.get('/', async (_req, res) => {
    const timestamp = new Date().toISOString();

    try {
      const isHealthy = await dbHealthCheck();
      if (!isHealthy) {
        return res.status(503).json({
          success: false,
          status: 'degraded',
          service: 'hire-flow-api',
          database: 'unavailable',
          timestamp,
        });
      }

      return res.status(200).json({
        success: true,
        status: 'ok',
        service: 'hire-flow-api',
        database: 'connected',
        timestamp,
      });
    } catch (err) {
      console.error('[health] Database health check failed:', err?.code || err?.name || 'UNKNOWN');
      return res.status(503).json({
        success: false,
        status: 'degraded',
        service: 'hire-flow-api',
        database: 'unavailable',
        timestamp,
      });
    }
  });

  return router;
}
