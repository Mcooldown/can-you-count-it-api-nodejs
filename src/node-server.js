import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { applyMigrations } from './db/migrate.js';
import { createSqliteD1Adapter } from './db/sqlite-adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(rootDir, '.env'));

const port = Number.parseInt(process.env.PORT || '3000', 10);
const dbPath = path.resolve(rootDir, process.env.DB_PATH || './data/local.sqlite');
const jwtSecret = process.env.JWT_SECRET || 'dev-insecure-secret-change-me';
const jwtTtlSeconds = process.env.JWT_TTL_SECONDS || '3600';

const db = createSqliteD1Adapter(dbPath);
applyMigrations(db, path.join(rootDir, 'migrations'));

const app = createApp();

const env = {
  DB: db,
  JWT_SECRET: jwtSecret,
  JWT_TTL_SECONDS: jwtTtlSeconds,
};

serve(
  {
    fetch: (request) => app.fetch(request, env),
    port,
  },
  (info) => {
    console.log(`can-you-count-it-api-nodejs listening on http://localhost:${info.port}`);
  }
);
