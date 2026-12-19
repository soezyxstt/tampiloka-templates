import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

// Stage the runtime files under the names the container image uses.
async function stageRuntime() {
  const root = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-migrations-test-'));
  for (const file of ['initialize', 'postgres', 'start']) {
    await writeFile(join(root, `tampiloka-${file}.mjs`), await readFile(new URL(`../src/landing/container/${file}.mjs`, import.meta.url)));
  }
  return root;
}
const runtime = await stageRuntime();
test.after(() => rm(runtime, { recursive: true, force: true }));
const { assertAdditiveMigrations, initializeCatalog } = await import(pathToFileURL(join(runtime, 'tampiloka-initialize.mjs')));
const { verifyPostgresCatalog } = await import(pathToFileURL(join(runtime, 'tampiloka-postgres.mjs')));

// Uses the sibling tampiloka-cafe checkout (or CAFE_TEST_CAFE_SOURCE) so the CLI
// is exercised against the real migration registry it will load at deploy time.
const cafeSource = resolve(process.env.CAFE_TEST_CAFE_SOURCE ?? fileURLToPath(new URL('../../../../tampiloka-cafe', import.meta.url)));
const core = join(cafeSource, 'packages/cafe-core');
const registryPath = join(core, 'src/db/migrations/index.ts');
const skip = !process.features.typescript ? 'requires Node.js TypeScript type stripping'
  : !existsSync(registryPath) || !existsSync(join(core, 'node_modules')) ? 'requires an installed tampiloka-cafe checkout with src/db/migrations' : false;

const owner = {
  projectId: 'project_test', organizationId: 'org_test', serviceId: 'svc_test', coreOutletId: 'out_test',
  tenantSlug: 'kedai', outletSlug: 'garut',
};
const catalog = [
  "INSERT INTO tenants (id, slug, name) VALUES ('tenant_kedai', 'kedai', 'Kedai')",
  "INSERT INTO outlets (id, tenant_id, slug, name, address) VALUES ('outlet_garut', 'tenant_kedai', 'garut', 'Garut', 'Jalan Garut')",
  "INSERT INTO menu_items (id, tenant_id, outlet_id, external_code, category_id, station_id, name, slug) VALUES ('item_1', 'tenant_kedai', 'outlet_garut', 'K1', 'c', 's', 'Kopi Susu', 'kopi-susu')",
];
const sample = {
  id: '9000_test_menu_item_badge',
  sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "test_badge" TEXT NOT NULL DEFAULT \'none\''],
  postgres: ['ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "test_badge" text DEFAULT \'none\' NOT NULL'],
};

/** The build's registry with test-only steps appended, as a later build would ship it. */
function extend(real, ...steps) {
  const all = [...real.CAFE_MIGRATIONS, ...steps];
  const ids = all.map(({ id }) => id);
  return {
    ...real, CAFE_MIGRATIONS: all,
    cafeSchemaVersion: () => real.cafeSchemaVersion(ids),
    initializeSqliteLedger: (tx) => real.initializeSqliteLedger(tx, all),
    migrateSqlite: (tx, version) => real.migrateSqlite(tx, version, all),
    initializePostgresLedger: (client) => real.initializePostgresLedger(client, all),
    migratePostgres: (client) => real.migratePostgres(client, all),
  };
}

function sqliteClient(db) {
  return {
    async transaction(mode) {
      db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
      let open = true;
      return {
        async execute(statement) {
          const { sql, args } = typeof statement === 'string' ? { sql: statement, args: [] } : statement;
          return { rows: JSON.parse(JSON.stringify(db.prepare(sql).all(...args))) };
        },
        async commit() { db.exec('COMMIT'); open = false; },
        async close() { if (open) db.exec('ROLLBACK'); },
      };
    },
  };
}

