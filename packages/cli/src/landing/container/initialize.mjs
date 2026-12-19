import { createHash } from 'node:crypto';

export const marker = 'tampiloka_cafe_owner';
const ownerFields = ['project_id', 'organization_id', 'service_id', 'core_outlet_id', 'tenant_id', 'outlet_id', 'schema_version'];
export const ownerTableSql = 'CREATE TABLE ' + marker + ' (id INTEGER PRIMARY KEY CHECK (id = 1), ' +
  ownerFields.map(field => field + ' TEXT NOT NULL').join(', ') + ')';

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
  if (owners.rows.length !== 1 || current.id !== 1 ||
      ownerFields.some((field, index) => field !== 'schema_version' && current[field] !== expected[index])) {
    throw new Error('Cafe database belongs to a different project or outlet');
  }
  return current.schema_version;
}

export async function assertCatalogScope(executor, binding) {
  const expected = expectedOwner(binding);
  const rows = await executor.execute('SELECT tenants.id AS tenant_id, tenants.slug AS tenant_slug, outlets.id AS outlet_id, outlets.slug AS outlet_slug FROM tenants JOIN outlets ON outlets.tenant_id = tenants.id LIMIT 2');
  const outlet = rows.rows[0];
  if (rows.rows.length !== 1 || outlet.tenant_id !== expected[4] || outlet.outlet_id !== expected[5] ||
      outlet.tenant_slug !== binding.tenantSlug || outlet.outlet_slug !== binding.outletSlug) {
    throw new Error('Cafe database tenant and outlet do not match the ownership record');
  }
}

export async function assertCatalogOwnership(executor, binding) {
  if (await verifyOwner(executor, binding) !== expectedOwner(binding).at(-1)) {
    throw new Error('Cafe database requires a reviewed schema migration');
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

/**
 * Independent gate over the build's migration registry: only the frozen
 * baseline may create the initial schema, and every later step must be
 * additive. The build's own runner validates again before applying.
 */
export function assertAdditiveMigrations(migrations, dialect) {
  const steps = migrations?.CAFE_MIGRATIONS;
  if (!Array.isArray(steps) || steps[0]?.id !== '0001_baseline') throw new Error('Cafe migration registry is invalid');
  const patterns = dialect === 'postgres' ? postgresAdditive : sqliteAdditive;
  const groups = steps.slice(1).map(step => step?.[dialect]);
  // Frozen upgrades that bring known pre-baseline SQLite fingerprints to the baseline.
  if (dialect === 'sqlite') groups.push(...Object.values(migrations.LEGACY_UPGRADES ?? {}));
  for (const statements of groups) {
    if (!Array.isArray(statements) || !statements.length) throw new Error('Cafe migration registry is invalid');
    for (const statement of statements) {
      const sql = String(statement).trim();
      const column = /^ALTER TABLE/i.test(sql);
      if (!patterns.some(pattern => pattern.test(sql)) || sql.includes(';') ||
          /\b(DROP|RENAME|DELETE|UPDATE|INSERT|REPLACE|TRUNCATE)\b/i.test(sql.replace(/'(?:[^']|'')*'|"[^"]*"/g, "''")) ||
          (column && /\bNOT NULL\b/i.test(sql) && !/\bDEFAULT\b/i.test(sql)) ||
          (column && /\b(PRIMARY KEY|UNIQUE)\b/i.test(sql))) {
        throw new Error('Cafe database requires a reviewed non-additive schema migration');
      }
    }
  }
}

// Bring an owned database to the deploying build's latest migration in the
// caller's write transaction. Unknown or newer ledgers are refused by the build.
async function migrateOwnedCatalog(tx, binding) {
  const current = await verifyOwner(tx, binding);
  assertAdditiveMigrations(binding.migrations, 'sqlite');
  const { version } = await binding.migrations.migrateSqlite(tx, current);
  if (version !== expectedOwner(binding).at(-1)) throw new Error('Cafe database requires a reviewed schema migration');
  if (version !== current) {
    await tx.execute({ sql: 'UPDATE ' + marker + ' SET schema_version = ? WHERE id = 1', args: [version] });
  }
}

export async function initializeCatalog(client, binding, loadCatalog) {
  // Builds with a migration registry may need to write the ledger on an existing database.
  const tx = await client.transaction(loadCatalog || binding.migrations ? 'write' : 'read');
  try {
    const tables = await tx.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    if (!tables.rows.length && loadCatalog) {
      for (const statement of binding.schema) await tx.execute(statement);
      for (const statement of await loadCatalog()) await tx.execute(statement);
      if (binding.migrations) {
        assertAdditiveMigrations(binding.migrations, 'sqlite');
        if (await binding.migrations.initializeSqliteLedger(tx) !== expectedOwner(binding).at(-1)) {
          throw new Error('Cafe migration registry is invalid');
        }
      }
      await tx.execute(ownerTableSql);
      await tx.execute({ sql: 'INSERT INTO ' + marker + ' VALUES (1, ?, ?, ?, ?, ?, ?, ?)', args: expectedOwner(binding) });
    } else if (!tables.rows.some(({ name }) => name === marker)) {
      throw new Error('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
    } else if (binding.migrations) {
      await migrateOwnedCatalog(tx, binding);
    }
    await assertCatalogOwnership(tx, binding);
    await tx.commit();
  } finally {
    await tx.close();
  }
}
