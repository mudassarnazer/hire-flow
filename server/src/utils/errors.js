/**
 * Custom operational error classes for centralized HTTP error handling.
 */

export class AppError extends Error {
  /**
   * @param {string} message - Safe client-facing error message.
   * @param {number} [statusCode=500] - HTTP status code.
   * @param {string} [code='INTERNAL_SERVER_ERROR'] - Machine-readable error code.
   * @param {unknown} [details=null] - Optional sanitized validation metadata.
   */
  constructor(message, statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details = null) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
    if (details !== null && details !== undefined) {
      this.details = details;
    }
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Invalid request', details = null) {
    super(message, 400, 'BAD_REQUEST', details);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Request validation failed', details = null) {
    super(message, 400, 'VALIDATION_ERROR', details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404, 'NOT_FOUND');
  }
}

/**
 * Redact potential database URIs or credential fragments from log strings.
 *
 * @param {string} message
 * @returns {string}
 */
export function redactSensitiveText(message) {
  return String(message || '')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/(?:migration_)?(?:pg)?password\s*=\s*[^\s,;]+/gi, 'password=[REDACTED]');
}

export class DatabaseUnavailableError extends AppError {
  constructor(message = 'Database service unavailable') {
    super(message, 503, 'DATABASE_UNAVAILABLE');
  }
}
