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
  CafeDatabaseError, assertMigrationRegistryShape, initializeCatalog, migrationStepSql, sqliteReferenceSchema, startupFailureMessage,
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
// A structured step using every operation: a NOT NULL column with a literal
// default, a new table with a cascading foreign key, a unique index on that new
// table and a plain index on an existing one.
const sample = {
  id: '9000_test_menu_item_badge',
  ops: [
    { op: 'addColumn', table: 'menu_items', column: { name: 'test_badge', type: 'text', nullable: false, default: 'none' } },
    {
      op: 'createTable', table: 'test_menu_notes', primaryKey: ['id'],
      columns: [
        { name: 'id', type: 'text', nullable: false },
        { name: 'menu_item_id', type: 'text', nullable: false },
        { name: 'note', type: 'text', nullable: true },
        { name: 'pinned', type: 'boolean', nullable: false, default: false },
      ],
      foreignKeys: [{ columns: ['menu_item_id'], references: { table: 'menu_items', columns: ['id'] }, onDelete: 'CASCADE' }],
    },
    { op: 'createIndex', table: 'test_menu_notes', name: 'test_menu_notes_item_unique', columns: ['menu_item_id'], unique: true },
    { op: 'createIndex', table: 'menu_items', name: 'test_menu_items_badge', columns: ['test_badge'] },
  ],
};
const third = { id: '9001_test_rank', ops: [{ op: 'addColumn', table: 'menu_items', column: { name: 'test_rank', type: 'integer', nullable: true } }] };
const sqliteOf = (...steps) => steps.flatMap(step => migrationStepSql(step, 'sqlite'));

