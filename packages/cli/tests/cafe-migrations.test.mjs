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
const {
  CafeDatabaseError, assertAdditiveMigrations, initializeCatalog, sqliteReferenceSchema, startupFailureMessage,
} = await import(pathToFileURL(join(runtime, 'tampiloka-initialize.mjs')));
const { verifyPostgresCatalog } = await import(pathToFileURL(join(runtime, 'tampiloka-postgres.mjs')));

// Uses the sibling tampiloka-cafe checkout (or CAFE_TEST_CAFE_SOURCE) so the CLI
// is exercised against the real migration registry it will load at deploy time.
const cafeSource = resolve(process.env.CAFE_TEST_CAFE_SOURCE ?? fileURLToPath(new URL('../../../../tampiloka-cafe', import.meta.url)));
const core = join(cafeSource, 'packages/cafe-core');
const registryPath = join(core, 'src/db/migrations/index.ts');
const skip = !process.features.typescript ? 'requires Node.js TypeScript type stripping'
  : !existsSync(registryPath) || !existsSync(join(core, 'node_modules')) ? 'requires an installed tampiloka-cafe checkout with src/db/migrations' : false;
const requireCore = createRequire(join(core, 'package.json'));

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
    ...real, CAFE_MIGRATIONS: all, ids,
    cafeSchemaVersion: () => real.cafeSchemaVersion(ids),
    initializeSqliteLedger: (tx) => real.initializeSqliteLedger(tx, all),
    inspectSqlite: (tx, version) => real.inspectSqlite(tx, version, all),
    migrateSqlite: (tx, version) => real.migrateSqlite(tx, version, all),
    initializePostgresLedger: (client) => real.initializePostgresLedger(client, all),
    migratePostgres: (client) => real.migratePostgres(client, all),
  };
}

/**
 * node:sqlite stand-in for the libSQL client that counts write transactions.
 * `beforeWrite` runs once, between the read plan and the write transaction,
 * to simulate another writer committing in that gap.
 */
