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

export async function initializeCatalog(client, binding, loadCatalog) {
  const tx = await client.transaction(loadCatalog ? 'write' : 'read');
  try {
    const tables = await tx.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    if (!tables.rows.length && loadCatalog) {
      for (const statement of binding.schema) await tx.execute(statement);
      for (const statement of await loadCatalog()) await tx.execute(statement);
      await tx.execute(ownerTableSql);
      await tx.execute({ sql: 'INSERT INTO ' + marker + ' VALUES (1, ?, ?, ?, ?, ?, ?, ?)', args: expectedOwner(binding) });
    } else if (!tables.rows.some(({ name }) => name === marker)) {
      throw new Error('Cafe database is unowned; initialize an empty dedicated database or perform a reviewed migration');
    }
    await assertCatalogOwnership(tx, binding);
    await tx.commit();
  } finally {
    await tx.close();
  }
}
