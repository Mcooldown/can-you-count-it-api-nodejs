import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Wrap Node's built-in `node:sqlite` DatabaseSync with the Cloudflare D1 `.prepare().bind().first()/all()/run()` API.
 * @param {string} dbPath
 */
export function createSqliteD1Adapter(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');

  function wrapStatement(sql, params = []) {
    const stmt = db.prepare(sql);
    return {
      bind(...nextParams) {
        return wrapStatement(sql, nextParams);
      },
      async first() {
        const row = stmt.get(...params);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        return { results: rows, success: true };
      },
      async run() {
        const info = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: info.changes,
            last_row_id: Number(info.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return wrapStatement(sql);
    },
    exec(sql) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}
