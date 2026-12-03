import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildLanding, cafeConfigDigest, loadLanding, NATIVE_WEBVIEW_ORIGINS, normalizeSite, writeLanding } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { cafeWorkerReceipt } from '../src/landing/cafe-worker-proof.mjs';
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
  assert.equal(parseArguments(['deploy', '--native-pos']).options['native-pos'], true);
  assert.throws(() => parseArguments(['new-cafe', 'kedai', '--native-pos']), /tidak berlaku/);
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

test('authenticated preflight consumes the browser token only in the Core request', async (t) => {
  const { directory, projectId } = await project(t);
  const stagingIssuer = 'https://auth-staging.tampiloka.site';
  const accessToken = 'test-token-in-memory';
  const provisioningKey = 'test-provisioning-key';
  const env = {
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
    TAMPILOKA_IDENTITY_URL: stagingIssuer,
    CLIENT_LANDING_PROVISIONING_KEY: provisioningKey,
  };
  const reports = [];
  let signIns = 0;
  let requests = 0;
  const plan = await deployLanding({ dir: directory, org: organizationId, domain, preflight: true, json: true }, {
    env,
    report: message => reports.push(message),
    async signIn(options) {
      signIns++;
      assert.equal(options.issuer, stagingIssuer);
      return { token: accessToken, expiresAt: Date.now() + 900_000 };
    },
    async fetcher(url, options) {
      requests++;
      assert.equal(new URL(url).origin, stagingIssuer);
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.authorization === 'Bearer ' + accessToken, true);
      assert.equal(options.headers['x-tampiloka-landing-key'] === provisioningKey, true);
      return Response.json({
        projectId, organizationId, origin, registered: false, serviceType: 'landing',
        clientId: 'tampiloka-landing-' + projectId, redirectUri: origin + '/auth/callback',
        serviceId: 'svc_landing_' + projectId,
      });
    },
  });
  assert.equal(signIns, 1);
  assert.equal(requests, 1);
  assert.equal(plan.preflight, true);
  const output = JSON.stringify({ reports, plan, env });
  assert.equal(output.includes(accessToken), false);
});