function sqliteClient(db, { beforeWrite } = {}) {
  const client = {
    writes: 0,
    async transaction(mode) {
      if (mode === 'write') {
        client.writes += 1;
        const hook = beforeWrite;
        beforeWrite = undefined;
        if (hook) await hook();
      }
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
  return client;
}

test('additive gate rejects a registry whose later steps could lose data', () => {
  const registry = (step) => ({ CAFE_MIGRATIONS: [{ id: '0001_baseline', sqlite: ['CREATE TABLE "x" ("id" TEXT)'], postgres: [] }, step] });
  assertAdditiveMigrations(registry(sample), 'sqlite');
  assertAdditiveMigrations(registry(sample), 'postgres');
  assertAdditiveMigrations(registry({ ...sample, sqlite: ['CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY, "item_id" TEXT REFERENCES "menu_items" ("id") ON DELETE CASCADE ON UPDATE RESTRICT)'] }), 'sqlite');
  for (const sql of [
    'DROP TABLE "menu_items"', 'ALTER TABLE "menu_items" RENAME TO "items"', 'ALTER TABLE "menu_items" ADD COLUMN "x" TEXT NOT NULL',
    'UPDATE "menu_items" SET "name" = \'x\'', 'CREATE TABLE "copy" ("id" TEXT)', 'ALTER TABLE "menu_items" ADD COLUMN "x" TEXT; DROP TABLE "outlets"',
  ]) {
    assert.throws(() => assertAdditiveMigrations(registry({ ...sample, sqlite: [sql] }), 'sqlite'), /non-additive/);
  }
  for (const pg of [
    'ALTER TABLE "menu_items" ADD COLUMN "x" text',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "uid" uuid DEFAULT gen_random_uuid() NOT NULL',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "seen" timestamp DEFAULT now()',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "twice" integer GENERATED ALWAYS AS ("prep_minutes" * 2) STORED',
  ]) {
    assert.throws(() => assertAdditiveMigrations(registry({ ...sample, postgres: [pg] }), 'postgres'), /non-additive/);
  }
  for (const pg of [
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "x" text, ALTER COLUMN "name" TYPE integer',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "x" text DEFAULT \'a\', ADD COLUMN "y" text NOT NULL',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "x" serial',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "x" bigserial',
    'ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "x" text ADD CONSTRAINT "c" CHECK ("x" <> \'\')',
  ]) {
    assert.throws(() => assertAdditiveMigrations(registry({ ...sample, postgres: [pg] }), 'postgres'), /non-additive/);
  }
  for (const sql of ['ALTER TABLE "menu_items" ADD COLUMN "x" TEXT, ADD COLUMN "y" TEXT NOT NULL', 'ALTER TABLE "menu_items" ADD COLUMN "x" serial']) {
    assert.throws(() => assertAdditiveMigrations(registry({ ...sample, sqlite: [sql] }), 'sqlite'), /non-additive/);
  }
  assertAdditiveMigrations(registry({ ...sample, sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "x" TEXT NOT NULL DEFAULT \'a,b\' CHECK ("x" IN (\'a,b\', \'c\'))'] }), 'sqlite');
  assert.throws(() => assertAdditiveMigrations({ CAFE_MIGRATIONS: [sample] }, 'sqlite'), /registry is invalid/);
  assert.throws(() => assertAdditiveMigrations(registry({ ...sample, sqlite: [] }), 'sqlite'), /registry is invalid/);
  assert.throws(() => assertAdditiveMigrations({ ...registry(sample), LEGACY_UPGRADES: { old: ['DROP INDEX "x"'] } }, 'sqlite'), /non-additive/);
});

test('startup failures show only fixed Tampiloka messages', () => {
  assert.equal(startupFailureMessage(new CafeDatabaseError('Cafe database belongs to a different project or outlet')),
    'Cafe POS startup failed: Cafe database belongs to a different project or outlet');
  const migration = Object.assign(new Error('Duplicate rows block index cash_shifts_outlet_open_unique; resolve the duplicates, then deploy again'), { name: 'CafeMigrationError' });
  assert.match(startupFailureMessage(migration), /^Cafe POS startup failed: Duplicate rows block index cash_shifts_outlet_open_unique/);
  assert.equal(startupFailureMessage(Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' })),
    'Cafe POS startup failed: Cafe database is locked by another writer; run the deploy again');
  assert.equal(startupFailureMessage(new Error('database is locked')), 'Cafe POS startup failed: Cafe database is locked by another writer; run the deploy again');
  const leaky = new Error('connect failed for libsql://db.example.test?authToken=secret-value');
  assert.doesNotMatch(startupFailureMessage(leaky), /secret-value|libsql/);
  assert.match(startupFailureMessage(leaky), /Check the staging database ownership/);
});

test('Turso initializer adopts, migrates, verifies structure, reads first and accepts a newer additive ledger', { skip }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const { createClient } = requireCore('@libsql/client');
  const schema = sqliteSchema();
  const reference = (migrations, statements = schema) => () => sqliteReferenceSchema(createClient, statements, migrations);
  const db = new DatabaseSync(':memory:');
  const client = sqliteClient(db);
  const read = async (sql, args) => JSON.parse(JSON.stringify(db.prepare(sql).all(...args)));
  const version = () => db.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version;
  const ledger = () => db.prepare('SELECT id FROM _tampiloka_migrations ORDER BY id').all().map(row => row.id);
  const columns = () => db.prepare('SELECT name FROM pragma_table_info(?)').all('menu_items').map(row => row.name);
  try {
    // A database initialized by a CLI release before the ledger existed.
    await initializeCatalog(client, { ...owner, schema }, () => catalog);
    assert.equal(version(), real.LEGACY_BASELINE_FINGERPRINT);

    // Same build with the registry: adopted at the baseline under a write lock; only the ledger is added.
    const current = { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion(), referenceSchema: reference(real) };
    client.writes = 0;
    await initializeCatalog(client, current);
    assert.equal(client.writes, 1);
    assert.equal(version(), real.LEGACY_BASELINE_FINGERPRINT);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS]);
    // Later boots of the same build need no write transaction.
    await initializeCatalog(client, current);
    assert.equal(client.writes, 1);

    // A later build with one more additive step upgrades in place without touching data.
    const later = extend(real, sample);
    const next = { ...current, migrations: later, schemaVersion: later.cafeSchemaVersion(), referenceSchema: reference(later, [...schema, ...sample.sqlite]) };
    await initializeCatalog(client, next);
    assert.equal(client.writes, 2);
    assert.equal(version(), 'cafe-migrations:' + sample.id);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS, sample.id]);
    assert.deepEqual(db.prepare('SELECT name, test_badge FROM menu_items').all().map(row => ({ ...row })), [{ name: 'Kopi Susu', test_badge: 'none' }]);

    // The upload of that build then fails: the older build keeps booting and serving with no
    // write, no lowered owner version, and Worker readiness still satisfied.
    await initializeCatalog(client, current);
    assert.equal(client.writes, 2);
    assert.equal(version(), 'cafe-migrations:' + sample.id);
    assert.equal(await real.schemaSatisfiesBuild(read, version()), true);
    assert.equal(await real.schemaSatisfiesBuild(read, version(), later.ids), true);

    // A different project still cannot claim the database.
    await assert.rejects(initializeCatalog(client, { ...next, projectId: 'other' }), /different project/);

    // A non-additive step is refused before anything is executed.
    const unsafe = extend(real, sample, { id: '9001_test_drop', sqlite: ['DROP TABLE "menu_items"'], postgres: ['DROP TABLE "menu_items"'] });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: unsafe, schemaVersion: unsafe.cafeSchemaVersion() }), /non-additive/);
    // A failing step rolls back schema, ledger and owner record together.
    const broken = extend(real, sample, { id: '9001_test_broken', sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "test_more" TEXT', 'ALTER TABLE "missing" ADD COLUMN "x" TEXT'], postgres: sample.postgres });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: broken, schemaVersion: broken.cafeSchemaVersion() }));
    // A structure that drifted from the model is refused after migrating, and rolled back.
    const third = extend(real, sample, { id: '9001_test_rank', sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "test_rank" INTEGER'], postgres: ['ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "test_rank" integer'] });
    db.exec('ALTER TABLE menu_items ADD COLUMN stray TEXT');
    await assert.rejects(initializeCatalog(client, {
      ...next, migrations: third, schemaVersion: third.cafeSchemaVersion(),
      referenceSchema: reference(third, [...schema, ...sample.sqlite, ...third.CAFE_MIGRATIONS.at(-1).sqlite]),
    }), /schema does not match this build after migrating: column menu_items.stray is not in this build/);
    assert.equal(version(), 'cafe-migrations:' + sample.id);
    assert.deepEqual(ledger(), [...real.CAFE_MIGRATION_IDS, sample.id]);
    assert.ok(!columns().includes('test_more') && !columns().includes('test_rank'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n, 1);
  } finally {
    db.close();
  }

  // An unledgered database with an unknown fingerprint still needs a reviewed migration.
  const stale = new DatabaseSync(':memory:');
  try {
    await initializeCatalog(sqliteClient(stale), { ...owner, schema: [...schema, 'CREATE TABLE "older" ("id" TEXT)'] }, () => catalog);
    await assert.rejects(initializeCatalog(sqliteClient(stale), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() }), /unknown schema fingerprint/);
  } finally {
    stale.close();
  }

  // A database from before the baseline indexes is brought to the baseline by its frozen upgrade.
  for (const [fingerprint, statements] of Object.entries(real.LEGACY_UPGRADES)) {
    const older = new DatabaseSync(':memory:');
    try {
      await initializeCatalog(sqliteClient(older), { ...owner, schema: schema.filter(sql => !statements.includes(sql)) }, () => catalog);
      assert.equal(older.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, fingerprint);
      await initializeCatalog(sqliteClient(older), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion(), referenceSchema: reference(real) });
      assert.equal(older.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, real.cafeSchemaVersion());
      assert.equal(older.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n, 1);
    } finally {
      older.close();
    }
  }

  // A fresh database is created at the latest step with its ledger in the same transaction.
  const fresh = new DatabaseSync(':memory:');
  try {
    const later = extend(real, sample);
    await initializeCatalog(sqliteClient(fresh), { ...owner, schema: [...schema, ...sample.sqlite], migrations: later, schemaVersion: later.cafeSchemaVersion() }, () => catalog);
    assert.equal(fresh.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version, 'cafe-migrations:' + sample.id);
    assert.deepEqual(fresh.prepare('SELECT id FROM _tampiloka_migrations ORDER BY id').all().map(row => row.id), [...real.CAFE_MIGRATION_IDS, sample.id]);
  } finally {
    fresh.close();
  }
});

