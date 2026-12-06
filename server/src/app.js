import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { createApiRouter } from './routes/index.js';
import { notFoundHandler } from './middleware/notFound.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { AppError } from './utils/errors.js';

/**
 * Construct and configure the Express application without binding a network port.
 *
 * @param {{
 *   env: Readonly<Record<string, unknown>>,
 *   dbHealthCheck: () => Promise<boolean>,
 *   registerTestRoutes?: (app: import('express').Express) => void
 * }} options
 */
export function createApp({ env, dbHealthCheck, registerTestRoutes }) {
  const app = express();

  app.disable('x-powered-by');

  app.use(helmet());

  app.use(
    cors({
      origin(origin, callback) {
        // Allow non-browser / same-origin requests with no Origin header, or exact trusted origin.
        if (!origin || origin === env.CLIENT_ORIGIN) {
          return callback(null, true);
        }
        return callback(new AppError('Origin not allowed by CORS policy', 403, 'CORS_ERROR'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(express.json({ limit: '100kb' }));

  app.use('/api/v1', createApiRouter({ dbHealthCheck }));

  if (typeof registerTestRoutes === 'function' && env.NODE_ENV === 'test') {
    registerTestRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler({ isProduction: env.NODE_ENV === 'production' }));

  return app;
}
