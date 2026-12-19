import { CafeDatabaseError, assertMigrationRegistryShape, assertCatalogOwnership, migrationStepSql, assertCatalogScope, expectedOwner, marker, ownerTableSql, schemaVersion, verifyOwner } from './tampiloka-initialize.mjs';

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

// Drizzle's catalog comparison can omit index predicates. Read uniqueness from
// pg_index so a partial, invalid, or otherwise weaker index cannot pass.
async function assertFullUniqueIndexes(client, snapshot) {
  const tables = Object.values(snapshot.tables);
  const { rows } = await client.query(`SELECT tbl.relname AS table_name, idx.relname AS index_name,
      i.indisprimary AS primary, con.contype AS constraint_type,
      i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
        AND i.indpred IS NULL AND i.indexprs IS NULL
        AND i.indnatts = i.indnkeyatts AND am.amname = 'btree' AS full_unique,
      COALESCE((to_jsonb(i)->>'indnullsnotdistinct')::boolean, false) AS nulls_not_distinct,
      keys.columns, keys.options, keys.default_comparison
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = idx.relam
    LEFT JOIN pg_catalog.pg_constraint con
      ON con.conindid = i.indexrelid AND con.conrelid = i.indrelid AND con.contype IN ('p', 'u')
    CROSS JOIN LATERAL (
      SELECT array_agg(col.attname::text ORDER BY key.pos) AS columns,
        array_agg(i.indoption[(key.pos - 1)::int]::int ORDER BY key.pos) AS options,
        bool_and(COALESCE(opc.opcdefault AND i.indcollation[(key.pos - 1)::int] = col.attcollation, false)) AS default_comparison
      FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, pos)
      LEFT JOIN pg_catalog.pg_attribute col ON col.attrelid = tbl.oid AND col.attnum = key.attnum
      LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = i.indclass[(key.pos - 1)::int]
      WHERE key.pos <= i.indnkeyatts
    ) keys
    WHERE ns.nspname = 'public' AND tbl.relname = ANY($1::text[]) AND i.indisunique`,
  [tables.map(({ name }) => name)]);
  for (const table of tables) {
    const actual = rows.filter(row => row.table_name === table.name);
    const check = (row, columns, options, nullsNotDistinct = false) => {
      if (!row?.full_unique || !row.default_comparison || row.nulls_not_distinct !== nullsNotDistinct ||
          JSON.stringify(row.columns) !== JSON.stringify(columns) || JSON.stringify(row.options) !== JSON.stringify(options)) {
        throw new Error('PostgreSQL schema requires a full unique index');
      }
    };
    const primary = Object.values(table.compositePrimaryKeys)[0]?.columns ??
      Object.values(table.columns).filter(column => column.primaryKey).map(column => column.name);
    if (primary.length) check(actual.find(row => row.primary && row.constraint_type === 'p'), primary, primary.map(() => 0));
    for (const constraint of Object.values(table.uniqueConstraints)) {
      check(actual.find(row => row.index_name === constraint.name && row.constraint_type === 'u'),
        constraint.columns, constraint.columns.map(() => 0), constraint.nullsNotDistinct);
    }
    for (const index of Object.values(table.indexes)) {
      if (!index.isUnique || index.where) continue;
      if (index.method !== 'btree' || index.columns.some(column => column.isExpression || column.opclass)) {
        throw new Error('Unsupported full unique index in the managed PostgreSQL model');
      }
      check(actual.find(row => row.index_name === index.name), index.columns.map(column => column.expression),
        index.columns.map(column => Number(!column.asc) + 2 * Number(column.nulls === 'first')));
    }
  }
}

// PostgreSQL may reformat JSON literals and add an explicit cast to a numeric default.
export async function assertPostgresSchema(client, snapshot, migration) {
  await assertFullUniqueIndexes(client, snapshot);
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

export async function verifyPostgresCatalog(client, binding, checkSchema, { adopt = false, legacyVersion, migrations } = {}) {
  await client.query(adopt ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const { rows: [scope] } = await client.query("SELECT current_schema() AS name, to_regclass('public.tampiloka_cafe_owner') AS marker");
    if (scope.name !== 'public') throw new CafeDatabaseError('Cafe database must use the public PostgreSQL schema');
    const db = { execute: (sql) => client.query(sql) };
    let steps;
    if (adopt) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('tampiloka_cafe_owner'))");
      const version = scope.marker ? await verifyOwner(db, binding) : undefined;
      // A ledgered database receives the build's pending additive steps here; the
      // exact model comparison below still decides whether the result commits.
      steps = migrations ? assertMigrationRegistryShape(migrations) : undefined;
      const migrated = migrations ? await migrations.migratePostgres(client, steps, { generate: migrationStepSql }) : null;
      // The exact model comparison below cannot accept extra columns, so an older
      // build never adopts (or lowers the version of) a PostgreSQL database that is ahead.
      if (migrated?.ahead?.length) {
        throw new CafeDatabaseError('Cafe PostgreSQL database is ahead of this build; deploy a build that includes its migrations');
      }
      if (scope.marker && !migrated && version !== binding.schemaVersion && version !== legacyVersion) {
        throw new CafeDatabaseError('Cafe database requires a reviewed schema migration');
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
      // The schema now matches this build exactly, so every registered step is recorded.
      if (migrations) await migrations.initializePostgresLedger(client, steps);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
