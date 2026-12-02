import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildLanding, loadLanding, normalizeSite, writeLanding } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { main, parseArguments } from '../src/index.mjs';

const issuer = 'https://identity.example.test';
const domain = 'kedai.clients-staging.example.test';
const origin = 'https://' + domain;
const organizationId = 'org_test';

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-landing-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectId = randomUUID();
  const site = normalizeSite({
    name: 'Kedai <Senja>', accent: '#ffddbb', theme: 'editorial',
    logo: 'https://images.example.test/brand.png', email: 'kopi@example.test',
    whatsapp: '628123456789', address: 'Jalan Kenari',
    outlets: [{ slug: 'utama', name: 'Outlet Utama', address: 'Jalan Garut' }],
    links: [{ label: 'Lihat menu', url: 'https://menu.example.test' }],
  });
  await writeLanding(directory, site);
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({ projectId, slug: 'kedai' }));
  return { directory, projectId, site };
}

test('new-cafe alias preserves Cafe template selection and command-specific flags', () => {
  assert.equal(parseArguments(['new-cafe', 'kedai', '--yes']).options.template, 'cafe');
  assert.throws(() => parseArguments(['new-cafe', 'kedai', '--template', 'commerce']), /hanya menerima/);
  assert.throws(() => parseArguments(['create', 'kedai', '--domain', domain]), /tidak berlaku/);
  assert.throws(() => parseArguments(['deploy', '--logo', 'https://example.test']), /tidak berlaku/);
  assert.throws(() => normalizeSite({ name: 'Kedai', logo: 'https://user:pw@example.test/logo' }), /logo/);
  assert.throws(() => normalizeSite({ name: 'Kedai', outlets: [{ slug: 'utama', name: 'Utama' }, { slug: 'utama', name: 'Cabang' }] }), /unik/);
});

test('real Cafe initialization copies logo, contact, and main outlet into POS configuration', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outlets = join(directory, 'outlets.json');
  await writeFile(outlets, JSON.stringify([{ slug: 'garut', name: 'Gerai Garut', address: 'Jalan Garut' }]));
  const result = await main([
    'new-cafe', 'kedai', '--out', directory, '--name', 'Kedai Senja', '--outlets', outlets,
    '--logo', 'https://images.example.test/brand.png', '--whatsapp', '628123456789', '--yes', '--json',
  ]);
  assert.equal(result.template, 'cafe');
  const { readFile } = await import('node:fs/promises');
  const cafe = JSON.parse(await readFile(join(result.directory, 'config/cafe.json'), 'utf8'));
  assert.equal(cafe.brand.logo, 'https://images.example.test/brand.png');
  assert.deepEqual(cafe.venue, {
    tenantSlug: 'kedai', outletSlug: 'garut', name: 'Gerai Garut', address: 'Jalan Garut', phone: '628123456789',
  });
  const landing = await loadLanding(result.directory);
  assert.equal(landing.site.outlets[0].slug, 'garut');
});

