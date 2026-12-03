import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cafeRuntimeSettings, cafeWranglerConfig, planCafeBackend, stageCafeBuild } from '../src/landing/cafe-container.mjs';
import { buildLanding, cafeConfigDigest, normalizeSite } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { cloudflare } from '../src/landing/cloudflare.mjs';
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
  await put(source, 'packages/cafe-core/routes/api/deployment.ts', 'export const release = process.env.TAMPILOKA_CAFE_BUILD_RELEASE;');
  await put(source, 'apps/starter/content/menu.json', { source: 'upstream' });
  await put(source, 'apps/starter/wrangler.pos.jsonc', { main: 'worker/entry.mjs', compatibility_date: '2026-12-03' });
  await put(source, 'apps/starter/worker/entry.mjs', 'export { default } from "./index.ts";');
  await put(source, 'apps/starter/worker/index.ts', 'export default { fetch: () => new Response() };');
  await put(project, 'config/cafe.json', {
    modules: ['catalog', 'ordering', 'cashier'], venue: { tenantSlug: 'kedai', outletSlug: 'garut' },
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

test('normal CLI dry run plans named Turso without network, Infisical, or a project write', async (t) => {
  const { project, source, put, commit } = await fixture(t);
  await put(project, 'tampiloka.project.json', { projectId: plan.projectId, slug: 'kedai', template: 'cafe' });
  await put(project, 'landing/site.json', { name: 'Kedai', outlets: [{ slug: 'garut', name: 'Garut' }] });
  await put(project, 'landing/style.css', '');
  const env = {
    PATH: process.env.PATH,
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test',
    TAMPILOKA_IDENTITY_URL: plan.issuer,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://portal.example.test',
    TAMPILOKA_TURSO_ORG: 'fixture-company', TAMPILOKA_TURSO_GROUP: 'fixture-staging',
    TAMPILOKA_TURSO_PLATFORM_TOKEN: 'fake-platform-secret',
    TAMPILOKA_INFISICAL_ACCESS_TOKEN: 'fake.infisical.secret',
    TURSO_AUTH_TOKEN: 'fake.sql.secret',
  };
  const options = {
    dir: project, domain: 'kedai.staging.example.test', org: plan.organizationId,
    'cafe-source': source, 'cafe-ref': commit, 'provision-turso': true, 'dry-run': true,
  };
  const dependencies = {
    env, fetcher: () => assert.fail('dry run contacted a provider'),
    infisical: () => assert.fail('dry run invoked Infisical'),
  };
  const result = await deployLanding(options, dependencies);
  assert.match(result.tursoDatabaseName, /^tl-stg-kedai-[a-f0-9]{20}$/);
  const bin = fileURLToPath(new URL('../bin/tampiloka.mjs', import.meta.url));
  const args = [
    bin, 'deploy', '--dir', project, '--domain', options.domain, '--org', plan.organizationId,
    '--cafe-source', source, '--cafe-ref', commit, '--provision-turso', '--dry-run', '--yes', '--json',
  ];
  const stdout = execFileSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(result)));
  for (const name of ['TAMPILOKA_TURSO_PLATFORM_TOKEN', 'TAMPILOKA_INFISICAL_ACCESS_TOKEN', 'TURSO_AUTH_TOKEN']) {
    assert.equal(stdout.includes(env[name]), false);
  }
  await assert.rejects(readFile(join(project, '.tampiloka-deploy.lock')), { code: 'ENOENT' });
  const workers = await deployLanding({ ...options, 'cafe-runtime': 'workers' }, dependencies);
  assert.equal(workers.cafeRuntime, 'workers');
  assert.notEqual(workers.cafeRelease, result.cafeRelease);
  assert.equal(workers.tursoDatabaseName, result.tursoDatabaseName);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [...args, '--cafe-runtime', 'workers'], { env, encoding: 'utf8' })),
    JSON.parse(JSON.stringify(workers)));
  assert.equal(parseArguments(['deploy', '--cafe-runtime', 'workers']).options['cafe-runtime'], 'workers');
  await assert.rejects(deployLanding({ ...options, 'cafe-source': undefined, 'cafe-runtime': 'workers' }, dependencies), /--cafe-source/);
  await assert.rejects(deployLanding({ ...options, 'cafe-runtime': 'unknown' }, dependencies), /containers atau workers/);
  await put(project, 'config/storage.json', { database: 'postgresql', objectStorage: 's3' });
  await assert.rejects(deployLanding(options, dependencies), /memerlukan database Turso staging/);
});

