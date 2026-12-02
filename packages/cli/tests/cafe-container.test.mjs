import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cafeRuntimeSettings, cafeWranglerConfig, planCafeContainer, stageCafeBuild } from '../src/landing/cafe-container.mjs';
import { buildLanding, normalizeSite } from '../src/landing/config.mjs';
import { parseArguments } from '../src/index.mjs';

const plan = {
  projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d',
  organizationId: 'org_test',
  serviceId: 'svc_test',
  origin: 'https://test.staging.example.test',
  issuer: 'https://identity.example.test',
  slug: 'kedai',
  primaryOutletSlug: 'garut',
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-container-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'tampiloka-cafe');
  const project = join(directory, 'client');
  const put = async (root, path, content) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  };
  await put(source, 'package.json', { name: 'tampiloka-cafe' });
  await put(source, 'apps/starter/next.config.ts', 'export default createCafeNextConfig(import.meta.dirname);\n');
  await put(source, 'apps/starter/app/api/v1/deployment/route.ts', 'export {}');
  await put(source, 'apps/starter/content/menu.json', { source: 'upstream' });
  await put(project, 'config/cafe.json', {
    modules: ['catalog', 'cashier'], venue: { tenantSlug: 'kedai', outletSlug: 'garut' },
  });
  await put(project, 'config/storage.json', { database: 'turso', objectStorage: 's3' });
  await put(project, 'content/menu.json', { source: 'client', sample: false });
  await put(project, 'content/tables.json', []);
  await put(project, 'public/images/menu/client.png', 'sample');
  await put(project, 'public/images/menu/key.pem', 'fixture-excluded');
  await put(project, '.env', 'FIXTURE_ONLY=excluded');
  const git = (args) => execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Cafe source']);
  return { directory, project, source, put, commit: git(['rev-parse', 'HEAD']) };
}

test('managed POS uses exact archived source, pinned runtime files, and only explicit client content', async (t) => {
  const { directory, project, source, put, commit } = await fixture(t);
  const options = { 'cafe-source': source, 'cafe-ref': commit, 'init-database': true };
  const cafe = await planCafeContainer(project, options, plan);
  assert.equal(cafe.sourceCommit, commit);
  assert.equal(cafe.database, 'turso');
  assert.match(cafe.worker, /^tl-pos-stg-[a-f0-9]{32}$/);
  assert.match(cafe.runtime.get('Dockerfile').toString(), /node:24-bookworm-slim@sha256:[0-9a-f]{64}/);
  await put(source, 'apps/starter/next.config.ts', 'uncommitted edit');
  assert.equal((await planCafeContainer(project, options, plan)).release, cafe.release);
  assert.notEqual((await planCafeContainer(project, { ...options, 'cafe-runtime-revision': '2' }, plan)).release, cafe.release);
  await assert.rejects(planCafeContainer(project, { ...options, 'cafe-ref': '--not-a-commit' }, plan), /SHA commit/);

  const target = join(directory, 'build');
  await stageCafeBuild(cafe, target);
  assert.match(await readFile(join(target, 'apps/starter/next.config.mjs'), 'utf8'), new RegExp(cafe.release));
  assert.deepEqual(JSON.parse(await readFile(join(target, 'apps/starter/content/menu.json'))), { source: 'client', sample: false });
  assert.equal(await readFile(join(target, 'apps/starter/public/images/menu/client.png'), 'utf8'), 'sample');
  await assert.rejects(readFile(join(target, 'apps/starter/public/images/menu/key.pem')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(target, '.env')), { code: 'ENOENT' });
});

