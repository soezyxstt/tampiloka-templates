import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { assertCatalogOwnership, initializeCatalog, schemaVersion } from './tampiloka-initialize.mjs';

const root = new URL('./', import.meta.url);
const core = new URL('packages/cafe-core/', root);
const starter = new URL('apps/starter/', root);
const load = async (path) => JSON.parse(await readFile(new URL(path, starter), 'utf8'));

async function verifyDatabaseOwnership(binding) {
  const require = createRequire(new URL('package.json', core));
  if (process.env.DATABASE_PROVIDER === 'turso') {
    if (!/^libsql:\/\//.test(process.env.TURSO_DATABASE_URL ?? '') || !process.env.TURSO_AUTH_TOKEN) {
      throw new Error('A dedicated remote Turso database is required');
    }
    const { createClient } = require('@libsql/client');
    const client = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
    try {
      const loadCatalog = process.env.TAMPILOKA_INITIALIZE_TURSO === '1' ? async () => {
        const { clientCatalogStatements } = await import(new URL('src/db/client-catalog.ts', core));
        const [menu, tables] = await Promise.all([load('content/menu.json'), load('content/tables.json')]);
        return clientCatalogStatements(menu, tables, binding.config);
      } : undefined;
      await initializeCatalog(client, binding, loadCatalog);
    } finally {
      client.close();
    }
    return;
  }

  if (process.env.DATABASE_PROVIDER !== 'postgresql' || !/^postgres(?:ql)?:\/\//.test(process.env.DATABASE_URL ?? '') ||
      process.env.TAMPILOKA_INITIALIZE_TURSO === '1') throw new Error('A dedicated managed Cafe database is required');
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await assertCatalogOwnership({ execute: (sql) => client.query(sql) }, binding);
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

try {
  const { sqliteSchema } = await import(new URL('src/db/sqlite.ts', core));
  const schema = sqliteSchema();
  if (process.argv[2] === '--schema-version') {
    process.stdout.write(schemaVersion(schema) + '\n');
  } else {
    const config = await load('config/cafe.json');
    const binding = {
      config, schema, tenantSlug: config.venue.tenantSlug, outletSlug: config.venue.outletSlug,
      projectId: process.env.TAMPILOKA_PROJECT_ID, organizationId: process.env.TAMPILOKA_ORG_ID,
      serviceId: process.env.TAMPILOKA_SERVICE_INSTANCE_ID, coreOutletId: process.env.TAMPILOKA_OUTLET_ID,
    };
    if (process.env.CAFE_RUNTIME_MODE !== 'production' || process.env.CAFE_DEMO_DB !== '0' ||
        !binding.projectId || !binding.organizationId || !binding.serviceId || !binding.coreOutletId) {
      throw new Error('Missing production Cafe deployment binding');
    }
    await verifyDatabaseOwnership(binding);
    process.argv = [process.execPath, 'next', 'start', 'apps/starter', '--hostname', '0.0.0.0', '--port', '8080'];
    const require = createRequire(new URL('package.json', starter));
    require('next/dist/bin/next');
  }
} catch {
  // Database/provider errors can contain credentials and must stay out of container logs.
  process.stderr.write('Cafe POS startup failed. Check the staging database ownership, schema version, and runtime configuration.\n');
  process.exitCode = 1;
}
