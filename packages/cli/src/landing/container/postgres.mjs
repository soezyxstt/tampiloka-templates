import { assertCatalogOwnership, assertCatalogScope, expectedOwner, marker, ownerTableSql, schemaVersion, verifyOwner } from './tampiloka-initialize.mjs';

function canonicalJson(input) {
  return JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

export function postgresSchemaVersion({ tables, enums, schemas, sequences, roles, policies, views }) {
  return 'postgresql:v1:' + schemaVersion(canonicalJson({ tables, enums, schemas, sequences, roles, policies, views }));
}

export function equalPostgresDefault(column, actual) {
  if (typeof actual !== 'string') return false;
  if (column.type === 'jsonb' && typeof column.default === 'string') {
    const parse = (sql) => JSON.parse(/^'((?:[^']|'')*)'::jsonb$/.exec(sql)[1].replaceAll("''", "'"));
    try {
      return canonicalJson(parse(column.default)) === canonicalJson(parse(actual));
    } catch {
      return false;
    }
  }
  if (column.type === 'double precision' && typeof column.default === 'number') {
    return /^'([-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?)'::(?:double precision|numeric)$/i.exec(actual)?.[1] === String(column.default);
  }
  return false;
}

// PostgreSQL may reformat JSON literals and add an explicit cast to a numeric default.
export async function assertPostgresSchema(client, snapshot, migration) {
  if (migration.hasDataLoss || migration.warnings.length) throw new Error('PostgreSQL schema requires migration');
  for (const statement of migration.statementsToExecute) {
    const match = /^ALTER TABLE "([a-z0-9_]+)" ALTER COLUMN "([a-z0-9_]+)" SET DEFAULT /.exec(statement);
    if (!match) throw new Error('PostgreSQL schema requires migration');
    const [, table, name] = match;
    const column = snapshot.tables['public.' + table]?.columns?.[name];
    if (!column) throw new Error('PostgreSQL schema requires migration');
    const { rows } = await client.query(`SELECT pg_get_expr(def.adbin, def.adrelid) AS expression
      FROM pg_attrdef def
      JOIN pg_attribute col ON col.attrelid = def.adrelid AND col.attnum = def.adnum
      JOIN pg_class tbl ON tbl.oid = def.adrelid JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
      WHERE ns.nspname = 'public' AND tbl.relname = $1 AND col.attname = $2`, [table, name]);
    if (rows.length !== 1 || !equalPostgresDefault(column, rows[0].expression)) {
      throw new Error('PostgreSQL schema requires migration');
    }
  }
}

export async function verifyPostgresCatalog(client, binding, checkSchema, { adopt = false, legacyVersion } = {}) {
  await client.query(adopt ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const { rows: [scope] } = await client.query("SELECT current_schema() AS name, to_regclass('public.tampiloka_cafe_owner') AS marker");
    if (scope.name !== 'public') throw new Error('Managed Cafe PostgreSQL must use the public schema');
    const db = { execute: (sql) => client.query(sql) };
    if (adopt) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('tampiloka_cafe_owner'))");
      if (scope.marker) {
        const version = await verifyOwner(db, binding);
        if (version !== binding.schemaVersion && version !== legacyVersion) {
          throw new Error('Cafe database requires a reviewed schema migration');
        }
      }
      await assertCatalogScope(db, binding);
    } else {
      await assertCatalogOwnership(db, binding);
    }
    // Introspection must be read only. The migration returned by Drizzle is never applied here.
    await checkSchema();
    if (adopt) {
      if (!scope.marker) {
        await client.query(ownerTableSql);
        await client.query('INSERT INTO ' + marker + ' VALUES (1, $1, $2, $3, $4, $5, $6, $7)', expectedOwner(binding));
      } else {
        await client.query('UPDATE ' + marker + ' SET schema_version = $1 WHERE id = 1', [binding.schemaVersion]);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
