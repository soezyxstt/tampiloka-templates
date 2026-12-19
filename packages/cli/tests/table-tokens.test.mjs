import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cafeTableTokenCheck, main } from '../src/index.mjs';
import { cafeRuntimeSettings, deployCafeWorker, planCafeBackend } from '../src/landing/cafe-container.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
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
  const script = join(clients[0], 'scripts/cafe.mjs');
  const current = await readFile(script, 'utf8');
  const legacyScript = current.replace('  checks.push(await tableTokenCheck(directory, menu));\n', '');
  assert.notEqual(legacyScript, current);
  await writeFile(script, legacyScript);
  const fallback = await quiet(() => main(['doctor', '--dir', clients[0], '--json']));
  assert.equal(fallback.ok, false);
  assert.equal(fallback.checks.some(item => item.name === 'Table QR tokens'), false);
  const fallbackCheck = fallback.checks.find(item => item.name === 'Token QR meja');
  assert.equal(fallbackCheck.status, 'fail');
  assert.match(fallbackCheck.detail, /tbl_m01/);
  assert.equal(JSON.stringify(fallback).includes(committed[0].qrToken), false);
  await writeFile(script, current);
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

const plan = {
  projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d', organizationId: 'org_test', serviceId: 'svc_test',
  origin: 'https://test.staging.example.test', issuer: 'https://auth-staging.tampiloka.site', slug: 'kedai', primaryOutletSlug: 'garut',
};
const portal = 'https://portal.example.test';
const weakTables = { schemaVersion: 1, tables: [
  { id: 'tbl_weak', label: 'W', areaName: '', qrToken: 'qr_meranti_m01', capacity: 2, active: false },
  { id: 'tbl_ok', label: 'O', areaName: '', qrToken: strong, capacity: 2, active: true },
] };
const runtimeEnv = {
  TAMPILOKA_INTROSPECTION_API_KEY: 'fixture-identity', CAFE_MEDIA_SECRET: 'fixture-media-secret'.repeat(2),
  TURSO_DATABASE_URL: 'libsql://fixture.example.test', TURSO_AUTH_TOKEN: 'fixture-db',
  S3_ENDPOINT: 'https://storage.example.test', S3_BUCKET: 'fixture-bucket', S3_ACCESS_KEY_ID: 'fixture-key-id', S3_SECRET_ACCESS_KEY: 'fixture-storage-secret',
};

// A minimal tampiloka-cafe checkout and client project, as in cafe-container.test.mjs.
async function backendFixture(t, tables) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-weak-tokens-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'tampiloka-cafe'), project = join(directory, 'client');
  const put = async (base, path, content) => {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), typeof content === 'string' ? content : JSON.stringify(content));
  };
  await put(source, 'package.json', { name: 'tampiloka-cafe' });
  await put(source, 'apps/starter/next.config.ts', 'export default createCafeNextConfig(import.meta.dirname);\n');
  await put(source, 'apps/starter/app/api/v1/deployment/route.ts', 'export {}');
  await put(source, 'packages/cafe-core/routes/api/deployment.ts', 'export const release = process.env.TAMPILOKA_CAFE_BUILD_RELEASE;');
  await put(source, 'apps/starter/wrangler.pos.jsonc', { main: 'worker/entry.mjs', compatibility_date: '2026-12-03' });
  await put(source, 'apps/starter/worker/entry.mjs', `import { WorkerEntrypoint } from 'cloudflare:workers';
import { cafeBackend } from './index.ts';

export class CafeBackend extends WorkerEntrypoint {
  fetch(request) {
    return cafeBackend.fetch(request, this.env);
  }
}

// HTTP routes always reach the default entrypoint, even if a route is added later.
export default {
  fetch() {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  },
};
`);
  await put(source, 'apps/starter/worker/index.ts', 'export const cafeBackend = { fetch: () => new Response() };');
  await put(project, 'config/cafe.json', { modules: ['catalog', 'ordering', 'cashier'], venue: { tenantSlug: 'kedai', outletSlug: 'garut' } });
  await put(project, 'config/storage.json', { database: 'turso', objectStorage: 's3' });
  await put(project, 'content/menu.json', { sample: false });
  await put(project, 'content/tables.json', tables);
  const git = (args) => execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Cafe source']);
  return { directory, project, source, put, commit: git(['rev-parse', 'HEAD']) };
}
const silenced = async (callback) => {
  const write = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk) => { text += chunk; return true; };
  try { return { value: await callback(), stderr: text }; } finally { process.stderr.write = write; }
};

test('deploy preflight refuses weak table tokens before any provider change, naming table ids only', async (t) => {
  const { project, source } = await backendFixture(t, weakTables);
  for (const runtime of ['containers', 'workers']) {
    const options = { 'cafe-source': source, 'cafe-runtime': runtime };
    await assert.rejects(planCafeBackend(project, options, plan, null, portal), (error) => {
      assert.match(error.message, /tbl_weak/);
      assert.doesNotMatch(error.message, /tbl_ok|qr_meranti|Zk3v/);
      assert.doesNotMatch(error.message, /[\u2013\u2014]/);
      return true;
    });
    const { value: allowed, stderr } = await silenced(() => planCafeBackend(project, { ...options, 'allow-weak-table-tokens': true }, plan, null, portal));
    assert.equal(allowed.allowWeakTableTokens, true);
    assert.match(stderr, /--allow-weak-table-tokens aktif/);
  }
});