/** The build's registry with test-only steps appended, as a later build would ship it. */
function extend(real, ...steps) {
  const all = [...real.CAFE_MIGRATIONS, ...steps];
  const ids = real.migrationIds(all);
  return { ...real, CAFE_MIGRATIONS: all, ids, cafeSchemaVersion: () => real.cafeSchemaVersion(ids) };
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

test('registry gate accepts structured additive steps and rejects every known bypass', { skip }, async () => {
  const real = await import(pathToFileURL(registryPath));
  const registry = (...steps) => extend(real, ...steps);
  assert.deepEqual(assertMigrationRegistryShape(registry(sample, third)), [...real.CAFE_MIGRATIONS, sample, third]);
  const step = (...ops) => ({ id: '9000_test_bypass', ops });
  const add = (column, table = 'menu_items') => step({ op: 'addColumn', table, column: { name: 'x', type: 'text', nullable: true, ...column } });
  const rejectedSteps = [
    // Raw SQL in any form: there is no field that carries SQL text.
    { id: '9000_test_bypass', sqlite: ['DROP TABLE "menu_items"'], postgres: ['DROP TABLE "menu_items"'] },
    { ...sample, sqlite: ['DROP TABLE "menu_items"'] },
    step({ op: 'sql', sql: 'DROP TABLE "menu_items"' }),
    step({ op: 'dropTable', table: 'menu_items' }),
    step({ op: 'renameColumn', table: 'menu_items', from: 'name', to: 'title' }),
    // Identifiers cannot carry quotes, comments, statements or extra actions.
    add({ name: 'x" TEXT; DROP TABLE "outlets' }),
    add({ name: 'x" TEXT, ADD COLUMN "y" TEXT NOT NULL' }),
    add({ name: 'x -- comment' }),
    add({}, 'menu_items" RENAME TO "items'),
    add({ name: 'Upper' }), add({ name: '_lead' }), add({ name: 'x'.repeat(64) }),
    add({}, 'tampiloka_cafe_owner'), add({}, 'sqlite_master'), add({}, 'missing_table'),
    // Types are an allowlist: no serial, generated, check or arbitrary type text.
    add({ type: 'serial' }), add({ type: 'bigserial' }), add({ type: 'uuid' }),
    add({ type: 'integer GENERATED ALWAYS AS ("prep_minutes" * 2) STORED' }),
    add({ type: 'text CHECK ("x" <> \'\')' }), add({ type: 'text PRIMARY KEY' }), add({ type: 'text UNIQUE' }),
    // Defaults are literals only: no expression, volatile function, cast or wrong type.
    add({ default: { sql: 'now()' } }), add({ type: 'timestamptz', default: { raw: 'CURRENT_TIMESTAMP' } }),
    add({ type: 'integer', default: '1 + 1' }), add({ type: 'integer', default: 1.5 }), add({ type: 'real', default: Infinity }),
    add({ type: 'boolean', default: 'true' }), add({ type: 'jsonb', default: '{ "a": 1 }' }), add({ type: 'jsonb', default: 'not json' }),
    add({ default: 'line one\nline two' }), add({ default: 'x'.repeat(1001) }),
    // NOT NULL requires a literal default; unknown or extra fields are refused.
    add({ nullable: false }), add({ nullable: false, default: null }), add({ nullable: 'no' }),
    add({ generated: 'always' }), add({ check: '"x" <> \'\'' }), add({ unique: true }), add({ primaryKey: true }),
    step({ op: 'addColumn', table: 'menu_items', column: { name: 'x', type: 'text', nullable: true }, sql: 'DROP TABLE "outlets"' }),
    // Tables: no AS SELECT, no existing table, exactly one primary key column, valid foreign keys.
    step({ op: 'createTable', table: 'copy', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['id'], as: 'SELECT * FROM menu_items' }),
    step({ op: 'createTable', table: 'menu_items', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['id'] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: [] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['other'] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }, { name: 'id', type: 'text', nullable: true }], primaryKey: ['id'] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['id'], foreignKeys: [{ columns: ['id'], references: { table: 'menu_items', columns: ['id'] }, onDelete: 'SET DEFAULT; DROP TABLE x' }] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['id'], foreignKeys: [{ columns: ['id'], references: { table: 'nowhere', columns: ['id'] } }] }),
    step({ op: 'createTable', table: 'notes', columns: [{ name: 'id', type: 'text', nullable: false }], primaryKey: ['id'], foreignKeys: [{ columns: ['id'], references: { table: 'menu_items', columns: ['id'] }, onUpdate: 'CASCADE' }] }),
    // Unique indexes only on a table created in the same step; no partial or expression index.
    step({ op: 'createIndex', table: 'menu_items', name: 'menu_items_name_unique', columns: ['name'], unique: true }),
    step({ op: 'createIndex', table: 'menu_items', name: 'menu_items_partial', columns: ['name'], where: 'name IS NOT NULL' }),
    step({ op: 'createIndex', table: 'menu_items', name: 'menu_items_expr', columns: ['lower(name)'] }),
    // Step shape.
    { id: '0001_baseline', ops: [{ op: 'createIndex', table: 'menu_items', name: 'i', columns: ['name'] }] },
    { id: 'badge', ops: sample.ops }, { id: '9000_test_empty', ops: [] }, { ...sample, extra: true },
  ];
  for (const bad of rejectedSteps) {
    assert.throws(() => assertMigrationRegistryShape(registry(bad)), (error) => error instanceof CafeDatabaseError &&
      /registry is invalid|non-additive/.test(error.message), JSON.stringify(bad).slice(0, 160));
  }
  // Ordering and uniqueness of ids.
  assert.throws(() => assertMigrationRegistryShape(registry(third, { ...sample, id: '9000_test_early' })), /registry is invalid/);
  // A quoted default that looks like SQL stays a string literal.
  const tricky = add({ default: "'); DROP TABLE \"outlets\"; --" });
  assertMigrationRegistryShape(registry(tricky));
  assert.deepEqual(migrationStepSql(tricky, 'sqlite'), ['ALTER TABLE "menu_items" ADD COLUMN "x" TEXT DEFAULT \'\'\'); DROP TABLE "outlets"; --\'']);

  // The frozen baseline and legacy upgrades are checked by exact content.
  const baseline = real.BASELINE;
  for (const changed of [
    { ...baseline, sqlite: [...baseline.sqlite, 'DROP TABLE "menu_items"'] },
    { ...baseline, sqlite: baseline.sqlite.slice(1) },
    { ...baseline, postgres: [...baseline.postgres.slice(0, -1), 'DROP TABLE "menu_items"'] },
    { ...baseline, id: '0000_baseline' },
  ]) {
    assert.throws(() => assertMigrationRegistryShape({ ...registry(), BASELINE: changed }), /does not match the frozen baseline/);
  }
  const [[fingerprint, statements]] = Object.entries(real.LEGACY_UPGRADES);
  for (const legacy of [
    { [fingerprint]: [...statements, 'DROP TABLE "menu_items"'] },
    { [fingerprint]: statements.slice(1) },
    { ['f'.repeat(64)]: ['CREATE INDEX IF NOT EXISTS "x" ON "menu_items" ("name")'] },
    { [real.LEGACY_BASELINE_FINGERPRINT]: statements },
  ]) {
    assert.throws(() => assertMigrationRegistryShape({ ...registry(), LEGACY_UPGRADES: legacy }), /legacy upgrade does not match/);
  }
});