test('additive gate rejects a registry whose later steps could lose data', () => {
  const registry = (step) => ({ CAFE_MIGRATIONS: [{ id: '0001_baseline', sqlite: ['CREATE TABLE "x" ("id" TEXT)'], postgres: [] }, step] });
  assertAdditiveMigrations(registry(sample), 'sqlite');
  assertAdditiveMigrations(registry(sample), 'postgres');
  for (const sql of [
    'DROP TABLE "menu_items"', 'ALTER TABLE "menu_items" RENAME TO "items"', 'ALTER TABLE "menu_items" ADD COLUMN "x" TEXT NOT NULL',
    'UPDATE "menu_items" SET "name" = \'x\'', 'CREATE TABLE "copy" ("id" TEXT)', 'ALTER TABLE "menu_items" ADD COLUMN "x" TEXT; DROP TABLE "outlets"',
  ]) {
    assert.throws(() => assertAdditiveMigrations(registry({ ...sample, sqlite: [sql] }), 'sqlite'), /non-additive/);
  }
  assert.throws(() => assertAdditiveMigrations(registry({ ...sample, postgres: ['ALTER TABLE "menu_items" ADD COLUMN "x" text'] }), 'postgres'), /non-additive/);
  assert.throws(() => assertAdditiveMigrations({ CAFE_MIGRATIONS: [sample] }, 'sqlite'), /registry is invalid/);
  assert.throws(() => assertAdditiveMigrations(registry({ ...sample, sqlite: [] }), 'sqlite'), /registry is invalid/);
  assert.throws(() => assertAdditiveMigrations({ ...registry(sample), LEGACY_UPGRADES: { old: ['DROP INDEX "x"'] } }, 'sqlite'), /non-additive/);
});

test('Turso initializer adopts a legacy database, applies pending additive steps and refuses newer ledgers', { skip }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const schema = sqliteSchema();
  const db = new DatabaseSync(':memory:');
  const client = sqliteClient(db);
  const version = () => db.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version;
  const ledger = () => db.prepare('SELECT id FROM _tampiloka_migrations ORDER BY id').all().map(row => row.id);
  const columns = () => db.prepare('SELECT name FROM pragma_table_info(?)').all('menu_items').map(row => row.name);
  try {
    // A database initialized by a CLI release before the ledger existed.
    await initializeCatalog(client, { ...owner, schema }, () => catalog);
    assert.equal(version(), real.LEGACY_BASELINE_FINGERPRINT);
    const legacyTables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;

    // Same build with the registry: adopted at the baseline; only the ledger is added.
    const current = { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() };
    await initializeCatalog(client, current);
    assert.equal(version(), real.LEGACY_BASELINE_FINGERPRINT);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n, legacyTables + 1);
    await initializeCatalog(client, current);

    // A later build with one more additive step upgrades in place without touching data.
    const later = extend(real, sample);
    const next = { ...current, migrations: later, schemaVersion: later.cafeSchemaVersion() };
    await initializeCatalog(client, next);
    assert.equal(version(), 'cafe-migrations:' + sample.id);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS, sample.id]);
    assert.deepEqual(db.prepare('SELECT name, test_badge FROM menu_items').all().map(row => ({ ...row })), [{ name: 'Kopi Susu', test_badge: 'none' }]);
    await initializeCatalog(client, next);

    // Rolling back to the older build is refused rather than silently running against a newer schema.
    await assert.rejects(initializeCatalog(client, current), /newer or unknown/);
    // A different project still cannot claim the database.
    await assert.rejects(initializeCatalog(client, { ...next, projectId: 'other' }), /different project/);

    // A non-additive step is refused before anything is executed.
    const unsafe = extend(real, sample, { id: '9001_test_drop', sqlite: ['DROP TABLE "menu_items"'], postgres: ['DROP TABLE "menu_items"'] });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: unsafe, schemaVersion: unsafe.cafeSchemaVersion() }), /non-additive/);
    // A failing step rolls back schema, ledger and owner record together.
    const broken = extend(real, sample, { id: '9001_test_broken', sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "test_more" TEXT', 'ALTER TABLE "missing" ADD COLUMN "x" TEXT'], postgres: sample.postgres });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: broken, schemaVersion: broken.cafeSchemaVersion() }));
    assert.equal(version(), 'cafe-migrations:' + sample.id);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS, sample.id]);
    assert.ok(!columns().includes('test_more'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n, 1);
  } finally {
    db.close();
  }

  // An unledgered database with an unknown fingerprint still needs a reviewed migration.
  const stale = new DatabaseSync(':memory:');
  try {
    await initializeCatalog(sqliteClient(stale), { ...owner, schema: [...schema, 'CREATE TABLE "older" ("id" TEXT)'] }, () => catalog);
    await assert.rejects(initializeCatalog(sqliteClient(stale), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() }), /reviewed schema migration/);
  } finally {
    stale.close();
  }

  // A database from before the baseline indexes is brought to the baseline by its frozen upgrade.
  for (const [fingerprint, statements] of Object.entries(real.LEGACY_UPGRADES)) {
    const older = new DatabaseSync(':memory:');
    try {
      await initializeCatalog(sqliteClient(older), { ...owner, schema: schema.filter(sql => !statements.includes(sql)) }, () => catalog);
      assert.equal(older.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, fingerprint);
      await initializeCatalog(sqliteClient(older), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() });
      assert.equal(older.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, real.cafeSchemaVersion());
      assert.equal(older.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").get().n,
        schema.filter(sql => /^CREATE (UNIQUE )?INDEX/.test(sql)).length);
      assert.equal(older.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n, 1);
    } finally {
      older.close();
    }
  }

  // A fresh database is created at the latest step with its ledger in the same transaction.
  const fresh = new DatabaseSync(':memory:');
  try {
    const later = extend(real, sample);
    const freshSchema = [...schema, ...sample.sqlite];
    await initializeCatalog(sqliteClient(fresh), { ...owner, schema: freshSchema, migrations: later, schemaVersion: later.cafeSchemaVersion() }, () => catalog);
    assert.equal(fresh.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, 'cafe-migrations:' + sample.id);
    assert.deepEqual(fresh.prepare('SELECT id FROM _tampiloka_migrations ORDER BY id').all().map(row => row.id), [...real.CAFE_MIGRATION_IDS, sample.id]);
  } finally {
    fresh.close();
  }
});

