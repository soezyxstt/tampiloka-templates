import { createHash } from 'node:crypto';

export const marker = 'tampiloka_cafe_owner';
const ownerFields = ['project_id', 'organization_id', 'service_id', 'core_outlet_id', 'tenant_id', 'outlet_id', 'schema_version'];
export const ownerTableSql = 'CREATE TABLE ' + marker + ' (id INTEGER PRIMARY KEY CHECK (id = 1), ' +
  ownerFields.map(field => field + ' TEXT NOT NULL').join(', ') + ')';

/** Fixed, credential-free messages that the container entry may show to an operator. */
export class CafeDatabaseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CafeDatabaseError';
  }
}

/**
 * The single line the container entry writes on failure. Database and provider
 * errors can contain credentials, so only Tampiloka's fixed messages are shown.
 */
export function startupFailureMessage(error) {
  const safe = ['CafeDatabaseError', 'CafeMigrationError'].includes(error?.name) && typeof error.message === 'string'
    ? error.message
    : /SQLITE_BUSY|database is locked/i.test(String(error?.code ?? '') + ' ' + String(error?.message ?? ''))
      ? 'Cafe database is locked by another writer; run the deploy again' : null;
  return safe
    ? 'Cafe POS startup failed: ' + safe.replace(/[\r\n]+/g, ' ').slice(0, 300)
    : 'Cafe POS startup failed. Check the staging database ownership, schema version, and runtime configuration.';
}

export function schemaVersion(schema) {
  return createHash('sha256').update(JSON.stringify(schema)).digest('hex');
}

export function expectedOwner(binding) {
  return [binding.projectId, binding.organizationId, binding.serviceId, binding.coreOutletId,
    'tenant_' + binding.tenantSlug, 'outlet_' + binding.outletSlug, binding.schemaVersion ?? schemaVersion(binding.schema)];
}

export async function verifyOwner(executor, binding) {
  const owners = await executor.execute('SELECT id, ' + ownerFields.join(', ') + ' FROM ' + marker + ' LIMIT 2');
  const current = owners.rows[0];
  const expected = expectedOwner(binding);
  if (owners.rows.length !== 1 || Number(current.id) !== 1 ||
      ownerFields.some((field, index) => field !== 'schema_version' && current[field] !== expected[index])) {
    throw new CafeDatabaseError('Cafe database belongs to a different project or outlet');
  }
  return current.schema_version;
}

export async function assertCatalogScope(executor, binding) {
  const expected = expectedOwner(binding);
  const rows = await executor.execute('SELECT tenants.id AS tenant_id, tenants.slug AS tenant_slug, outlets.id AS outlet_id, outlets.slug AS outlet_slug FROM tenants JOIN outlets ON outlets.tenant_id = tenants.id LIMIT 2');
  const outlet = rows.rows[0];
  if (rows.rows.length !== 1 || outlet.tenant_id !== expected[4] || outlet.outlet_id !== expected[5] ||
      outlet.tenant_slug !== binding.tenantSlug || outlet.outlet_slug !== binding.outletSlug) {
    throw new CafeDatabaseError('Cafe database tenant and outlet do not match the ownership record');
  }
}

/** `version` is the owner version this build accepts; it defaults to the build's own version. */
export async function assertCatalogOwnership(executor, binding, version = expectedOwner(binding).at(-1)) {
  if (await verifyOwner(executor, binding) !== version) {
    throw new CafeDatabaseError('Cafe database requires a reviewed schema migration');
  }
  await assertCatalogScope(executor, binding);
}

// Frozen Cafe SQL, checked by exact content. These never change: a new
// schema change is a structured step, never an edit of the baseline.
const BASELINE_ID = '0001_baseline';
const BASELINE_SQLITE_SHA256 = 'f79451b64b00c63ebc0f1a68de8263d3c6c59dd1e09d54e15c2072132b825e66';
const BASELINE_POSTGRES_SHA256 = '565b0756ea6d0549bdbe309dab32fb6ffd1fc9714c638e389a9d3fe712d21a36';