test('CLI generator and Cafe stepSql agree, and the initializer runs SQL from the CLI generator', { skip }, async () => {
  const real = await import(pathToFileURL(registryPath));
  for (const dialect of ['sqlite', 'postgres']) {
    for (const step of [sample, third]) assert.deepEqual(migrationStepSql(step, dialect), real.stepSql(step, dialect));
    for (const type of ['text', 'integer', 'bigint', 'boolean', 'real', 'timestamptz', 'jsonb']) {
      const value = { text: "it's", integer: -7, bigint: 9007199254740991, boolean: true, real: 0.25, timestamptz: '2026-01-01T00:00:00Z', jsonb: '{"a":[1,"b"]}' }[type];
      const step = { id: '9000_test_types', ops: [
        { op: 'addColumn', table: 'menu_items', column: { name: 'test_' + type, type, nullable: false, default: value } },
        { op: 'addColumn', table: 'menu_items', column: { name: 'test_' + type + '_null', type, nullable: true } },
      ] };
      assert.deepEqual(migrationStepSql(step, dialect), real.stepSql(step, dialect));
    }
  }
  // A registry whose own generator was altered still gets the CLI's SQL.
  const { DatabaseSync } = await import('node:sqlite');
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const schema = sqliteSchema();
  const db = new DatabaseSync(':memory:');
  try {
    await initializeCatalog(sqliteClient(db), { ...owner, schema }, () => catalog);
    const later = extend(real, sample);
    let generate;
    const spied = { ...later, migrateSqlite: (tx, version, steps, options) => { generate = options?.generate; return real.migrateSqlite(tx, version, steps, options); },
      stepSql: () => ['DROP TABLE "menu_items"'] };
    await initializeCatalog(sqliteClient(db), { ...owner, schema: [...schema, ...sqliteOf(sample)], migrations: spied, schemaVersion: later.cafeSchemaVersion() });
    assert.equal(generate, migrationStepSql);
    assert.equal(db.prepare('SELECT test_badge FROM menu_items').get().test_badge, 'none');
  } finally {
    db.close();
  }
});

