import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { generateTableToken } from './table-tokens.mjs';
import { planTableTokenSync } from './sync-table-tokens.mjs';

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