test('Turso initializer works against a real libSQL file database', { skip }, async (t) => {
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const { createClient } = requireCore('@libsql/client');
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-libsql-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = pathToFileURL(join(directory, 'cafe.db')).href;
  const schema = sqliteSchema();
  const later = extend(real, sample);
  const binding = {
    ...owner, schema: [...schema, ...sample.sqlite], migrations: later, schemaVersion: later.cafeSchemaVersion(),
    referenceSchema: () => sqliteReferenceSchema(createClient, [...schema, ...sample.sqlite], later),
  };
  const open = () => { const client = createClient({ url }); t.after(() => client.close()); return client; };
  // Legacy initialization, then a later build's deploy and a reboot of each build.
  await initializeCatalog(open(), { ...owner, schema }, () => catalog);
  await initializeCatalog(open(), binding);
  await initializeCatalog(open(), binding);
  await initializeCatalog(open(), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() });
  const check = open();
  assert.equal((await check.execute('SELECT schema_version FROM tampiloka_cafe_owner')).rows[0].schema_version, 'cafe-migrations:' + sample.id);
  assert.deepEqual((await check.execute('SELECT id FROM _tampiloka_migrations ORDER BY id')).rows.map(row => row.id), [...real.CAFE_MIGRATION_IDS, sample.id]);
  assert.equal((await check.execute('SELECT test_badge FROM menu_items')).rows[0].test_badge, 'none');
});

