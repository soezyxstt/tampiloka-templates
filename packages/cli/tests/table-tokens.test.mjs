import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cafeTableTokenCheck, main } from '../src/index.mjs';
import { cafeRuntimeSettings } from '../src/landing/cafe-container.mjs';
import {
  findWeakTableTokens, generateTableToken, isWeakTableToken, rotateTableTokens, weakTableTokenStatus,
} from '../../../templates/cafe/scripts/table-tokens.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cafeTemplate = join(root, 'templates/cafe');
const strong = 'Zk3vQ9_rT1xLm8-PaW2bYc';
const quiet = async (callback) => {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try { return await callback(); } finally { process.stdout.write = write; process.exitCode = 0; }
};

test('weak token rule matches the production rule in tampiloka-cafe', () => {
  assert.deepEqual(findWeakTableTokens([
    { id: 'short', qrToken: 'qr_meranti_m01' },
    { id: 'repetitive', qrToken: 'a'.repeat(30) },
    { id: 'unsafe', qrToken: `${strong}/x` },
    { id: 'missing' },
    { id: 'strong', qrToken: strong },
  ]), ['short', 'repetitive', 'unsafe', 'missing']);
  assert.equal(isWeakTableToken('abcdefghi'.repeat(3)), true); // 27 characters but only 9 distinct
  const tokens = new Set(Array.from({ length: 200 }, generateTableToken));
  assert.equal(tokens.size, 200);
  for (const token of tokens) { assert.match(token, /^[A-Za-z0-9_-]{22}$/); assert.equal(isWeakTableToken(token), false); }
  assert.equal(weakTableTokenStatus({ sample: false }, []), 'pass');
  assert.equal(weakTableTokenStatus({ sample: true }, ['t1']), 'warn');
  assert.equal(weakTableTokenStatus({ sample: false }, ['t1']), 'fail');
  assert.equal(weakTableTokenStatus(undefined, ['t1']), 'fail');
  const document = { schemaVersion: 1, tables: [{ id: 'a', qrToken: strong }, { id: 'b', qrToken: 'qr_b' }] };
  const weakOnly = rotateTableTokens(document, { onlyWeak: true });
  assert.deepEqual(weakOnly.rotated, ['b']);
  assert.equal(weakOnly.document.tables[0].qrToken, strong);
  assert.equal(document.tables[1].qrToken, 'qr_b'); // input is not mutated
  assert.deepEqual(rotateTableTokens(document).rotated, ['a', 'b']);
});

test('new-cafe writes unique strong table tokens for every client, never the committed sample tokens', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-table-tokens-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const committed = JSON.parse(await readFile(join(cafeTemplate, 'content/tables.json'), 'utf8')).tables;
  const clients = [];
  for (const name of ['kedai-satu', 'kedai-dua']) {
    const result = await quiet(() => main(['new-cafe', name, '--out', directory, '--yes', '--json']));
    clients.push(result.directory);
  }
  const generated = [];
  for (const client of clients) {
    const tables = JSON.parse(await readFile(join(client, 'content/tables.json'), 'utf8')).tables;
    assert.deepEqual(tables.map(table => table.id), committed.map(table => table.id));
    assert.deepEqual(findWeakTableTokens(tables), []);
    generated.push(...tables.map(table => table.qrToken));
  }
  assert.equal(new Set(generated).size, generated.length);
  for (const table of committed) assert.equal(generated.includes(table.qrToken), false);

  const report = await quiet(() => main(['doctor', '--dir', clients[0], '--json']));
  assert.equal(report.checks.find(check => check.name === 'Table QR tokens').status, 'pass');
  assert.equal(report.checks.some(check => check.name === 'Token QR meja'), false);

  // An existing client with a deployable catalog and an old sample token fails doctor, naming the table only.
  await writeFile(join(clients[0], 'content/tables.json'), JSON.stringify({ schemaVersion: 1, tables: committed }));
  const menu = JSON.parse(await readFile(join(clients[0], 'content/menu.json'), 'utf8'));
  await writeFile(join(clients[0], 'content/menu.json'), JSON.stringify({ ...menu, sample: false }));
  const failed = await quiet(() => main(['doctor', '--dir', clients[0], '--json']));
  assert.equal(failed.ok, false);
  const check = failed.checks.find(item => item.name === 'Table QR tokens');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /tbl_m01/);
  assert.equal(JSON.stringify(failed).includes(committed[0].qrToken), false);

  // Older projects have a scripts/cafe.mjs without this check; tampiloka doctor checks them itself.
  const legacy = await cafeTableTokenCheck(clients[0], root);
  assert.equal(legacy.status, 'fail');
  assert.match(legacy.detail, /tbl_m01/);
  assert.equal(legacy.detail.includes(committed[0].qrToken), false);
  assert.doesNotMatch(legacy.detail, /[\u2013\u2014]/);
  assert.equal((await cafeTableTokenCheck(clients[1], root)).status, 'pass');
});

