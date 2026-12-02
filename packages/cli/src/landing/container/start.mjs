import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initializeCatalog } from './tampiloka-initialize.mjs';

const root = new URL('./', import.meta.url);
const core = new URL('packages/cafe-core/', root);
const starter = new URL('apps/starter/', root);

async function initializeFreshTurso() {
  const require = createRequire(new URL('package.json', core));
  const { createClient } = require('@libsql/client');
  const { sqliteSchema } = await import(new URL('src/db/sqlite.ts', core));
  const { clientCatalogStatements } = await import(new URL('src/db/client-catalog.ts', core));
  const load = async (path) => JSON.parse(await readFile(new URL(path, starter), 'utf8'));
  const [config, menu, tables] = await Promise.all([
    load('config/cafe.json'), load('content/menu.json'), load('content/tables.json'),
  ]);
  const client = createClient({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
  try {
    await initializeCatalog(client, {
      tenantSlug: config.venue.tenantSlug,
      outletSlug: config.venue.outletSlug,
      schema: sqliteSchema(),
      catalog: clientCatalogStatements(menu, tables, config),
    });
  } finally {
    client.close();
  }
}

try {
  if (process.env.TAMPILOKA_INITIALIZE_TURSO === '1') {
    if (process.env.DATABASE_PROVIDER !== 'turso' || !/^libsql:\/\//.test(process.env.TURSO_DATABASE_URL ?? '') ||
        !process.env.TURSO_AUTH_TOKEN || process.env.CAFE_RUNTIME_MODE !== 'production' || process.env.CAFE_DEMO_DB !== '0') {
      throw new Error('A dedicated remote Turso database is required');
    }
    await initializeFreshTurso();
  }
  process.argv = [process.execPath, 'next', 'start', 'apps/starter', '--hostname', '0.0.0.0', '--port', '8080'];
  const require = createRequire(new URL('package.json', starter));
  require('next/dist/bin/next');
} catch {
  // Database/provider errors can contain credentials and must stay out of container logs.
  process.stderr.write('Cafe POS startup failed. Check the staging database schema, tenant, and runtime configuration.\n');
  process.exitCode = 1;
}
