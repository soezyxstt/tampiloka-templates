import { createClient } from '@libsql/client/http';

export function tursoClient({ TURSO_DATABASE_URL, TURSO_AUTH_TOKEN }) {
  if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN) throw new Error('Turso database credentials are missing.');
  const url = new URL(TURSO_DATABASE_URL.replace(/^libsql:/, 'https:'));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a secure Turso database URL.');
  }
  return createClient({ url: url.href, authToken: TURSO_AUTH_TOKEN });
}

function result({ columns, rows, rowsAffected }) {
  return {
    results: rows.map(row => Object.fromEntries(columns.map((name, i) => [name, row[i]]))),
    meta: { changes: rowsAffected },
    success: true,
  };
}

function isReadOnlyStatement(sql) {
  let i = 0;
  while (i < sql.length) {
    while (i < sql.length && /\s/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i + 2);
      i = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
    } else {
      break;
    }
  }
  const body = sql.slice(i);
  if (!/^(?:SELECT|VALUES)\b/i.test(body)) return false;
  for (let j = 0; j < body.length;) {
    const c = body[j];
    if (c === "'" || c === '"') {
      j++;
      while (j < body.length) {
        if (body[j++] === c) { if (body[j] === c) j++; else break; }
      }
      continue;
    }
    if (body.startsWith('--', j)) {
      const end = body.indexOf('\n', j + 2);
      j = end < 0 ? body.length : end + 1;
      continue;
    }
    if (body.startsWith('/*', j)) {
      const end = body.indexOf('*/', j + 2);
      if (end < 0) return false;
      j = end + 2;
      continue;
    }
    if (c === ';') {
      if (/\S/.test(body.slice(j + 1))) return false;
    }
    j++;
  }
  return true;
}

// Bind once per Worker request or scheduled task. Every batch runs on one connection.
export function databaseFromClient(client) {
  const queries = new WeakMap();
  function prepare(sql, args = []) {
    const query = { sql, args };
    const execute = async () => result(await client.execute(query));
    const statement = {
      bind: (...values) => prepare(sql, values),
      run: execute,
      all: execute,
      async first(column) {
        const row = (await execute()).results[0];
        return (column === undefined ? row : row?.[column]) ?? null;
      },
      async raw(options) {
        const { columns, rows } = await client.execute(query);
        const values = rows.map(row => columns.map((_, i) => row[i]));
        return options?.columnNames && rows.length ? [columns, ...values] : values;
      },
    };
    queries.set(statement, query);
    return statement;
  }
  return {
    prepare,
    async batch(statements, mode) {
      if (!statements.length) return [];
      const bound = statements.map(statement => {
        const query = queries.get(statement);
        if (!query) throw new TypeError('Statement belongs to another database.');
        return query;
      });
      const resolvedMode = mode ?? (bound.every(q => isReadOnlyStatement(q.sql)) ? 'read' : 'write');
      return (await client.batch(bound, resolvedMode)).map(result);
    },
  };
}

export function createTursoDatabase(bindings) {
  return databaseFromClient(tursoClient(bindings));
}
