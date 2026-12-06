import { loadEnv } from '../src/config/env.js';
import { createDbPool, closeDbPool } from '../src/config/db.js';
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

const env = loadEnv();
const pool = createDbPool(env);

try {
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
  console.error('[migrate] Error:', err?.message || err?.code || 'UNKNOWN');
  process.exitCode = 1;
} finally {
  await closeDbPool(pool);
}