const COLUMN_TYPES = {
  text: { sqlite: 'TEXT', postgres: 'text' },
  integer: { sqlite: 'INTEGER', postgres: 'integer' },
  bigint: { sqlite: 'INTEGER', postgres: 'bigint' },
  boolean: { sqlite: 'INTEGER', postgres: 'boolean' },
  real: { sqlite: 'REAL', postgres: 'double precision' },
  timestamptz: { sqlite: 'TEXT', postgres: 'timestamp with time zone' },
  jsonb: { sqlite: 'TEXT', postgres: 'jsonb' },
};
const ON_DELETE = ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'];
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const RESERVED = /^(sqlite_|tampiloka_cafe_owner$)/;

function invalid() {
  throw new CafeDatabaseError('Cafe migration registry is invalid');
}

function rejected() {
  throw new CafeDatabaseError('Cafe database requires a reviewed non-additive schema migration');
}

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

function fields(value, required, optional = []) {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) invalid();
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) invalid();
  for (const key of required) if (!Object.hasOwn(value, key)) invalid();
  return value;
}

function identifier(value) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value) || value.length > 63 || RESERVED.test(value)) invalid();
  return value;
}

function identifiers(value) {
  if (!Array.isArray(value) || !value.length) invalid();
  const names = value.map(identifier);
  if (new Set(names).size !== names.length) invalid();
  return names;
}

const quote = text => "'" + text.replaceAll("'", "''") + "'";

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** A full ISO-8601 timestamp with seconds and an offset; `now`, `infinity` and similar are refused. */
export function isTimestampLiteral(value) {
  const match = TIMESTAMP.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  return year >= 1 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60 &&
    (match[7] === undefined || (Number(match[8]) <= 14 && Number(match[9]) < 60));
}

function literal(value, type, dialect) {
  if (value === undefined || value === null) return null;
  switch (type) {
    case 'text':
    case 'timestamptz':
      if (typeof value !== 'string' || value.length > 1000 || /[\u0000-\u001f]/.test(value) || !value.isWellFormed()) invalid();
      if (type === 'timestamptz' && !isTimestampLiteral(value)) invalid();
      return quote(value);
    case 'integer':
    case 'bigint':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || (type === 'integer' && Math.abs(value) > 2147483647)) invalid();
      return String(value);
    case 'real':
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
      return String(value);
    case 'boolean':
      if (typeof value !== 'boolean') invalid();
      return dialect === 'sqlite' ? (value ? '1' : '0') : String(value);
    case 'jsonb': {
      let canonical;
      try { canonical = typeof value === 'string' ? JSON.stringify(JSON.parse(value)) : undefined; } catch { canonical = undefined; }
      // PostgreSQL jsonb refuses \u0000 and lone surrogate escapes.
      if (typeof value !== 'string' || canonical !== value || value.length > 1000 || !value.isWellFormed() || /\\u(0000|d[89a-f])/i.test(value)) invalid();
      return dialect === 'sqlite' ? quote(value) : quote(value) + '::jsonb';
    }
    default:
      return invalid();
  }
}

function column(value) {
  const spec = fields(value, ['name', 'type', 'nullable'], ['default']);
  identifier(spec.name);
  if (typeof spec.type !== 'string' || !Object.hasOwn(COLUMN_TYPES, spec.type)) invalid();
  if (typeof spec.nullable !== 'boolean') invalid();
  literal(spec.default, spec.type, 'sqlite');
  return spec;
}

function columnSql(spec, dialect, primary) {
  const type = COLUMN_TYPES[spec.type][dialect];
  const fallback = literal(spec.default, spec.type, dialect);
  const defaultSql = fallback ? ' DEFAULT ' + fallback : '';
  if (dialect === 'sqlite') {
    return '"' + spec.name + '" ' + type + (primary ? ' PRIMARY KEY' : '') + (!spec.nullable && !primary ? ' NOT NULL' : '') + defaultSql;
  }
  return '"' + spec.name + '" ' + type + (primary ? ' PRIMARY KEY' : '') + defaultSql + (!spec.nullable || primary ? ' NOT NULL' : '');
}