test('container entry reports the registry version and keeps the legacy fingerprint at the baseline', { skip }, async (t) => {
  const real = await import(pathToFileURL(registryPath));
  const root = await stageRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'packages'));
  await symlink(core, join(root, 'packages/cafe-core'));
  const result = spawnSync(process.execPath, [join(root, 'tampiloka-start.mjs'), '--schema-version'], {
    env: { PATH: process.env.PATH, DATABASE_PROVIDER: 'turso' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), real.cafeSchemaVersion());
  if (real.CAFE_MIGRATION_IDS.length === 1) assert.equal(result.stdout.trim(), real.LEGACY_BASELINE_FINGERPRINT);
});

test('PostgreSQL adoption records the ledger, applies pending steps and rolls back when the model check fails', { skip }, async () => {
  const require = createRequire(join(core, 'package.json'));
  const { PGlite } = await import(pathToFileURL(require.resolve('@electric-sql/pglite')));
  const real = await import(pathToFileURL(registryPath));
  const client = new PGlite();
  const query = async (sql) => (await client.query(sql)).rows;
  const columns = async () => (await query("SELECT column_name FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'test_badge'")).length;
  try {
    for (const statement of real.CAFE_MIGRATIONS.flatMap(({ postgres }) => postgres)) await client.exec(statement);
    for (const statement of catalog) await client.exec(statement);
    const binding = { ...owner, schemaVersion: 'postgresql:v1:current' };
    await verifyPostgresCatalog(client, binding, async () => {}, { adopt: true, migrations: real });
    assert.deepEqual((await query('SELECT id FROM _tampiloka_migrations ORDER BY id')).map(row => row.id), [...real.CAFE_MIGRATION_IDS]);
    assert.equal((await query('SELECT schema_version FROM tampiloka_cafe_owner'))[0].schema_version, 'postgresql:v1:current');

    const later = extend(real, sample);
    const next = { ...binding, schemaVersion: 'postgresql:v1:next' };
    await assert.rejects(verifyPostgresCatalog(client, next, async () => { throw new Error('model mismatch'); }, { adopt: true, migrations: later }), /model mismatch/);
    assert.equal(await columns(), 0);
    assert.deepEqual((await query('SELECT id FROM _tampiloka_migrations ORDER BY id')).map(row => row.id), [...real.CAFE_MIGRATION_IDS]);

    await verifyPostgresCatalog(client, next, async () => { assert.equal(await columns(), 1); }, { adopt: true, migrations: later });
    assert.equal((await query('SELECT schema_version FROM tampiloka_cafe_owner'))[0].schema_version, 'postgresql:v1:next');
    assert.deepEqual((await query('SELECT name, test_badge FROM menu_items')), [{ name: 'Kopi Susu', test_badge: 'none' }]);
    await verifyPostgresCatalog(client, next, async () => {}, {});
    await assert.rejects(verifyPostgresCatalog(client, binding, async () => {}, { adopt: true, migrations: real }), /newer or unknown/);
  } finally {
    await client.close();
  }
});