test('build uses stable bytes and serves escaped content and Identity PKCE', async (t) => {
  const { directory } = await project(t);
  const loaded = await loadLanding(directory);
  const build = await buildLanding(loaded, origin, issuer);
  assert.deepEqual(await buildLanding(loaded, origin, issuer), build);
  const worker = await import('data:text/javascript;base64,' + Buffer.from(build.code).toString('base64'));
  const fetchWorker = (path, init) => worker.default.fetch(new Request(origin + path, init));

  const response = await fetchWorker('/');
  const html = await response.text();
  assert.match(html, /Kedai &lt;Senja&gt;/);
  assert.match(html, /Jalan Garut/);
  assert.match(html, /https:\/\/wa.me\/628123456789/);
  assert.equal(response.headers.get('x-tampiloka-build'), build.digest);
  assert.match(await (await fetchWorker('/style.css')).text(), /--accent-ink: #000/);

  const start = await fetchWorker('/auth/sign-in');
  assert.equal(start.status, 302);
  const authorization = new URL(start.headers.get('location'));
  assert.equal(authorization.origin, issuer);
  assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/auth/callback');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.match(start.headers.get('set-cookie'), /SameSite=Lax; Secure; HttpOnly/);
  const cookie = start.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetchWorker('/auth/callback?iss=' + issuer + '&state=incorrect&code=test', { headers: { cookie } })).status, 400);
  assert.equal((await worker.default.fetch(new Request('https://example.test/auth/sign-in'))).status, 404);

  const oauthCalls = [];
  const callback = new URL(origin + '/auth/callback');
  callback.search = new URLSearchParams({ code: 'test-code', state: authorization.searchParams.get('state'), iss: issuer });
  const signedIn = await worker.handleRequest(new Request(callback, { headers: { cookie } }), async (url, init) => {
    oauthCalls.push(url);
    if (url.endsWith('/token')) {
      assert.equal(init.body.get('code_verifier'), cookie.split('.')[1]);
      return Response.json({ access_token: 'test-access-token' });
    }
    assert.equal(init.headers.authorization, 'Bearer test-access-token');
    return Response.json({ sub: 'test-user', name: '<Profile>' });
  });
  assert.deepEqual(oauthCalls, [issuer + '/api/auth/oauth2/token', issuer + '/api/auth/oauth2/userinfo']);
  assert.match(await signedIn.text(), /&lt;Profile&gt;/);
  assert.match(signedIn.headers.get('set-cookie'), /Max-Age=0/);
});

