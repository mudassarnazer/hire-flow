import { loadMigrationEnv } from '../src/config/env.js';
import { createMigrationPool, closeDbPool } from '../src/config/db.js';
import { redactSensitiveText } from '../src/utils/errors.js';
import {
  getMigrationStatus,
  baselineExistingDatabase,
  applyPendingMigrations,
} from '../src/utils/migrations.js';

const command = process.argv[2] || 'status';

if (!['status', 'baseline', 'up'].includes(command)) {
  console.error('Usage: node scripts/migrate.js <status|baseline|up>');
  process.exit(1);
}

let pool;

try {
  const migrationEnv = loadMigrationEnv();
  pool = createMigrationPool(migrationEnv);

  if (command === 'status') {
    const status = await getMigrationStatus(pool);
    console.log(JSON.stringify(status, null, 2));
  } else if (command === 'baseline') {
    const result = await baselineExistingDatabase(pool);
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'up') {
    await applyPendingMigrations(pool);
    const status = await getMigrationStatus(pool);
    console.log(JSON.stringify(status, null, 2));
  }
} catch (err) {
  const safeError = redactSensitiveText(err?.message || err?.code || 'UNKNOWN');
  console.error('[migrate] Error:', safeError);
  process.exitCode = 1;
} finally {
  await closeDbPool(pool);
}