const foreignKeyName = (table, key) =>
  table + '_' + key.columns.join('_') + '_' + key.references.table + '_' + key.references.columns.join('_') + '_fk';
const quoted = names => names.map(name => '"' + name + '"').join(', ');

/**
 * The CLI's own check of one structured step: only addColumn, createTable and
 * createIndex with allowlisted types, validated identifiers and literal
 * defaults. `known` holds the tables before the step and gains the new ones.
 */
export function assertMigrationStepShape(value, known, knownNames = new Set(known)) {
  const step = fields(value, ['id', 'ops']);
  if (typeof step.id !== 'string' || !/^\d{4}_[a-z0-9_]+$/.test(step.id) || step.id === BASELINE_ID) invalid();
  if (!Array.isArray(step.ops) || !step.ops.length) invalid();
  const created = new Map();
  const names = new Set(knownNames);
  // Tables, primary keys and indexes share one namespace in SQLite and PostgreSQL.
  const claim = name => {
    if (names.has(name) || known.has(name)) invalid();
    names.add(name);
  };
  for (const raw of step.ops) {
    if (!isRecord(raw)) invalid();
    if (raw.op === 'addColumn') {
      const op = fields(raw, ['op', 'table', 'column']);
      const table = identifier(op.table);
      if (!known.has(table) && !created.has(table)) invalid();
      const spec = column(op.column);
      if (!spec.nullable && (spec.default === undefined || spec.default === null)) rejected();
      if (created.get(table)?.has(spec.name)) invalid();
      created.get(table)?.add(spec.name);
    } else if (raw.op === 'createTable') {
      const op = fields(raw, ['op', 'table', 'columns', 'primaryKey'], ['foreignKeys']);
      const table = identifier(op.table);
      if (known.has(table)) rejected();
      claim(table);
      claim(table + '_pkey');
      if (!Array.isArray(op.columns) || !op.columns.length) invalid();
      const columns = op.columns.map(column);
      const own = new Set(columns.map(spec => spec.name));
      if (own.size !== columns.length) invalid();
      const primaryKey = identifiers(op.primaryKey);
      if (primaryKey.length !== 1 || !own.has(primaryKey[0])) invalid();
      if (op.foreignKeys !== undefined) {
        if (!Array.isArray(op.foreignKeys)) invalid();
        for (const key of op.foreignKeys) {
          const fk = fields(key, ['columns', 'references'], ['onDelete']);
          const local = identifiers(fk.columns);
          if (!local.every(name => own.has(name))) invalid();
          const target = fields(fk.references, ['table', 'columns']);
          const targetTable = identifier(target.table);
          if (!known.has(targetTable) && !created.has(targetTable)) invalid();
          if (identifiers(target.columns).length !== local.length) invalid();
          if (fk.onDelete !== undefined && !ON_DELETE.includes(fk.onDelete)) invalid();
          if (fk.onDelete === 'SET NULL' && !local.every(name => columns.find(spec => spec.name === name)?.nullable)) invalid();
          identifier(foreignKeyName(table, fk));
        }
      }
      created.set(table, own);
    } else if (raw.op === 'createIndex') {
      const op = fields(raw, ['op', 'table', 'name', 'columns'], ['unique']);
      const table = identifier(op.table);
      const name = identifier(op.name);
      if (!known.has(table) && !created.has(table)) invalid();
      claim(name);
      const columns = identifiers(op.columns);
      if (op.unique !== undefined && typeof op.unique !== 'boolean') invalid();
      if (op.unique && !created.has(table)) rejected();
      const own = created.get(table);
      if (own && !columns.every(name => own.has(name))) invalid();
    } else {
      rejected();
    }
  }
  for (const table of created.keys()) known.add(table);
  for (const name of names) knownNames.add(name);
  return step;
}