test('Workers stage isolates client data and assets and excludes container files', async (t) => {
  const { directory, project, source, commit } = await fixture(t);
  const options = { 'cafe-source': source, 'cafe-ref': commit, 'cafe-runtime': 'workers' };
  const portal = 'https://portal.example.test';
  const cafe = await planCafeBackend(project, options, plan, null, portal);
  assert(cafe.workers);
  const other = await planCafeBackend(project, options, plan, null, 'https://other.example.test');
  assert.notEqual(cafe.release, other.release);
  const target = join(directory, 'build');
  await stageCafeBuild(cafe, target);
  assert.deepEqual(JSON.parse(await readFile(join(target, 'packages/cafe-core/content/menu.json'))), {
    source: 'client', sample: false,
  });
  assert.equal(await readFile(join(target, 'apps/starter/worker-assets/images/menu/client.png'), 'utf8'), 'sample');
  await assert.rejects(readFile(join(target, 'Dockerfile')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(target, 'apps/starter/next.config.mjs')), { code: 'ENOENT' });
  assert.equal(cafe.runtime.has('worker.mjs'), false);
});

test('managed POS uses exact archived source, pinned runtime files, and only explicit client content', async (t) => {
  const { directory, project, source, put, commit } = await fixture(t);
  const options = { 'cafe-source': source, 'cafe-ref': commit, 'init-database': true };
  const cafe = await planCafeBackend(project, options, plan);
  assert.equal(cafe.sourceCommit, commit);
  assert.equal(cafe.database, 'turso');
  assert.match(cafe.worker, /^tl-pos-stg-[a-f0-9]{32}$/);
  assert.match(cafe.runtime.get('Dockerfile').toString(), /node:24-bookworm-slim@sha256:[0-9a-f]{64}/);
  await put(source, 'apps/starter/next.config.ts', 'uncommitted edit');
  assert.equal((await planCafeBackend(project, options, plan)).release, cafe.release);
  assert.notEqual((await planCafeBackend(project, { ...options, 'cafe-runtime-revision': '2' }, plan)).release, cafe.release);
  await assert.rejects(planCafeBackend(project, { ...options, 'cafe-ref': '--not-a-commit' }, plan), /SHA commit/);

  const target = join(directory, 'build');
  await stageCafeBuild(cafe, target);
  const nextConfig = await readFile(join(target, 'apps/starter/next.config.mjs'), 'utf8');
  assert.ok(nextConfig.includes('TAMPILOKA_CAFE_BUILD_RELEASE: "' + cafe.release + '"'));
  assert.deepEqual(JSON.parse(await readFile(join(target, 'apps/starter/content/menu.json'))), { source: 'client', sample: false });
  assert.equal(await readFile(join(target, 'apps/starter/public/images/menu/client.png'), 'utf8'), 'sample');
  await assert.rejects(readFile(join(target, 'apps/starter/public/images/menu/key.pem')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(target, '.env')), { code: 'ENOENT' });
  const fingerprint = await cafeConfigDigest(project);
  await put(project, 'content/menu.json', { source: 'revision', sample: false });
  assert.equal(await cafeConfigDigest(project), fingerprint);
  assert.notEqual((await planCafeBackend(project, options, plan)).release, cafe.release);
});