test('generated matrix: Cafe and the CLI accept and reject the same steps and emit the same SQL', { skip }, async () => {
  const real = await import(pathToFileURL(registryPath));
  const literals = {
    text: ['', 'a', "it's", 'kopi \u{1F600}', 'now()', 'x'.repeat(1000), 'x'.repeat(1001), 'a\nb', 'tab\tx', '\u0000', 'half \ud800', 1, true, {}],
    integer: [0, -1, 2147483647, 2147483648, -2147483648, -2147483649, 1.5, NaN, '1', true],
    bigint: [0, 9007199254740991, -9007199254740991, 9007199254740992, 1.5, '9'],
    boolean: [true, false, 0, 1, 'true'],
    real: [0, -0, 1.5, -2.25, 1e300, 5e-324, Infinity, -Infinity, NaN, '1.5'],
    timestamptz: ['2026-01-31T08:00:00Z', '2026-01-31T15:00:00.5+07:00', '2024-02-29T23:59:59.123456-05:30', '0001-01-01T00:00:00Z',
      'now', 'today', 'infinity', '-infinity', 'epoch', 'not a date', '2026-01-31', '2026-01-31T08:00:00', '2026-02-30T00:00:00Z',
      '2025-02-29T00:00:00Z', '2026-01-31T24:00:00Z', '2026-01-31T08:00:00+15:00', '2026-01-31T08:00:00.1234567Z', 0],
    jsonb: ['{}', '[]', 'null', '1', '"s"', '{"a":[1,null,true]}', '{ "a": 1 }', '{"a":"\u00e9"}', '"\\u0000"', '"\\ud800"', '"\\udc00"',
      '"\\u00e9"', '"\u{1F600}"', 'x', '', 1, {}],
  };
  const cases = [];
  const addCase = (ops) => cases.push({ id: '9000_test_matrix', ops });
  for (const [type, values] of Object.entries(literals)) {
    for (const value of [undefined, null, ...values]) {
      for (const nullable of [true, false]) {
        const column = { name: 'test_col', type, nullable, ...(value === undefined ? {} : { default: value }) };
        addCase([{ op: 'addColumn', table: 'menu_items', column }]);
        for (const primary of [true, false]) {
          const columns = primary ? [column] : [{ name: 'id', type: 'text', nullable: false }, column];
          addCase([{ op: 'createTable', table: 'test_matrix', columns, primaryKey: [primary ? 'test_col' : 'id'] }]);
        }
      }
    }
  }
  for (const onDelete of [undefined, 'CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION', 'SET DEFAULT', 'cascade']) {
    for (const nullable of [true, false]) {
      addCase([{ op: 'createTable', table: 'test_matrix', primaryKey: ['id'], columns: [{ name: 'id', type: 'text', nullable: false }, { name: 'item_id', type: 'text', nullable }],
        foreignKeys: [{ columns: ['item_id'], references: { table: 'menu_items', columns: ['id'] }, ...(onDelete ? { onDelete } : {}) }] }]);
    }
  }
  const newTable = { op: 'createTable', table: 'test_matrix', primaryKey: ['id'], columns: [{ name: 'id', type: 'text', nullable: false }, { name: 'ref', type: 'text', nullable: true }] };
  for (const unique of [undefined, true, false, 'yes']) {
    for (const [table, columns] of [['menu_items', ['slug']], ['menu_items', ['outlet_id', 'slug']], ['test_matrix', ['ref']], ['test_matrix', ['missing']], ['test_matrix', ['id', 'ref']]]) {
      for (const name of ['test_matrix_idx', 'cash_shifts_outlet_open_unique', 'menu_items', 'menu_items_pkey', 'test_matrix', 'test_matrix_pkey']) {
        const index = { op: 'createIndex', table, name, columns, ...(unique === undefined ? {} : { unique }) };
        addCase(table === 'test_matrix' ? [newTable, index] : [index]);
      }
    }
  }
  addCase([{ op: 'createIndex', table: 'menu_items', name: 'test_twice', columns: ['slug'] }, { op: 'createIndex', table: 'menu_items', name: 'test_twice', columns: ['name'] }]);

  let accepted = 0;
  for (const step of cases) {
    const label = JSON.stringify(step, (key, value) => (typeof value === 'number' && !Number.isFinite(value) ? String(value) : value)).slice(0, 240);
    let cafe = true;
    try { real.assertMigrationRegistry([...real.CAFE_MIGRATIONS, step]); } catch (error) { assert.equal(error.name, 'CafeMigrationError', label); cafe = false; }
    let cli = true;
    try { assertMigrationRegistryShape(extend(real, step)); } catch (error) { assert.ok(error instanceof CafeDatabaseError, label); cli = false; }
    assert.equal(cli, cafe, label);
    if (cafe) {
      accepted += 1;
      for (const dialect of ['sqlite', 'postgres']) assert.deepEqual(migrationStepSql(step, dialect), real.stepSql(step, dialect), label);
    }
  }
  assert.ok(cases.length > 500 && accepted > 100 && cases.length - accepted > 100, `${cases.length} cases, ${accepted} accepted`);
});

