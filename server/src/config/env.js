import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENV_PATH = path.resolve(__dirname, '../../.env');

const booleanFlagSchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((val) => val === 'true' || val === '1');

function urlRequestsSsl(connectionUrl) {
  if (!connectionUrl) return false;
  try {
    const parsed = new URL(connectionUrl);
    const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
    const ssl = parsed.searchParams.get('ssl')?.trim().toLowerCase();
    if (sslmode) {
      return ['require', 'verify-ca', 'verify-full', 'prefer', 'allow'].includes(sslmode);
    }
    if (ssl) {
      return ssl === 'true' || ssl === '1';
    }
  } catch {
    return false;
  }
  return false;
}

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
const RUNTIME_DB_KEYS = ['DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'];
const MIGRATION_DB_KEYS = [
  'MIGRATION_DATABASE_URL',
  'MIGRATION_PGHOST',
  'MIGRATION_PGPORT',
  'MIGRATION_PGDATABASE',
  'MIGRATION_PGUSER',
  'MIGRATION_PGPASSWORD',
];

function isPlaceholderPassword(value) {
  return typeof value === 'string' && PLACEHOLDER_PASSWORDS.has(value.trim().toLowerCase());
}

function createPostgresUrlSchema(varName) {
  return z
    .string()
    .trim()
    .min(1)
    .superRefine((val, ctx) => {
      let parsed;
      try {
        parsed = new URL(val);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must be a valid postgres:// or postgresql:// connection URI`,
        });
        return;
      }

      if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must be a valid postgres:// or postgresql:// connection URI`,
        });
        return;
      }

      if (!parsed.hostname || !parsed.hostname.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must include a non-empty hostname`,
        });
      }

      const dbName = parsed.pathname.replace(/^\/+/, '').trim();
      if (!dbName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must include a non-empty database name`,
        });
      }

      let username = '';
      let password = '';
      try {
        username = decodeURIComponent(parsed.username || '');
        password = decodeURIComponent(parsed.password || '');
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} contains invalid percent-encoded credentials`,
        });
        return;
      }

      if (!username.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must include a non-empty username`,
        });
      }

      if (!password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} must include a non-empty password`,
        });
      } else if (isPlaceholderPassword(password)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${varName} contains an unedited placeholder password`,
        });
      }
    });
}

function createPasswordSchema(varName) {
  return z
    .string()
    .min(1)
    .refine(
      (val) => !isPlaceholderPassword(val),
      `${varName} still uses a template placeholder value`
    );
}

function stripEmptyKeys(rawEnv, keys) {
  const normalized = { ...rawEnv };
  for (const key of keys) {
    if (normalized[key] === '') {
      delete normalized[key];
    }
  }
  return normalized;
}