test('PostgreSQL fingerprint distinguishes column types that SQLite normalizes together', async (t) => {
  const { directory, project, source } = await fixture(t);
  const cafe = await planCafeBackend(project, { 'cafe-source': source }, plan);
  const target = join(directory, 'image');
  await stageCafeBuild(cafe, target);
  const { equalPostgresDefault, postgresSchemaVersion } = await import(join(target, 'tampiloka-postgres.mjs'));
  const { schemaVersion } = await import(join(target, 'tampiloka-initialize.mjs'));
  const snapshot = (type, id) => ({
    id, tables: { 'public.menu_variants': { columns: { price_idr: { type, notNull: true } } } },
  });
  assert.equal(postgresSchemaVersion(snapshot('bigint', 'a')), postgresSchemaVersion(snapshot('bigint', 'b')));
  assert.notEqual(postgresSchemaVersion(snapshot('bigint', 'a')), postgresSchemaVersion(snapshot('integer', 'a')));
  assert.match(postgresSchemaVersion(snapshot('bigint', 'a')), /^postgresql:v1:[a-f0-9]{64}$/);
  assert.notEqual(postgresSchemaVersion(snapshot('bigint', 'a')), schemaVersion(['price_idr INTEGER NOT NULL']));
  const number = { type: 'double precision', default: -6.9175 };
  assert.ok(equalPostgresDefault(number, "'-6.9175'::double precision"));
  assert.ok(equalPostgresDefault(number, "'-6.9175'::numeric"));
  assert.ok(!equalPostgresDefault(number, "'-6.9176'::double precision"));
  const json = { type: 'jsonb', default: `'{"allDay":true,"days":[0,1]}'::jsonb` };
  assert.ok(equalPostgresDefault(json, `'{"days": [0, 1], "allDay": true}'::jsonb`));
  assert.ok(!equalPostgresDefault(json, `'{"days": [1, 0], "allDay": true}'::jsonb`));
});

test('PostgreSQL schema verification requires a full usable unique index even when Drizzle reports no differences', async (t) => {
  const { directory, project, source } = await fixture(t);
  const cafe = await planCafeBackend(project, { 'cafe-source': source }, plan);
  const target = join(directory, 'image');
  await stageCafeBuild(cafe, target);
  const { assertPostgresSchema } = await import(join(target, 'tampiloka-postgres.mjs'));
  const index = 'order_requests_outlet_idempotency_unique';
  const keys = ['outlet_id', 'idempotency_key'];
  const snapshot = { tables: { 'public.order_requests': {
    name: 'order_requests', columns: {}, uniqueConstraints: {}, compositePrimaryKeys: {},
    indexes: { [index]: { name: index, isUnique: true, method: 'btree',
      columns: keys.map(expression => ({ expression, asc: true, nulls: 'last' })) } },
  } } };
  const row = { table_name: 'order_requests', index_name: index, full_unique: true,
    default_comparison: true, nulls_not_distinct: false, columns: keys, options: [0, 0] };
  const diff = { hasDataLoss: false, warnings: [], statementsToExecute: [] };
  async function verify(actual) {
    return assertPostgresSchema({ query: async (sql, args) => {
      assert.match(sql, /pg_catalog\.pg_index/);
      assert.match(sql, /i\.indpred IS NULL/);
      assert.deepEqual(args, [['order_requests']]);
      return { rows: [actual] };
    } }, snapshot, diff);
  }
  await verify(row);
  for (const changes of [{ full_unique: false }, { default_comparison: false },
    { nulls_not_distinct: true }, { columns: [...keys].reverse() }, { options: [1, 0] }]) {
    await assert.rejects(verify({ ...row, ...changes }), /requires a full unique index/);
  }
});

