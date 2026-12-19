import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stderr, stdin } from 'node:process';
import { buildLanding, cafeConfigDigest, configuredOrigin, hostname, LANDING_SCOPES, loadLanding } from './config.mjs';
import { cloudflare, request, smokeLanding } from './cloudflare.mjs';
import { cafeRuntimeSettings, deployCafeContainer, deployCafeWorker, planCafeBackend } from './cafe-container.mjs';
import { CAFE_WORKERS_ENTRYPOINT, cafeWorkerReceipt, cafeWorkerVersionId, unverifiedCafeWorker } from './cafe-worker-proof.mjs';
import { adoptTurso, planTursoDatabase, provisionTurso, verifyExistingTursoGeneration } from './turso-provisioning.mjs';
import { signInDeployCli } from './identity-auth.mjs';
import { ENVIRONMENTS, environmentProfile, landingWorkerName, posWorkerName, resolveEnvironment } from './environment.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const accountIdentifier = /^[a-f0-9]{32}$/i;
const identityRedirectBodyLimit = 8 * 1024;

function setting(env, name, label = 'staging') {
  if (!env[name]) throw new Error(`Atur ${name} di runtime Infisical ${label} Tampiloka.`);
  return env[name];
}

async function acquireDeployLock(directory) {
  const lock = join(directory, '.tampiloka-deploy.lock');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === 'EEXIST') {
      let detail = '';
      try {
        const meta = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
        const parts = [
          meta?.pid != null ? `pid ${meta.pid}` : null,
          typeof meta?.hostname === 'string' && meta.hostname ? `host ${meta.hostname}` : null,
          typeof meta?.createdAt === 'string' && meta.createdAt ? `sejak ${meta.createdAt}` : null,
        ].filter(Boolean);
        if (parts.length) detail = ` (${parts.join(', ')})`;
      } catch { /* older or partial lock dir without metadata */ }
      throw new Error(`Deploy lokal sedang berjalan atau lock tertinggal dari proses yang berhenti${detail}.`);
    }
    throw error;
  }
  await writeFile(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid, hostname: osHostname(), createdAt: new Date().toISOString(),
  }) + '\n').catch(() => {});
  return lock;
}

async function releaseDeployLock(lock) {
  await rm(join(lock, 'owner.json'), { force: true }).catch(() => {});
  await rmdir(lock).catch((error) => {
    if (error.code !== 'ENOENT') {
      stderr.write(`Peringatan: gagal menghapus lock deploy ${lock}: ${error.message}\n`);
    }
  });
}

async function selectDomain(options, resolved, slug) {
  const suffix = resolved.suffix;
  const fallback = `${slug}.${suffix}`;
  const isProduction = resolved.id === 'production';
  const interactive = !isProduction && !options.yes && !options.json && stdin.isTTY && stderr.isTTY;
  const prompt = interactive ? createInterface({ input: stdin, output: stderr }) : null;
  try {
    const answer = options.domain ?? (prompt && (await prompt.question(`Hostname ${resolved.label} [${fallback}]: `)).trim());
    const domain = hostname(answer || fallback);
    if (!domain.endsWith('.' + suffix)) throw new Error(`Domain harus berada di bawah suffix ${resolved.label} yang disetujui.`);
    if (resolved.otherSuffix && domain.endsWith('.' + resolved.otherSuffix)) {
      const otherLabel = isProduction ? 'staging' : 'production';
      throw new Error(`Domain harus berada di bawah suffix ${resolved.label} yang disetujui, bukan suffix ${otherLabel}.`);
    }
    const forbiddenLabel = isProduction ? 'staging' : 'production';
    if (domain.split('.').includes(forbiddenLabel)) {
      throw new Error(`Label ${forbiddenLabel} tidak diizinkan untuk domain ${resolved.label}.`);
    }
    if (options['dry-run'] || options.preflight) return domain;
    if (isProduction) {
      if (!options.domain || !options.yes) {
        throw new Error('--env production memerlukan --domain <hostname> dan --yes.');
      }
      return domain;
    }
    if (prompt) {
      const confirmed = (await prompt.question(`Ketik ${domain} untuk mengonfirmasi perubahan Worker ${resolved.label}: `)).trim();
      if (confirmed !== domain) throw new Error('Deploy dibatalkan.');
    } else if (!options.yes || !options.domain) {
      throw new Error('Untuk deploy noninteraktif, berikan --domain <hostname> dan --yes.');
    }
    return domain;
  } finally {
    prompt?.close();
  }
}

