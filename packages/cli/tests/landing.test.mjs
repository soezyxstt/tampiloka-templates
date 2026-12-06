import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildLanding, cafeConfigDigest, loadLanding, NATIVE_WEBVIEW_ORIGINS, normalizeSite, writeLanding } from '../src/landing/config.mjs';
import { cloudflare } from '../src/landing/cloudflare.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { cafeWorkerReceipt } from '../src/landing/cafe-worker-proof.mjs';
import { main, parseArguments } from '../src/index.mjs';

const issuer = 'https://auth-staging.tampiloka.site';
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

test('first deploy resumes create-only bootstrap and later updates use the ordinary upload path', async (t) => {
  const { directory, projectId } = await project(t);
  const env = {
    XDG_STATE_HOME: join(directory, 'state'),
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
  const account = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers`;
  const script = account + '/scripts/' + plan.worker;
  const inventory = account + '/workers';
  const workerId = '283fa4dd69134a588c27d9da3e3aa574';
  const bootstrapId = '08194d42-0b85-494c-865e-8d9d9bd6b1ba';
  const appId = '7a7987ad-e5eb-4b51-93e7-2f08aff5da9c';
  const betaVersions = inventory + '/' + workerId + '/versions';
  let reservation;
  let bootstrap;
  let bootstrapActive = false;
  let betaOverrides;
  let scriptOverrides;
  const previewSuffix = `-${plan.worker}.example.workers.dev`;
  const events = [];
  let savedRoute;
  const versions = new Map();
  const deployments = [];
  let subdomain;
  let metadataSuffix;
  let enabledMetadata;
  let legacyEnabledSuffix;
  let loseEnableResponse = false;
  let stayPublic = false;
  let rejectPreviewBuild = false;
  let rejectRegistration = true;
  let registered = false;
  const signInPage = 'https://staging.tampiloka.site/auth/sign-in';
  let authorize = (next) => Response.redirect(next);
  let landingAuthorizationParam;
  const jsonRedirect = (url) => Response.json({ redirect: true, url });
  const success = (result) => Response.json({ success: true, result });
  const fetcher = async (url, init = {}) => {
    const { origin: base, pathname, searchParams } = new URL(url);
    const method = init.method || 'GET';
    if (base === issuer) {
      const authorization = issuer + '/api/auth/oauth2/authorize';
      if (pathname === '/.well-known/openid-configuration') return Response.json({
        issuer, authorization_endpoint: authorization, code_challenge_methods_supported: ['S256'],
      });
      if (pathname === '/api/auth/oauth2/authorize') {
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers, undefined);
        const next = new URL(signInPage);
        next.search = searchParams.toString();
        next.searchParams.set('exp', '1800000000');
        next.searchParams.set('ba_iat', '1799999400000');
        for (const name of [...next.searchParams.keys(), 'ba_param'].sort()) next.searchParams.append('ba_param', name);
        next.searchParams.set('sig', 'fixture');
        return authorize(next.href);
      }
      assert.match(pathname, /\/v1\/organizations\/org_test\/client-landings\//);
      if (method === 'PUT') {
        assert.equal(JSON.parse(init.body).origin, origin);
        if (rejectRegistration) {
          events.push('core-rejected');
          return Response.json({ error: 'CLIENT_LANDING_CONFLICT' }, { status: 409 });
        }
        events.push('core-registered');
        registered = true;
      } else {
        assert.equal(searchParams.get('origin'), origin);
      }
      return Response.json({
        projectId, organizationId, origin, clientId: plan.clientId,
        redirectUri: plan.redirectUri, serviceId: plan.serviceId, serviceType: 'landing', registered,
      });
    }
    if (base === origin || base.endsWith(previewSuffix)) {
      if (base === origin) {
        assert.ok(savedRoute);
        if (pathname === '/auth/sign-in') assert.equal(init.redirect, 'manual');
      }
      else {
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers, undefined);
        assert.equal(subdomain.enabled, false);
        if (!subdomain.previews_enabled) {
          assert.equal(pathname, '/health');
          assert.equal(init.cache, 'no-store');
          assert.ok([...versions.keys()].some((id) => base === `https://${id.slice(0, 8)}${previewSuffix}`));
          events.push('privacy-check');
          return new Response(null, { status: stayPublic ? 200 : 404 });
        }
        if (rejectPreviewBuild) return new Response(null, { status: 200 });
      }
      const id = base === origin ? deployments[0].versions[0].version_id
        : [...versions.keys()].find((id) => base === `https://${id.slice(0, 8)}${previewSuffix}`);
      const worker = versions.get(id)?.worker;
      assert.ok(worker);
      if (pathname === '/health') events.push(base === origin ? 'smoke-domain' : 'smoke-preview');
      const response = await worker.default.fetch(new Request(url));
      if (base === origin && pathname === '/auth/sign-in' && landingAuthorizationParam) {
        const destination = new URL(response.headers.get('location'));
        destination.searchParams.append(...landingAuthorizationParam);
        return Response.redirect(destination);
      }
      return response;
    }

    assert.equal(base, 'https://api.cloudflare.com');
    const zone = `/client/v4/zones/${env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID}`;
    const domainPath = account + '/domains';
    if (pathname === zone) return success({ id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, name: 'example.test', status: 'active', account: { id: env.CLOUDFLARE_ACCOUNT_ID } });
    if (pathname === zone + '/dns_records') return success([]);
    if (pathname === zone + '/workers/routes') return success([]);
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
    assert.equal(init.headers.authorization, 'Bearer test-cloudflare');
    if (pathname === inventory && method === 'GET') return success(reservation ? [{
      ...reservation, deployed_on: deployments.length ? '2026-12-03T00:00:00Z' : null,
    }] : []);
    if (pathname === inventory && method === 'POST') {
      assert.equal(reservation, undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.name, plan.worker);
      assert.match(body.tags[0], /^tl-landing-[a-f0-9]{32}$/);
      subdomain = { enabled: false, previews_enabled: false };
      assert.deepEqual(body.subdomain, subdomain);
      reservation = { id: workerId, ...body };
      events.push('create');
      throw new Error('lost create response');
    }
    if (pathname === inventory + '/' + plan.worker) {
      const { settings, ...overrides } = subdomain.previews_enabled ? enabledMetadata ?? {} : {};
      return success({
        ...reservation, deployed_on: deployments.length ? '2026-12-03T00:00:00Z' : null,
        subdomain: { ...subdomain, preview_url_suffix: metadataSuffix, url: `https://${previewSuffix.slice(1)}`, ...settings },
        ...overrides,
      });
    }
    if (pathname === betaVersions && method === 'GET') return success(bootstrap ? [{ id: bootstrap.id }] : []);
    if (pathname === betaVersions && method === 'POST') {
      assert.equal(bootstrap, undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.main_module, 'worker.mjs');
      assert.deepEqual(body.bindings, []);
      assert.deepEqual(subdomain, { enabled: false, previews_enabled: false });
      assert.equal(body.annotations['workers/message'], `Tampiloka landing ${projectId} ${domain} bootstrap`);
      assert.equal(body.modules.length, 1);
      const worker = await import('data:text/javascript;base64,' + body.modules[0].content_base64);
      assert.equal((await worker.default.fetch(new Request(origin + '/health'))).status, 404);
      assert.equal((await worker.default.fetch(new Request(origin + '/api/v1/deployment'))).status, 404);
      bootstrap = { ...body, id: bootstrapId };
      events.push('bootstrap-upload');
      throw new Error('lost bootstrap upload response');
    }
    if (pathname === betaVersions + '/' + bootstrap?.id) {
      assert.equal(method, 'GET');
      assert.equal(searchParams.get('include'), 'modules');
      const { id, annotations, main_module, modules } = bootstrap;
      return success({ id, annotations, main_module, modules, ...betaOverrides });
    }
    if (pathname === script + '/versions' && method === 'POST') {
      assert.ok(bootstrapActive);
      assert.deepEqual(subdomain, { enabled: false, previews_enabled: false });
      const metadata = JSON.parse(await init.body.get('metadata').text());
      assert.equal(metadata.main_module, 'worker.mjs');
      const version = { id: versions.size ? randomUUID() : appId, annotations: metadata.annotations,
        resources: { bindings: metadata.bindings, script: { handlers: ['fetch'] } } };
      const worker = await import('data:text/javascript;base64,' + Buffer.from(await init.body.get('worker.mjs').text()).toString('base64'));
      versions.set(version.id, { version, worker });
      events.push('upload');
      return success(version);
    }
    if (pathname === script + '/versions' && method === 'GET') {
      assert.ok(bootstrapActive);
      const summary = ({ id, annotations }) => ({ id, annotations, metadata: {}, number: 1 });
      return success({ items: [...versions.values()].map(({ version }) => summary(version)).reverse().concat(summary(bootstrap)) });
    }
    if (pathname === script + '/versions/' + bootstrap?.id) {
      assert.equal(method, 'GET');
      assert.equal(searchParams.size, 0);
      return success({ id: bootstrap.id, annotations: bootstrap.annotations,
        resources: { bindings: bootstrap.bindings }, ...scriptOverrides });
    }
    if (pathname.startsWith(script + '/versions/') && method === 'GET') return success(versions.get(pathname.split('/').at(-1)).version);
    if (pathname === script + '/deployments' && method === 'GET') {
      assert.ok(reservation, 'A missing script does not require this read');
      return success({ deployments });
    }
    if (pathname === script + '/deployments' && method === 'POST') {
      const deployment = { id: bootstrapActive ? randomUUID() : '9bd32f19-a9dc-467a-aba7-d2ef4729ff44', ...JSON.parse(init.body) };
      assert.deepEqual(deployment.versions, [{ percentage: 100, version_id: bootstrapActive ? [...versions.keys()].at(-1) : bootstrap.id }]);
      deployments.unshift(deployment);
      if (!bootstrapActive) {
        bootstrapActive = true;
        events.push('bootstrap-deploy');
        throw new Error('lost bootstrap deployment response');
      }
      events.push('deploy');
      // The real Cloudflare API returns only `{ id }` here, without versions.
      return success({ id: deployment.id });
    }
    if (pathname === script + '/subdomain' && method === 'GET') {
      return success({ ...subdomain, ...(subdomain.previews_enabled && legacyEnabledSuffix && { preview_url_suffix: legacyEnabledSuffix }) });
    }
    if (pathname === script + '/subdomain' && method === 'POST') {
      subdomain = JSON.parse(init.body);
      assert.equal(subdomain.enabled, false);
      events.push(subdomain.previews_enabled ? 'enable-preview' : 'disable-preview');
      if (subdomain.previews_enabled && loseEnableResponse) throw new Error('lost enable response');
      return success(subdomain);
    }
    assert.fail(`Unexpected request: ${method} ${pathname}`);
  };

  const deploy = () => deployLanding(options, { env, fetcher, wait: async () => {}, report: () => {} });
  await assert.rejects(deploy(), /Buat Worker landing awal gagal terhubung/);
  assert.deepEqual(events.splice(0), ['create']);
  await assert.rejects(deploy(), /Unggah modul bootstrap Worker landing gagal terhubung/);
  assert.deepEqual(events.splice(0), ['bootstrap-upload']);

  const originalReservation = reservation;
  for (const changed of [{ tags: [] }, { id: 'f'.repeat(32) }]) {
    reservation = { ...originalReservation, ...changed };
    await assert.rejects(deploy(), /Kepemilikan Worker landing awal/);
    assert.deepEqual(events, []);
  }
  reservation = originalReservation;
  const binding = { name: 'CAFE_BACKEND', type: 'service' };
  for (const [label, beta, script] of [
    ['missing legacy bindings', {}, { resources: {} }],
    ['missing legacy bindings with empty beta bindings', { bindings: [] }, { resources: { script: {} } }],
    ['malformed legacy bindings', {}, { resources: { bindings: null } }],
    ['nonempty legacy bindings', {}, { resources: { bindings: [binding] } }],
    ['conflicting legacy binding fields', {}, { bindings: [binding] }],
    ['wrong legacy version', {}, { id: randomUUID() }],
    ['missing legacy version', {}, { id: undefined }],
    ['malformed beta bindings', { bindings: {} }],
    ['nonempty beta bindings', { bindings: [binding] }],
    ['conflicting beta binding fields', { bindings: [], resources: { bindings: [binding] } }],
    ['wrong beta version', { id: randomUUID() }],
    ['wrong main module', { main_module: 'other.mjs' }],
    ['wrong module MIME type', { modules: [{ ...bootstrap.modules[0], content_type: 'text/plain' }] }],
    ['wrong module bytes', { modules: [{ ...bootstrap.modules[0], content_base64: Buffer.from('foreign bytes').toString('base64') }] }],
    ['wrong annotations', { annotations: {} }],
  ]) {
    betaOverrides = beta;
    scriptOverrides = script;
    await assert.rejects(deploy(), /bootstrap Worker landing tidak cocok/, label);
    assert.deepEqual(events, [], label);
  }
  betaOverrides = undefined;
  scriptOverrides = undefined;
  await assert.rejects(deploy(), /Terapkan versi Worker staging gagal terhubung/);
  assert.deepEqual(events.splice(0), ['bootstrap-deploy']);

  scriptOverrides = { resources: {} };
  await assert.rejects(deploy(), /bootstrap Worker landing tidak cocok/);
  assert.deepEqual(events, []);
  scriptOverrides = undefined;
  betaOverrides = { bindings: [] };
  subdomain = { enabled: true, previews_enabled: false };
  await assert.rejects(deploy(), /masih memiliki workers.dev atau URL preview aktif/);
  assert.deepEqual(events, []);
  subdomain = { enabled: false, previews_enabled: true };
  await assert.rejects(deploy(), /URL verifikasi versi tidak tersedia/);
  assert.deepEqual(events.splice(0), ['disable-preview', 'upload']);
  assert.equal(savedRoute, undefined);
  const foreignSuffix = `-${plan.worker}.foreign.workers.dev`;
  for (const badSuffix of [`-other-worker.example.workers.dev`, previewSuffix + '.example.test',
    previewSuffix + '\n', previewSuffix + '@example.test', previewSuffix + ':443', previewSuffix + '/health',
    previewSuffix + '?x=1', previewSuffix + '#fragment', `-${plan.worker}.-bad.workers.dev`]) {
    metadataSuffix = badSuffix;
    await assert.rejects(deploy(), /URL verifikasi versi tidak tersedia/);
    assert.deepEqual(events, []);
  }
  metadataSuffix = previewSuffix;
  // The sanitized readback captured disabled flags. Enabled fixtures model the documented contracts.
  for (const metadata of [
    { name: 'other-worker' }, { id: randomUUID() }, { settings: { preview_url_suffix: undefined } },
    { settings: { preview_url_suffix: foreignSuffix, url: `https://${foreignSuffix.slice(1)}` } },
    { settings: { url: 'https://outside.example.test' } },
  ]) {
    enabledMetadata = metadata;
    await assert.rejects(deploy(), /URL verifikasi versi/);
    assert.deepEqual(events.splice(0), ['enable-preview', 'disable-preview', 'privacy-check']);
  }
  enabledMetadata = undefined;
  legacyEnabledSuffix = foreignSuffix;
  await assert.rejects(deploy(), /suffix URL verifikasi versi tidak cocok/);
  assert.deepEqual(events.splice(0), ['enable-preview', 'disable-preview', 'privacy-check']);
  legacyEnabledSuffix = undefined;
  loseEnableResponse = true;
  await assert.rejects(deploy(), /Aktifkan URL verifikasi versi gagal terhubung/);
  assert.deepEqual(events.splice(0), ['enable-preview', 'disable-preview', 'privacy-check']);
  loseEnableResponse = false;
  rejectPreviewBuild = true;
  await assert.rejects(deploy(), /Smoke landing gagal/);
  assert.deepEqual(events.splice(0), ['enable-preview', 'disable-preview', 'privacy-check']);
  rejectPreviewBuild = false;
  stayPublic = true;
  await assert.rejects(deploy(), /privasi Worker belum terverifikasi/);
  assert.deepEqual(events.splice(0), ['enable-preview', 'smoke-preview', 'disable-preview', ...Array(5).fill('privacy-check')]);
  stayPublic = false;
  assert.equal(deployments[0].versions[0].version_id, bootstrapId);
  assert.equal(savedRoute, undefined);
  assert.equal(versions.size, 1);

  await assert.rejects(deploy(), /HTTP 409/);
  assert.deepEqual(events.splice(0), [
    'enable-preview', 'smoke-preview', 'disable-preview', 'privacy-check', 'deploy', 'attach',
    'smoke-domain', 'core-rejected',
  ]);
  assert.equal(savedRoute.hostname, domain);

  rejectRegistration = false;
  const first = await deploy();
  assert.equal(first.verified, true);
  assert.equal(first.build, plan.build);
  assert.equal(first.versionId, appId);
  assert.deepEqual(events.splice(0), ['smoke-domain', 'disable-preview', 'core-registered']);

  for (const extra of [['prompt', 'none'], ['sig', 'fixture']]) {
    landingAuthorizationParam = extra;
    authorize = () => assert.fail('Unexpected outgoing query must be rejected before calling Identity');
    await assert.rejects(deploy(), /Rute login belum meminta klien dan callback yang terdaftar/);
    assert.deepEqual(events.splice(0), ['smoke-domain', 'disable-preview', 'core-registered']);
  }
  landingAuthorizationParam = undefined;

  const mutateTarget = (value, change) => {
    const target = new URL(value);
    change(target.searchParams);
    return target.href;
  };
  const invalidTargets = [
    ['denied callback', () => plan.redirectUri + '?error=access_denied'],
    ['signed cross-origin redirect', (url) => url.replace(signInPage, 'https://elsewhere.test/auth/sign-in')],
    ['wrong sign-in path', (url) => url.replace('/auth/sign-in?', '/auth/consent?')],
    ['relative redirect', (url) => url.replace(new URL(signInPage).origin, '')],
    ['malformed target', () => 'https://[invalid'],
    ['missing signature', (url) => mutateTarget(url, (params) => params.delete('sig'))],
    ['empty signature', (url) => mutateTarget(url, (params) => params.set('sig', ''))],
    ['duplicate signature', (url) => mutateTarget(url, (params) => params.append('sig', 'fixture'))],
    ['OAuth error in signed URL', (url) => url + '&error=access_denied'],
    ['unexpected OAuth parameter', (url) => url + '&prompt=none'],
    ['unexpected declared OAuth parameter', (url) => url + '&prompt=none&ba_param=prompt'],
    ['post-login metadata on initial sign-in', (url) => url + '&ba_pl=fixture'],
    ['unexpected declared field alone', (url) => url + '&ba_param=prompt'],
    ['missing declared fields', (url) => mutateTarget(url, (params) => params.delete('ba_param'))],
    ['duplicate expiry', (url) => mutateTarget(url, (params) => params.append('exp', params.get('exp')))],
    ['invalid issued-at', (url) => mutateTarget(url, (params) => params.set('ba_iat', 'invalid'))],
    ['OAuth error in fragment', (url) => url + '#error=access_denied'],
    ['different state', (url) => mutateTarget(url, (params) => params.set('state', '_'.repeat(43)))],
    ['different challenge', (url) => mutateTarget(url, (params) => params.set('code_challenge', '_'.repeat(43)))],
    ['different PKCE method', (url) => mutateTarget(url, (params) => params.set('code_challenge_method', 'plain'))],
    ['duplicate challenge', (url) => mutateTarget(url, (params) => params.append('code_challenge', params.get('code_challenge')))],
    ['different callback', (url) => mutateTarget(url, (params) => params.set('redirect_uri', 'https://elsewhere.test'))],
  ];
  let oversizedCancelled = false;
  const invalidResponses = [
    ['HTTP denial', (url) => Response.json({ redirect: true, url }, { status: 403 })],
    ['non-redirect JSON', (url) => Response.json({ redirect: false, url })],
    ['truthy redirect flag', (url) => Response.json({ redirect: 'true', url })],
    ['non-string URL', (url) => Response.json({ redirect: true, url: [url] })],
    ['additional response error', (url) => Response.json({ redirect: true, url, error: 'access_denied' })],
    ['conflicting Location', (url) => Response.json({ redirect: true, url }, { headers: { location: url } })],
    ['wrong media type', (url) => new Response(JSON.stringify({ redirect: true, url }))],
    ['malformed JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
    ['oversized streamed JSON', (url) => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(JSON.stringify({ redirect: true, url })));
        controller.enqueue(encoder.encode(' '.repeat(8 * 1024)));
      },
      cancel() { oversizedCancelled = true; },
    }), { headers: { 'content-type': 'application/json' } })],
    ['authorization fetch error', async (url) => { throw new Error(url); }],
  ];
  for (const [name, reply] of [...invalidResponses, ...invalidTargets.flatMap(([label, change]) => [
    [`JSON ${label}`, (url) => jsonRedirect(change(url))],
    [`302 ${label}`, (url) => new Response(null, { status: 302, headers: { location: change(url) } })],
  ])]) {
    authorize = reply;
    await assert.rejects(deploy(), {
      message: /^Identity belum menerima permintaan OAuth untuk callback staging\. Registrasi Identity mungkin sudah tersimpan\./,
    }, name);
    assert.deepEqual(events.splice(0), ['smoke-domain', 'disable-preview', 'core-registered'], name);
  }
  assert.equal(oversizedCancelled, true);

  assert.equal(registered, true);
  authorize = jsonRedirect;
  const repeat = await deploy();
  assert.equal(repeat.verified, true);
  assert.equal(repeat.build, first.build);
  assert.equal(repeat.versionId, appId);
  assert.deepEqual(events.splice(0), ['smoke-domain', 'disable-preview', 'core-registered']);

  await assert.rejects(deployLanding({ ...options, rollback: true }, { env, fetcher, report: () => {} }), /Belum ada versi staging sebelumnya/);
  assert.deepEqual(events, []);

  await writeFile(join(directory, 'landing/style.css'), 'body { margin: 1rem; }');
  const update = await deploy();
  assert.equal(update.verified, true);
  assert.notEqual(update.versionId, first.versionId);
  assert.deepEqual(events, ['upload', 'enable-preview', 'smoke-preview', 'disable-preview', 'privacy-check', 'deploy', 'smoke-domain', 'core-registered']);
});