test('container settings keep credentials out of the Wrangler configuration and target an internal binding', async (t) => {
  const { project, source } = await fixture(t);
  const cafe = await planCafeBackend(project, { 'cafe-source': source }, plan);
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out_test', {}), /TAMPILOKA_INTROSPECTION_API_KEY/);
  const env = {
    TURSO_DATABASE_URL: 'libsql://fixture.example.test',
    TURSO_AUTH_TOKEN: 'fixture-database-secret',
    TAMPILOKA_INTROSPECTION_API_KEY: 'fixture-identity-secret',
    CAFE_MEDIA_SECRET: 'fixture-media-secret'.repeat(2),
    S3_ENDPOINT: 'https://storage.example.test',
    S3_BUCKET: 'fixture-private-bucket',
    S3_ACCESS_KEY_ID: 'fixture-storage-id',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-secret',
    UPLOADTHING_TOKEN: 'fixture-uploadthing-secret',
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare-secret',
  };
  const settings = cafeRuntimeSettings(cafe, plan, 'out_test', env);
  const wrangler = cafeWranglerConfig(cafe, settings.variables, 'app');
  assert.equal(wrangler.workers_dev, false);
  assert.equal(wrangler.preview_urls, false);
  assert.equal(wrangler.containers[0].images.base.dockerfile, 'app/Dockerfile');
  assert.equal(settings.variables.TAMPILOKA_OUTLET_ID, 'out_test');
  assert.equal(settings.variables.CAFE_DEMO_DB, '0');
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out_test', { ...env, CAFE_MEDIA_SECRET: 'short' }), /32 byte/);
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out_test', { ...env, S3_BUCKET: '' }), /S3_BUCKET/);
  assert.throws(() => cafeRuntimeSettings(cafe, plan, 'out_test', { ...env, S3_ENDPOINT: 'http://storage.example.test' }), /S3_ENDPOINT/);
  assert.deepEqual(Object.keys(settings.secrets), ['TAMPILOKA_INTROSPECTION_API_KEY', 'CAFE_MEDIA_SECRET', 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']);
  const upload = cafeRuntimeSettings({ ...cafe, storage: 'uploadthing' }, plan, 'out_test', env).secrets;
  assert.equal(upload.UPLOADTHING_TOKEN, env.UPLOADTHING_TOKEN);
  assert.equal(upload.S3_SECRET_ACCESS_KEY, undefined);
  assert.throws(() => cafeRuntimeSettings({ ...cafe, storage: 'uploadthing' }, plan, 'out_test', { ...env, UPLOADTHING_TOKEN: '' }), /UPLOADTHING_TOKEN/);
  const pg = { ...cafe, database: 'postgresql' };
  assert.throws(() => cafeRuntimeSettings(pg, plan, 'out_test', env), /DATABASE_URL/);
  const pgSettings = cafeRuntimeSettings(pg, plan, 'out_test', { ...env, DATABASE_URL: 'postgresql://fixture.example.test/cafe' });
  assert.equal(pgSettings.variables.DATABASE_PROVIDER, 'postgresql');
  assert.equal(pgSettings.secrets.TURSO_DATABASE_URL, undefined);
  for (const value of Object.values(settings.secrets)) assert.ok(!JSON.stringify(wrangler).includes(value));
  assert.equal(parseArguments(['deploy', '--cafe-source', source, '--init-database']).options['init-database'], true);
  assert.throws(() => parseArguments(['create', 'kedai', '--cafe-source', source]), /tidak berlaku/);

  const portal = 'https://portal.example.test';
  const artifact = await buildLanding({
    projectId: plan.projectId, site: normalizeSite({ name: 'Kedai' }), style: '',
  }, plan.origin, plan.issuer, { container: cafe.worker, portal, release: cafe.release, configDigest: 'a'.repeat(64) });
  assert.equal(artifact.backendRelease, cafe.release);
  const worker = await import('data:text/javascript;base64,' + Buffer.from(artifact.code).toString('base64'));
  const path = '/api/snapshot?surface=staff';
  const landing = await worker.default.fetch(new Request(plan.origin));
  assert.match(await landing.text(), /<a href="https:\/\/portal\.example\.test">Buka kasir di Portal Tampiloka<\/a>/);
  const request = new Request(plan.origin + path, { headers: { origin: portal } });
  assert.equal((await worker.default.fetch(request)).status, 503);
  const response = await worker.handleRequest(request, () => assert.fail('Remote fetch with service binding'), {
    CAFE_BACKEND: {
      async fetch(target) {
        assert.equal(target, plan.origin + '/api/v1/snapshot?surface=staff');
        return Response.json({ fixture: true });
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { fixture: true });
});

test('greenfield SQLite ownership is atomic, verified even without init, and rejects different projects and schema versions', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog } = await import('../src/landing/container/initialize.mjs');
  const db = new DatabaseSync(':memory:');
  const client = {
    async transaction(mode) {
      db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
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
    ...plan, tenantSlug: 'kedai', outletSlug: 'garut', coreOutletId: 'out_test',
    schema: [
      'CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT NOT NULL)',
      'CREATE TABLE outlets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, slug TEXT NOT NULL)',
    ],
    catalog: [
      { sql: 'INSERT INTO tenants VALUES (?, ?)', args: ['tenant_kedai', 'kedai'] },
      { sql: 'INSERT INTO outlets VALUES (?, ?, ?)', args: ['outlet_garut', 'tenant_kedai', 'garut'] },
    ],
  };
  try {
    await assert.rejects(initializeCatalog(client, settings), /unowned/);
    await assert.rejects(initializeCatalog(client, settings, () => [...settings.catalog, 'invalid']));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'").get().count, 0);
    await initializeCatalog(client, settings, () => settings.catalog);
    await initializeCatalog(client, settings, () => assert.fail('existing catalog must not be reseeded'));
    await initializeCatalog(client, settings);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tenants').get().count, 1);
    await assert.rejects(initializeCatalog(client, { ...settings, projectId: 'different-project' }), /different project/);
    await assert.rejects(initializeCatalog(client, { ...settings, schema: [...settings.schema, 'changed'] }), /reviewed schema migration/);
    db.exec('DROP TABLE tampiloka_cafe_owner');
    await assert.rejects(initializeCatalog(client, settings, () => settings.catalog), /unowned/);
    assert.equal(db.prepare('SELECT slug FROM tenants').get().slug, 'kedai');
  } finally {
    db.close();
  }
});

test('Workers reuse logs in with an in-memory owner token and never activates a mismatched build', async (t) => {
  const { project, source, put } = await fixture(t);
  await put(project, 'tampiloka.project.json', { projectId: plan.projectId, slug: 'kedai', template: 'cafe' });
  await put(project, 'landing/site.json', { name: 'Kedai', outlets: [{ slug: 'garut', name: 'Garut' }] });
  await put(project, 'landing/style.css', '');
  const issuer = 'https://auth-staging.tampiloka.site';
  const env = {
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test', TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://portal.example.test', CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32), CLOUDFLARE_API_TOKEN: 'fixture',
    CLIENT_LANDING_PROVISIONING_KEY: 'fixture',
    TAMPILOKA_INTROSPECTION_API_KEY: 'fixture', CAFE_MEDIA_SECRET: 'x'.repeat(32), TURSO_AUTH_TOKEN: 'fixture',
    TURSO_DATABASE_URL: 'libsql://db.example.test', S3_ENDPOINT: 'https://storage.example.test',
    S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'fixture',
  };
  const options = {
    dir: project, org: plan.organizationId, domain: new URL(plan.origin).hostname, yes: true,
    'cafe-source': source, 'cafe-runtime': 'workers', 'native-pos': true,
  };
  const expected = await deployLanding({ ...options, 'dry-run': true }, { env });
  const configDigest = await cafeConfigDigest(project);
  const version = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const account = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers`;
  const backend = account + '/scripts/' + expected.cafeWorker;
  const script = account + '/scripts/' + expected.worker;
  const ok = (result) => Response.json({ success: true, result });
  const missing = () => Response.json({ errors: [{ code: 10007 }] }, { status: 404 });
  let upload;
  let releaseChecks = 0;
  let signIns = 0;
  const fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const { pathname } = url;
    const method = init.method ?? 'GET';
    if (url.origin === issuer) {
      assert.equal(init.headers.authorization, 'Bearer fixture-oauth-access');
      return Response.json({ ...expected, registered: false, outletId: 'out_fixture' });
    }
    if (url.hostname.endsWith('.workers.dev')) {
      if (pathname === '/health') return Response.json({ ok: true, projectId: plan.projectId, build: expected.build });
      if (pathname === '/') return new Response('', { headers: { 'content-type': 'text/html', 'x-tampiloka-build': expected.build } });
      if (pathname === '/style.css') return new Response('', { headers: { 'content-type': 'text/css' } });
      assert.equal(pathname, '/api/v1/deployment');
      releaseChecks++;
      return Response.json({
        ready: true, projectId: plan.projectId, issuer, organizationId: plan.organizationId,
        outletId: 'out_fixture', serviceId: expected.serviceId, tenantSlug: 'kedai', outletSlug: 'garut',
        databaseTenantId: 'tenant_kedai', databaseOutletId: 'outlet_garut', configDigest,
        buildRelease: 'f'.repeat(64),
      }, { headers: { 'x-tampiloka-cafe-release': expected.cafeRelease } });
    }
    assert.equal(url.hostname, 'api.cloudflare.com');
    if (pathname === '/client/v4/zones/' + env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID) {
      return ok({ id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, status: 'active', name: 'example.test', account: { id: env.CLOUDFLARE_ACCOUNT_ID } });
    }
    if (pathname.endsWith('/workers/routes')) return ok([]);
    if (pathname === '/client/v4/zones') return Response.json({
      success: true, result: [{ id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, account: { id: env.CLOUDFLARE_ACCOUNT_ID } }],
      result_info: { count: 1, total_count: 1, total_pages: 1, page: 1, per_page: 50 },
    });
    if (pathname === account + '/domains' || pathname.endsWith('/dns_records')) { assert.equal(method, 'GET'); return ok([]); }
    if (pathname === backend + '/deployments') return ok({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
    if (pathname === backend + '/versions/' + version) return ok({
      annotations: { 'workers/message': `Tampiloka POS ${plan.projectId} ${expected.cafeRelease}`, 'workers/tag': expected.cafeRelease },
      resources: { script: { named_handlers: [{ name: 'CafeBackend', handlers: ['fetch'] }] } },
    });
    if (pathname === backend + '/subdomain') return ok({ enabled: false, previews_enabled: false });
    if (pathname === script + '/deployments') { assert.equal(method, 'GET'); return missing(); }
    if (pathname === script + '/versions' && method === 'GET') return missing();
    if (pathname === script + '/versions') {
      upload = JSON.parse(await init.body.get('metadata').text());
      return ok({ id: version });
    }
    assert.equal(pathname, script + '/subdomain');
    return ok({ previews_enabled: true, preview_url_suffix: `-${expected.worker}.staging.workers.dev` });
  };
  const signIn = async (input) => {
    assert.deepEqual(input, { issuer, fetcher });
    signIns++;
    return { token: 'fixture-oauth-access', expiresAt: Date.now() + 60000 };
  };
  await assert.rejects(deployLanding(options, { env, fetcher, signIn, wait: async () => {} }), /rilis staging yang diharapkan/);
  assert.equal(signIns, 1);
  assert.ok(releaseChecks > 0);
  assert.match(upload.annotations['workers/message'], new RegExp(`config-sha256=${configDigest} backend-release=${expected.cafeRelease}$`));
  assert.deepEqual(upload.bindings, [{
    name: 'CAFE_BACKEND', type: 'service', service: expected.cafeWorker, environment: 'production', entrypoint: 'CafeBackend',
  }]);
});

test('Worker backend privacy checks the target and all visible zone pages and fails closed', async () => {
  const accountId = '1'.repeat(32);
  const zoneId = '2'.repeat(32);
  const otherZone = '3'.repeat(32);
  const cafe = { worker: 'tl-pos-stg-' + 'a'.repeat(32), workers: true };
  const ok = (result) => Response.json({ success: true, result });
  const verify = async (failure, fresh = false) => {
    const calls = [];
    const fetcher = async (input, { method }) => {
      assert.equal(method, 'GET');
      const url = new URL(input);
      const { pathname } = url;
      if (pathname.endsWith('/subdomain')) return ok({ enabled: false, previews_enabled: failure === 'preview' });
      if (pathname.endsWith('/domains')) return ok(failure === 'domain' ? [{ hostname: 'bad.example.test' }] : []);
      if (pathname.endsWith('/workers/routes')) {
        const id = pathname.split('/')[4];
        calls.push(id);
        if (failure === 'scope' && id === otherZone) return new Response(null, { status: 403 });
        if ((failure === 'target' && id === zoneId) || (failure === 'other' && id === otherZone)) {
          return ok([{ pattern: '*.example.test/*', script: cafe.worker }]);
        }
        return ok([{ pattern: 'example.test/private/*', script: null }, { pattern: 'example.test/*', script: 'unrelated' }]);
      }
      assert.equal(pathname, '/client/v4/zones');
      assert.equal(url.searchParams.get('account.id'), accountId);
      const page = Number(url.searchParams.get('page'));
      return Response.json({
        success: true, result: [{ id: page === 1 ? zoneId : otherZone, account: { id: accountId } }],
        result_info: { count: 1, total_count: 2, total_pages: failure === 'pagination' ? 1 : 2, per_page: 1, page },
      });
    };
    const cloud = cloudflare({ accountId, zoneId, fetcher });
    const check = fresh ? cloud.assertCafeBackendRoutesClear : cloud.assertCafeBackendPrivate;
    if (failure) await assert.rejects(check(cafe), /privat|Workers Routes/);
    else {
      await check(cafe);
      assert.deepEqual(calls, [zoneId, otherZone]);
    }
  };
  for (const failure of [null, 'target', 'other', 'scope', 'pagination', 'preview', 'domain']) await verify(failure);
  await verify(null, true);
  await verify('target', true);
});