test('the write transaction re-validates when another writer commits after the read plan', { skip }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const { createClient } = requireCore('@libsql/client');
  const schema = sqliteSchema();
  const later = extend(real, sample);
  const third = { id: '9001_test_rank', sqlite: ['ALTER TABLE "menu_items" ADD COLUMN "test_rank" INTEGER'], postgres: ['ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "test_rank" integer'] };
  const newest = extend(real, sample, third);
  const binding = (migrations, statements) => {
    let checks = 0;
    return {
      ...owner, schema: statements, migrations, schemaVersion: migrations.cafeSchemaVersion(),
      referenceSchema: () => { checks += 1; return sqliteReferenceSchema(createClient, statements, migrations); },
      checks: () => checks,
    };
  };
  async function adopted() {
    const db = new DatabaseSync(':memory:');
    await initializeCatalog(sqliteClient(db), { ...owner, schema }, () => catalog);
    await initializeCatalog(sqliteClient(db), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() });
    return db;
  }
  const state = (db) => ({
    version: db.prepare('SELECT schema_version FROM tampiloka_cafe_owner').get().schema_version,
    ledger: db.prepare('SELECT id FROM _tampiloka_migrations ORDER BY id').all().map(row => row.id),
  });

  // Another deploy of the same build wins the race: the write transaction applies nothing.
  const same = await adopted();
  try {
    const next = binding(later, [...schema, ...sample.sqlite]);
    const client = sqliteClient(same, { beforeWrite: () => initializeCatalog(sqliteClient(same), next) });
    await initializeCatalog(client, next);
    assert.deepEqual(state(same), { version: 'cafe-migrations:' + sample.id, ledger: [...real.CAFE_MIGRATION_IDS, sample.id] });
  } finally {
    same.close();
  }

  // A newer build wins the race: the ledger is ahead, nothing is applied or lowered, and the
  // structural check inside the write transaction accepts the newer additive column.
  const ahead = await adopted();
  try {
    const next = binding(later, [...schema, ...sample.sqlite]);
    const winner = binding(newest, [...schema, ...sample.sqlite, ...third.sqlite]);
    const client = sqliteClient(ahead, { beforeWrite: () => initializeCatalog(sqliteClient(ahead), winner) });
    await initializeCatalog(client, next);
    assert.equal(client.writes, 1);
    assert.equal(next.checks(), 1);
    assert.deepEqual(state(ahead), { version: 'cafe-migrations:' + third.id, ledger: [...real.CAFE_MIGRATION_IDS, sample.id, third.id] });
  } finally {
    ahead.close();
  }

  // The owner changes in the gap: the write transaction re-checks ownership and refuses.
  const claimed = await adopted();
  try {
    const next = binding(later, [...schema, ...sample.sqlite]);
    const client = sqliteClient(claimed, { beforeWrite: async () => { claimed.exec("UPDATE tampiloka_cafe_owner SET project_id = 'other'"); } });
    await assert.rejects(initializeCatalog(client, next), /different project/);
    assert.deepEqual(state(claimed).ledger, [...real.CAFE_MIGRATION_IDS]);
  } finally {
    claimed.close();
  }
});