test('bootstrap fails closed on inventory, routes and create conflicts', async (t) => {
  const worker = 'tl-stg-test';
  const accountId = '1'.repeat(32);
  const zoneId = '2'.repeat(32);
  const account = `/client/v4/accounts/${accountId}/workers`;
  const inventory = account + '/workers';
  const workerId = 'e'.repeat(32);
  const rejected = (status, codes) => Response.json({
    success: false, errors: codes.map((code) => ({ code })),
  }, { status });
  const success = (result, result_info) => Response.json({ success: true, result, result_info });
  for (const [name, changedPath, reply, error] of [
    ['an unrelated 404', inventory, () => rejected(404, [10000]), /HTTP 404, kode 10000/],
    ['a script missing code on inventory', inventory, () => rejected(404, [10007]), /HTTP 404, kode 10007/],
    ['a denied inventory', inventory, () => rejected(403, [10007]), /HTTP 403/],
    ['an unreadable inventory', inventory, () => success([{ id: null }]), /inventaris Worker Cloudflare tidak valid/i],
    ['a name claimed on page two', inventory, (page) => page === '1' ?
      success([{ id: 'b'.repeat(32), name: 'another-worker' }], { page: 1, total_pages: 2 }) :
      success([{ id: workerId, name: worker }], { page: 2, total_pages: 2 }), /Kepemilikan Worker landing awal/],
    ['an existing Workers Route', `/client/v4/zones/${zoneId}/workers/routes`,
      () => success([{ pattern: domain + '/*', script: worker }]), /terpasang pada Workers Routes/],
    ['an existing custom domain', account + '/domains',
      () => success([{ id: 'route', hostname: domain, service: worker, zone_id: zoneId, enabled: true }]), /domain kustom/],
    ['a concurrent create conflict', null, null, /Buat Worker landing awal gagal \(HTTP 409/],
  ]) {
    await t.test(name, async (t) => {
      const { directory } = await project(t);
      const writes = [];
      const cloud = cloudflare({ accountId, zoneId, token: 'fixture', worker, domain, projectId: 'test',
        env: { XDG_STATE_HOME: directory }, async fetcher(url, init) {
          const { pathname, searchParams } = new URL(url);
          if (init.method !== 'GET') {
            writes.push([pathname, init.method]);
            return rejected(409, [10000]);
          }
          if (pathname === changedPath) return reply(searchParams.get('page'));
          return success([]);
        },
      });
      await assert.rejects(cloud.prepare({}), error);
      assert.deepEqual(writes, changedPath ? [] : [[inventory, 'POST']]);
    });
  }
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

const rollbackFailures = [
  { name: 'the wrong outlet', outlet: 'wrong_outlet', fingerprint: 'c', error: /Snapshot staf.*Rollback dibatalkan/ },
  { name: 'a stale config fingerprint', fingerprint: 'd', error: /Fingerprint konfigurasi.*Rollback dibatalkan/ },
  { name: 'missing version fingerprint', fingerprint: null, error: /belum mencatat fingerprint/ },
  { name: 'a different backend build with the same Cafe config', fingerprint: 'c', managed: true, backendRelease: 'e',
    appRelease: 'f', error: /rilis staging.*Rollback dibatalkan/ },
  { name: 'a managed binding without a version release', fingerprint: 'c', managed: true, error: /belum mencatat.*rilis backend/ },
  { name: 'a named Worker with no local upload proof', fingerprint: 'c', managed: true, backendRelease: 'e',
    workers: true, error: /Versi privat Worker POS tidak dapat dibuktikan/ },
  { name: 'a verified named Worker with a public target-zone route', fingerprint: 'c', managed: true, backendRelease: 'e',
    workers: true, recorded: true, publicRoute: true, error: /terpasang pada Workers Routes/ },
  { name: 'missing binding details for a named Worker', fingerprint: 'c', managed: true, backendRelease: 'e',
    workers: true, missingBindings: true, error: /belum mengonfirmasi binding backend/ },
];

async function cafeReleaseFixture(t, { rollback = true, landingOnly = false, target = {}, recovery = {} } = {}) {
  const { directory, projectId } = await project(t);
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({ projectId, slug: 'kedai', template: 'cafe' }));
  await mkdir(join(directory, 'config'));
  await writeFile(join(directory, 'config/cafe.json'), JSON.stringify({ venue: { outletSlug: 'utama' } }));
  const portal = 'https://portal.staging.example.test';
  const external = 'https://pos.staging.example.test';
  const env = {
    XDG_STATE_HOME: join(directory, 'state'),
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
    TAMPILOKA_IDENTITY_URL: issuer,
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'test-token',
    CLIENT_LANDING_PROVISIONING_KEY: 'test-key',
    CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'test-cloudflare',
    TAMPILOKA_CAFE_STAGING_ORIGIN: external,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: portal,
  };
  const options = { dir: directory, org: organizationId, domain, yes: true, rollback, 'landing-only': landingOnly };
  const plan = await deployLanding({ ...options, 'dry-run': true }, { env });
  const account = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers`;
  const script = `${account}/scripts/${plan.worker}`;
  const zone = `/client/v4/zones/${env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID}`;
  const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const activeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const backendId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const otherBackendId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const currentDeployment = '22222222-2222-4222-8222-222222222222';
  const previewSuffix = `-${plan.worker}.staging.workers.dev`;
  let subdomain = { enabled: false, previews_enabled: false };
  const versionSpecs = new Map([
    [targetId, {
      digest: rollback ? 'a'.repeat(64) : plan.build,
      configDigest: rollback ? target.fingerprint?.repeat(64) : await cafeConfigDigest(directory),
      ...target,
    }],
    [activeId, { digest: 'b'.repeat(64), configDigest: recovery.landingOnly ? undefined : 'b'.repeat(64), ...recovery }],
  ]);
  const backendSpecs = new Map();
  for (const spec of versionSpecs.values()) {
    if (!spec.backendRelease) continue;
    spec.release = spec.backendRelease.repeat(64);
    spec.worker = 'tl-pos-stg-' + spec.release.slice(0, 32);
    backendSpecs.set(spec.worker, spec);
    if (spec.recorded) {
      const receipt = cafeWorkerReceipt(env.CLOUDFLARE_ACCOUNT_ID, spec.release, env);
      await receipt.prepare();
      await receipt.record(backendId);
    }
  }
  const deployments = [
    { id: currentDeployment, versions: [{ version_id: activeId, percentage: 100 }] },
    ...(rollback ? [{ id: randomUUID(), versions: [{ version_id: targetId, percentage: 100 }] }] : []),
  ];
  const published = [];
  const proof = [];
  const authenticatedVersions = [];
  const success = (result) => Response.json({ success: true, result });
  const fetcher = async (url, init = {}) => {
    const { origin: base, pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    if (base === issuer) {
      assert.match(pathname, /client-landings/);
      if (method === 'PUT') return new Response(null, { status: 409 });
      return Response.json({
        projectId, organizationId, origin, clientId: plan.clientId, redirectUri: plan.redirectUri,
        serviceId: plan.serviceId, serviceType: plan.serviceType, outletId: 'out_test', registered: true,
      });
    }
    if ([origin, external, `https://aaaaaaaa${previewSuffix}`].includes(base)) {
      if (base.endsWith(previewSuffix) && !subdomain.previews_enabled) return new Response(null, { status: 404 });
      const id = base === origin ? deployments[0].versions[0].version_id : targetId;
      const spec = versionSpecs.get(id);
      if (pathname === '/health') return Response.json({ ok: true, projectId, build: spec.digest });
      if (pathname === '/') return new Response('<html></html>', { headers: { 'content-type': 'text/html', 'x-tampiloka-build': spec.digest } });
      if (pathname === '/style.css') return new Response('', { headers: { 'content-type': 'text/css' } });
      if (pathname === '/api/v1/deployment') return Response.json({
        ready: true, projectId, organizationId, issuer, outletId: 'out_test',
        serviceId: plan.serviceId, tenantSlug: 'kedai', outletSlug: 'utama',
        databaseTenantId: 'tenant_kedai', databaseOutletId: 'outlet_utama',
        configDigest: spec.appFingerprint?.repeat(64) ?? (rollback && id === targetId ? 'c'.repeat(64) : spec.configDigest),
        ...(spec.release && { buildRelease: spec.appRelease?.repeat(64) ?? spec.release }),
      });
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
      authenticatedVersions.push(id);
      return Response.json({
        data: { runtime: { demo: false }, outlet: { id: spec.outlet ?? 'outlet_utama', tenantId: 'tenant_kedai', slug: 'utama' } },
      }, { headers: { 'access-control-allow-origin': portal } });
    }
    assert.equal(base, 'https://api.cloudflare.com');
    if (pathname === zone) return success({
      id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, status: 'active',
      account: { id: env.CLOUDFLARE_ACCOUNT_ID }, name: 'example.test',
    });
    if (pathname === zone + '/workers/routes') {
      proof.push('routes');
      if (recovery.landingChanged) deployments.unshift({ id: randomUUID(), versions: [{ version_id: activeId, percentage: 100 }] });
      return success([...backendSpecs.values()].filter(spec => spec.publicRoute).map(spec => ({
        pattern: '*.example.test/*', script: spec.worker,
      })));
    }
    if (pathname === account + '/domains') {
      if (backendSpecs.has(searchParams.get('service'))) {
        proof.push('domains');
        return success([]);
      }
      return success([{
        id: 'staging-route', hostname: domain, service: plan.worker,
        zone_id: env.TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID, enabled: true,
      }]);
    }
    const backend = [...backendSpecs.values()].find(spec => pathname.startsWith(`${account}/scripts/${spec.worker}/`));
    if (backend) {
      assert.equal(method, 'GET');
      if (pathname.endsWith('/deployments')) {
        proof.push('deployment');
        return success({ deployments: [{ versions: [{ version_id: backend.changed ? otherBackendId : backendId, percentage: 100 }] }] });
      }
      if (pathname.endsWith('/versions/' + backendId)) {
        proof.push('handlers');
        return success({
          id: backendId,
          annotations: { 'workers/message': `Tampiloka POS ${projectId} ${backend.release}`, 'workers/tag': backend.release },
          resources: { script: { handlers: ['fetch'], named_handlers: [{ name: backend.handler ?? 'CafeBackend', handlers: ['fetch'] }] } },
        });
      }
      assert.ok(pathname.endsWith('/subdomain'));
      proof.push('subdomain');
      return success({ enabled: false, previews_enabled: false });
    }
    if (pathname === script + '/deployments') {
      if (method === 'GET') return success({ deployments });
      const deployment = { id: randomUUID(), ...JSON.parse(init.body) };
      deployments.unshift(deployment);
      const id = deployment.versions[0].version_id;
      if (id === activeId && recovery.workers) assert.deepEqual(proof, ['deployment', 'handlers', 'subdomain', 'domains', 'routes']);
      published.push(id);
      // The real Cloudflare API returns only `{ id }` here, without versions.
      return success({ id: deployment.id });
    }
    if (pathname === script + '/versions') {
      if (method === 'GET') return success({ items: [landingVersion(activeId)] });
      assert.equal(method, 'POST');
      return success({ id: targetId });
    }
    if (pathname === `${account}/workers/${plan.worker}`) return success({
      id: 'b'.repeat(32), name: plan.worker,
      subdomain: { ...subdomain, preview_url_suffix: previewSuffix, url: `https://${previewSuffix.slice(1)}` },
    });
    if (pathname === script + '/subdomain') {
      if (method === 'POST') subdomain = JSON.parse(init.body);
      return success(subdomain);
    }
    const id = pathname.split('/').at(-1);
    assert.equal(pathname, `${script}/versions/${id}`);
    return success(landingVersion(id));
  };

  function landingVersion(id) {
    const spec = versionSpecs.get(id);
    const config = spec.configDigest ? ' config-sha256=' + spec.configDigest : '';
    const bindings = spec.managed ? [{
      name: 'CAFE_BACKEND', type: 'service', service: spec.worker ?? 'tl-pos-stg-' + 'e'.repeat(32),
      ...(spec.workers && { entrypoint: 'CafeBackend' }),
    }] : [];
    return { id, annotations: {
      'workers/message': `Tampiloka landing ${projectId} ${domain}${config}${spec.release ? ' backend-release=' + spec.release : ''}`,
      'workers/tag': spec.digest,
    }, resources: spec.missingBindings ? {} : { bindings: Object.hasOwn(spec, 'bindings') ? spec.bindings : bindings } };
  }

  return {
    targetId, activeId, published, proof, authenticatedVersions, deployments,
    run: () => deployLanding(options, { env, fetcher, wait: async () => {}, report() {} }),
  };
}

