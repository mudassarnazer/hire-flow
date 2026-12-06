import { ZodError } from 'zod';
import { AppError } from '../utils/errors.js';

const PG_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  '28P01', // invalid_password
  '28000', // invalid_authorization_specification
  '3D000', // invalid_catalog_name
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08006', // connection_failure
]);

/**
 * Redact potential database URIs or credential fragments from log strings.
 *
 * @param {string} message
 * @returns {string}
 */
function redactSensitiveText(message) {
  return String(message || '')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/password\s*=\s*[^\s,;]+/gi, 'password=[REDACTED]');
}

function normalizeError(err) {
  if (err instanceof AppError) {
    return err;
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return new AppError('Malformed JSON request body', 400, 'INVALID_JSON');
  }

  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return new AppError('Request payload exceeds maximum allowed size', 413, 'PAYLOAD_TOO_LARGE');
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      field: issue.path.join('.') || 'body',
      message: issue.message,
    }));
    return new AppError('Request validation failed', 400, 'VALIDATION_ERROR', details);
  }

  const pgCode = err?.code;
  if (pgCode && PG_UNAVAILABLE_CODES.has(pgCode)) {
    return new AppError('Database service unavailable', 503, 'DATABASE_UNAVAILABLE');
  }

  return new AppError('Internal server error', 500, 'INTERNAL_SERVER_ERROR');
}

/**
 * Create centralized Express error-handling middleware.
 *
 * @param {{ isProduction?: boolean }} [options]
 */
export function createErrorHandler({ isProduction = false } = {}) {
  // eslint-disable-next-line no-unused-vars
  return function errorHandler(err, req, res, _next) {
    const normalized = normalizeError(err);

    if (normalized.statusCode >= 500) {
      const safeMessage =
        normalized.code === 'DATABASE_UNAVAILABLE'
          ? `Database failure (${err?.code || 'UNKNOWN'})`
          : redactSensitiveText(err?.message || normalized.message);

      if (isProduction) {
        console.error(
          `[error] ${req.method} ${req.originalUrl} -> ${normalized.statusCode} (${normalized.code}): ${safeMessage}`
        );
      } else {
        const safeStack = err?.stack ? redactSensitiveText(err.stack) : '';
        console.error(
          `[error] ${req.method} ${req.originalUrl} -> ${normalized.statusCode} (${normalized.code}): ${safeMessage}`,
          safeStack
        );
      }
    }

    const body = {
      success: false,
      error: {
        code: normalized.code,
        message: normalized.message,
      },
    };

    if (normalized.details) {
      body.error.details = normalized.details;
    }

    res.status(normalized.statusCode).json(body);
  };
}