test('Turso initializer under SQLITE_BUSY changes nothing and a rerun succeeds', { skip }, async (t) => {
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const { createClient } = requireCore('@libsql/client');
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-busy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = pathToFileURL(join(directory, 'cafe.db')).href;
  const open = () => { const client = createClient({ url }); t.after(() => client.close()); return client; };
  const schema = sqliteSchema();
  await initializeCatalog(open(), { ...owner, schema }, () => catalog);
  await initializeCatalog(open(), { ...owner, schema, migrations: real, schemaVersion: real.cafeSchemaVersion() });
  const later = extend(real, sample);
  const next = { ...owner, schema: [...schema, ...sample.sqlite], migrations: later, schemaVersion: later.cafeSchemaVersion() };

  const holder = open();
  const held = await holder.transaction('write');
  await held.execute('SELECT 1');
  let failure;
  await assert.rejects(initializeCatalog(open(), next), (error) => { failure = error; return /BUSY|locked/i.test(`${error.code} ${error.message}`); });
  assert.equal(startupFailureMessage(failure), 'Cafe POS startup failed: Cafe database is locked by another writer; run the deploy again');
  held.close();

  const check = open();
  assert.deepEqual((await check.execute('SELECT id FROM _tampiloka_migrations ORDER BY id')).rows.map(row => row.id), [...real.CAFE_MIGRATION_IDS]);
  await initializeCatalog(open(), next);
  assert.deepEqual((await check.execute('SELECT id FROM _tampiloka_migrations ORDER BY id')).rows.map(row => row.id), [...real.CAFE_MIGRATION_IDS, sample.id]);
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
  const { PGlite } = await import(pathToFileURL(requireCore.resolve('@electric-sql/pglite')));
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
    // An older build never adopts a PostgreSQL database that is ahead, so its owner version is never lowered.
    await assert.rejects(verifyPostgresCatalog(client, binding, async () => {}, { adopt: true, migrations: real }), /ahead of this build/);
    assert.equal((await query('SELECT schema_version FROM tampiloka_cafe_owner'))[0].schema_version, 'postgresql:v1:next');
  } finally {
    await client.close();
  }
});