for (const target of rollbackFailures) test(`Cafe rollback rejects ${target.name}`, async (t) => {
  const fixture = await cafeReleaseFixture(t, { target });
  await assert.rejects(fixture.run(), target.error);
  const attempted = target.fingerprint && !target.workers && (!target.managed || target.backendRelease);
  const { targetId, activeId } = fixture;
  const failedStaff = target.outlet === 'wrong_outlet';
  assert.deepEqual(fixture.authenticatedVersions, failedStaff ? [targetId, activeId] : attempted ? [activeId] : []);
  assert.deepEqual(fixture.published, attempted ? [targetId, activeId] : []);
});

test('Cafe explicit landing-only rollback rejects a destination with unknown bindings', async (t) => {
  const fixture = await cafeReleaseFixture(t, { landingOnly: true, target: { missingBindings: true } });
  await assert.rejects(fixture.run(), /belum mengonfirmasi binding backend/);
  assert.deepEqual(fixture.published, []);
  assert.equal(fixture.deployments[0].versions[0].version_id, fixture.activeId);
});

const landingOnlyRecovery = { managed: false, workers: false, backendRelease: null, landingOnly: true, proof: [] };
const unknownLandingBindings = { ...landingOnlyRecovery, error: /belum mengonfirmasi binding backend/ };
const recoveryCases = [
  { name: 'refuses a missing receipt', error: /Versi privat Worker POS tidak dapat dibuktikan/, proof: ['deployment'] },
  { name: 'refuses a changed active backend', recorded: true, changed: true,
    error: /Versi privat Worker POS tidak dapat dibuktikan/, proof: ['deployment'] },
  { name: 'refuses a changed handler', recorded: true, handler: 'OtherBackend',
    error: /Versi privat Worker POS tidak dapat dibuktikan/, proof: ['deployment', 'handlers'] },
  { name: 'refuses a public backend route', recorded: true, publicRoute: true,
    error: /terpasang pada Workers Routes/, proof: ['deployment', 'handlers', 'subdomain', 'domains', 'routes'] },
  { name: 'refuses missing binding details', recorded: true, missingBindings: true,
    error: /belum mengonfirmasi binding backend/, proof: [] },
  { ...unknownLandingBindings, name: 'refuses absent bindings without a Cafe fingerprint', missingBindings: true },
  { ...unknownLandingBindings, name: 'refuses null bindings without a Cafe fingerprint', bindings: null },
  { ...unknownLandingBindings, name: 'refuses a binding object without a Cafe fingerprint', bindings: {} },
  { ...unknownLandingBindings, name: 'refuses a malformed binding entry without a Cafe fingerprint',
    bindings: [{ type: 'service', service: 'tl-pos-stg-unverified' }] },
  { name: 'refuses a concurrent landing deployment', recorded: true, landingChanged: true,
    error: /Deployment staging berubah sebelum pemulihan/, proof: ['deployment', 'handlers', 'subdomain', 'domains', 'routes'] },
  { name: 'restores a verified Worker', recorded: true, proof: ['deployment', 'handlers', 'subdomain', 'domains', 'routes'] },
  { name: 'reports a failed runtime check after reactivation', recorded: true, appFingerprint: 'f',
    error: /telah diaktifkan, tetapi verifikasi pemulihan gagal.*Fingerprint konfigurasi/,
    reactivated: true, proof: ['deployment', 'handlers', 'subdomain', 'domains', 'routes'] },
  { name: 'restores a managed Container with the expected release', workers: false, proof: ['deployment', 'handlers', 'subdomain', 'domains'] },
  { name: 'restores a legacy Cafe with the expected fingerprint', managed: false, workers: false, backendRelease: null, proof: [] },
  { ...landingOnlyRecovery, name: 'restores a landing-only version with empty bindings' },
  { ...landingOnlyRecovery, name: 'restores a landing-only version with an unrelated binding',
    bindings: [{ name: 'SITE_LABEL', type: 'plain_text', text: 'Cafe staging' }] },
];