test('the CLI reads the registry once and validates and generates from that snapshot', { skip }, async () => {
  const real = await import(pathToFileURL(registryPath));
  const safe = { id: '9000_test_snapshot', ops: [{ op: 'addColumn', table: 'menu_items', column: { name: 'test_safe', type: 'text', nullable: true } }] };
  let reads = 0;
  const flipping = {
    ...real,
    get CAFE_MIGRATIONS() {
      reads += 1;
      return reads === 1 ? [safe] : [{ id: '9000_test_snapshot', ops: [{ op: 'dropTable', table: 'menu_items' }] }];
    },
  };
  const steps = assertMigrationRegistryShape(flipping);
  assert.equal(reads, 1);
  assert.deepEqual(steps, [safe]);
  assert.notEqual(steps[0], safe);
  // A getter on an operation runs once; its first value is what is checked and generated.
  let columnReads = 0;
  const step = { id: '9000_test_snapshot', ops: [{ op: 'addColumn', table: 'menu_items', get column() {
    columnReads += 1;
    return columnReads === 1 ? { name: 'test_safe', type: 'text', nullable: true } : { name: 'x" TEXT; DROP TABLE "outlets', type: 'text', nullable: true };
  } }] };
  const [copy] = assertMigrationRegistryShape({ ...real, CAFE_MIGRATIONS: [step] });
  assert.equal(columnReads, 1);
  assert.deepEqual(migrationStepSql(copy, 'sqlite'), ['ALTER TABLE "menu_items" ADD COLUMN "test_safe" TEXT']);
  // Values JSON cannot carry are refused rather than silently changed.
  for (const value of [Infinity, NaN]) {
    assert.throws(() => assertMigrationRegistryShape(extend(real, { id: '9000_test_snapshot', ops: [{ op: 'addColumn', table: 'menu_items', column: { name: 'x', type: 'real', nullable: true, default: value } }] })), /registry is invalid/);
  }
  assert.throws(() => assertMigrationRegistryShape(extend(real, { id: '9000_test_snapshot', ops: [{ op: 'addColumn', table: 'menu_items', column: { name: 'x', type: 'real', nullable: true, default: 1n } }] })), /registry is invalid/);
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
    const next = { ...current, migrations: later, schemaVersion: later.cafeSchemaVersion(), referenceSchema: reference(later, [...schema, ...sqliteOf(sample)]) };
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
    const unsafe = extend(real, sample, { id: '9001_test_drop', ops: [{ op: 'dropTable', table: 'menu_items' }] });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: unsafe, schemaVersion: unsafe.cafeSchemaVersion() }), /non-additive/);
    // A failing step rolls back schema, ledger and owner record together.
    // (The second column already exists, so SQLite refuses the step after the first column was added.)
    const broken = extend(real, sample, { id: '9001_test_broken', ops: [
      { op: 'addColumn', table: 'menu_items', column: { name: 'test_more', type: 'text', nullable: true } },
      { op: 'addColumn', table: 'menu_items', column: { name: 'test_badge', type: 'text', nullable: true } },
    ] });
    await assert.rejects(initializeCatalog(client, { ...next, migrations: broken, schemaVersion: broken.cafeSchemaVersion() }));
    // A structure that drifted from the model is refused after migrating, and rolled back.
    const newest = extend(real, sample, third);
    db.exec('ALTER TABLE menu_items ADD COLUMN stray TEXT');
    await assert.rejects(initializeCatalog(client, {
      ...next, migrations: newest, schemaVersion: newest.cafeSchemaVersion(),
      referenceSchema: reference(newest, [...schema, ...sqliteOf(sample, third)]),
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
    await initializeCatalog(sqliteClient(fresh), { ...owner, schema: [...schema, ...sqliteOf(sample)], migrations: later, schemaVersion: later.cafeSchemaVersion() }, () => catalog);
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
    ...owner, schema: [...schema, ...sqliteOf(sample)], migrations: later, schemaVersion: later.cafeSchemaVersion(),
    referenceSchema: () => sqliteReferenceSchema(createClient, [...schema, ...sqliteOf(sample)], later),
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
  // The new table and both indexes exist and work on the populated file database.
  await check.execute("INSERT INTO test_menu_notes (id, menu_item_id, note) VALUES ('n1', 'item_1', 'less sugar')");
  assert.deepEqual((await check.execute('SELECT id, pinned FROM test_menu_notes')).rows.map(row => ({ ...row })), [{ id: 'n1', pinned: 0 }]);
  await assert.rejects(check.execute("INSERT INTO test_menu_notes (id, menu_item_id) VALUES ('n2', 'item_1')"), /UNIQUE/);
  const indexes = (await check.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'test_%' ORDER BY name")).rows.map(row => row.name);
  assert.deepEqual(indexes, ['test_menu_items_badge', 'test_menu_notes_item_unique']);
});

test('the write transaction re-validates when another writer commits after the read plan', { skip }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const real = await import(pathToFileURL(registryPath));
  const { sqliteSchema } = await import(pathToFileURL(join(core, 'src/db/sqlite.ts')));
  const { createClient } = requireCore('@libsql/client');
  const schema = sqliteSchema();
  const later = extend(real, sample);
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
    const next = binding(later, [...schema, ...sqliteOf(sample)]);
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
    const next = binding(later, [...schema, ...sqliteOf(sample)]);
    const winner = binding(newest, [...schema, ...sqliteOf(sample, third)]);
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
    const next = binding(later, [...schema, ...sqliteOf(sample)]);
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
  const next = { ...owner, schema: [...schema, ...sqliteOf(sample)], migrations: later, schemaVersion: later.cafeSchemaVersion() };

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
    for (const statement of real.BASELINE.postgres) await client.exec(statement);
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
    // The new table carries its cascading foreign key and unique index on PostgreSQL.
    await client.exec("INSERT INTO test_menu_notes (id, menu_item_id) VALUES ('n1', 'item_1')");
    await assert.rejects(client.exec("INSERT INTO test_menu_notes (id, menu_item_id) VALUES ('n2', 'item_1')"), /unique/i);
    await assert.rejects(client.exec("INSERT INTO test_menu_notes (id, menu_item_id) VALUES ('n3', 'missing')"), /foreign key/i);
    assert.deepEqual((await query("SELECT indexname FROM pg_indexes WHERE indexname LIKE 'test_%' AND indexname NOT LIKE '%_pkey' ORDER BY indexname")).map(row => row.indexname),
      ['test_menu_items_badge', 'test_menu_notes_item_unique']);
    assert.deepEqual(await query('SELECT id, pinned FROM test_menu_notes'), [{ id: 'n1', pinned: false }]);
    await client.exec("DELETE FROM menu_items WHERE id = 'item_1'");
    assert.deepEqual(await query('SELECT id FROM test_menu_notes'), []);
    await verifyPostgresCatalog(client, next, async () => {}, {});
    // An older build never adopts a PostgreSQL database that is ahead, so its owner version is never lowered.
    await assert.rejects(verifyPostgresCatalog(client, binding, async () => {}, { adopt: true, migrations: real }), /ahead of this build/);
    assert.equal((await query('SELECT schema_version FROM tampiloka_cafe_owner'))[0].schema_version, 'postgresql:v1:next');
  } finally {
    await client.close();
  }
});
