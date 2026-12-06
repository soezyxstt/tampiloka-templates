import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cloudflare } from '../src/landing/cloudflare.mjs';
import { cafeConfigDigest, LANDING_SCOPES } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { planTursoDatabase, provisionTurso } from '../src/landing/turso-provisioning.mjs';

const projectId = '96edeeb4-203b-4c17-bcc1-4bb8861fe33d';
const organizationId = 'org_test';
const issuer = 'https://auth-staging.tampiloka.site';
const portal = 'https://portal.example.test';
const domain = 'kedai.staging.example.test';
const origin = 'https://' + domain;
const outletId = 'out_garut';
const accountId = '1'.repeat(32);
const zoneId = '2'.repeat(32);
const sqlToken = [
  Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: 'fixture' })).toString('base64url'),
  'synthetic-signature',
].join('.');
const owner = `Tampiloka landing ${projectId} ${domain}`;

// Backward compatibility of the landing-version annotation parser: versions
// deployed before Turso recording (no turso suffix, like the live 7a7987ad)
// parse with null Turso fields, generation versions parse both fields, and
// malformed suffixes fail closed. cloud.previous() shares this parser with
// cloud.current(), so rollback targets keep working for both shapes.
test('landing annotation parser keeps legacy versions readable and parses recorded Turso identity', async () => {
  const worker = 'tl-stg-kedai-0123456789abcdef';
  const account = `/client/v4/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${worker}`;
  const legacyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const generationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const badId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const legacyRelease = 'b'.repeat(64);
  const generationRelease = 'd'.repeat(64);
  const tursoName = 'tl-stg-kedai-0123456789abcdef0123';
  const bindingFor = (release) => [{
    name: 'CAFE_BACKEND', type: 'service', service: 'tl-pos-stg-' + release.slice(0, 32),
    environment: 'production', entrypoint: 'CafeBackend',
  }];
  const versions = new Map([
    [legacyId, {
      id: legacyId,
      annotations: {
        'workers/message': `${owner} config-sha256=${'a'.repeat(64)} backend-release=${legacyRelease}`,
        'workers/tag': 'c'.repeat(64),
      },
      resources: { bindings: bindingFor(legacyRelease) },
    }],
    [generationId, {
      id: generationId,
      annotations: {
        'workers/message': `${owner} config-sha256=${'a'.repeat(64)} backend-release=${generationRelease} turso-database=${tursoName} turso-generation=2`,
        'workers/tag': 'e'.repeat(64),
      },
      resources: { bindings: bindingFor(generationRelease) },
    }],
    [badId, {
      id: badId,
      annotations: {
        'workers/message': `${owner} config-sha256=${'a'.repeat(64)} backend-release=${generationRelease} turso-database=${tursoName} turso-generation=UPPER`,
        'workers/tag': 'f'.repeat(64),
      },
      resources: { bindings: bindingFor(generationRelease) },
    }],
  ]);
  let deployments = [];
  const ok = (result) => Response.json({ success: true, result });
  const cloud = cloudflare({
    accountId, zoneId, token: 'fixture', worker, domain, projectId,
    async fetcher(url) {
      const { pathname } = new URL(url);
      if (pathname === script + '/deployments') return ok({ deployments });
      assert.equal(pathname.startsWith(script + '/versions/'), true, pathname);
      return ok(versions.get(pathname.split('/').at(-1)));
    },
  });
  const deployment = (versionId) => ({ id: randomUUID(), versions: [{ version_id: versionId, percentage: 100 }] });

  deployments = [deployment(generationId), deployment(legacyId)];
  const current = await cloud.current();
  assert.equal(current.id, generationId);
  assert.equal(current.backendRelease, generationRelease);
  assert.equal(current.tursoDatabaseName, tursoName);
  assert.equal(current.tursoDatabaseGeneration, '2');

  // The rollback target is the legacy version: no Turso recording, still readable.
  const previous = await cloud.previous(current);
  assert.equal(previous.id, legacyId);
  assert.equal(previous.backendRelease, legacyRelease);
  assert.equal(previous.tursoDatabaseName, null);
  assert.equal(previous.tursoDatabaseGeneration, null);

  // And a generation version as rollback target exposes its recorded identity.
  const generationPrevious = await cloud.previous({ id: legacyId });
  assert.equal(generationPrevious.id, generationId);
  assert.equal(generationPrevious.tursoDatabaseGeneration, '2');

  deployments = [deployment(badId)];
  await assert.rejects(cloud.current(), /di luar proyek CLI ini/);
});

