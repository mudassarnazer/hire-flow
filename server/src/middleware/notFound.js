import { NotFoundError } from '../utils/errors.js';

/**
 * Forward unmatched routes to the centralized error handler.
 */
export function notFoundHandler(_req, _res, next) {
  next(new NotFoundError('Route not found'));
}