/**
 * SQL for one step, generated here from the validated operations and passed
 * to the Cafe build's runner as its generator, so step SQL comes from this
 * code rather than from the revision. The revision's runner still executes it,
 * along with the hash-checked baseline and legacy SQL, so this is a check for
 * mistakes rather than a security boundary. Matches Cafe's `stepSql()`.
 */
export function migrationStepSql(step, dialect) {
  return step.ops.flatMap(op => {
    if (op.op === 'addColumn') {
      return ['ALTER TABLE "' + op.table + '" ADD COLUMN ' + (dialect === 'postgres' ? 'IF NOT EXISTS ' : '') + columnSql(op.column, dialect, false)];
    }
    if (op.op === 'createTable') {
      const parts = op.columns.map(spec => columnSql(spec, dialect, spec.name === op.primaryKey[0]));
      if (dialect === 'postgres') {
        for (const key of op.foreignKeys ?? []) {
          parts.push('CONSTRAINT "' + foreignKeyName(op.table, key) + '" FOREIGN KEY (' + quoted(key.columns) + ') REFERENCES "' +
            key.references.table + '"(' + quoted(key.references.columns) + ') ON DELETE ' + (key.onDelete ?? 'NO ACTION').toLowerCase() + ' ON UPDATE no action');
        }
      }
      return ['CREATE TABLE IF NOT EXISTS "' + op.table + '" (' + parts.join(', ') + ')'];
    }
    return ['CREATE ' + (op.unique ? 'UNIQUE ' : '') + 'INDEX IF NOT EXISTS "' + op.name + '" ON "' + op.table + '"' +
      (dialect === 'postgres' ? ' USING btree' : '') + ' (' + quoted(op.columns) + ')'];
  });
}

/**
 * The CLI's check of the registry the Cafe build supplies. The frozen
 * baseline must match its pinned hashes, each legacy upgrade must restore only
 * baseline statements (its complement hashes to its key), and every later step
 * must be structured data that passes the checks above. Returns the steps.
 */
export function assertMigrationRegistryShape(migrations) {
  // Read the registry exactly once: accessors run a single time, and both the
  // checks below and the SQL generator only ever see this plain copy.
  let snapshot;
  try {
    snapshot = JSON.parse(JSON.stringify({
      BASELINE: migrations?.BASELINE, LEGACY_UPGRADES: migrations?.LEGACY_UPGRADES, CAFE_MIGRATIONS: migrations?.CAFE_MIGRATIONS,
    }, (key, value) => {
      if ((typeof value === 'number' && !Number.isFinite(value)) || typeof value === 'function' || typeof value === 'symbol') throw new TypeError('not JSON');
      return value;
    }));
  } catch {
    invalid();
  }
  const baseline = snapshot.BASELINE;
  if (!isRecord(baseline) || baseline.id !== BASELINE_ID || !Array.isArray(baseline.sqlite) || !Array.isArray(baseline.postgres) ||
      schemaVersion(baseline.sqlite) !== BASELINE_SQLITE_SHA256 || schemaVersion(baseline.postgres) !== BASELINE_POSTGRES_SHA256) {
    throw new CafeDatabaseError('Cafe baseline migration does not match the frozen baseline');
  }
  const legacy = snapshot.LEGACY_UPGRADES ?? {};
  if (!isRecord(legacy)) invalid();
  for (const [fingerprint, statements] of Object.entries(legacy)) {
    if (fingerprint === BASELINE_SQLITE_SHA256 || !Array.isArray(statements) || !statements.length ||
        !statements.every(sql => baseline.sqlite.includes(sql)) ||
        schemaVersion(baseline.sqlite.filter(sql => !statements.includes(sql))) !== fingerprint) {
      throw new CafeDatabaseError('Cafe legacy upgrade does not match the frozen baseline');
    }
  }
  const steps = snapshot.CAFE_MIGRATIONS;
  if (!Array.isArray(steps)) invalid();
  const known = new Set(baseline.sqlite.map(sql => /^CREATE TABLE IF NOT EXISTS "([a-z0-9_]+)"/.exec(sql)?.[1]).filter(Boolean));
  const names = new Set([...known].flatMap(table => [table, table + '_pkey']));
  for (const sql of baseline.sqlite) {
    const index = /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([a-z0-9_]+)"/.exec(sql)?.[1];
    if (index) names.add(index);
  }
  steps.forEach((step, index) => {
    assertMigrationStepShape(step, known, names);
    if (index && step.id <= steps[index - 1].id) invalid();
  });
  return steps;
}