async function coreState(fetcher, plan, { token, key }, { site, outletId } = {}) {
  const path = `/v1/organizations/${encodeURIComponent(plan.organizationId)}/client-landings/${plan.projectId}`;
  const query = new URLSearchParams({
    origin: plan.origin,
    serviceType: plan.serviceType,
    ...(plan.primaryOutletSlug && { primaryOutletSlug: plan.primaryOutletSlug }),
  });
  const url = site ? plan.issuer + path : plan.issuer + path + '?' + query;
  const headers = { authorization: `Bearer ${token}`, 'x-tampiloka-landing-key': key };
  const body = site ? {
    origin: plan.origin,
    label: site.name,
    serviceType: plan.serviceType,
    ...(plan.primaryOutletSlug && { primaryOutletSlug: plan.primaryOutletSlug, expectedOutletId: outletId }),
    outlets: site.outlets.map(({ slug, name, timezone }) => ({ slug, name, timezone })),
  } : null;
  const response = await request(fetcher, url, {
    method: site ? 'PUT' : 'GET',
    headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  }, 'Registrasi Core Identity');
  if (!response.ok) {
    const detail = response.status === 403
      ? ' Gunakan akun owner/admin organisasi tujuan dengan email terverifikasi.'
      : '';
    const error = new Error(`Registrasi Core Identity gagal (HTTP ${response.status}).` + detail);
    error.definitive = [400, 401, 403, 409, 413].includes(response.status);
    throw error;
  }
  const result = await response.json().catch(() => null);
  if (result?.projectId !== plan.projectId || result.organizationId !== plan.organizationId ||
      result.origin !== plan.origin || result.clientId !== plan.clientId || result.redirectUri !== plan.redirectUri ||
      result.serviceId !== plan.serviceId || result.serviceType !== plan.serviceType || typeof result.registered !== 'boolean' ||
      (plan.primaryOutletSlug && typeof result.outletId !== 'string') ||
      (site && (!result.registered || (outletId && result.outletId !== outletId)))) {
    throw new Error('Respons registrasi Core Identity tidak cocok dengan proyek.');
  }
  return result;
}

async function smokeCafe(fetcher, base, plan, outletId, { configDigest, release } = {}) {
  const response = await request(fetcher, base + '/api/v1/deployment', {}, 'Readiness backend Cafe');
  const status = await response.json().catch(() => null);
  const ready = response.ok && status?.ready === true;
  const releaseMatches = release
    ? status?.buildRelease === release
    : !status?.buildRelease && !response.headers.get('x-tampiloka-cafe-release');
  const bindingMatches = ready &&
    status.projectId === plan.projectId &&
    status.issuer === plan.issuer &&
    status.organizationId === plan.organizationId &&
    status.serviceId === plan.serviceId &&
    status.outletId === outletId &&
    status.tenantSlug === plan.slug &&
    status.outletSlug === plan.primaryOutletSlug &&
    status.databaseTenantId === `tenant_${plan.slug}` &&
    status.databaseOutletId === `outlet_${plan.primaryOutletSlug}` &&
    /^[a-f0-9]{64}$/.test(status.configDigest) &&
    (!configDigest || status.configDigest === configDigest);
  if (!ready || !bindingMatches || !releaseMatches) {
    const error = new Error('Backend POS belum siap atau konfigurasi dan binding tenant, outlet, layanan, atau Identity tidak cocok.');
    if (ready && releaseMatches && !bindingMatches) error.definitive = true;
    throw error;
  }
  const snapshot = base + '/api/v1/snapshot?' + new URLSearchParams({ outlet: plan.primaryOutletSlug });
  const staff = await request(fetcher, snapshot + '&surface=staff', {}, 'Proteksi snapshot staf Cafe');
  const gate = await staff.json().catch(() => null);
  if (staff.status !== 401 || gate?.error?.code !== 'AUTH_TOKEN_REQUIRED') {
    const error = new Error('Backend POS harus menolak snapshot staf tanpa token Identity.');
    if (staff.status < 500) error.definitive = true;
    throw error;
  }
  return status;
}

