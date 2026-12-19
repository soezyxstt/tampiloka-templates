import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { generateTableToken } from './table-tokens.mjs';
import { planTableTokenSync, safeSyncError, syncSummary, syncTableTokens } from './sync-table-tokens.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('plan updates only changed tables and reports missing or extra ids', () => {
  const a = generateTableToken(), b = generateTableToken();
  const plan = planTableTokenSync(
    [{ id: 't1', qrToken: a }, { id: 't2', qrToken: b }, { id: 't3', qrToken: a }],
    [{ id: 't1', qr_token: a }, { id: 't2', qr_token: 'qr_old' }, { id: 't9', qr_token: 'qr_x' }],
  );
  assert.deepEqual(plan, { updates: [{ id: 't2', qrToken: b }], missing: ['t3'], extra: ['t9'] });
});

test('sync-table-tokens-to-db updates rotated tokens with bound parameters and prints ids only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cafe-sync-tokens-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, 'client');
  await mkdir(join(project, 'config'), { recursive: true });
  await mkdir(join(project, 'content'), { recursive: true });
  await writeFile(join(project, 'config/cafe.json'), JSON.stringify({ venue: { tenantSlug: 'kedai', outletSlug: 'garut' } }));
  const url = `file:${join(directory, 'cafe.db')}`;
  const db = createClient({ url });
  await db.batch([
    'CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL)',
    'CREATE TABLE outlets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, slug TEXT NOT NULL)',
    'CREATE TABLE tables (id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL, qr_token TEXT NOT NULL)',
    "INSERT INTO tenants VALUES ('tenant_kedai', 'kedai'), ('tenant_other', 'other')",
    "INSERT INTO outlets VALUES ('outlet_garut', 'tenant_kedai', 'garut'), ('outlet_other', 'tenant_other', 'garut')",
    "INSERT INTO tables VALUES ('tbl_m01', 'outlet_garut', 'qr_meranti_m01'), ('tbl_m02', 'outlet_garut', 'qr_meranti_m02'), ('tbl_other', 'outlet_other', 'qr_meranti_m01')",
  ], 'write');
  const kept = generateTableToken();
  await db.execute({ sql: 'UPDATE tables SET qr_token = ? WHERE id = ?', args: [kept, 'tbl_m02'] });
  const tokens = async () => Object.fromEntries((await db.execute('SELECT id, qr_token FROM tables ORDER BY id')).rows.map(row => [row.id, row.qr_token]));
  const write = (tables) => writeFile(join(project, 'content/tables.json'), JSON.stringify({ schemaVersion: 1, tables }));
  const cli = (args, env = {}) => spawnSync(process.execPath, [join(root, 'scripts/cafe.mjs'), 'sync-table-tokens-to-db', '--dir', project, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
  });

  await write([{ id: 'tbl_m01', qrToken: 'qr_meranti_m01' }]);
  const weak = cli([], { TURSO_DATABASE_URL: url });
  assert.equal(weak.status, 1); assert.match(weak.stderr, /tbl_m01/); assert.doesNotMatch(weak.stderr, /qr_meranti/);

  const fresh = generateTableToken();
  await write([{ id: 'tbl_m01', qrToken: fresh }, { id: 'tbl_m02', qrToken: kept }, { id: 'tbl_new', qrToken: generateTableToken() }]);
  assert.match(cli([]).stderr, /Set TURSO_DATABASE_URL/);

  const before = await tokens();
  const dry = cli(['--dry-run', '--json'], { TURSO_DATABASE_URL: url });
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout), { command: 'sync-table-tokens-to-db', dryRun: true, updated: ['tbl_m01'], missingInDatabase: ['tbl_new'], notInFile: [] });
  assert.deepEqual(await tokens(), before);

  const run = cli([], { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: 'fixture-auth-secret' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Updated the QR token for table tbl_m01\./);
  for (const secret of [fresh, kept, url, 'fixture-auth-secret']) assert.equal((run.stdout + run.stderr).includes(secret), false);
  assert.deepEqual(await tokens(), { tbl_m01: fresh, tbl_m02: kept, tbl_other: 'qr_meranti_m01' });
  assert.match(cli([], { TURSO_DATABASE_URL: url }).stdout, /Nothing changed/);

  const broken = cli([], { TURSO_DATABASE_URL: `file:${join(directory, 'missing', 'nope.db')}` });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /Database request failed/);
  assert.equal(broken.stderr.includes(directory), false);
  db.close();
});