test('deploy dry-run makes no provider requests and confirms explicit CI target', async (t) => {
  const { directory } = await project(t);
  const env = { TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test', TAMPILOKA_IDENTITY_URL: issuer };
  const deps = { env, fetcher: () => assert.fail('Unexpected network request') };
  const options = { dir: directory, org: organizationId, 'dry-run': true, json: true };
  const plan = await deployLanding(options, deps);
  assert.equal(plan.origin, origin);
  assert.match(plan.build, /^[a-f0-9]{64}$/);
  await assert.rejects(deployLanding({ ...options, domain: 'production.example.test' }, deps), /suffix staging/);
  await assert.rejects(deployLanding({ ...options, 'dry-run': false }, deps), /--domain.*--yes/);
});

test('Cafe Worker routes the existing portal API to the configured backend with exact CORS', async (t) => {
  const { directory } = await project(t);
  const backend = 'https://pos.staging.example.test';
  const portal = 'https://portal.staging.example.test';
  const build = await buildLanding(await loadLanding(directory), origin, issuer, { backend, portal });
  const worker = await import('data:text/javascript;base64,' + Buffer.from(build.code).toString('base64'));
  const path = '/api/snapshot?outlet=utama&surface=staff';
  const preflight = await worker.handleRequest(new Request(origin + path, {
    method: 'OPTIONS', headers: { origin: portal },
  }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), portal);
  const disallowed = new Request(origin + path, { headers: { origin: 'https://other.example.test' } });
  assert.equal((await worker.handleRequest(disallowed, () => assert.fail('Untrusted origin reached POS'))).status, 403);
  const headers = { origin: portal, authorization: 'Bearer test-token', cookie: '__Host-tampiloka-login=private; merchant=1' };
  const snapshot = await worker.handleRequest(new Request(origin + path, { headers }), async (url, init) => {
    assert.equal(url, backend + '/api/v1/snapshot?outlet=utama&surface=staff');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('authorization'), 'Bearer test-token');
    assert.equal(init.headers.get('cookie'), 'merchant=1');
    return Response.json({ data: { outlet: { id: 'out_cafe' } } }, {
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get('access-control-allow-origin'), portal);
  assert.equal(snapshot.headers.get('cache-control'), 'private, no-store');
  assert.equal((await worker.handleRequest(new Request('https://preview.example.test' + path, { headers }))).status, 403);
  const redirect = await worker.handleRequest(new Request(origin + path), async () =>
    new Response(null, { status: 302, headers: { location: 'https://different.example.test/' } }));
  assert.equal(redirect.status, 502);
});

test('a definite Core registration failure detaches only the newly attached Cloudflare domain', async (t) => {
  const { directory, projectId } = await project(t);
  const env = {
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
    TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'test-token',
    CLIENT_LANDING_PROVISIONING_KEY: 'test-key',
    CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cloudflare',
  };
  const options = { dir: directory, org: organizationId, domain, yes: true };
  const plan = await deployLanding({ ...options, 'dry-run': true }, { env });
  const script = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${plan.worker}`;
  const versionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const previewSuffix = `-${plan.worker}.example.workers.dev`;
  const events = [];
  let savedRoute;
  let worker;
  let version;
  let active;
  const success = (result) => Response.json({ success: true, result });
  const missing = () => Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
  const fetcher = async (url, init = {}) => {
    const { origin: base, pathname, searchParams } = new URL(url);
    const method = init.method || 'GET';
    if (base === issuer) {
      assert.match(pathname, /\/v1\/organizations\/org_test\/client-landings\//);
      if (method === 'PUT') {
        events.push('core-rejected');
        assert.equal(JSON.parse(init.body).origin, origin);
        return Response.json({ error: 'CLIENT_LANDING_CONFLICT' }, { status: 409 });
      }
      assert.equal(searchParams.get('origin'), origin);
      return Response.json({
        projectId, organizationId, origin, clientId: plan.clientId,
        redirectUri: plan.redirectUri, serviceId: plan.serviceId, serviceType: 'landing', registered: false,
      });
    }
    if (base === origin || base === `https://aaaaaaaa${previewSuffix}`) {
      if (base === origin) assert.ok(savedRoute);
      assert.ok(worker);
      if (pathname === '/health') events.push(base === origin ? 'smoke-domain' : 'smoke-preview');
      return worker.default.fetch(new Request(url));
    }

    assert.equal(base, 'https://api.cloudflare.com');
    const zone = `/client/v4/zones/${env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID}`;
    const domainPath = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/domains`;
    if (pathname === zone) return success({ id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, name: 'example.test', status: 'active', account: { id: env.CLOUDFLARE_ACCOUNT_ID } });
    if (pathname === zone + '/dns_records') return success([]);
    if (pathname === domainPath && method === 'GET') return success(savedRoute ? [savedRoute] : []);
    if (pathname === domainPath && method === 'PUT') {
      events.push('attach');
      savedRoute = { ...JSON.parse(init.body), id: 'route_fixture' };
      return success(savedRoute);
    }
    if (pathname === domainPath + '/route_fixture' && method === 'DELETE') {
      events.push('detach');
      savedRoute = null;
      return success(null);
    }
    if (pathname === script + '/versions' && method === 'GET') return version ? success({ items: [version] }) : missing();
    if (pathname === script + '/versions' && method === 'POST') {
      events.push('upload');
      const metadata = JSON.parse(await init.body.get('metadata').text());
      assert.equal(metadata.main_module, 'worker.mjs');
      version = { id: versionId, annotations: metadata.annotations };
      worker = await import('data:text/javascript;base64,' + Buffer.from(await init.body.get('worker.mjs').text()).toString('base64'));
      return success(version);
    }
    if (pathname === script + '/deployments' && method === 'GET') return success({ deployments: active ? [active] : [] });
    if (pathname === script + '/deployments' && method === 'POST') {
      events.push('deploy');
      active = JSON.parse(init.body);
      assert.deepEqual(active.versions, [{ percentage: 100, version_id: versionId }]);
      return success(active);
    }
    if (pathname === script + '/subdomain' && method === 'GET') return success({ previews_enabled: true, preview_url_suffix: previewSuffix });
    if (pathname === script + '/subdomain' && method === 'POST') {
      events.push(JSON.parse(init.body).previews_enabled ? 'enable-preview' : 'disable-preview');
      return success({});
    }
    assert.fail(`Unexpected request: ${method} ${pathname}`);
  };

  await assert.rejects(deployLanding(options, { env, fetcher, report: () => {} }), /HTTP 409/);
  assert.deepEqual(events, [
    'upload', 'enable-preview', 'smoke-preview', 'deploy', 'attach',
    'smoke-domain', 'disable-preview', 'core-rejected', 'detach',
  ]);
  assert.equal(savedRoute, null);
});
