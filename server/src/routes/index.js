import { Router } from 'express';
import { createHealthRouter } from './health.routes.js';

/**
 * Mount all v1 API routes.
 *
 * @param {{ dbHealthCheck: () => Promise<boolean> }} deps
 */
export function createApiRouter({ dbHealthCheck }) {
  const router = Router();

  router.use('/health', createHealthRouter({ dbHealthCheck }));

  return router;
}
