import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initializeCatalog, schemaVersion, sqliteReferenceSchema, startupFailureMessage } from './tampiloka-initialize.mjs';
import { assertPostgresSchema, postgresSchemaVersion, verifyPostgresCatalog } from './tampiloka-postgres.mjs';

const root = new URL('./', import.meta.url);
const core = new URL('packages/cafe-core/', root);
const starter = new URL('apps/starter/', root);

const requireCore = createRequire(new URL('package.json', core));
const provider = process.env.DATABASE_PROVIDER;

async function postgresModel() {
  const imports = await import(new URL('src/db/schema.ts', core));
  const { generateDrizzleJson, pushSchema } = requireCore('drizzle-kit/api');
  const snapshot = generateDrizzleJson(imports);
  const tables = Object.values(snapshot.tables).map(table => table.name);
  const verify = async (client) => {
    const { drizzle } = requireCore('drizzle-orm/node-postgres');
    const diff = await pushSchema(imports, drizzle(client), ['public'], tables);
    await assertPostgresSchema(client, snapshot, diff);
  };
  return { version: postgresSchemaVersion(snapshot), verify };
}

// Cafe builds before the versioned migration registry fall back to the legacy fingerprint check.
async function migrationRegistry() {
  const registry = new URL('src/db/migrations/index.ts', core);
  try {
    await access(registry);
  } catch {
    return undefined;
  }
  return import(registry);
}

async function verifyDatabaseOwnership(binding, adopt, postgres, load) {
  if (provider === 'turso') {
    if (!/^libsql:\/\//.test(process.env.TURSO_DATABASE_URL ?? '') || !process.env.TURSO_AUTH_TOKEN) {
      throw new Error('A dedicated remote Turso database is required');
    }
    const { createClient } = requireCore('@libsql/client');
    const client = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
    try {
      const loadCatalog = process.env.TAMPILOKA_INITIALIZE_TURSO === '1' ? async () => {
        const { clientCatalogStatements } = await import(new URL('src/db/client-catalog.ts', core));
        const [menu, tables] = await Promise.all([load('content/menu.json'), load('content/tables.json')]);
        return clientCatalogStatements(menu, tables, binding.config);
      } : undefined;
      const referenceSchema = binding.migrations
        ? () => sqliteReferenceSchema(requireCore('@libsql/client').createClient, binding.schema, binding.migrations)
        : undefined;
      await initializeCatalog(client, { ...binding, referenceSchema }, loadCatalog);
    } finally {
      client.close();
    }
    return;
  }

  if (provider !== 'postgresql' || !/^postgres(?:ql)?:\/\//.test(process.env.DATABASE_URL ?? '') ||
      process.env.TAMPILOKA_INITIALIZE_TURSO === '1') throw new Error('A dedicated managed Cafe database is required');
  const { Client } = requireCore('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 });
  await client.connect();
  try {
    await verifyPostgresCatalog(client, { ...binding, schemaVersion: postgres.version }, () => postgres.verify(client), {
      adopt, legacyVersion: adopt ? schemaVersion(binding.schema) : undefined, migrations: adopt ? binding.migrations : undefined,
    });
  } finally {
    await client.end();
  }
}

try {
  if (!['turso', 'postgresql'].includes(provider)) throw new Error('Choose a supported Cafe database provider');
  const command = process.argv[2];
  if (command && !['--schema-version', '--check-postgres', '--adopt-postgres', '--initialize-worker-turso'].includes(command)) {
    throw new Error('Unsupported Cafe container command');
  }
  const initializeWorker = command === '--initialize-worker-turso';
  if (initializeWorker && provider !== 'turso') throw new Error('This command requires Turso');
  const configDirectory = initializeWorker ? core : starter;
  const load = async (path) => JSON.parse(await readFile(new URL(path, configDirectory), 'utf8'));
  const adopt = command === '--adopt-postgres';
  if ((adopt || command === '--check-postgres') && provider !== 'postgresql') throw new Error('This command requires PostgreSQL');
  const postgres = provider === 'postgresql' ? await postgresModel() : null;
  const needsSqliteSchema = provider === 'turso' || adopt;
  const schema = needsSqliteSchema ? (await import(new URL('src/db/sqlite.ts', core))).sqliteSchema() : undefined;
  const migrations = needsSqliteSchema ? await migrationRegistry() : undefined;
  const sqliteVersion = needsSqliteSchema ? migrations?.cafeSchemaVersion() ?? schemaVersion(schema) : undefined;
  if (command === '--schema-version') {
    process.stdout.write((postgres?.version ?? sqliteVersion) + '\n');
  } else {
    const config = await load('config/cafe.json');
    const binding = {
      config, schema, migrations, schemaVersion: sqliteVersion, tenantSlug: config.venue.tenantSlug, outletSlug: config.venue.outletSlug,
      projectId: process.env.TAMPILOKA_PROJECT_ID, organizationId: process.env.TAMPILOKA_ORG_ID,
      serviceId: process.env.TAMPILOKA_SERVICE_INSTANCE_ID, coreOutletId: process.env.TAMPILOKA_OUTLET_ID,
    };
    if (process.env.CAFE_RUNTIME_MODE !== 'production' || process.env.CAFE_DEMO_DB !== '0' ||
        !binding.projectId || !binding.organizationId || !binding.serviceId || !binding.coreOutletId) {
      throw new Error('Missing production Cafe deployment binding');
    }
    await verifyDatabaseOwnership(binding, adopt, postgres, load);
    if (initializeWorker) {
      process.stdout.write('Cafe Turso ownership verified.\n');
      process.exit(0);
    }
    if (adopt || command === '--check-postgres') {
      process.stdout.write('PostgreSQL Cafe ownership verified.\n');
      process.exit(0);
    }
    process.argv = [process.execPath, 'next', 'start', 'apps/starter', '--hostname', '0.0.0.0', '--port', '8080'];
    const require = createRequire(new URL('package.json', starter));
    require('next/dist/bin/next');
  }
} catch (error) {
  // Database/provider errors can contain credentials and must stay out of container logs.
  process.stderr.write(startupFailureMessage(error) + '\n');
  process.exitCode = 1;
}