for (const rollback of [false, true]) {
  const command = rollback ? 'rollback' : 'deploy';
  for (const scenario of recoveryCases) test(`Cafe ${command} recovery ${scenario.name}`, async (t) => {
    const fixture = await cafeReleaseFixture(t, {
      rollback, target: { fingerprint: 'c', outlet: 'wrong_outlet' },
      recovery: { managed: true, workers: true, backendRelease: 'e', ...scenario },
    });
    const { targetId, activeId } = fixture;
    const original = rollback ? /Snapshot staf Cafe/ : /Registrasi Core Identity gagal \(HTTP 409\)/;
    await assert.rejects(fixture.run(), error => {
      assert.match(error.cause?.message, original);
      assert.match(error.message, original);
      if (scenario.error) {
        assert.match(error.message, /Periksa .*Cloudflare staging/);
        assert.match(error.message, scenario.error);
        if (!scenario.reactivated) assert.match(error.message, /belum dipulihkan/);
      } else {
        assert.match(error.message, /dipulihkan/);
      }
      return true;
    });
    const reactivated = !scenario.error || scenario.reactivated;
    assert.deepEqual(fixture.proof, scenario.proof);
    assert.deepEqual(fixture.published, reactivated ? [targetId, activeId] : [targetId]);
    assert.deepEqual(fixture.authenticatedVersions, [
      ...(rollback ? [targetId] : []),
      ...(!scenario.error && !scenario.landingOnly ? [activeId] : []),
    ]);
    if (!scenario.landingChanged) {
      assert.equal(fixture.deployments[0].versions[0].version_id, reactivated ? activeId : targetId);
    }
  });
}