function parseWithSchema(schema, normalizedEnv) {
  const result = schema.safeParse(normalizedEnv);
  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration (${formattedIssues})`);
  }
  return result.data;
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    CLIENT_ORIGIN: originSchema,

    DATABASE_URL: createPostgresUrlSchema('DATABASE_URL').optional(),
    PGHOST: z.string().trim().min(1).optional(),
    PGPORT: z.coerce.number().int().min(1).max(65535).optional(),
    PGDATABASE: z.string().trim().min(1).optional(),
    PGUSER: z.string().trim().min(1).optional(),
    PGPASSWORD: createPasswordSchema('PGPASSWORD').optional(),

    DB_SSL: booleanFlagSchema.optional(),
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

const migrationEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

    MIGRATION_DATABASE_URL: createPostgresUrlSchema('MIGRATION_DATABASE_URL').optional(),
    MIGRATION_PGHOST: z.string().trim().min(1).optional(),
    MIGRATION_PGPORT: z.coerce.number().int().min(1).max(65535).optional(),
    MIGRATION_PGDATABASE: z.string().trim().min(1).optional(),
    MIGRATION_PGUSER: z.string().trim().min(1).optional(),
    MIGRATION_PGPASSWORD: createPasswordSchema('MIGRATION_PGPASSWORD').optional(),

    DB_SSL: booleanFlagSchema.optional(),
    MIGRATION_DB_SSL: z.enum(['true', 'false', '1', '0']).optional(),
    MIGRATION_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(10000),
    MIGRATION_QUERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(600000).default(60000),
  })
  .superRefine((data, ctx) => {
    const hasMigrationUrl = Boolean(data.MIGRATION_DATABASE_URL);
    const hasIndividualMigrationPg = Boolean(
      data.MIGRATION_PGHOST &&
        data.MIGRATION_PGDATABASE &&
        data.MIGRATION_PGUSER &&
        data.MIGRATION_PGPASSWORD
    );

    if (!hasMigrationUrl && !hasIndividualMigrationPg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MIGRATION_DATABASE_URL'],
        message:
          'Provide either MIGRATION_DATABASE_URL or all of MIGRATION_PGHOST, MIGRATION_PGDATABASE, MIGRATION_PGUSER, and MIGRATION_PGPASSWORD (runtime credentials are never used as fallback)',
      });
    }
  });

/**
 * Parse and validate runtime environment settings without exposing secret values.
 * Strips migration-specific keys so runtime configuration stays isolated.
 *
 * @param {Record<string, string | undefined>} [rawEnv=process.env]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function parseEnv(rawEnv = process.env) {
  const normalized = stripEmptyKeys(rawEnv, [...RUNTIME_DB_KEYS, 'DB_SSL']);
  const parsed = parseWithSchema(envSchema, normalized);

  if (parsed.DB_SSL === undefined) {
    parsed.DB_SSL = urlRequestsSsl(parsed.DATABASE_URL);
  }

  if (!parsed.DATABASE_URL && !parsed.PGPORT) {
    parsed.PGPORT = 5432;
  }

  return Object.freeze(parsed);
}

/**
 * Parse and validate dedicated migration environment settings without exposing secret values.
 * Never falls back to runtime DATABASE_URL or PG* variables.
 *
 * @param {Record<string, string | undefined>} [rawEnv=process.env]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function parseMigrationEnv(rawEnv = process.env) {
  const normalized = stripEmptyKeys(rawEnv, [...MIGRATION_DB_KEYS, 'DB_SSL', 'MIGRATION_DB_SSL']);
  const parsed = parseWithSchema(migrationEnvSchema, normalized);

  if (!parsed.MIGRATION_DATABASE_URL && !parsed.MIGRATION_PGPORT) {
    parsed.MIGRATION_PGPORT = 5432;
  }

  if (parsed.MIGRATION_DB_SSL !== undefined) {
    parsed.DB_SSL = parsed.MIGRATION_DB_SSL === 'true' || parsed.MIGRATION_DB_SSL === '1';
  } else if (parsed.DB_SSL === undefined) {
    parsed.DB_SSL = urlRequestsSsl(parsed.MIGRATION_DATABASE_URL);
  }
  delete parsed.MIGRATION_DB_SSL;

  return Object.freeze(parsed);
}

export function getEnvFilePath() {
  return SERVER_ENV_PATH;
}

function resolveEnvFilePath(envFilePath) {
  if (envFilePath) return envFilePath;
  return process.env.NODE_ENV === 'test' && process.env.HIREFLOW_ENV_FILE
    ? process.env.HIREFLOW_ENV_FILE
    : SERVER_ENV_PATH;
}

function loadDotenvAndParse(envFilePath, trackedKeys, parser) {
  const resolvedPath = resolveEnvFilePath(envFilePath);
  const preExistingKeys = trackedKeys.filter(
    (key) => process.env[key] !== undefined && process.env[key] !== ''
  );

  const dotenvResult = dotenv.config({ path: resolvedPath, override: false, quiet: true });
  const env = parser(process.env);
  const loadedFromDotenvKeys = dotenvResult.parsed ? Object.keys(dotenvResult.parsed) : [];

  return Object.freeze({
    ...env,
    __diagnosticMeta: Object.freeze({
      envFilePath: resolvedPath,
      envFileLoaded: Boolean(dotenvResult.parsed),
      preExistingKeys,
      loadedFromDotenvKeys: loadedFromDotenvKeys.filter((k) => trackedKeys.includes(k)),
    }),
  });
}

/**
 * Load server/.env (if present, without overriding pre-set process.env) and validate runtime config.
 *
 * @param {string} [envFilePath]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function loadEnv(envFilePath) {
  return loadDotenvAndParse(envFilePath, RUNTIME_DB_KEYS, parseEnv);
}

/**
 * Load server/.env (if present, without overriding pre-set process.env) and validate migration config.
 *
 * @param {string} [envFilePath]
 * @returns {Readonly<Record<string, unknown>>}
 */
export function loadMigrationEnv(envFilePath) {
  return loadDotenvAndParse(envFilePath, MIGRATION_DB_KEYS, parseMigrationEnv);
}