// The annotation writer records the generation identity only when the build
// carries it; builds without Turso metadata keep the exact legacy format.
test('prepare records Turso identity in the annotation only for generation builds', async () => {
  const worker = 'tl-stg-kedai-0123456789abcdef';
  const account = `/client/v4/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${worker}`;
  const legacyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const uploadedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const release = 'c'.repeat(64);
  const tursoName = 'tl-stg-kedai-0123456789abcdef0123';
  const legacyAnnotations = {
    'workers/message': `${owner} config-sha256=${'a'.repeat(64)} backend-release=${'b'.repeat(64)}`,
    'workers/tag': 'd'.repeat(64),
  };
  let items = [{ id: legacyId, annotations: legacyAnnotations, metadata: {}, number: 1 }];
  const uploads = [];
  const ok = (result) => Response.json({ success: true, result });
  const cloud = cloudflare({
    accountId, zoneId, token: 'fixture', worker, domain, projectId,
    async fetcher(url, init = {}) {
      const { pathname } = new URL(url);
      if (pathname === script + '/versions' && (init.method ?? 'GET') === 'GET') return ok({ items });
      assert.equal(pathname, script + '/versions');
      assert.equal(init.method, 'POST');
      uploads.push(JSON.parse(await init.body.get('metadata').text()));
      return ok({ id: uploads.length === 1 ? uploadedId : otherId });
    },
  });
  const active = { id: legacyId, deploymentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
  const binding = 'tl-pos-stg-' + release.slice(0, 32);
  const prepared = await cloud.prepare({
    code: 'worker code', digest: 'f'.repeat(64), configDigest: 'a'.repeat(64), backendRelease: release,
    tursoDatabaseName: tursoName, tursoDatabaseGeneration: '2',
  }, binding, 'CafeBackend', active);
  assert.equal(prepared.version.tursoDatabaseName, tursoName);
  assert.equal(prepared.version.tursoDatabaseGeneration, '2');
  assert.equal(
    uploads[0].annotations['workers/message'],
    `${owner} config-sha256=${'a'.repeat(64)} backend-release=${release} turso-database=${tursoName} turso-generation=2`,
  );
  assert.deepEqual(uploads[0].bindings, [{
    name: 'CAFE_BACKEND', type: 'service', service: binding, environment: 'production', entrypoint: 'CafeBackend',
  }]);

  items = [{
    id: uploadedId,
    annotations: {
      'workers/message': `${owner} config-sha256=${'a'.repeat(64)} backend-release=${release} turso-database=${tursoName} turso-generation=2`,
      'workers/tag': 'f'.repeat(64),
    },
    metadata: {}, number: 2,
  }];
  const plain = await cloud.prepare({
    code: 'worker code', digest: 'f'.repeat(64), configDigest: 'a'.repeat(64), backendRelease: release,
  }, binding, 'CafeBackend', active);
  assert.equal(plain.version.tursoDatabaseName, null);
  assert.equal(
    uploads[1].annotations['workers/message'],
    `${owner} config-sha256=${'a'.repeat(64)} backend-release=${release}`,
  );
});

async function cafeFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-turso-upgrade-'));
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
  await put(source, 'apps/starter/content/menu.json', { source: 'upstream-v1' });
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
  await put(project, 'config/cafe.json', {
    modules: ['catalog', 'ordering', 'cashier'], venue: { tenantSlug: 'kedai', outletSlug: 'garut' },
  });
  await put(project, 'config/storage.json', { database: 'turso', objectStorage: 's3' });
  await put(project, 'content/menu.json', { source: 'client', sample: false });
  await put(project, 'content/tables.json', []);
  await put(project, 'landing/site.json', { name: 'Kedai', outlets: [{ slug: 'garut', name: 'Garut' }] });
  await put(project, 'landing/style.css', '');
  await put(project, 'tampiloka.project.json', { projectId, slug: 'kedai', template: 'cafe' });
  const git = (args) => execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Cafe v1']);
  const commitV1 = git(['rev-parse', 'HEAD']);
  const commitV2 = async () => {
    await put(source, 'apps/starter/content/menu.json', { source: 'upstream-v2' });
    git(['add', '.']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Cafe v2']);
    return git(['rev-parse', 'HEAD']);
  };
  return { directory, project, source, commitV1, commitV2 };
}

// Deploy-level regression for the Step 3B failure: an active Workers landing
// (legacy annotation without Turso fields, like 7a7987ad) may be upgraded to a
// new Cafe source commit + --native-pos while staying on the exact same
// generation database, but switching generation or losing the verified
// Infisical receipt must still fail before anything is published.
test('active generation target upgrades Cafe commit and native POS on the same verified Turso database', async (t) => {
  const { project, source, commitV1, commitV2 } = await cafeFixture(t);
  const env = {
    XDG_STATE_HOME: join(project, 'state'),
    PATH: process.env.PATH,
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test',
    TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: portal,
    TAMPILOKA_TURSO_ORG: 'fixture-company',
    TAMPILOKA_TURSO_GROUP: 'fixture-staging',
    TAMPILOKA_TURSO_PLATFORM_TOKEN: 'fixture-platform-secret',
    TAMPILOKA_INFISICAL_DOMAIN: 'https://vault.example.test',
    TAMPILOKA_INFISICAL_PROJECT_ID: 'dbc021cf-7b12-4bb4-ad3c-8518ac0e1b4d',
    TAMPILOKA_INFISICAL_CAFE_PATH: '/clients/kedai/garut/secrets',
    TAMPILOKA_INFISICAL_ACCESS_TOKEN: sqlToken,
    CLIENT_LANDING_PROVISIONING_KEY: 'fixture-key',
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'fixture-identity',
    CLOUDFLARE_ACCOUNT_ID: accountId,
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: zoneId,
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare',
    TAMPILOKA_INTROSPECTION_API_KEY: 'fixture-introspection',
    CAFE_MEDIA_SECRET: 'x'.repeat(32),
    S3_ENDPOINT: 'https://storage.example.test',
    S3_BUCKET: 'fixture-bucket',
    S3_ACCESS_KEY_ID: 'fixture',
    S3_SECRET_ACCESS_KEY: 'fixture',
  };
  const tursoPlan = {
    environment: 'staging', origin, issuer, organizationId, projectId,
    serviceId: `svc_cafe_${projectId}`, slug: 'kedai', primaryOutletSlug: 'garut',
  };
  const selected = planTursoDatabase(tursoPlan, env, `${outletId}:2`);
  const databaseMeta = {
    DbId: '6e958ef2-079a-48d7-8f64-dcc36c605ad8', Name: selected.name,
    Hostname: `${selected.name}-fixture-company.turso.io`, group: selected.group,
    block_reads: false, block_writes: false,
  };

  // Infisical folder fixture (get/create/delete over a Map).
  const infisicalState = new Map();
  async function infisicalRun(args, _runtime, options = {}) {
    if (args[2] === 'get') {
      return JSON.stringify([...infisicalState].map(([secretKey, secretValue]) => ({ secretKey, secretValue })));
    }
    if (args[2] === 'create') {
      const line = options.input.trimEnd();
      const separator = line.indexOf('=');
      const [key, value] = [line.slice(0, separator), line.slice(separator + 1)];
      if (infisicalState.has(key)) throw new Error('fixture create conflict');
      infisicalState.set(key, value);
      return '';
    }
    assert.equal(args[2], 'delete');
    assert.ok(args.includes('TAMPILOKA_TURSO_PROVISION_LOCK'));
    infisicalState.delete('TAMPILOKA_TURSO_PROVISION_LOCK');
    return '';
  }

  const seedOptions = {
    dir: project, domain, org: organizationId, yes: true,
    'cafe-source': source, 'cafe-ref': commitV1, 'cafe-runtime': 'workers',
    'provision-turso': true, 'turso-generation': `${outletId}:2`,
  };
  const plannedSeed = await deployLanding({ ...seedOptions, 'dry-run': true }, { env });
  const account = `/client/v4/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${plannedSeed.worker}`;
  const previewSuffix = `-${plannedSeed.worker}.staging.workers.dev`;
  const configDigest = await cafeConfigDigest(project);
  const legacyVersionId = '7a7987ad-e5eb-4b51-93e7-2f08aff5da9c';
  const candidateVersionId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const backendVersionId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const route = {
    id: 'route_fixture', hostname: domain, service: plannedSeed.worker, zone_id: zoneId, enabled: true,
  };
  const legacyMessage = `${owner} config-sha256=${configDigest} backend-release=${plannedSeed.cafeRelease}`;
  const landingVersions = new Map();
  let deployments = [];
  let subdomain = { enabled: false, previews_enabled: false };
  let routeAttached = false;
  function setLegacyActive() {
    landingVersions.set(legacyVersionId, {
      id: legacyVersionId,
      annotations: { 'workers/message': legacyMessage, 'workers/tag': 'a'.repeat(64) },
      resources: { bindings: [{
        name: 'CAFE_BACKEND', type: 'service', service: plannedSeed.cafeWorker,
        environment: 'production', entrypoint: 'CafeBackend',
      }] },
    });
    deployments = [{ id: randomUUID(), versions: [{ version_id: legacyVersionId, percentage: 100 }] }];
    routeAttached = true;
  }

  // Turso catalogue fixture.
  const tursoCalls = { create: 0, mint: 0, lookup: 0 };
  let tursoDatabase = null;

  // Cafe backend fixture, filled by the injected publish stub.
  const backendCafes = new Map();
  const backendVersions = new Map();
  let publishedBackend = null;
  const publishCafeWorker = async (cafe, runtime, _env, { beforeUpload }) => {
    await beforeUpload();
    publishedBackend = { cafe, runtime };
    backendCafes.set(cafe.worker, cafe);
    backendVersions.set(cafe.worker, backendVersionId);
    return backendVersionId;
  };

  const ok = (result) => Response.json({ success: true, result });
  const missing = () => Response.json({ errors: [{ code: 10007 }] }, { status: 404 });
  const landingVersionFor = (hostname) => [...landingVersions.values()]
    .find((version) => hostname.startsWith(`https://${version.id.slice(0, 8)}`));
  function deploymentPayload(release) {
    return {
      ready: true, projectId, organizationId, issuer, outletId, serviceId: plannedSeed.serviceId,
      tenantSlug: 'kedai', outletSlug: 'garut', databaseTenantId: 'tenant_kedai',
      databaseOutletId: 'outlet_garut', configDigest, buildRelease: release,
    };
  }

  const fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const { pathname, searchParams } = url;
    const method = init.method ?? 'GET';
    if (url.origin === issuer) {
      if (pathname === '/.well-known/openid-configuration') {
        return Response.json({
          issuer, authorization_endpoint: issuer + '/api/auth/oauth2/authorize',
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (pathname === '/api/auth/oauth2/authorize') {
        const next = new URL('https://staging.tampiloka.site/auth/sign-in');
        next.search = searchParams.toString();
        next.searchParams.set('exp', '1800000000');
        next.searchParams.set('ba_iat', '1799999400000');
        for (const name of [...next.searchParams.keys(), 'ba_param'].sort()) {
          next.searchParams.append('ba_param', name);
        }
        next.searchParams.set('sig', 'fixture');
        return Response.redirect(next.href);
      }
      assert.match(pathname, /\/client-landings\//);
      const registered = method === 'PUT' ? true : routeAttached;
      return Response.json({
        projectId, organizationId, origin: plannedSeed.origin, clientId: plannedSeed.clientId,
        redirectUri: plannedSeed.redirectUri, serviceId: plannedSeed.serviceId, serviceType: 'cafe',
        outletId, registered,
      });
    }
    if (url.origin === origin || url.origin.endsWith(previewSuffix)) {
      const isPreview = url.origin !== origin;
      if (isPreview && !subdomain.previews_enabled) return new Response(null, { status: 404 });
      if (!isPreview && pathname === '/auth/sign-in') {
        const authorize = new URL(issuer + '/api/auth/oauth2/authorize');
        authorize.searchParams.set('client_id', plannedSeed.clientId);
        authorize.searchParams.set('redirect_uri', plannedSeed.redirectUri);
        authorize.searchParams.set('scope', LANDING_SCOPES);
        authorize.searchParams.set('response_type', 'code');
        authorize.searchParams.set('resource', issuer + '/api/auth/oauth2/userinfo');
        authorize.searchParams.set('code_challenge_method', 'S256');
        authorize.searchParams.set('state', 'a'.repeat(43));
        authorize.searchParams.set('code_challenge', 'c'.repeat(43));
        return Response.redirect(authorize.href);
      }
      const version = isPreview ? landingVersionFor(url.origin)
        : landingVersions.get(deployments[0]?.versions[0]?.version_id);
      assert.ok(version, `no landing version for ${url.origin}`);
      const release = /backend-release=([a-f0-9]{64})/.exec(version.annotations['workers/message'])?.[1];
      if (pathname === '/health') {
        return Response.json({ ok: true, projectId, build: version.annotations['workers/tag'] });
      }
      if (pathname === '/') {
        return new Response('<html></html>', { headers: {
          'content-type': 'text/html', 'x-tampiloka-build': version.annotations['workers/tag'],
        } });
      }
      if (pathname === '/style.css') return new Response('', { headers: { 'content-type': 'text/css' } });
      if (pathname === '/api/v1/deployment') return Response.json(deploymentPayload(release));
      if (pathname === '/api/v1/snapshot') {
        return Response.json({ error: { code: 'AUTH_TOKEN_REQUIRED' } }, { status: 401 });
      }
      assert.equal(pathname, '/api/snapshot');
      if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: {
          'access-control-allow-origin': portal,
          'access-control-allow-methods': 'GET',
          'access-control-allow-headers': 'authorization, content-type, x-tampiloka-outlet-id, x-tampiloka-service-id',
        } });
      }
      assert.equal(init.headers.origin, portal);
      assert.ok(init.headers.authorization?.startsWith('Bearer '));
      return Response.json({
        data: {
          runtime: { demo: false },
          outlet: { id: 'outlet_garut', tenantId: 'tenant_kedai', slug: 'garut' },
        },
      }, { headers: { 'access-control-allow-origin': portal } });
    }
    if (url.hostname === databaseMeta.Hostname) {
      assert.equal(init.headers.authorization, 'Bearer ' + sqlToken);
      return Response.json({ results: [
        { type: 'ok', response: { result: { rows: [] } } },
        { type: 'ok' },
      ] });
    }
    if (url.hostname === 'api.turso.tech') {
      assert.equal(init.headers.authorization, 'Bearer fixture-platform-secret');
      const collection = `/v1/organizations/${selected.organization}/databases`;
      if (method === 'GET') {
        tursoCalls.lookup++;
        assert.equal(pathname, collection + '/' + selected.name);
        return tursoDatabase ? Response.json({ database: tursoDatabase }) : new Response(null, { status: 404 });
      }
      if (pathname === collection && method === 'POST') {
        tursoCalls.create++;
        assert.deepEqual(JSON.parse(init.body), { name: selected.name, group: selected.group });
        tursoDatabase = { ...databaseMeta };
        return Response.json({ database: tursoDatabase });
      }
      assert.ok(pathname.endsWith('/' + selected.name + '/auth/tokens'));
      tursoCalls.mint++;
      return Response.json({ jwt: sqlToken });
    }
    assert.equal(url.origin, 'https://api.cloudflare.com');
    const zone = `/client/v4/zones/${zoneId}`;
    if (pathname === zone) {
      return ok({ id: zoneId, name: 'example.test', status: 'active', account: { id: accountId } });
    }
    if (pathname === zone + '/workers/routes') return ok([]);
    if (pathname === zone + '/dns_records') return ok([]);
    if (pathname === account + '/domains') {
      assert.equal(method, 'GET');
      if (searchParams.get('service')?.startsWith('tl-pos-stg-')) return ok([]);
      return ok(routeAttached ? [route] : []);
    }
    if (pathname === account + '/workers') return ok([]);
    if (pathname === `${account}/workers/${plannedSeed.worker}`) {
      return ok({
        name: plannedSeed.worker, id: 'b'.repeat(32), deployed_on: '2026-12-03T00:00:00Z',
        subdomain: { ...subdomain, preview_url_suffix: previewSuffix, url: `https://${previewSuffix.slice(1)}` },
      });
    }
    const backendWorker = /\/scripts\/([^/]+)\//.exec(pathname)?.[1];
    if (pathname.startsWith(`${account}/scripts/tl-pos-stg-`)) {
      const cafe = backendCafes.get(backendWorker);
      const published = backendVersions.get(backendWorker);
      if (pathname.endsWith('/deployments')) {
        return published
          ? ok({ deployments: [{ versions: [{ version_id: published, percentage: 100 }] }] })
          : missing();
      }
      if (pathname.endsWith('/versions')) return missing();
      if (pathname.endsWith('/subdomain')) return ok({ enabled: false, previews_enabled: false });
      assert.ok(cafe && published, pathname);
      return ok({
        id: published,
        annotations: { 'workers/message': cafe.owner, 'workers/tag': cafe.release },
        resources: { script: { handlers: ['fetch'], named_handlers: [{ name: 'CafeBackend', handlers: ['fetch'] }] } },
      });
    }
    if (pathname === script + '/deployments') {
      if (method === 'GET') return ok({ deployments });
      const deployment = { id: randomUUID(), ...JSON.parse(init.body) };
      deployments.unshift(deployment);
      return ok(deployment);
    }
    if (pathname === script + '/versions') {
      if (method === 'GET') {
        return ok({ items: [...landingVersions.values()].map((version) => ({
          id: version.id, annotations: version.annotations, metadata: {}, number: 1,
        })) });
      }
      const metadata = JSON.parse(await init.body.get('metadata').text());
      landingVersions.set(candidateVersionId, {
        id: candidateVersionId, annotations: metadata.annotations,
        resources: { bindings: metadata.bindings, script: { handlers: ['fetch'] } },
      });
      return ok({ id: candidateVersionId });
    }
    if (pathname.startsWith(script + '/versions/')) {
      return ok(landingVersions.get(pathname.split('/').at(-1)));
    }
    assert.equal(pathname, script + '/subdomain');
    if (method === 'POST') subdomain = JSON.parse(init.body);
    return ok({ ...subdomain, preview_url_suffix: previewSuffix });
  };

  const dependencies = { env, fetcher, infisical: infisicalRun, publishCafeWorker, wait: async () => {}, report: () => {} };

  // Seed the generation database exactly as the original active deploy did:
  // one create, one mint, receipt and credentials stored in Infisical.
  const seeded = await provisionTurso(selected, tursoPlan, outletId, env, { fetcher, run: infisicalRun });
  assert.equal(seeded.tursoDatabaseId, databaseMeta.DbId);
  assert.deepEqual({ ...tursoCalls }, { create: 1, mint: 1, lookup: 2 });
  const savedState = [...infisicalState].sort();
  setLegacyActive();

  const commit2 = await commitV2();
  const upgradeOptions = { ...seedOptions, 'cafe-ref': commit2, 'native-pos': true };
  const plannedUpgrade = await deployLanding({ ...upgradeOptions, 'dry-run': true }, { env });
  assert.notEqual(plannedUpgrade.cafeRelease, plannedSeed.cafeRelease);
  assert.notEqual(plannedUpgrade.cafeWorker, plannedSeed.cafeWorker);
  assert.equal(plannedUpgrade.tursoDatabaseName, selected.name);
  assert.equal(plannedUpgrade.tursoDatabaseGeneration, '2');

  const beforeUpgrade = { ...tursoCalls };
  const result = await deployLanding(upgradeOptions, dependencies);
  assert.equal(result.verified, true);
  assert.equal(result.versionId, candidateVersionId);
  assert.equal(result.build, plannedUpgrade.build);
  assert.equal(result.cafeSourceCommit, commit2);
  assert.equal(result.cafeRelease, plannedUpgrade.cafeRelease);
  assert.equal(result.cafeBackend, 'deployed');
  assert.equal(result.tursoDatabaseId, databaseMeta.DbId);
  assert.equal(result.tursoDatabaseName, selected.name);
  assert.equal(result.tursoDatabaseGeneration, '2');
  assert.equal(result.nativePos, true);
  // The new backend was published with the originally seeded credentials:
  // no new database, no newly minted token, Infisical state untouched.
  assert.equal(publishedBackend.cafe.sourceCommit, commit2);
  assert.equal(publishedBackend.cafe.release, plannedUpgrade.cafeRelease);
  assert.equal(publishedBackend.runtime.secrets.TURSO_DATABASE_URL, seeded.TURSO_DATABASE_URL);
  assert.equal(publishedBackend.runtime.secrets.TURSO_AUTH_TOKEN, seeded.TURSO_AUTH_TOKEN);
  assert.equal(tursoCalls.create, beforeUpgrade.create);
  assert.equal(tursoCalls.mint, beforeUpgrade.mint);
  assert.ok(tursoCalls.lookup > beforeUpgrade.lookup, 'provisioning verified the existing database');
  assert.deepEqual([...infisicalState].sort(), savedState);
  // The new landing version records the generation identity for future deploys.
  assert.match(
    landingVersions.get(candidateVersionId).annotations['workers/message'],
    new RegExp(` turso-database=${selected.name} turso-generation=2$`),
  );

  // Switching the now-recorded active target to another generation fails
  // closed before publishing anything or contacting database creation.
  publishedBackend = null;
  const beforeSwitch = { ...tursoCalls };
  await assert.rejects(
    deployLanding({ ...upgradeOptions, 'turso-generation': `${outletId}:3` }, dependencies),
    /--turso-generation tidak dapat mengganti database pada layanan atau Worker aktif\.$/,
  );
  assert.equal(publishedBackend, null);
  assert.deepEqual({ ...tursoCalls }, beforeSwitch);
  assert.deepEqual([...infisicalState].sort(), savedState);

  // With the legacy (unrecorded) active landing and no receipt at all, the
  // same generation is equally unprovable and must fail before publishing.
  setLegacyActive();
  infisicalState.clear();
  publishedBackend = null;
  const beforeUnreceipted = { ...tursoCalls };
  await assert.rejects(
    deployLanding(upgradeOptions, dependencies),
    /--turso-generation tidak dapat mengganti database pada layanan atau Worker aktif\. Receipt Turso untuk generasi ini belum tersimpan\./,
  );
  assert.equal(publishedBackend, null);
  assert.deepEqual({ ...tursoCalls }, beforeUnreceipted);
  assert.equal(infisicalState.size, 0);
});