test('the weak token override changes the release id and is never set by default', async (t) => {
  const { project, source, put } = await backendFixture(t, rotateTableTokens(weakTables).document);
  for (const runtime of ['containers', 'workers']) {
    const options = { 'cafe-source': source, 'cafe-runtime': runtime };
    const normal = await planCafeBackend(project, options, plan, null, portal);
    const again = await planCafeBackend(project, options, plan, null, portal);
    const { value: overridden } = await silenced(() => planCafeBackend(project, { ...options, 'allow-weak-table-tokens': true }, plan, null, portal));
    assert.equal(normal.release, again.release);
    assert.notEqual(overridden.release, normal.release);
    assert.notEqual(overridden.worker, normal.worker);
    assert.equal(normal.allowWeakTableTokens, false);
    const settings = cafeRuntimeSettings(normal, plan, 'out_test', { ...runtimeEnv, TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: '1' });
    assert.equal('TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS' in settings.variables, false); // the env var alone does nothing
    assert.equal(cafeRuntimeSettings(overridden, plan, 'out_test', runtimeEnv).variables.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS, '1');
  }
  // Changing the table file also changes the release, so rotated tokens are always republished.
  const before = await planCafeBackend(project, { 'cafe-source': source }, plan, null, portal);
  await put(project, 'content/tables.json', rotateTableTokens(weakTables).document);
  assert.notEqual((await planCafeBackend(project, { 'cafe-source': source }, plan, null, portal)).release, before.release);
  const worker = await readFile(join(root, 'packages/cli/src/landing/container/worker.mjs'), 'utf8');
  assert.match(worker.match(/const runtimeNames = \[[\s\S]*?\];/)[0], /'TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS'/);
});

test('deploy requires the explicit flag: the environment variable alone is refused', async (t) => {
  const { project, source, put, commit } = await backendFixture(t, weakTables);
  await put(project, 'tampiloka.project.json', { projectId: plan.projectId, slug: 'kedai', template: 'cafe' });
  await put(project, 'landing/site.json', { name: 'Kedai', outlets: [{ slug: 'garut', name: 'Garut' }] });
  await put(project, 'landing/style.css', '');
  const env = {
    PATH: process.env.PATH, TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test', TAMPILOKA_IDENTITY_URL: plan.issuer,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: portal,
  };
  const options = { dir: project, domain: 'kedai.staging.example.test', org: plan.organizationId, 'cafe-source': source, 'cafe-ref': commit, 'dry-run': true };
  const dependencies = (extra) => ({ env: { ...env, ...extra }, fetcher: () => assert.fail('dry run contacted a provider'), infisical: () => assert.fail('dry run invoked Infisical') });
  await assert.rejects(deployLanding(options, dependencies({ TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: '1' })), /tanpa --allow-weak-table-tokens/);
  await assert.rejects(deployLanding(options, dependencies({})), /tbl_weak/);
  const { value: allowed } = await silenced(() => deployLanding({ ...options, 'allow-weak-table-tokens': true }, dependencies({})));
  assert.equal(allowed.dryRun, true);
  await assert.rejects(deployLanding({ dir: project, domain: options.domain, org: plan.organizationId, 'allow-weak-table-tokens': true, 'dry-run': true }, dependencies({})), /--cafe-source/);
});

test('Workers deploy passes the override into the initialize step and the Worker vars', async (t) => {
  const { directory, project, source } = await backendFixture(t, weakTables);
  const { value: cafe } = await silenced(() => planCafeBackend(project, { 'cafe-source': source, 'cafe-runtime': 'workers', 'allow-weak-table-tokens': true }, plan, null, portal));
  const out = join(directory, 'observed');
  const bin = join(directory, 'bin');
  await mkdir(out); await mkdir(bin);
  await writeFile(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
  await chmod(join(bin, 'pnpm'), 0o755);
  // Stands in for the Cafe initializer: records what it received, never any secret value.
  cafe.runtime.set('start.mjs', Buffer.from(`import { copyFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(out, 'init.json'))}, JSON.stringify({ allow: process.env.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS ?? null, initialize: process.env.TAMPILOKA_INITIALIZE_TURSO ?? null, args: process.argv.slice(2) }));
copyFileSync('apps/starter/wrangler.release.json', ${JSON.stringify(join(out, 'wrangler.json'))});
`));
  const settings = cafeRuntimeSettings(cafe, plan, 'out_test', runtimeEnv);
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  try {
    await assert.rejects(deployCafeWorker(cafe, settings, {}, { beforeUpload: async () => { throw new Error('stop before upload'); } }), /stop before upload/);
  } finally { process.env.PATH = path; }
  const init = JSON.parse(await readFile(join(out, 'init.json'), 'utf8'));
  assert.deepEqual(init, { allow: '1', initialize: '0', args: ['--initialize-worker-turso'] });
  const wrangler = JSON.parse(await readFile(join(out, 'wrangler.json'), 'utf8'));
  assert.equal(wrangler.vars.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS, '1');
  assert.equal('TAMPILOKA_INITIALIZE_TURSO' in wrangler.vars, false);
  for (const secret of ['TURSO_AUTH_TOKEN', 'S3_SECRET_ACCESS_KEY', 'CAFE_MEDIA_SECRET']) assert.equal(JSON.stringify(wrangler).includes(runtimeEnv[secret]), false);
});
