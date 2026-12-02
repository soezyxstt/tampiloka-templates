export async function initializeCatalog(client, { tenantSlug, outletSlug, schema, catalog }) {
  const tx = await client.transaction('write');
  try {
    const tables = await tx.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1");
    if (tables.rows.length) {
      const tenants = await tx.execute('SELECT slug FROM tenants LIMIT 2');
      const outlets = await tx.execute({
        sql: 'SELECT outlets.slug FROM outlets JOIN tenants ON tenants.id = outlets.tenant_id WHERE tenants.slug = ? AND outlets.slug = ?',
        args: [tenantSlug, outletSlug],
      });
      if (tenants.rows.length !== 1 || tenants.rows[0].slug !== tenantSlug || outlets.rows.length !== 1) {
        throw new Error('The staging database is already assigned to a different client or has an incomplete schema');
      }
    } else {
      for (const statement of schema) await tx.execute(statement);
      for (const statement of catalog) await tx.execute(statement);
    }
    await tx.commit();
  } finally {
    await tx.close();
  }
}