async function database(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cafe-sync-race-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, 'client');
  await mkdir(join(project, 'config'), { recursive: true });
  await mkdir(join(project, 'content'), { recursive: true });
  await writeFile(join(project, 'config/cafe.json'), JSON.stringify({ venue: { tenantSlug: 'kedai', outletSlug: 'garut' } }));
  const url = `file:${join(directory, 'cafe.db')}`;
  const db = createClient({ url });
  t.after(() => db.close());
  await db.batch([
    'CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL)',
    'CREATE TABLE outlets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, slug TEXT NOT NULL)',
    'CREATE TABLE tables (id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL, qr_token TEXT NOT NULL)',
    "INSERT INTO tenants VALUES ('tenant_kedai', 'kedai')",
    "INSERT INTO outlets VALUES ('outlet_garut', 'tenant_kedai', 'garut')",
    "INSERT INTO tables VALUES ('tbl_1', 'outlet_garut', 'qr_old_1'), ('tbl_2', 'outlet_garut', 'qr_old_2')",
  ], 'write');
  await writeFile(join(project, 'content/tables.json'), JSON.stringify({ schemaVersion: 1, tables: [
    { id: 'tbl_1', qrToken: generateTableToken() }, { id: 'tbl_2', qrToken: generateTableToken() },
  ] }));
  const tokens = async () => Object.fromEntries((await db.execute('SELECT id, qr_token FROM tables ORDER BY id')).rows.map(row => [row.id, row.qr_token]));
  // Wraps the real client so a test can act between planning and the write transaction.
  const connect = (beforeTransaction, record = {}) => async () => {
    const client = createClient({ url });
    return {
      execute: (statement) => client.execute(statement),
      batch: (...args) => { record.batch = true; return client.batch(...args); },
      transaction: async (mode) => { record.transaction = mode; await beforeTransaction?.(); return client.transaction(mode); },
      close: () => client.close(),
    };
  };
  return { project, url, db, tokens, connect };
}

test('a table deleted after planning rolls back every update and the message says so', async (t) => {
  const { project, url, db, tokens, connect } = await database(t);
  const before = await tokens();
  let error;
  try {
    await syncTableTokens({ dir: project }, {
      env: { TURSO_DATABASE_URL: url },
      connect: connect(() => db.execute("DELETE FROM tables WHERE id = 'tbl_2'")),
    });
  } catch (caught) { error = caught; }
  assert.ok(error, 'sync must fail when a planned row disappears');
  const message = safeSyncError(error);
  assert.match(message, /^Rolled back: table tbl_2 changed/);
  assert.match(message, /no token was changed/);
  assert.doesNotMatch(message, /[\u2013\u2014]/);
  assert.deepEqual(await tokens(), { tbl_1: before.tbl_1 }); // tbl_1 keeps its old token: nothing committed
});

test('dry run never opens a write transaction; a real run commits all updates in one transaction', async (t) => {
  const { project, url, tokens, connect } = await database(t);
  const before = await tokens();
  const record = {};
  const dry = await syncTableTokens({ dir: project, 'dry-run': true }, { env: { TURSO_DATABASE_URL: url }, connect: connect(undefined, record) });
  assert.deepEqual(dry.updated, ['tbl_1', 'tbl_2']);
  assert.deepEqual(record, {});
  assert.deepEqual(await tokens(), before);
  const live = {};
  const result = await syncTableTokens({ dir: project }, { env: { TURSO_DATABASE_URL: url }, connect: connect(undefined, live) });
  assert.deepEqual(live, { transaction: 'write' });
  assert.match(syncSummary(result), /Updated the QR token for table tbl_1, tbl_2\./);
  const after = await tokens();
  assert.notEqual(after.tbl_1, before.tbl_1); assert.notEqual(after.tbl_2, before.tbl_2);
});

test('invalid venue slugs fail with a config error before the database is opened', async (t) => {
  const { project, url } = await database(t);
  for (const venue of [undefined, { tenantSlug: 'kedai' }, { tenantSlug: 'kedai', outletSlug: 7 }, { tenantSlug: '', outletSlug: 'garut' }]) {
    await writeFile(join(project, 'config/cafe.json'), JSON.stringify({ venue }));
    let opened = false, error;
    try {
      await syncTableTokens({ dir: project }, { env: { TURSO_DATABASE_URL: url }, connect: async () => { opened = true; throw new Error('opened'); } });
    } catch (caught) { error = caught; }
    assert.equal(opened, false);
    assert.equal(safeSyncError(error), 'config/cafe.json needs venue.tenantSlug and venue.outletSlug as text.');
  }
});