async function waitForCafeRelease(fetcher, base, plan, outletId, expected, wait = delay) {
  for (const interval of [0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    if (interval) await wait(interval);
    try {
      return await smokeCafe(fetcher, base, plan, outletId, expected);
    } catch (error) {
      if (error?.definitive) throw error;
      // Cloudflare may still be provisioning or starting the selected backend.
    }
  }
  throw new Error(`Backend POS belum siap pada rilis ${plan.environment ?? 'staging'} yang diharapkan.`);
}

async function smokeStaff(fetcher, plan, outletId, portal, token, backend) {
  const endpoint = plan.origin + '/api/snapshot?' + new URLSearchParams({
    outlet: plan.primaryOutletSlug, surface: 'staff',
  });
  const requestHeaders = ['authorization', 'content-type', 'x-tampiloka-outlet-id', 'x-tampiloka-service-id'];
  const preflight = await request(fetcher, endpoint, {
    method: 'OPTIONS',
    headers: { origin: portal, 'access-control-request-method': 'GET', 'access-control-request-headers': requestHeaders.join(', ') },
  }, `CORS Portal ${plan.environment ?? 'staging'}`);
  const tokens = (name) => (preflight.headers.get(name) ?? '').toLowerCase().split(',').map((token) => token.trim());
  if (preflight.status !== 204 || preflight.headers.get('access-control-allow-origin') !== portal ||
      !tokens('access-control-allow-methods').includes('get') ||
      !requestHeaders.every((header) => tokens('access-control-allow-headers').includes(header))) {
    throw new Error(`Origin Portal ${plan.environment ?? 'staging'} tidak dapat mengakses API Cafe.`);
  }
  const response = await request(fetcher, endpoint, {
    headers: {
      origin: portal,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-tampiloka-outlet-id': outletId,
      'x-tampiloka-service-id': plan.serviceId,
    },
  }, 'Snapshot staf Cafe dengan Identity');
  const payload = await response.json().catch(() => null);
  const outlet = payload?.data?.outlet;
  if (!response.ok || response.headers.get('access-control-allow-origin') !== portal ||
      payload?.data?.runtime?.demo !== false || outlet?.id !== backend.databaseOutletId ||
      outlet.tenantId !== backend.databaseTenantId || outlet.slug !== backend.outletSlug) {
    throw new Error(`Snapshot staf Cafe tidak dapat diverifikasi melalui portal ${plan.environment ?? 'staging'}.`);
  }
}

function authorizationParams(destination, endpoint) {
  if (!destination?.startsWith(endpoint + '?') || /[#\s\p{Cc}]/u.test(destination)) return null;
  return new URL(destination).searchParams;
}

function hasSingleParam(params, name, value) {
  const values = params.getAll(name);
  return values.length === 1 && values[0] === value;
}

function hasSignedAuthorizationParams(params, expected) {
  // Better Auth OAuth Provider 1.7.15 lists the signed fields, including ba_param itself, before adding sig.
  const signedNames = [...expected.map(([name]) => name), 'exp', 'ba_iat', 'ba_param'].sort();
  const declaredNames = params.getAll('ba_param').sort();
  return declaredNames.length === signedNames.length &&
    signedNames.every((name, index) => name === declaredNames[index]) &&
    [...params.keys()].every((name) => name === 'sig' || signedNames.includes(name)) &&
    expected.every(([name, value]) => hasSingleParam(params, name, value)) &&
    ['exp', 'ba_iat'].every((name) => {
      const values = params.getAll(name);
      return values.length === 1 && /^[1-9]\d*$/.test(values[0]);
    }) &&
    params.getAll('sig').length === 1 && Boolean(params.get('sig')?.trim());
}

async function readIdentityRedirect(response) {
  const location = response?.headers.get('location');
  if (response?.status === 302) return location;
  const contentType = response?.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (response?.status !== 200 || location !== null || contentType !== 'application/json' || !response.body) return null;

  const reader = response.body.getReader();
  const bytes = new Uint8Array(identityRedirectBodyLimit);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    if (payload?.redirect === true && typeof payload.url === 'string' && Object.keys(payload).length === 2) {
      return payload.url;
    }
  } catch {
    // Keep response bytes and signed URLs out of CLI diagnostics.
  } finally {
    reader.releaseLock();
  }
  return null;
}

async function smokeIdentity(fetcher, plan) {
  const discovery = await request(fetcher, plan.issuer + '/.well-known/openid-configuration', {}, 'Discovery Identity');
  const metadata = await discovery.json().catch(() => null);
  const authorizationEndpoint = plan.issuer + '/api/auth/oauth2/authorize';
  if (!discovery.ok || metadata?.issuer !== plan.issuer || metadata.authorization_endpoint !== authorizationEndpoint ||
      !metadata.code_challenge_methods_supported?.includes('S256')) {
    throw new Error('Discovery Identity tidak cocok dengan issuer dan flow PKCE proyek.');
  }
  const begin = await fetcher(plan.origin + '/auth/sign-in', { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const destination = begin.headers.get('location');
  const searchParams = authorizationParams(destination, authorizationEndpoint);
  if (begin.status !== 302 || !searchParams) {
    throw new Error('Landing belum mengarahkan login ke Identity.');
  }
  const expectedParams = {
    client_id: plan.clientId, redirect_uri: plan.redirectUri, scope: LANDING_SCOPES, response_type: 'code',
    resource: plan.issuer + '/api/auth/oauth2/userinfo', code_challenge_method: 'S256',
    state: searchParams.get('state'), code_challenge: searchParams.get('code_challenge'),
  };
  const expected = Object.entries(expectedParams);
  if (searchParams.size !== expected.length ||
      !expected.every(([name, value]) => hasSingleParam(searchParams, name, value)) ||
      !/^[\w-]{43}$/.test(expectedParams.state ?? '') || !/^[\w-]{43}$/.test(expectedParams.code_challenge ?? '')) {
    throw new Error('Rute login belum meminta klien dan callback yang terdaftar.');
  }
  // Better Auth OAuth Provider 1.7.15 returns a 302 for navigation and JSON for fetch.
  // Both carry the authorization query signed by Identity on the environment web sign-in URL.
  const authorization = await fetcher(destination, { redirect: 'manual', signal: AbortSignal.timeout(10000) }).catch(() => null);
  const next = authorizationParams(await readIdentityRedirect(authorization), environmentProfile(plan.environment).signInUrl);
  if (!next || !hasSignedAuthorizationParams(next, expected)) {
    throw new Error(`Identity belum menerima permintaan OAuth untuk callback ${plan.environment ?? 'staging'}.`);
  }
}

export async function deployLanding(options, {
  env = process.env, fetcher = fetch, wait, infisical, signIn = signInDeployCli,
  publishCafeWorker = deployCafeWorker, environments = ENVIRONMENTS,
  report = (message) => stderr.write(message + '\n'),
} = {}) {
  const { TAMPILOKA_IDENTITY_ADMIN_TOKEN: suppliedToken, ...providerEnv } = env;
  const directory = resolve(options.dir || process.cwd());
  if (options.adoptTurso && (!options.evidence || !options.domain || !options.yes)) {
    throw new Error('Gunakan adopt-turso dengan --evidence <file>, --domain <hostname>, dan --yes.');
  }
  const generation = options['turso-generation'];
  if (generation !== undefined && (options.adoptTurso || options.rollback || options.preflight ||
      !options['provision-turso'] || options['cafe-runtime'] !== 'workers')) {
    throw new Error('--turso-generation memerlukan deploy dengan --provision-turso dan --cafe-runtime workers.');
  }
  const requiredCafeVersion = options['reuse-cafe-worker-version'];
  if (requiredCafeVersion !== undefined && (generation === undefined || !cafeWorkerVersionId.test(requiredCafeVersion))) {
    throw new Error('--reuse-cafe-worker-version memerlukan UUID versi Worker dan --turso-generation.');
  }
  if (options.preflight && options['dry-run']) throw new Error('Pilih --preflight atau --dry-run.');
  const resolved = resolveEnvironment(env, options, environments);
  const profile = environmentProfile(resolved.id, environments);
  const project = await loadLanding(directory);
  const { projectId, slug, site } = project;
  if (site.name.length < 2) throw new Error('Nama brand untuk registrasi Identity harus minimal dua karakter.');
  const domain = await selectDomain(options, resolved, slug);
  const origin = 'https://' + domain;
  const issuer = resolved.issuer;
  const organizationId = options.org;
  if (!organizationId || !/^[a-zA-Z0-9_-]{1,100}$/.test(organizationId)) throw new Error('Berikan --org <id-organisasi-identity>.');
  if (origin === issuer) throw new Error('Hostname landing harus berbeda dari issuer Identity.');
  const serviceType = project.template === 'cafe' && !options['landing-only'] ? 'cafe' : 'landing';
  if (options['native-pos'] && serviceType !== 'cafe') throw new Error('--native-pos memerlukan backend POS Cafe.');
  const primaryOutletSlug = serviceType === 'cafe' ? site.outlets[0]?.slug : undefined;
  if (serviceType === 'cafe' && !primaryOutletSlug) {
    throw new Error('Tambahkan outlet utama Cafe di landing/site.json sebelum deploy POS.');
  }
  const workerSuffix = createHash('sha256').update(projectId).update(origin).digest('hex').slice(0, 16);
  // Leave enough space for the eight-character version prefix and hyphen in a DNS label.
  const worker = landingWorkerName(slug, workerSuffix, profile);
  const plan = {
    command: options.adoptTurso ? 'adopt-turso' : options.rollback ? 'rollback' : 'deploy',
    dryRun: Boolean(options['dry-run']),
    environment: profile.id, domain, worker, origin, issuer, organizationId, projectId, slug, serviceType,
    primaryOutletSlug, serviceId: `svc_${serviceType}_${projectId}`,
    clientId: `tampiloka-landing-${projectId}`,
    redirectUri: `${origin}/auth/callback`,
    ...(options['native-pos'] && { nativePos: true }),
  };
  const managedOptions = ['cafe-ref', 'cafe-runtime-revision', 'cafe-runtime', 'init-database', 'provision-turso', 'allow-weak-table-tokens'];
  // The emergency override needs the explicit flag; an inherited environment variable is never enough.
  if (env.TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS && !options['allow-weak-table-tokens']) {
    throw new Error('TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS diabaikan tanpa --allow-weak-table-tokens. Hapus variabel itu, atau pakai flag tersebut hanya dalam keadaan darurat.');
  }
  if (options['cafe-runtime'] && !['containers', 'workers'].includes(options['cafe-runtime'])) {
    throw new Error('--cafe-runtime harus containers atau workers.');
  }
  if ((options['cafe-source'] && serviceType !== 'cafe') ||
      (managedOptions.some((key) => options[key]) && !options['cafe-source'])) {
    throw new Error('Opsi backend terkelola hanya berlaku untuk deploy POS Cafe dengan --cafe-source.');
  }
  let cliSession;
  async function adminToken() {
    if (suppliedToken) return suppliedToken;
    if (!cliSession || cliSession.expiresAt - Date.now() < 30_000) {
      report(`Lanjutkan otorisasi Tampiloka ${profile.label} di browser.`);
      cliSession = await signIn({ issuer, environment: profile.id, fetcher });
    }
    return cliSession.token;
  }
  const credentials = async () => ({
    key: setting(providerEnv, 'CLIENT_LANDING_PROVISIONING_KEY', profile.label),
    token: await adminToken(),
  });
  if (options.adoptTurso) {
    if (serviceType !== 'cafe' || JSON.parse(await readFile(join(directory, 'config/storage.json'), 'utf8')).database !== 'turso') {
      throw new Error(`adopt-turso hanya berlaku untuk proyek POS Cafe ${profile.label} dengan database Turso.`);
    }
    let evidence;
    try {
      evidence = JSON.parse(await readFile(resolve(options.evidence), 'utf8'));
    } catch {
      throw new Error('Gagal membaca JSON --evidence untuk pemulihan Turso.');
    }
    const target = planTursoDatabase(plan, providerEnv);
    const lock = await acquireDeployLock(directory);
    try {
      const identity = await coreState(fetcher, plan, await credentials());
      const database = await adoptTurso(target, plan, identity.outletId, evidence, providerEnv, { fetcher, run: infisical });
      return { ...plan, outletId: identity.outletId, ...database };
    } finally {
      await releaseDeployLock(lock);
    }
  }
  if (options.preflight) {
    if (options['provision-turso']) throw new Error('Gunakan --dry-run untuk melihat rencana --provision-turso.');
    const identity = await coreState(fetcher, plan, await credentials());
    return { ...plan, preflight: true, outletId: identity.outletId, registered: identity.registered };
  }
  let cafe = null;
  let managedCafe = null;
  const turso = options['provision-turso'] ? planTursoDatabase(plan, env, generation) : null;
  const portalSetting = profile.portalOriginVar;
  if (serviceType === 'cafe' && !options.rollback) {
    if (!resolved.portalOrigin) {
      throw new Error(`Atur ${portalSetting} di runtime Infisical ${profile.label} Tampiloka.`);
    }
    const portal = resolved.portalOrigin;
    if (portal === origin || portal === issuer) throw new Error('Gunakan origin portal, landing, dan Identity yang terpisah.');
    if (options['cafe-source']) {
      managedCafe = await planCafeBackend(directory, options, plan, turso, portal);
      cafe = {
        binding: managedCafe.worker, portal, release: managedCafe.release,
        ...(managedCafe.workers && { bindingEntrypoint: CAFE_WORKERS_ENTRYPOINT }),
      };
    } else {
      const backendSetting = profile.cafeOriginVar;
      if (!resolved.cafeOrigin) {
        throw new Error(`Atur ${backendSetting} di runtime Infisical ${profile.label} Tampiloka.`);
      }
      const backend = resolved.cafeOrigin;
      if ([origin, issuer, portal].includes(backend)) throw new Error('Gunakan origin backend POS HTTPS yang terpisah.');
      cafe = { backend, portal };
    }
    cafe.configDigest = await cafeConfigDigest(directory);
    if (options['native-pos']) cafe.nativePos = { serviceId: plan.serviceId, outletSlug: primaryOutletSlug };
  }
  // Record the generation database identity in the landing version
  // annotation (see cloudflare.mjs prepare) without embedding it in the
  // landing bundle/digest. Legacy versions have no such suffix and parse
  // with null Turso fields; the Infisical receipt below remains the proof
  // for those.
  const build = {
    ...(await buildLanding(project, origin, issuer, cafe, profile.id)),
    ...(turso?.generation && { tursoDatabaseName: turso.name, tursoDatabaseGeneration: turso.generation }),
  };
  const backendReport = managedCafe ? {
    cafeSourceCommit: managedCafe.sourceCommit, cafeRelease: managedCafe.release, cafeWorker: managedCafe.worker,
    ...(managedCafe.workers && { cafeRuntime: 'workers' }),
    ...(turso && { tursoDatabaseName: turso.name }),
    ...(turso?.generation && { tursoDatabaseGeneration: turso.generation, outletId: turso.outletId }),
  } : {};
  if (plan.dryRun) return { ...plan, ...backendReport, build: build.digest };

  const accountId = setting(env, 'CLOUDFLARE_ACCOUNT_ID', profile.label);
  const zoneId = resolved.zoneId;
  if (!zoneId) {
    throw new Error(`Atur ${profile.zoneIdVar} di runtime Infisical ${profile.label} Tampiloka.`);
  }
  if (!accountIdentifier.test(accountId) || !accountIdentifier.test(zoneId)) {
    throw new Error('ID akun dan zona Cloudflare harus 32 digit heksadesimal.');
  }
  const cloud = cloudflare({
    accountId, zoneId, domain, worker, projectId, fetcher, env, environment: profile.id,
    token: setting(env, 'CLOUDFLARE_API_TOKEN', profile.label),
  });
  const lock = await acquireDeployLock(directory);

  try {
    const identity = await coreState(fetcher, plan, await credentials());
    if (turso?.generation && identity.outletId !== turso.outletId) {
      throw new Error('ID outlet Core berbeda dari rencana --turso-generation.');
    }
    if (cafe?.backend) await smokeCafe(fetcher, cafe.backend, plan, identity.outletId, cafe);
    const { route, active: initialActive } = await cloud.preflight();
    const previous = initialActive?.bootstrap ? null : initialActive;
    if (options.rollback) {
      if (!identity.registered || !route || !previous) throw new Error(`Deploy ${profile.label} sebelumnya belum tercatat.`);
      const version = await cloud.previous(previous);
      return await rollbackLanding({ cloud, version, previous, fetcher, plan, outletId: identity.outletId, env: providerEnv, adminToken, wait });
    }
    let managedCafeDeployed = false;
    let tursoDatabaseId;
    if (managedCafe) {
      const active = Boolean(identity.registered || route || previous);
      if (turso?.generation && active) {
        // Upgrading the Cafe backend on the same generation database changes
        // managedCafe.release (it hashes the Cafe source commit), so a
        // release difference alone must not block the deploy. Stay fail
        // closed instead on every signal that the database would change:
        // the active landing must be a Workers backend, any Turso identity
        // recorded in its annotation must match this generation exactly
        // (legacy versions such as the live 7a7987ad deployment record none
        // and rely on the receipt check), and the Infisical receipt plus
        // credentials for this exact generation must already exist.
        // provisionTurso below re-verifies the receipt under its lease with
        // requireExisting, so this path can neither create a database on an
        // active service nor mint replacement credentials.
        const recordedDatabase = previous?.tursoDatabaseName ?? null;
        const recordedGeneration = previous?.tursoDatabaseGeneration ?? null;
        if (previous?.backendEntrypoint !== CAFE_WORKERS_ENTRYPOINT ||
            (recordedDatabase !== null && (!recordedDatabase.startsWith(profile.tursoPrefix) || recordedDatabase !== turso.name)) ||
            (recordedGeneration !== null && recordedGeneration !== turso.generation)) {
          throw new Error('--turso-generation tidak dapat mengganti database pada layanan atau Worker aktif.');
        }
        try {
          await verifyExistingTursoGeneration(turso, identity.outletId, providerEnv, { run: infisical });
        } catch (error) {
          throw new Error(
            `--turso-generation tidak dapat mengganti database pada layanan atau Worker aktif. ${error.message}`,
            { cause: error },
          );
        }
      }
      const receipt = managedCafe.workers ? cafeWorkerReceipt(accountId, managedCafe.release, env, profile.id) : null;
      const recordedVersion = await receipt?.read();
      if (requiredCafeVersion && recordedVersion !== requiredCafeVersion) throw new Error(unverifiedCafeWorker);
      const reuse = await cloud.cafeBackendExists(managedCafe, recordedVersion);
      if (requiredCafeVersion && !reuse) throw new Error(unverifiedCafeWorker);
      if (reuse) await cloud.assertCafeBackendPrivate(managedCafe);
      else if (receipt) {
        await cloud.assertCafeBackendRoutesClear(managedCafe);
        await receipt.prepare();
      }
      const { tursoDatabaseId: databaseId, ...database } = turso
        ? await provisionTurso(turso, plan, identity.outletId, providerEnv, {
          fetcher, run: infisical, requireExisting: Boolean(turso.generation && (active || reuse)),
        })
        : {};
      tursoDatabaseId = databaseId;
      const runtime = cafeRuntimeSettings(managedCafe, plan, identity.outletId, { ...providerEnv, ...database });
      if (!reuse) {
        if (receipt) {
          report(`Build dan deploy POS Cafe ke Cloudflare Workers ${profile.label}.`);
          const versionId = await publishCafeWorker(managedCafe, runtime, providerEnv, {
            async beforeUpload() {
              if (await cloud.cafeBackendExists(managedCafe, await receipt.read())) {
                throw new Error(unverifiedCafeWorker);
              }
              await cloud.assertCafeBackendRoutesClear(managedCafe);
            },
          });
          await receipt.record(versionId);
          await cloud.cafeBackendExists(managedCafe, versionId);
        } else {
          report(`Build dan deploy POS Cafe ke Cloudflare Containers ${profile.label}.`);
          await deployCafeContainer(managedCafe, runtime, providerEnv);
        }
        managedCafeDeployed = true;
        await cloud.assertCafeBackendPrivate(managedCafe);
      }
    }

    let version = previous;
    let releaseId;
    let routingAttempted = false;
    let identityWriteUncertain = false;
    try {
      if (previous?.digest !== build.digest || previous.configDigest !== (build.configDigest ?? null) ||
          previous.backendRelease !== (build.backendRelease ?? null) || previous.missingBackendRelease ||
          (cafe?.bindingEntrypoint && previous.backendEntrypoint !== cafe.bindingEntrypoint)) {
        report(`Unggah dan periksa versi Worker ${profile.label}.`);
        const prepared = await cloud.prepare(build, managedCafe?.worker, cafe?.bindingEntrypoint, initialActive);
        version = prepared.version;
        await cloud.verifyPreview(version, async (previewUrl) => {
          await smokeLanding(fetcher, previewUrl, projectId, build.digest, wait);
          if (managedCafe) await waitForCafeRelease(fetcher, previewUrl, plan, identity.outletId, cafe, wait);
          else if (cafe) await smokeCafe(fetcher, previewUrl, plan, identity.outletId, cafe);
        }, wait);
        if (prepared.active?.bootstrap) await cloud.assertLandingUnrouted();
        const active = await cloud.current();
        if (active?.deploymentId !== prepared.active?.deploymentId) throw new Error(`Deployment ${profile.label} berubah selama verifikasi. Ulangi setelah deploy lain selesai.`);
        releaseId = await cloud.release(version, wait);
      }

      if (!route) {
        report(`Pasang domain ${profile.label}.`);
        routingAttempted = true;
        await cloud.attach();
      }
      await smokeLanding(fetcher, origin, projectId, build.digest, wait);
      const backend = managedCafe
        ? await waitForCafeRelease(fetcher, origin, plan, identity.outletId, cafe, wait)
        : cafe && await smokeCafe(fetcher, origin, plan, identity.outletId, cafe);
      if (!releaseId) await cloud.disablePreview(undefined, wait);

      report('Daftarkan origin, outlet, layanan, dan callback di Core Identity.');
      let registered;
      const authorization = await credentials();
      identityWriteUncertain = true;
      try {
        registered = await coreState(fetcher, plan, authorization, { site, outletId: identity.outletId });
      } catch (error) {
        if (error.definitive) identityWriteUncertain = false;
        throw error;
      }

      const current = await coreState(fetcher, plan, await credentials());
      if (!current.registered) throw new Error('Core belum mengonfirmasi registrasi landing.');
      await smokeIdentity(fetcher, plan);
      if (cafe) await smokeStaff(fetcher, plan, registered.outletId, cafe.portal, await adminToken(), backend);
      const cafeBackend = managedCafe ? (managedCafeDeployed ? 'deployed' : 'reused') : 'connected';
      return {
        ...plan, ...backendReport, build: build.digest, versionId: version.id, serviceId: registered.serviceId,
        ...(tursoDatabaseId && { tursoDatabaseId }), ...(cafe && { cafeBackend }), verified: true,
      };
    } catch (error) {
      const cleanupFailed = [];
      let restored = false;
      if (!identityWriteUncertain && releaseId && previous) {
        try {
          restored = await restoreLanding({
            cloud, version: previous, releaseId, fetcher, plan, outletId: identity.outletId,
            env: providerEnv, adminToken, wait, route,
          });
        } catch (recoveryError) {
          cleanupFailed.push(recoveryError.message);
        }
      }
      const status = identityWriteUncertain
        ? ' Registrasi Identity mungkin sudah tersimpan. Jalankan ulang perintah yang sama untuk melanjutkan verifikasi.'
        : ' Jalankan ulang perintah yang sama untuk mencoba lagi.';
      const cleanup = cleanupFailed.length ? ` Periksa pemulihan di Cloudflare ${profile.label}. ${cleanupFailed.join(' ')}` : '';
      const recovery = restored ? ' Versi Worker sebelumnya dipulihkan.' : '';
      const routing = routingAttempted ? ' Cloudflare mungkin sudah menautkan domain. Rute dipertahankan agar deployment lain tetap aman.' : '';
      throw new Error(error.message + recovery + status + cleanup + routing, { cause: error });
    }
  } finally {
    await releaseDeployLock(lock);
  }
}

async function assertLandingReleaseBackend(cloud, version, plan, env) {
  if (version.missingBackendRelease) {
    throw new Error('Versi POS sebelumnya belum mencatat fingerprint konfigurasi atau rilis backend. Rollback dihentikan.');
  }
  // The Worker can have Cafe versions even when the current command uses --landing-only.
  if (!version.bindingDetails) {
    throw new Error('Cloudflare belum mengonfirmasi binding backend untuk rollback.');
  }
  if (!version.backendRelease) return;
  const release = version.backendRelease;
  const workers = version.backendEntrypoint === CAFE_WORKERS_ENTRYPOINT;
  const backend = { workers, release, worker: posWorkerName(release, plan.environment), owner: `Tampiloka POS ${plan.projectId} ${release}` };
  const receipt = workers ? cafeWorkerReceipt(env.CLOUDFLARE_ACCOUNT_ID, release, env, plan.environment) : null;
  if (!await cloud.cafeBackendExists(backend, await receipt?.read())) {
    throw new Error('Versi Worker POS untuk rollback belum aktif.');
  }
  await cloud.assertCafeBackendPrivate(backend);
}

function rollbackPortal(plan, version, env) {
  const profile = environmentProfile(plan.environment);
  const portalSetting = profile.portalOriginVar;
  return plan.serviceType === 'cafe' && version.configDigest && configuredOrigin(setting(env, portalSetting, profile.label), portalSetting);
}

async function smokeLandingRelease({ fetcher, plan, version, outletId, portal, adminToken, wait }) {
  await smokeLanding(fetcher, plan.origin, plan.projectId, version.digest, wait);
  if (!portal) return;
  const backend = await waitForCafeRelease(fetcher, plan.origin, plan, outletId, { release: version.backendRelease }, wait);
  if (backend.configDigest !== version.configDigest) {
    throw new Error('Fingerprint konfigurasi POS tidak cocok dengan versi rollback.');
  }
  await smokeStaff(fetcher, plan, outletId, portal, await adminToken(), backend);
}

async function restoreLanding({ cloud, version, releaseId, fetcher, plan, outletId, env, adminToken, wait, route }) {
  if (!releaseId) throw new Error('Cloudflare belum mengonfirmasi deployment yang gagal.');
  const active = await cloud.current();
  if (active?.deploymentId === version.deploymentId) return false;
  if (active?.deploymentId !== releaseId) throw new Error(`Deployment ${plan.environment || 'staging'} berubah sebelum pemulihan.`);
  let portal;
  try {
    portal = route && rollbackPortal(plan, version, env);
    await assertLandingReleaseBackend(cloud, version, plan, env);
    if ((await cloud.current())?.deploymentId !== releaseId) throw new Error(`Deployment ${plan.environment || 'staging'} berubah sebelum pemulihan.`);
  } catch (error) {
    throw new Error(`Versi ${version.id} belum dipulihkan. ${error.message}`, { cause: error });
  }
  await cloud.release(version, wait);
  if (route) {
    try {
      await smokeLandingRelease({ fetcher, plan, version, outletId, portal, adminToken, wait });
    } catch (error) {
      throw new Error(`Versi ${version.id} telah diaktifkan, tetapi verifikasi pemulihan gagal. ${error.message}`, { cause: error });
    }
  }
  return true;
}

async function rollbackLanding({ cloud, version, previous, fetcher, plan, outletId, env, adminToken, wait }) {
  if (plan.serviceType === 'cafe' && !version.configDigest) {
    throw new Error('Versi POS sebelumnya belum mencatat fingerprint konfigurasi atau rilis backend. Rollback dihentikan.');
  }
  const portal = rollbackPortal(plan, version, env);
  await assertLandingReleaseBackend(cloud, version, plan, env);
  const attempted = await cloud.current();
  if (attempted?.deploymentId !== previous.deploymentId) throw new Error(`Deployment ${plan.environment || 'staging'} berubah sebelum rollback.`);

  let releaseId;
  try {
    releaseId = await cloud.release(version, wait);
    await smokeLandingRelease({ fetcher, plan, version, outletId, portal, adminToken, wait });
    await smokeIdentity(fetcher, plan);
  } catch (error) {
    let restored;
    try {
      restored = await restoreLanding({
        cloud, version: previous, releaseId, fetcher, plan, outletId, env, adminToken, wait, route: true,
      });
    } catch (recoveryError) {
      throw new Error(error.message + ` Pemulihan otomatis gagal. Periksa deployment Cloudflare ${plan.environment || 'staging'}. ` + recoveryError.message,
        { cause: error });
    }
    const status = restored ? ' Rollback dibatalkan dan versi aktif dipulihkan.' : ' Rollback dibatalkan dan versi awal masih aktif.';
    throw new Error(error.message + status, { cause: error });
  }
  return { ...plan, build: version.digest, versionId: version.id, verified: true };
}