test('catalog:validate fails on weak tokens in client content and only warns for the sample catalog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-validate-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'content'));
  const menu = JSON.parse(await readFile(join(cafeTemplate, 'content/menu.json'), 'utf8'));
  const tables = JSON.parse(await readFile(join(cafeTemplate, 'content/tables.json'), 'utf8'));
  const validate = async (sample, document) => {
    await writeFile(join(directory, 'content/menu.json'), JSON.stringify({ ...menu, sample }));
    await writeFile(join(directory, 'content/tables.json'), JSON.stringify(document));
    return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(cafeTemplate, 'scripts/validate-catalog.mjs')], { cwd: directory, encoding: 'utf8' });
  };
  const client = await validate(false, tables);
  assert.equal(client.status, 1);
  assert.match(client.stderr, /tbl_m01/);
  assert.equal(client.stderr.includes(tables.tables[0].qrToken), false);
  const sample = await validate(true, tables);
  assert.equal(sample.status, 0, sample.stderr);
  assert.match(sample.stderr, /Warning: guessable QR token/);
  const rotated = await validate(false, rotateTableTokens(tables).document);
  assert.equal(rotated.status, 0, rotated.stderr);
  assert.equal(rotated.stderr, '');
});

test('weak token override is passed through only when the operator sets it to 1', async () => {
  const cafe = { database: 'turso', storage: 'uploadthing', initialize: false, workers: false, release: 'r'.repeat(64), environment: 'staging' };
  const plan = { environment: 'staging', projectId: 'p', issuer: 'https://auth-staging.tampiloka.site', organizationId: 'o', serviceId: 's' };
  const env = {
    TAMPILOKA_INTROSPECTION_API_KEY: 'fixture-identity', CAFE_MEDIA_SECRET: 'fixture-media-secret'.repeat(2),
    TURSO_DATABASE_URL: 'libsql://fixture.example.test', TURSO_AUTH_TOKEN: 'fixture-db', UPLOADTHING_TOKEN: 'fixture-upload',
  };
  assert.equal('TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS' in cafeRuntimeSettings(cafe, plan, 'out', env).variables, false);
  assert.equal('TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS' in cafeRuntimeSettings(cafe, plan, 'out', { ...env, TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: '' }).variables, false);
  const write = process.stderr.write;
  let warning = '';
  process.stderr.write = (chunk) => { warning += chunk; return true; };
  let settings;
  try { settings = cafeRuntimeSettings(cafe, plan, 'out', { ...env, TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: '1' }); } finally { process.stderr.write = write; }
  assert.equal(settings.variables.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS, '1');
  assert.equal(settings.secrets.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS, undefined);
  assert.match(warning, /TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS=1 aktif/);
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out', { ...env, TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: 'true' }), /hanya menerima 1/);
  const worker = await readFile(join(root, 'packages/cli/src/landing/container/worker.mjs'), 'utf8');
  assert.match(worker.match(/const runtimeNames = \[[\s\S]*?\];/)[0], /'TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS'/);
});