/** Describe an in-memory database built from the build's `sqliteSchema()`, for the post-migration check. */
export async function sqliteReferenceSchema(createClient, schema, migrations) {
  const reference = createClient({ url: ':memory:' });
  try {
    for (const statement of schema) await reference.execute(statement);
    return await migrations.describeSqliteSchema(reference);
  } finally {
    reference.close();
  }
}

async function initializeLegacy(client, binding, loadCatalog) {
  const tx = await client.transaction(loadCatalog ? 'write' : 'read');
  try {
    const tables = await tx.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    if (!tables.rows.length && loadCatalog) {
      for (const statement of binding.schema) await tx.execute(statement);
      for (const statement of await loadCatalog()) await tx.execute(statement);
      await tx.execute(ownerTableSql);
      await tx.execute({ sql: 'INSERT INTO ' + marker + ' VALUES (1, ?, ?, ?, ?, ?, ?, ?)', args: expectedOwner(binding) });
    } else if (!tables.rows.some(({ name }) => name === marker)) {
      throw new CafeDatabaseError('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
    }
    await assertCatalogOwnership(tx, binding);
    await tx.commit();
  } finally {
    await tx.close();
  }
}

async function tableNames(tx) {
  return (await tx.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map(({ name }) => name);
}

export async function initializeCatalog(client, binding, loadCatalog) {
  if (!binding.migrations) return initializeLegacy(client, binding, loadCatalog);
  const { migrations } = binding;
  const steps = assertMigrationRegistryShape(migrations);

  // Most boots find the database current: check it in a read transaction and
  // take the write lock only for creation, adoption or pending steps.
  const read = await client.transaction('read');
  try {
    const tables = await tableNames(read);
    if (tables.length || !loadCatalog) {
      if (!tables.includes(marker)) {
        throw new CafeDatabaseError('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
      }
      const plan = await migrations.inspectSqlite(read, await verifyOwner(read, binding), steps);
      if (!plan.needsWrite) {
        await assertCatalogOwnership(read, binding, plan.version);
        await read.commit();
        return;
      }
    }
  } finally {
    await read.close();
  }

  const tx = await client.transaction('write');
  try {
    // State may have changed between the two transactions; decide again under the lock.
    const tables = await tableNames(tx);
    let version = expectedOwner(binding).at(-1);
    if (!tables.length && loadCatalog) {
      for (const statement of binding.schema) await tx.execute(statement);
      for (const statement of await loadCatalog()) await tx.execute(statement);
      if (await migrations.initializeSqliteLedger(tx, steps) !== version) throw new CafeDatabaseError('Cafe migration registry is invalid');
      await tx.execute(ownerTableSql);
      await tx.execute({ sql: 'INSERT INTO ' + marker + ' VALUES (1, ?, ?, ?, ?, ?, ?, ?)', args: expectedOwner(binding) });
    } else if (!tables.includes(marker)) {
      throw new CafeDatabaseError('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
    } else {
      const current = await verifyOwner(tx, binding);
      const result = await migrations.migrateSqlite(tx, current, steps, { generate: migrationStepSql });
      version = result.version;
      if (version !== current) {
        await tx.execute({ sql: 'UPDATE ' + marker + ' SET schema_version = ? WHERE id = 1', args: [version] });
      }
      // Prove the migrated structure matches this build before committing.
      if (binding.referenceSchema) {
        migrations.assertSqliteSchemaMatches(await migrations.describeSqliteSchema(tx), await binding.referenceSchema(),
          { allowAdditions: result.ahead.length > 0 });
      }
    }
    await assertCatalogOwnership(tx, binding, version);
    await tx.commit();
  } finally {
    await tx.close();
  }
}