test('Cafe Worker routes the existing portal API to the configured backend with exact CORS', async (t) => {
  const { directory } = await project(t);
  const backend = 'https://pos.staging.example.test';
  const portal = 'https://portal.staging.example.test';
  const build = await buildLanding(await loadLanding(directory), origin, issuer, { backend, portal });
  const worker = await import('data:text/javascript;base64,' + Buffer.from(build.code).toString('base64'));
  const path = '/api/snapshot?outlet=utama&surface=staff';
  const preflight = await worker.handleRequest(new Request(origin + path, {
    method: 'OPTIONS', headers: { origin: portal, 'access-control-request-method': 'GET', 'access-control-request-headers': 'Authorization, Content-Type' },
  }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), portal);
  for (const headers of [
    { origin: portal, 'access-control-request-method': 'DELETE' },
    { origin: portal, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization, cookie' },
    { origin: portal, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,' },
    { 'access-control-request-method': 'GET' },
  ]) {
    const forbidden = await worker.handleRequest(new Request(origin + path, { method: 'OPTIONS', headers }));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.has('access-control-allow-origin'), false);
  }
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

test('native POS opt-in permits only credentialless staff snapshot calls', async (t) => {
  const { directory } = await project(t);
  const projectConfig = await loadLanding(directory);
  const cafe = { portal: 'https://portal.example.test', backend: 'https://cafe.example.test' };
  const nativePos = { serviceId: 'svc_cafe_test', outletSlug: 'utama' };
  async function build(settings) {
    const { code } = await buildLanding(projectConfig, origin, issuer, settings);
    return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  }
  const worker = await build({ ...cafe, nativePos });
  const disabled = await build(cafe);
  const token = (type, scope) => 'Bearer ' + [{ typ: type }, { scope }].map(value =>
    Buffer.from(JSON.stringify(value)).toString('base64url')).join('.') + '.test';
  const authorization = token('at+jwt', 'openid tampiloka:workspaces');
  const path = '/api/v1/snapshot?surface=staff&outlet=utama';
  const nativeOrigin = NATIVE_WEBVIEW_ORIGINS[1];
  const header = { origin: nativeOrigin, authorization, 'content-type': 'application/json',
    'x-tampiloka-outlet-id': 'out_utama', 'x-tampiloka-service-id': nativePos.serviceId };
  const request = (subpath = path, options = {}) => new Request(origin + subpath, {
    ...options, headers: { ...header, ...options.headers },
  });
  const forbid = () => assert.fail('Untrusted input reached the backend');
  for (const appOrigin of NATIVE_WEBVIEW_ORIGINS) {
    const preflight = await worker.handleRequest(request(path, {
      method: 'OPTIONS', headers: { origin: appOrigin, 'access-control-request-method': 'POST',
        'access-control-request-headers': 'Authorization, Content-Type, X-Tampiloka-Outlet-Id, X-Tampiloka-Service-Id' },
    }), forbid);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), appOrigin);
    assert.equal(preflight.headers.has('access-control-allow-credentials'), false);
  }
  for (const [req, status] of [
    [request(path, { headers: { origin: nativeOrigin + '.example.test' } }), 403],
    [request(path, { headers: { cookie: 'session=fixture' } }), 401],
    [request(path, { headers: { authorization: token('at+jwt', 'openid profile') } }), 401],
    [request(path, { headers: { authorization: token('JWT', 'tampiloka:workspaces') } }), 401],
    [request(path, { headers: { 'x-tampiloka-outlet-id': '' } }), 403],
    [request(path, { headers: { 'x-tampiloka-service-id': 'different' } }), 403],
    [request(path, { method: 'HEAD' }), 403],
    [request('/api/v1/media'), 403],
    [request('/api/attendance'), 403],
    [request('/api/snapshot?outlet=other&surface=staff'), 403],
    [request('/api/snapshot?outlet=utama'), 403],
    [request(path, { method: 'OPTIONS', headers: { 'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization, x-tampiloka-outlet-id, x-tampiloka-service-id, cookie' } }), 403],
    [request('/api/v1/snapshot', { method: 'POST', body: JSON.stringify({ surface: 'customer', payload: { outletSlug: 'utama' } }) }), 403],
  ]) assert.equal((await worker.handleRequest(req, forbid)).status, status);
  assert.equal((await disabled.handleRequest(request(), forbid)).status, 403);
  async function forward(target, init) {
    assert.equal(new URL(target).pathname, '/api/v1/snapshot');
    assert.equal(init.headers.get('authorization'), authorization);
    assert.equal(init.headers.has('x-extra'), false);
    assert.equal(init.credentials, 'omit');
    return new Response(null, { status: 200, headers: { 'set-cookie': 'backend=fixture', 'access-control-allow-credentials': 'true' } });
  }
  for (const req of [request(path, { headers: { 'x-extra': 'ignored' } }), request('/api/snapshot', {
    method: 'POST', body: JSON.stringify({ surface: 'staff', payload: { outletSlug: 'utama' } }),
  })]) {
    const res = await worker.handleRequest(req, forward);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), nativeOrigin);
    assert.equal(res.headers.has('access-control-allow-credentials'), false);
    assert.equal(res.headers.has('set-cookie'), false);
  }

  const post = (body) => request('/api/v1/snapshot', { method: 'POST', body, duplex: 'half' });
  const stream = (...chunks) => new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
  });
  const json = Buffer.from(' { "surface":"staff", "payload":{"outletSlug":"utama","note":"café"} } ');
  const split = json.indexOf(Buffer.from('é')) + 1;
  const bounded = await worker.handleRequest(post(stream(json.subarray(0, split), json.subarray(split))), async (_target, init) => {
    assert.equal(init.headers.get('authorization'), authorization);
    assert.deepEqual(Buffer.from(init.body), json);
    return new Response(null, { status: 200 });
  });
  assert.equal(bounded.status, 200);
  const overflow = post(stream(new Uint8Array(128 * 1024), Uint8Array.of(32)));
  assert.equal(overflow.headers.has('content-length'), false);
  const tooLarge = await worker.handleRequest(overflow, forbid);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get('access-control-allow-origin'), nativeOrigin);
  assert.equal((await worker.handleRequest(post(stream(Buffer.from('{'))), forbid)).status, 403);
});