test('container settings keep credentials out of the Wrangler configuration and target an internal binding', async (t) => {
  const { project, source } = await fixture(t);
  const cafe = await planCafeContainer(project, { 'cafe-source': source }, plan);
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out_test', {}), /TAMPILOKA_INTROSPECTION_API_KEY/);
  const env = {
    TURSO_DATABASE_URL: 'libsql://fixture.example.test',
    TURSO_AUTH_TOKEN: 'fixture-database-secret',
    TAMPILOKA_INTROSPECTION_API_KEY: 'fixture-identity-secret',
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare-secret',
  };
  const settings = cafeRuntimeSettings(cafe, plan, 'out_test', env);
  const wrangler = cafeWranglerConfig(cafe, settings.variables, 'app');
  assert.equal(wrangler.workers_dev, false);
  assert.equal(wrangler.preview_urls, false);
  assert.equal(wrangler.containers[0].images.base.dockerfile, 'app/Dockerfile');
  assert.equal(settings.variables.TAMPILOKA_OUTLET_ID, 'out_test');
  assert.equal(settings.variables.CAFE_DEMO_DB, '0');
  assert.deepEqual(Object.keys(settings.secrets), ['TAMPILOKA_INTROSPECTION_API_KEY', 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN']);
  assert.doesNotMatch(JSON.stringify(wrangler), /fixture-.*-secret|libsql:/);
  assert.equal(parseArguments(['deploy', '--cafe-source', source, '--init-database']).options['init-database'], true);
  assert.throws(() => parseArguments(['create', 'kedai', '--cafe-source', source]), /tidak berlaku/);

  const portal = 'https://portal.example.test';
  const artifact = await buildLanding({
    projectId: plan.projectId, site: normalizeSite({ name: 'Kedai' }), style: '',
  }, plan.origin, plan.issuer, { container: cafe.worker, portal });
  const worker = await import('data:text/javascript;base64,' + Buffer.from(artifact.code).toString('base64'));
  const path = '/api/snapshot?surface=staff';
  const request = new Request(plan.origin + path, { headers: { origin: portal } });
  assert.equal((await worker.default.fetch(request)).status, 503);
  const response = await worker.handleRequest(request, () => assert.fail('Remote fetch with service binding'), {
    CAFE_BACKEND: {
      async fetch(target) {
        assert.equal(target, plan.origin + '/api/v1/snapshot?surface=staff');
        return Response.json({ fixture: true }, { headers: { 'x-tampiloka-cafe-release': cafe.release } });
      },
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-tampiloka-cafe-release'), cafe.release);
});

test('greenfield SQLite initialization is atomic and a retry preserves the same tenant', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog } = await import('../src/landing/container/initialize.mjs');
  const db = new DatabaseSync(':memory:');
  const client = {
    async transaction(mode) {
      assert.equal(mode, 'write');
      db.exec('BEGIN IMMEDIATE');
      let open = true;
      return {
        async execute(statement) {
          const { sql, args } = typeof statement === 'string' ? { sql: statement, args: [] } : statement;
          return { rows: db.prepare(sql).all(...args) };
        },
        async commit() { db.exec('COMMIT'); open = false; },
        async close() { if (open) db.exec('ROLLBACK'); },
      };
    },
  };
  const settings = {
    tenantSlug: 'kedai', outletSlug: 'garut',
    schema: [
      'CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL)',
      'CREATE TABLE outlets (tenant_id TEXT NOT NULL, slug TEXT NOT NULL)',
    ],
    catalog: [
      { sql: 'INSERT INTO tenants VALUES (?, ?)', args: ['tenant_test', 'kedai'] },
      { sql: 'INSERT INTO outlets VALUES (?, ?)', args: ['tenant_test', 'garut'] },
    ],
  };
  try {
    await assert.rejects(initializeCatalog(client, { ...settings, catalog: [...settings.catalog, 'invalid'] }));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'").get().count, 0);
    await initializeCatalog(client, settings);
    await initializeCatalog(client, settings);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tenants').get().count, 1);
    await assert.rejects(initializeCatalog(client, { ...settings, tenantSlug: 'other' }), /different client/);
    assert.equal(db.prepare('SELECT slug FROM tenants').get().slug, 'kedai');
  } finally {
    db.close();
  }
});
