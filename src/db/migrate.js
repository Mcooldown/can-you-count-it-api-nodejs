import fs from 'node:fs';
import path from 'node:path';

/**
 * Apply all SQL files in `migrations/` in sorted filename order.
 * @param {ReturnType<import('./sqlite-adapter.js').createSqliteD1Adapter>} dbAdapter
 * @param {string} migrationsDir
 */
export function applyMigrations(dbAdapter, migrationsDir) {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    dbAdapter.exec(sql);
  }
}
