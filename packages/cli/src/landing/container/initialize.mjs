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

const sqliteAdditive = [
  /^CREATE TABLE IF NOT EXISTS "[a-z0-9_]+" \(/i,
  /^CREATE (UNIQUE )?INDEX IF NOT EXISTS "[a-z0-9_]+" ON "[a-z0-9_]+" \(/i,
  /^ALTER TABLE "[a-z0-9_]+" ADD COLUMN "[a-z0-9_]+" /i,
];
const postgresAdditive = [
  /^CREATE TABLE IF NOT EXISTS "[a-z0-9_]+" \(/i,
  /^CREATE (UNIQUE )?INDEX IF NOT EXISTS "[a-z0-9_]+" ON "[a-z0-9_]+"( USING [a-z]+)? \(/i,
  /^ALTER TABLE "[a-z0-9_]+" ADD COLUMN IF NOT EXISTS "[a-z0-9_]+" /i,
];

function hasTopLevelComma(sql) {
  let depth = 0;
  for (const character of sql) {
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    else if (character === ',' && depth === 0) return true;
  }
  return false;
}

function additive(statement, dialect) {
  const sql = String(statement).trim();
  const column = /^ALTER TABLE/i.test(sql);
  const unquoted = sql.replace(/'(?:[^']|'')*'|"[^"]*"/g, "''");
  const keywords = /^CREATE TABLE/i.test(sql)
    ? unquoted.replace(/\bON (DELETE|UPDATE) (CASCADE|SET NULL|RESTRICT|NO ACTION)\b/gi, '')
    : unquoted;
  if (!(dialect === 'postgres' ? postgresAdditive : sqliteAdditive).some(pattern => pattern.test(sql))) return false;
  if (sql.includes(';') || /\b(DROP|RENAME|DELETE|UPDATE|INSERT|REPLACE|TRUNCATE)\b/i.test(keywords)) return false;
  if (!column) return true;
  // Exactly one action: a second ADD COLUMN, ALTER COLUMN or ADD CONSTRAINT would escape the checks below.
  if (hasTopLevelComma(unquoted) || (unquoted.match(/\bADD\s+COLUMN\b/gi) ?? []).length !== 1 ||
      /\b(ALTER\s+COLUMN|ADD\s+CONSTRAINT)\b/i.test(unquoted)) return false;
  // serial types create a sequence and a per-row default.
  if (/\b(SMALL|BIG)?SERIAL[248]?\b/i.test(unquoted)) return false;
  if (/\bNOT NULL\b/i.test(unquoted) && !/\bDEFAULT\b/i.test(unquoted)) return false;
  if (/\b(PRIMARY KEY|UNIQUE|GENERATED)\b/i.test(unquoted)) return false;
  if (dialect === 'postgres') {
    const fallback = /\bDEFAULT\b([\s\S]*)$/i.exec(unquoted)?.[1] ?? '';
    if (/[a-z_][a-z0-9_]*\s*\(/i.test(fallback) || /\b(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIMESTAMP|LOCALTIME)\b/i.test(fallback)) return false;
  }
  return true;
}

/**
 * A second, CLI-maintained check of the registry the Cafe build supplies.
 * It catches an accidental non-additive step even if the build's own check
 * regressed. It is not a security boundary: the build's runner is code from
 * the same revision and executes with the same database credentials.
 */
export function assertAdditiveMigrations(migrations, dialect) {
  const steps = migrations?.CAFE_MIGRATIONS;
  if (!Array.isArray(steps) || steps[0]?.id !== '0001_baseline') throw new CafeDatabaseError('Cafe migration registry is invalid');
  const groups = steps.slice(1).map(step => step?.[dialect]);
  // Frozen upgrades that bring known pre-baseline SQLite fingerprints to the baseline.
  if (dialect === 'sqlite') groups.push(...Object.values(migrations.LEGACY_UPGRADES ?? {}));
  for (const statements of groups) {
    if (!Array.isArray(statements) || !statements.length) throw new CafeDatabaseError('Cafe migration registry is invalid');
    if (!statements.every(statement => additive(statement, dialect))) {
      throw new CafeDatabaseError('Cafe database requires a reviewed non-additive schema migration');
    }
  }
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
  assertAdditiveMigrations(migrations, 'sqlite');

  // Most boots find the database current: check it in a read transaction and
  // take the write lock only for creation, adoption or pending steps.
  const read = await client.transaction('read');
  try {
    const tables = await tableNames(read);
    if (tables.length || !loadCatalog) {
      if (!tables.includes(marker)) {
        throw new CafeDatabaseError('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
      }
      const plan = await migrations.inspectSqlite(read, await verifyOwner(read, binding));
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
      if (await migrations.initializeSqliteLedger(tx) !== version) throw new CafeDatabaseError('Cafe migration registry is invalid');
      await tx.execute(ownerTableSql);
      await tx.execute({ sql: 'INSERT INTO ' + marker + ' VALUES (1, ?, ?, ?, ?, ?, ?, ?)', args: expectedOwner(binding) });
    } else if (!tables.includes(marker)) {
      throw new CafeDatabaseError('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
    } else {
      const current = await verifyOwner(tx, binding);
      const result = await migrations.migrateSqlite(tx, current);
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
