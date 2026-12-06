import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENV_PATH = path.resolve(__dirname, '../../.env');

const booleanFlagSchema = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((val) => val === 'true' || val === '1');

const originSchema = z
  .string({ required_error: 'CLIENT_ORIGIN is required' })
  .trim()
  .min(1, 'CLIENT_ORIGIN must not be empty')
  .refine((val) => val !== '*', 'CLIENT_ORIGIN must not be a wildcard')
  .transform((val, ctx) => {
    let parsed;
    try {
      parsed = new URL(val);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CLIENT_ORIGIN must be a valid http(s) URL',
      });
      return z.NEVER;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CLIENT_ORIGIN must use http or https protocol',
      });
      return z.NEVER;
    }

    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CLIENT_ORIGIN must be an origin without path, query, or hash',
      });
      return z.NEVER;
    }

    return parsed.origin;
  });

const PLACEHOLDER_PASSWORDS = new Set(['change_me', 'your_password', 'replace_me']);

function isPlaceholderPassword(value) {
  return typeof value === 'string' && PLACEHOLDER_PASSWORDS.has(value.trim().toLowerCase());
}

const databaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
    } catch {
      return false;
    }
  }, 'DATABASE_URL must be a valid postgres:// or postgresql:// connection URI')
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return !isPlaceholderPassword(decodeURIComponent(parsed.password || ''));
    } catch {
      return false;
    }
  }, 'DATABASE_URL contains an unedited placeholder password');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    CLIENT_ORIGIN: originSchema,

    DATABASE_URL: databaseUrlSchema.optional(),
    PGHOST: z.string().trim().min(1).optional(),
    PGPORT: z.coerce.number().int().min(1).max(65535).optional(),
    PGDATABASE: z.string().trim().min(1).optional(),
    PGUSER: z.string().trim().min(1).optional(),
    PGPASSWORD: z
      .string()
      .min(1)
      .refine((val) => !isPlaceholderPassword(val), 'PGPASSWORD still uses a template placeholder value')
      .optional(),

    DB_SSL: booleanFlagSchema,
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
    DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
    DB_QUERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(5000),
  })
  .superRefine((data, ctx) => {
    const hasDatabaseUrl = Boolean(data.DATABASE_URL);
    const hasIndividualPg = Boolean(
      data.PGHOST && data.PGDATABASE && data.PGUSER && data.PGPASSWORD
    );

    if (!hasDatabaseUrl && !hasIndividualPg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message:
          'Provide either DATABASE_URL or all of PGHOST, PGDATABASE, PGUSER, and PGPASSWORD',
      });
    }
  });

/**
 * Parse and validate an environment dictionary without exposing secret values.
 *
 * @param {Record<string, string | undefined>} [rawEnv=process.env]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function parseEnv(rawEnv = process.env) {
  const normalized = { ...rawEnv };
  for (const key of ['DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
    if (normalized[key] === '') {
      delete normalized[key];
    }
  }

  const result = envSchema.safeParse(normalized);
  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration (${formattedIssues})`);
  }

  const parsed = result.data;
  if (!parsed.DATABASE_URL && !parsed.PGPORT) {
    parsed.PGPORT = 5432;
  }

  return Object.freeze(parsed);
}

export function getEnvFilePath() {
  return SERVER_ENV_PATH;
}

/**
 * Load server/.env (if present, without overriding pre-set process.env) and validate.
 *
 * @param {string} [envFilePath=SERVER_ENV_PATH]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function loadEnv(
  envFilePath =
    process.env.NODE_ENV === 'test' && process.env.HIREFLOW_ENV_FILE
      ? process.env.HIREFLOW_ENV_FILE
      : SERVER_ENV_PATH
) {
  const preExistingKeys = ['DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']
    .filter((key) => process.env[key] !== undefined && process.env[key] !== '');

  const dotenvResult = dotenv.config({ path: envFilePath, override: false, quiet: true });
  const env = parseEnv(process.env);

  const loadedFromDotenvKeys = dotenvResult.parsed ? Object.keys(dotenvResult.parsed) : [];

  return Object.freeze({
    ...env,
    __diagnosticMeta: Object.freeze({
      envFilePath,
      envFileLoaded: Boolean(dotenvResult.parsed),
      preExistingKeys,
      loadedFromDotenvKeys: loadedFromDotenvKeys.filter((k) =>
        ['DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'].includes(k)
      ),
    }),
  });
}