test('a definite Core rejection preserves a Cloudflare attachment with unprovable ownership', async (t) => {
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
      active = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ...JSON.parse(init.body) };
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
    'smoke-domain', 'disable-preview', 'core-rejected',
  ]);
  assert.equal(savedRoute.hostname, domain);
});

test('Cafe deploy refuses a stale running configuration before contacting Cloudflare', async (t) => {
  const { directory, projectId } = await project(t);
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({ projectId, slug: 'kedai', template: 'cafe' }));
  await mkdir(join(directory, 'config'));
  const configPath = join(directory, 'config/cafe.json');
  await writeFile(configPath, JSON.stringify({ venue: { outletSlug: 'utama' }, brand: { name: 'Kedai' } }));
  const fingerprint = await cafeConfigDigest(directory);
  await writeFile(configPath, JSON.stringify({ brand: { name: 'Kedai' }, venue: { outletSlug: 'utama' } }));
  assert.equal(await cafeConfigDigest(directory), fingerprint);

  const backend = 'https://pos.staging.example.test';
  const options = { dir: directory, org: organizationId, domain, yes: true };
  const env = {
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
    TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'test-token',
    CLIENT_LANDING_PROVISIONING_KEY: 'test-key',
    CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cloudflare',
    TAMPILOKA_CAFE_STAGING_ORIGIN: backend,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://portal.staging.example.test',
  };
  const plan = await deployLanding({ ...options, 'dry-run': true }, { env });
  const outletId = 'out_test';
  const fetcher = async (url) => {
    const { origin: provider } = new URL(url);
    if (provider === issuer) return Response.json({
      projectId, organizationId, origin, clientId: plan.clientId,
      redirectUri: plan.redirectUri, serviceId: plan.serviceId, serviceType: 'cafe', outletId, registered: false,
    });
    if (provider === backend) return Response.json({
      ready: true, projectId, organizationId, issuer, outletId,
      serviceId: plan.serviceId, tenantSlug: 'kedai', outletSlug: 'utama',
      databaseTenantId: 'tenant_kedai', databaseOutletId: 'outlet_utama', configDigest: 'f'.repeat(64),
    });
    return assert.fail('Cloudflare should not be contacted for a stale backend');
  };
  await assert.rejects(deployLanding(options, { env, fetcher }), /konfigurasi dan binding/);
});

for (const scenario of [
  { name: 'the wrong outlet', outlet: 'wrong_outlet', fingerprint: 'c', error: /Snapshot staf.*Rollback dibatalkan/ },
  { name: 'a stale config fingerprint', outlet: 'outlet_utama', fingerprint: 'd', error: /Fingerprint konfigurasi.*Rollback dibatalkan/ },
  { name: 'missing version fingerprint', outlet: 'outlet_utama', fingerprint: null, error: /belum mencatat fingerprint/ },
  { name: 'a different backend build with the same Cafe config', outlet: 'outlet_utama', fingerprint: 'c', managed: true, backendRelease: 'e', appRelease: 'f', error: /rilis staging.*Rollback dibatalkan/ },
  { name: 'a managed binding without a version release', outlet: 'outlet_utama', fingerprint: 'c', managed: true, error: /belum mencatat.*rilis backend/ },
  { name: 'a named Worker with no local upload proof', outlet: 'outlet_utama', fingerprint: 'c', managed: true, backendRelease: 'e',
    workers: true, error: /Versi privat Worker POS tidak dapat dibuktikan/ },
  { name: 'a verified named Worker with a public target-zone route', outlet: 'outlet_utama', fingerprint: 'c', managed: true,
    backendRelease: 'e', workers: true, recorded: true, error: /terpasang pada Workers Routes/ },
  { name: 'missing binding details for a named Worker', outlet: 'outlet_utama', fingerprint: 'c', managed: true,
    backendRelease: 'e', workers: true, missingBindings: true, error: /belum mengonfirmasi binding backend/ },
]) test(`Cafe rollback rejects ${scenario.name}`, async (t) => {
  const { directory, projectId } = await project(t);
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({ projectId, slug: 'kedai', template: 'cafe' }));
  const portal = 'https://portal.staging.example.test';
  const env = {
    XDG_STATE_HOME: join(directory, 'state'),
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
    TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'test-token',
    CLIENT_LANDING_PROVISIONING_KEY: 'test-key',
    CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cloudflare',
    TAMPILOKA_STAGING_PORTAL_ORIGIN: portal,
  };
  const options = { dir: directory, org: organizationId, domain, yes: true, rollback: true };
  const plan = await deployLanding({ ...options, 'dry-run': true }, { env });
  const account = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers`;
  const script = `${account}/scripts/${plan.worker}`;
  const zone = `/client/v4/zones/${env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID}`;
  const previousId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const activeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const historicalDeployment = '11111111-1111-4111-8111-111111111111';
  const currentDeployment = '22222222-2222-4222-8222-222222222222';
  const attemptedDeployment = '33333333-3333-4333-8333-333333333333';
  const restoredDeployment = '44444444-4444-4444-8444-444444444444';
  const backendRelease = scenario.backendRelease?.repeat(64);
  const backendWorker = 'tl-pos-stg-' + backendRelease?.slice(0, 32);
  const backend = account + '/scripts/' + backendWorker;
  if (scenario.recorded) {
    const receipt = cafeWorkerReceipt(env.CLOUDFLARE_ACCOUNT_ID, backendRelease, env);
    await receipt.prepare();
    await receipt.record(previousId);
  }
  const deployments = [
    { id: currentDeployment, versions: [{ version_id: activeId, percentage: 100 }] },
    { id: historicalDeployment, versions: [{ version_id: previousId, percentage: 100 }] },
  ];
  const versions = new Map([[activeId, 'b'.repeat(64)], [previousId, 'a'.repeat(64)]]);
  const published = [];
  const authenticatedOutlets = [];
  const success = (result) => Response.json({ success: true, result });
  const fetcher = async (url, init = {}) => {
    const { origin: base, pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    if (base === issuer) {
      assert.match(pathname, /client-landings/);
      return Response.json({
        projectId, organizationId, origin, clientId: plan.clientId, redirectUri: plan.redirectUri,
        serviceId: plan.serviceId, serviceType: 'cafe', outletId: 'out_test', registered: true,
      });
    }
    if (base === origin) {
      const digest = versions.get(deployments[0].versions[0].version_id);
      if (pathname === '/health') return Response.json({ ok: true, projectId, build: digest });
      if (pathname === '/') return new Response('<html></html>', { headers: { 'content-type': 'text/html', 'x-tampiloka-build': digest } });
      if (pathname === '/style.css') return new Response('', { headers: { 'content-type': 'text/css' } });
      if (pathname === '/api/v1/deployment') return Response.json({
        ready: true, projectId, organizationId, issuer, outletId: 'out_test',
        serviceId: plan.serviceId, tenantSlug: 'kedai', outletSlug: 'utama',
        databaseTenantId: 'tenant_kedai', databaseOutletId: 'outlet_utama', configDigest: 'c'.repeat(64),
        ...(scenario.appRelease && { buildRelease: scenario.appRelease.repeat(64) }),
      }, { headers: scenario.backendRelease ? { 'x-tampiloka-cafe-release': scenario.backendRelease.repeat(64) } : {} });
      if (pathname === '/api/v1/snapshot') return Response.json({ error: { code: 'AUTH_TOKEN_REQUIRED' } }, { status: 401 });
      assert.equal(pathname, '/api/snapshot');
      assert.equal(init.headers.origin, portal);
      assert.equal(searchParams.get('surface'), 'staff');
      if (method === 'OPTIONS') {
        assert.equal(init.headers['access-control-request-method'], 'GET');
        return new Response(null, { status: 204, headers: {
          'access-control-allow-origin': portal, 'access-control-allow-methods': 'GET',
          'access-control-allow-headers': init.headers['access-control-request-headers'],
        } });
      }
      assert.equal(init.headers.authorization, 'Bearer test-token');
      assert.equal(init.headers['x-tampiloka-outlet-id'], 'out_test');
      authenticatedOutlets.push(init.headers['x-tampiloka-outlet-id']);
      return Response.json({
        data: { runtime: { demo: false }, outlet: { id: scenario.outlet, tenantId: 'tenant_kedai', slug: 'utama' } },
      }, { headers: { 'access-control-allow-origin': portal } });
    }
    assert.equal(base, 'https://api.cloudflare.com');
    if (pathname === zone) return success({
      id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, status: 'active',
      account: { id: env.CLOUDFLARE_ACCOUNT_ID }, name: 'example.test',
    });
    if (scenario.workers && pathname === backend + '/deployments') {
      return success({ deployments: [{ versions: [{ version_id: previousId, percentage: 100 }] }] });
    }
    if (scenario.recorded && pathname === backend + '/versions/' + previousId) return success({
      id: previousId,
      annotations: { 'workers/message': `Tampiloka POS ${projectId} ${backendRelease}`, 'workers/tag': backendRelease },
      resources: { script: { handlers: ['fetch'], named_handlers: [{ name: 'CafeBackend', handlers: ['fetch'] }] } },
    });
    if (scenario.recorded && pathname === backend + '/subdomain') return success({ enabled: false, previews_enabled: false });
    if (scenario.recorded && pathname === zone + '/workers/routes') {
      return success([{ pattern: '*.example.test/*', script: backendWorker }]);
    }
    if (pathname === account + '/domains') {
      if (searchParams.get('service') === backendWorker) return success([]);
      return success([{
        id: 'staging-route', hostname: domain, service: plan.worker,
        zone_id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, enabled: true,
      }]);
    }
    if (pathname === script + '/deployments') {
      if (method === 'GET') return success({ deployments });
      const deployment = {
        id: published.length ? restoredDeployment : attemptedDeployment,
        ...JSON.parse(init.body),
      };
      deployments.unshift(deployment);
      published.push(deployment.versions[0].version_id);
      return success(deployment);
    }
    const id = pathname.split('/').at(-1);
    assert.equal(pathname, `${script}/versions/${id}`);
    const config = scenario.fingerprint ? ' config-sha256=' + scenario.fingerprint.repeat(64) : '';
    const bindings = scenario.managed ? [{
      name: 'CAFE_BACKEND', type: 'service', service: backendRelease ? backendWorker : 'tl-pos-stg-' + 'e'.repeat(32),
      ...(scenario.workers && { entrypoint: 'CafeBackend' }),
    }] : [];
    return success({ id, annotations: {
      'workers/message': `Tampiloka landing ${projectId} ${domain}${config}${backendRelease ? ' backend-release=' + backendRelease : ''}`,
      'workers/tag': versions.get(id),
    }, resources: scenario.missingBindings && id === previousId ? {} : { bindings } });
  };
  await assert.rejects(deployLanding(options, { env, fetcher, wait: async () => {} }), scenario.error);
  const attempted = scenario.fingerprint && !scenario.workers && (!scenario.managed || scenario.backendRelease);
  assert.deepEqual(authenticatedOutlets, attempted && !scenario.managed ? ['out_test'] : []);
  assert.deepEqual(published, attempted ? [previousId, activeId] : []);
});
