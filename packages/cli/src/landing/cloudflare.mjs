import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { COMPATIBILITY_DATE } from './config.mjs';
import { landingWorkerId, landingWorkerProof, unverifiedLandingWorker } from './landing-worker-proof.mjs';
import { CAFE_WORKERS_ENTRYPOINT, cafeWorkerVersionId as versionId, unverifiedCafeWorker } from './cafe-worker-proof.mjs';
import { environmentProfile } from './environment.mjs';

const api = 'https://api.cloudflare.com/client/v4';
const digest = /^[0-9a-f]{64}$/;
const notFound = Symbol('worker not found');
const bootstrapCode = 'export default { fetch() { return new Response(null, { status: 404 }); } };';
const mainModule = 'worker.mjs';
const moduleType = 'application/javascript+module';
const bootstrapTag = createHash('sha256').update(bootstrapCode).digest('hex');

function uploadForm(code, annotations, bindings) {
  const body = new FormData();
  body.set('metadata', new Blob([JSON.stringify({
    main_module: mainModule,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: ['fetch_redirect_error'],
    ...(bindings && { bindings }),
    annotations,
  })], { type: 'application/json' }));
  body.set(mainModule, new Blob([code], { type: moduleType }), mainModule);
  return body;
}

const RETRYABLE_HTTP = new Set([429, 502, 503, 504]);
const GET_RETRY_DELAYS = [150, 350];

export async function request(fetcher, url, init, stage) {
  const timeout = AbortSignal.timeout(10000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetcher(url, { ...init, redirect: 'error', signal });
  } catch {
    throw new Error(`${stage} gagal terhubung atau melebihi waktu tunggu.`);
  }
}

export function cloudflare({ accountId, zoneId, token, worker, domain, projectId, fetcher, env = process.env, environment = 'staging' }) {
  const profile = environmentProfile(environment);
  const posPrefix = profile.posWorkerPrefix;
  const label = profile.label;
  const account = `/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${worker}`;
  const owner = `Tampiloka landing ${projectId} ${domain}`;
  const bootstrapMessage = owner + ' bootstrap';
  const workers = account + '/workers';
  const privateSubdomain = { enabled: false, previews_enabled: false };
  const proof = worker && landingWorkerProof(accountId, worker, owner, env);
  const ownedVersionCache = new Map();
  let cachedZone = null;

  async function call(stage, path, { method = 'GET', json, form, optional = false, missing = null, envelope = false } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    if (json) headers['content-type'] = 'application/json';
    const maxAttempts = method === 'GET' ? GET_RETRY_DELAYS.length + 1 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const base = GET_RETRY_DELAYS[attempt - 1];
        await delay(base + Math.floor(Math.random() * 50));
      }
      const response = await request(fetcher, api + path, {
        method, headers, body: form ?? (json && JSON.stringify(json)),
      }, stage);
      if (method === 'GET' && RETRYABLE_HTTP.has(response.status) && attempt + 1 < maxAttempts) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const payload = await response.json().catch(() => null);
      const code = payload?.errors?.[0]?.code;
      if (optional && code === 10007 && [400, 404].includes(response.status)) return missing;
      if (!response.ok || payload?.success !== true) {
        const suffix = Number.isInteger(code) ? `, kode ${code}` : '';
        throw new Error(`${stage} gagal (HTTP ${response.status}${suffix}).`);
      }
      return envelope ? payload : payload.result;
    }
  }

  async function workerRoutes(stage) {
    const routes = await call(stage, `/zones/${zoneId}/workers/routes`);
    if (!Array.isArray(routes) || routes.some((route) =>
      typeof route?.pattern !== 'string' || (route.script != null && typeof route.script !== 'string'))) {
      throw new Error(`${stage}: daftar route tidak valid.`);
    }
    return routes;
  }

  async function assertCafeBackendRoutesClear(cafe) {
    // Public routes select the Worker, while only a service binding can select CafeBackend.
    // The independently verified default handler denies HTTP even on routes outside this zone.
    if ((await workerRoutes('Periksa Workers Routes backend POS')).some(({ script }) => script === cafe.worker)) {
      throw new Error('Worker POS terpasang pada Workers Routes dan harus dilepas sebelum deploy.');
    }
  }

  async function hasVerifiedCafeWorker(cafe, expectedVersion) {
    const backend = `${account}/scripts/${cafe.worker}`;
    const missing = { optional: true, missing: notFound };
    const state = await call('Periksa Worker POS', `${backend}/deployments`, missing);
    const deployments = state?.deployments;
    if (!expectedVersion && (state === notFound || (Array.isArray(deployments) && deployments.length === 0))) {
      const versions = await call('Periksa riwayat Worker POS', `${backend}/versions`, missing);
      if (versions === notFound) return false;
    }
    const active = Array.isArray(deployments) && deployments[0]?.versions;
    if (!versionId.test(expectedVersion) || !Array.isArray(active) || active.length !== 1 ||
        active[0]?.version_id !== expectedVersion || active[0].percentage !== 100) {
      throw new Error(unverifiedCafeWorker);
    }
    const version = await call('Periksa versi Worker POS', `${backend}/versions/${expectedVersion}`);
    const script = version?.resources?.script;
    const named = script?.named_handlers;
    if (version?.id !== expectedVersion || version.annotations?.['workers/message'] !== cafe.owner ||
        version.annotations?.['workers/tag'] !== cafe.release ||
        !Array.isArray(script?.handlers) || script.handlers.length !== 1 || script.handlers[0] !== 'fetch' ||
        !Array.isArray(named) || named.length !== 1 || named[0]?.name !== CAFE_WORKERS_ENTRYPOINT ||
        !Array.isArray(named[0].handlers) || named[0].handlers.length !== 1 || named[0].handlers[0] !== 'fetch') {
      throw new Error(unverifiedCafeWorker);
    }
    return true;
  }

  async function inspectDomain() {
    const filter = new URLSearchParams({ hostname: domain });
    const existing = await call('Periksa hostname Cloudflare', `${account}/domains?${filter}`);
    if (!Array.isArray(existing)) throw new Error('Daftar domain Cloudflare tidak valid.');
    if (existing.length > 1 || existing.some((route) =>
      route.hostname !== domain || route.service !== worker || route.zone_id !== zoneId || !route.enabled)) {
      throw new Error(`Hostname digunakan atau konfigurasi rute Cloudflare berubah. Periksa domain ${label}.`);
    }
    return existing[0] ?? null;
  }

  async function inspectWorkerDomains() {
    const [route, routes] = await Promise.all([
      inspectDomain(),
      call('Periksa cakupan Worker', `${account}/domains?${new URLSearchParams({ service: worker })}`),
    ]);
    if (!Array.isArray(routes) || routes.some((item) => !route || item?.id !== route.id || item?.hostname !== domain)) {
      throw new Error('Worker sudah tersambung ke hostname lain atau konfigurasi rute Cloudflare berubah.');
    }
    return route;
  }

  async function assertDnsClear() {
    const records = await call(`Periksa DNS ${label}`, `/zones/${zoneId}/dns_records?${new URLSearchParams({ 'name.exact': domain })}`);
    if (!Array.isArray(records) || records.length) throw new Error('Domain sudah memiliki record DNS.');
  }

  async function assertLandingUnrouted() {
    const [route, , routes] = await Promise.all([
      inspectWorkerDomains(),
      assertDnsClear(),
      workerRoutes('Periksa Workers Routes landing'),
    ]);
    if (route) throw new Error('Worker landing awal sudah memiliki domain kustom.');
    if (routes.some(({ script }) => script === worker)) {
      throw new Error('Worker landing awal sudah terpasang pada Workers Routes.');
    }
  }

  function ownedVersion(version) {
    const message = version?.annotations?.['workers/message'];
    if (message === bootstrapMessage && versionId.test(version?.id) && version.annotations['workers/tag'] === bootstrapTag) {
      return { id: version.id, bootstrap: true };
    }
    const fingerprintPrefix = owner + ' config-sha256=';
    // The turso-database/turso-generation suffix is optional and nested under
    // backend-release: versions deployed before generation recording (and the
    // test/legacy fixtures) have no suffix and parse with null Turso fields.
    const fingerprint = message?.startsWith(fingerprintPrefix) &&
      /^([a-f0-9]{64})(?: backend-release=([a-f0-9]{64})(?: turso-database=([a-z0-9][a-z0-9-]{0,62}) turso-generation=([a-z0-9][a-z0-9-]{0,31}))?)?$/.exec(message.slice(fingerprintPrefix.length));
    const configDigest = fingerprint?.[1] ?? null;
    const backendRelease = fingerprint?.[2] ?? null;
    const tursoDatabaseName = fingerprint?.[3] ?? null;
    const tursoDatabaseGeneration = fingerprint?.[4] ?? null;
    if (!versionId.test(version?.id) || (message !== owner && !digest.test(configDigest)) ||
        !digest.test(version.annotations?.['workers/tag'])) {
      throw new Error('Cloudflare berisi versi Worker di luar proyek CLI ini.');
    }
    const bindings = version.resources?.bindings;
    const hasBindingArray = Array.isArray(bindings);
    const bindingDetails = hasBindingArray && bindings.every((binding) =>
      typeof binding?.name === 'string' && binding.name.trim() !== '' &&
      typeof binding.type === 'string' && binding.type.trim() !== '');
    const cafeBindings = hasBindingArray ? bindings.filter((binding) => binding?.name === 'CAFE_BACKEND') : [];
    const [binding] = cafeBindings;
    const missingBackendRelease = Boolean(binding && !backendRelease);
    if (binding?.entrypoint === CAFE_WORKERS_ENTRYPOINT && missingBackendRelease) {
      throw new Error('Binding Workers POS belum mencatat rilis backend.');
    }
    if (cafeBindings.length > 1 || (backendRelease && hasBindingArray &&
        (binding?.type !== 'service' || binding.service !== posPrefix + backendRelease.slice(0, 32) ||
          (binding.environment != null && binding.environment !== 'production') ||
          (binding.entrypoint != null && binding.entrypoint !== CAFE_WORKERS_ENTRYPOINT)))) {
      throw new Error('Binding POS tidak cocok dengan metadata rilis Worker.');
    }
    return {
      id: version.id, digest: version.annotations['workers/tag'], configDigest, backendRelease,
      tursoDatabaseName, tursoDatabaseGeneration,
      missingBackendRelease, bindingDetails, backendEntrypoint: binding?.entrypoint ?? null,
    };
  }

  async function readOwnedVersion(stage, id) {
    if (ownedVersionCache.has(id)) return ownedVersionCache.get(id);
    const details = await call(stage, `${script}/versions/${id}`);
    const version = ownedVersion(details);
    if (version.id !== id) throw new Error('Cloudflare mengembalikan detail untuk versi Worker yang berbeda.');
    if (version.bootstrap) {
      const resource = await readReservedWorker();
      await verifyBootstrap(resource.id, id, details);
    }
    ownedVersionCache.set(id, version);
    return version;
  }

  async function current() {
    const result = await call('Periksa deployment Cloudflare', `${script}/deployments`);
    if (!Array.isArray(result?.deployments)) throw new Error('Daftar deployment Cloudflare tidak valid.');
    const active = result.deployments[0];
    if (!active) return null;
    if (!versionId.test(active.id) || active.versions?.length !== 1 || active.versions[0].percentage !== 100 ||
        !versionId.test(active.versions[0].version_id)) {
      throw new Error('Worker memakai pembagian trafik atau respons deployment yang tidak didukung.');
    }
    const version = await readOwnedVersion('Periksa versi aktif Cloudflare', active.versions[0].version_id);
    return { ...version, deploymentId: active.id };
  }

  async function findVersions(matcher) {
    const pageSize = 50;
    const versions = [];
    for (let page = 1; ; page++) {
      const { result, result_info: info } = await call('Periksa versi Worker',
        `${script}/versions?page=${page}&per_page=${pageSize}`, { envelope: true });
      const items = result?.items;
      if (!Array.isArray(items) || (page === 1 && !items.length)) {
        throw new Error('Worker sudah ada tanpa riwayat versi yang dapat diperiksa.');
      }
      for (const item of items) {
        const owned = ownedVersion(item);
        if (matcher?.(owned)) return [owned];
        versions.push(owned);
      }
      const totalPages = info?.total_pages ?? result?.result_info?.total_pages;
      if (totalPages === undefined ? items.length < pageSize : page >= totalPages) break;
      if (!items.length) break;
    }
    return versions;
  }

  async function findWorker() {
    const pageSize = 100;
    for (let page = 1; ; page++) {
      const { result, result_info: info } = await call('Periksa inventaris Worker',
        `${workers}?page=${page}&per_page=${pageSize}&order_by=name&order=asc`, { envelope: true });
      if (!Array.isArray(result) || result.length > pageSize || result.some((entry) =>
        typeof entry?.name !== 'string' || !entry.name || !landingWorkerId.test(entry.id)) ||
        (info?.page !== undefined && info.page !== page) ||
        (info?.total_pages !== undefined && (!Number.isSafeInteger(info.total_pages) || info.total_pages < 0))) {
        throw new Error('Inventaris Worker Cloudflare tidak valid.');
      }
      const matches = result.filter((entry) => entry.name === worker);
      if (matches.length > 1) throw new Error('Inventaris Worker Cloudflare tidak valid.');
      if (matches.length === 1) return matches[0];
      if (info?.total_pages === undefined ? result.length < pageSize : page >= info.total_pages) return null;
      if (!result.length) throw new Error('Inventaris Worker Cloudflare tidak valid.');
    }
  }

  async function readReservedWorker() {
    const tag = await proof.tag();
    if (!tag) throw new Error(unverifiedLandingWorker);
    const resource = await call('Periksa reservasi Worker landing', `${workers}/${worker}`);
    if (resource?.name !== worker || !landingWorkerId.test(resource.id) ||
        !Array.isArray(resource.tags) || !resource.tags.includes(tag)) {
      throw new Error(unverifiedLandingWorker);
    }
    const pinned = await proof.workerId();
    if (pinned && pinned !== resource.id) throw new Error(unverifiedLandingWorker);
    return resource;
  }

  async function verifyBootstrap(workerId, id, scriptVersion) {
    const details = await call('Baca modul bootstrap Worker landing', `${workers}/${workerId}/versions/${id}?include=modules`);
    // The beta module read can omit bindings. Require explicit proof from the same script version.
    const legacy = scriptVersion ?? await call('Baca binding bootstrap Worker landing', `${script}/versions/${id}`);
    const emptyBindings = (bindings) => Array.isArray(bindings) && bindings.length === 0;
    const otherBindings = [details?.bindings, details?.resources?.bindings, legacy?.bindings];
    const [module] = Array.isArray(details?.modules) ? details.modules : [];
    if (details?.id !== id || details.annotations?.['workers/message'] !== bootstrapMessage ||
        details.annotations?.['workers/tag'] !== bootstrapTag ||
        legacy?.id !== id || !emptyBindings(legacy.resources?.bindings) ||
        otherBindings.some((bindings) => bindings !== undefined && !emptyBindings(bindings)) ||
        details.main_module !== mainModule || details.modules?.length !== 1 ||
        module?.name !== mainModule || module.content_type !== moduleType ||
        module.content_base64 !== Buffer.from(bootstrapCode).toString('base64')) {
      throw new Error('Modul, anotasi, atau binding bootstrap Worker landing tidak cocok.');
    }
  }

  function assertPrivateSubdomain(settings) {
    if (settings?.enabled !== false || settings.previews_enabled !== false) {
      throw new Error('Worker landing awal masih memiliki workers.dev atau URL preview aktif.');
    }
  }

  async function bootstrapLanding() {
    await assertLandingUnrouted();
    const existing = await findWorker();
    let expectedId = existing?.id;
    if (!existing) {
      if (await proof.workerId()) throw new Error(unverifiedLandingWorker);
      const tag = await proof.tag({ reserve: true });
      // Cloudflare's create-only POST rejects a duplicate name. Never fall back to script PUT.
      const created = await call('Buat Worker landing awal', workers, {
        method: 'POST', json: { name: worker, tags: [tag], subdomain: privateSubdomain },
      });
      if (created?.name !== worker || !landingWorkerId.test(created.id)) throw new Error(unverifiedLandingWorker);
      expectedId = created.id;
    }
    const resource = await readReservedWorker();
    if (resource.id !== expectedId || resource.deployed_on !== null) {
      throw new Error('Deployment Worker landing berubah sebelum bootstrap.');
    }
    assertPrivateSubdomain(resource.subdomain);
    await proof.pin(resource.id);

    const path = `${workers}/${resource.id}/versions`;
    const { result: versions, result_info: info } = await call('Periksa riwayat bootstrap Worker landing',
      path + '?per_page=2', { envelope: true });
    if (!Array.isArray(versions) || versions.length > 1 || info?.total_pages > 1) {
      throw new Error('Worker landing belum aktif memiliki riwayat versi yang tidak didukung.');
    }
    const version = versions[0] ?? await call('Unggah modul bootstrap Worker landing', path, {
      method: 'POST', json: {
        main_module: mainModule, compatibility_date: COMPATIBILITY_DATE, compatibility_flags: ['fetch_redirect_error'],
        bindings: [], annotations: { 'workers/message': bootstrapMessage, 'workers/tag': bootstrapTag },
        modules: [{ name: mainModule, content_type: moduleType, content_base64: Buffer.from(bootstrapCode).toString('base64') }],
      },
    });
    if (!versionId.test(version?.id)) throw new Error('ID versi bootstrap Worker landing tidak valid.');
    await verifyBootstrap(resource.id, version.id);
    await assertLandingUnrouted();
    const beforeRelease = await readReservedWorker();
    if (beforeRelease.id !== resource.id || beforeRelease.deployed_on !== null) {
      throw new Error('Deployment Worker landing berubah sebelum bootstrap.');
    }
    assertPrivateSubdomain(beforeRelease.subdomain);
    const deploymentId = await release(version);
    const active = await current();
    if (!active?.bootstrap || active.id !== version.id || active.deploymentId !== deploymentId) {
      throw new Error('Cloudflare belum mengonfirmasi deployment bootstrap Worker landing.');
    }
    return active;
  }

  async function disablePreview(origin, wait = delay) {
    const stage = 'Nonaktifkan URL verifikasi versi';
    let disabled = false;
    for (const interval of [0, 1000, 2000, 4000, 8000]) {
      if (interval) await wait(interval);
      if (!disabled) {
        // Read back even if the write response was lost.
        await call(stage, `${script}/subdomain`, { method: 'POST', json: privateSubdomain }).catch(() => {});
      }
      const settings = await call(stage, `${script}/subdomain`).catch(() => null);
      disabled = settings?.enabled === false && settings.previews_enabled === false;
      if (!disabled) continue;
      if (!origin) return;
      const response = await request(fetcher, origin + '/health', { cache: 'no-store' }, stage).catch(() => null);
      if (response?.status === 404) return;
    }
    throw new Error(`${stage}: privasi Worker belum terverifikasi. Periksa Cloudflare ${label}.`);
  }

  async function readPreviewWorker(expectedId) {
    const resource = await call('Baca metadata URL verifikasi versi', `${workers}/${worker}`);
    const settings = resource?.subdomain;
    const suffix = settings?.preview_url_suffix;
    const host = typeof suffix === 'string' && /^-([a-z0-9-]+)\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.exec(suffix);
    if (resource?.name !== worker || typeof resource.id !== 'string' || !landingWorkerId.test(resource.id) ||
        (expectedId && resource.id !== expectedId) || !host || host[0] !== suffix || host[1] !== worker ||
        (settings.url !== undefined && settings.url !== `https://${suffix.slice(1)}`)) {
      throw new Error(`URL verifikasi versi tidak tersedia atau metadata Worker tidak cocok. Periksa subdomain workers.dev akun ${label}.`);
    }
    return { id: resource.id, suffix };
  }

  async function release(version, wait = delay) {
    const result = await call(`Terapkan versi Worker ${label}`, `${script}/deployments`, {
      method: 'POST',
      json: { strategy: 'percentage', versions: [{ percentage: 100, version_id: version.id }] },
    });
    if (!versionId.test(result?.id)) {
      throw new Error(`Cloudflare belum mengonfirmasi ID deployment ${label}.`);
    }
    if (result.versions !== undefined) {
      // Responses that echo the created deployment must confirm exactly the
      // single version at 100% that was requested. Never trust a partial or
      // mismatched echo.
      if (!Array.isArray(result.versions) || result.versions.length !== 1 ||
          result.versions[0]?.version_id !== version.id || result.versions[0]?.percentage !== 100) {
        throw new Error(`Cloudflare belum mengonfirmasi ID deployment ${label}.`);
      }
      return result.id;
    }
    // The real Cloudflare API answers POST /deployments with only
    // `{ id }` and no `versions` array. Confirm that deployment by reading
    // back the live state: current() already fail-closed verifies a single
    // active version at 100% owned by this project, so additionally require
    // the deployment and version IDs to be exactly the ones just created.
    // A brief bounded retry absorbs eventual-consistency delay before the
    // new deployment becomes the active one.
    let lastError;
    for (const interval of [0, 1000, 2000]) {
      if (interval) await wait(interval);
      try {
        const active = await current();
        if (active?.deploymentId === result.id && active.id === version.id) return result.id;
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`Cloudflare belum mengonfirmasi ID deployment ${label}.`,
      lastError ? { cause: lastError } : undefined);
  }

  return {
    current,
    assertCafeBackendRoutesClear,
    assertLandingUnrouted,
    async preflight() {
      const [zone, route] = await Promise.all([
        cachedZone ? Promise.resolve(cachedZone) : call('Periksa zona Cloudflare', `/zones/${zoneId}`),
        inspectWorkerDomains(),
      ]);
      if (zone?.id !== zoneId || zone.status !== 'active' || zone.account?.id !== accountId ||
          !domain.endsWith('.' + zone.name)) {
        throw new Error(`Domain harus subdomain dari zona Cloudflare aktif milik akun ${label}.`);
      }
      cachedZone = zone;
      let listed = null;
      if (!route) {
        [, listed] = await Promise.all([assertDnsClear(), findWorker()]);
      }
      const deployed = listed && listed.deployed_on !== null;
      if (listed && !deployed) {
        const reservation = await readReservedWorker();
        if (reservation.id !== listed.id || reservation.deployed_on !== null) throw new Error(unverifiedLandingWorker);
        assertPrivateSubdomain(reservation.subdomain);
      }
      const active = route || deployed ? await current() : null;
      if (deployed && !active) {
        throw new Error('Cloudflare belum mengonfirmasi deployment Worker landing.');
      }
      if (route && !active?.digest) throw new Error(`Domain ${label} sudah terpasang tanpa versi landing aktif.`);
      return { route, active };
    },
    async cafeBackendExists(cafe, expectedVersion) {
      if (cafe.workers) return await hasVerifiedCafeWorker(cafe, expectedVersion);
      const backend = `${account}/scripts/${cafe.worker}`;
      const state = await call('Periksa Worker POS', `${backend}/deployments`, { optional: true });
      if (!state) return false;
      const active = state?.deployments?.[0]?.versions;
      if (Array.isArray(state.deployments) && state.deployments.length === 0) {
        // The provider can return an empty history after an initial upload but before activation.
        const versions = await call('Periksa kepemilikan Worker POS', `${backend}/versions`, { optional: true });
        if (!versions) return false;
        if (versions.items?.length && versions.items.every((version) =>
          version.annotations?.['workers/message'] === cafe.owner && version.annotations?.['workers/tag'] === cafe.release)) {
          return false;
        }
      }
      if (active?.length !== 1 || active[0].percentage !== 100 || !versionId.test(active[0].version_id)) {
        throw new Error(`Worker POS memiliki state di luar rilis ${label} ini.`);
      }
      const version = await call('Periksa versi Worker POS', `${backend}/versions/${active[0].version_id}`);
      if (version?.annotations?.['workers/message'] !== cafe.owner || version.annotations?.['workers/tag'] !== cafe.release) {
        throw new Error(`Worker POS memiliki versi di luar rilis ${label} ini.`);
      }
      return true;
    },
    async assertCafeBackendPrivate(cafe) {
      const backend = `${account}/scripts/${cafe.worker}`;
      const subdomain = await call('Periksa akses publik Worker POS', `${backend}/subdomain`);
      const domainFilter = new URLSearchParams({ service: cafe.worker });
      const routes = await call('Periksa domain Worker POS', `${account}/domains?${domainFilter}`);
      if (subdomain?.enabled !== false || subdomain.previews_enabled !== false ||
          !Array.isArray(routes) || routes.length !== 0) {
        throw new Error('Worker POS harus privat dan diakses hanya melalui service binding.');
      }
      if (cafe.workers) await assertCafeBackendRoutesClear(cafe);
    },
    async prepare(build, cafeBinding, cafeEntrypoint, active) {
      const bootstrappedNow = !active;
      if (!active) active = await bootstrapLanding();
      if (active.bootstrap) {
        if (!bootstrappedNow) {
          await assertLandingUnrouted();
          if ((await current())?.deploymentId !== active.deploymentId) {
            throw new Error('Deployment bootstrap Worker landing berubah sebelum unggah versi.');
          }
        }
        const settings = await call('Periksa akses publik Worker landing', `${script}/subdomain`);
        if (settings?.enabled === false && settings.previews_enabled === true) {
          await disablePreview();
        } else {
          assertPrivateSubdomain(settings);
        }
      }
      const matchesBuild = (version) =>
        !version.bootstrap && version.digest === build.digest && version.configDigest === (build.configDigest ?? null) &&
        version.backendRelease === (build.backendRelease ?? null) &&
        version.tursoDatabaseName === (build.tursoDatabaseName ?? null) &&
        version.tursoDatabaseGeneration === (build.tursoDatabaseGeneration ?? null) &&
        !version.missingBackendRelease;
      const versions = await findVersions(matchesBuild);
      const existing = versions.find(matchesBuild);
      if (existing) {
        if (!cafeEntrypoint) return { version: existing, active };
        const details = await readOwnedVersion('Periksa binding versi POS', existing.id);
        if (details.backendEntrypoint === cafeEntrypoint) return { version: details, active };
      }
      const form = uploadForm(build.code, {
        'workers/message': owner + (build.configDigest ? ' config-sha256=' + build.configDigest : '') +
          (build.backendRelease ? ' backend-release=' + build.backendRelease : '') +
          (build.tursoDatabaseName && build.tursoDatabaseGeneration ?
            ` turso-database=${build.tursoDatabaseName} turso-generation=${build.tursoDatabaseGeneration}` : ''),
        'workers/tag': build.digest,
      }, cafeBinding ? [{
        // Cloudflare service-binding target environment (always the prod
        // Worker deployment), unrelated to the CLI --env selection.
        name: 'CAFE_BACKEND', type: 'service', service: cafeBinding, environment: 'production',
        ...(cafeEntrypoint && { entrypoint: cafeEntrypoint }),
      }] : undefined);
      const version = await call('Unggah versi Worker', `${script}/versions`, { method: 'POST', form });
      if (!versionId.test(version?.id)) throw new Error('Cloudflare belum mengembalikan ID versi Worker. Ulangi deploy.');
      return {
        version: {
          id: version.id, digest: build.digest, configDigest: build.configDigest ?? null,
          backendRelease: build.backendRelease ?? null,
          tursoDatabaseName: build.tursoDatabaseName ?? null,
          tursoDatabaseGeneration: build.tursoDatabaseGeneration ?? null,
          backendEntrypoint: cafeEntrypoint ?? null,
        },
        active,
      };
    },
    async verifyPreview(version, verify, wait) {
      if (typeof version?.id !== 'string' || version.id.length !== 36 || !versionId.test(version.id) || worker.length > 54) {
        throw new Error('ID atau hostname versi verifikasi Worker tidak valid.');
      }
      const { id, suffix } = await readPreviewWorker(await proof.workerId());
      const origin = `https://${version.id.slice(0, 8)}${suffix}`;
      let failure;
      try {
        await call('Aktifkan URL verifikasi versi', `${script}/subdomain`, {
          method: 'POST', json: { enabled: false, previews_enabled: true },
        });
        const settings = await call('Baca status URL verifikasi versi', `${script}/subdomain`);
        const enabled = await readPreviewWorker(id);
        if (settings?.enabled !== false || settings.previews_enabled !== true || enabled.suffix !== suffix ||
            (settings.preview_url_suffix !== undefined && settings.preview_url_suffix !== suffix)) {
          throw new Error('Status atau suffix URL verifikasi versi tidak cocok.');
        }
        await verify(origin);
      } catch (error) {
        failure = error;
      }
      try {
        await disablePreview(origin, wait);
      } catch (error) {
        if (failure) throw new Error(`${failure.message} ${error.message}`, { cause: failure });
        throw error;
      }
      if (failure) throw failure;
    },
    disablePreview,
    release,
    async attach() {
      if (await inspectDomain()) return;
      const records = await call('Periksa DNS sebelum memasang domain', `/zones/${zoneId}/dns_records?${new URLSearchParams({ 'name.exact': domain })}`);
      if (!Array.isArray(records) || records.length) throw new Error('Domain sudah memiliki record DNS.');
      const route = await call('Pasang domain Worker', `${account}/domains`, {
        method: 'PUT', json: { hostname: domain, service: worker, zone_id: zoneId, enabled: true, previews_enabled: false },
      });
      if (!route?.id || route.hostname !== domain || route.service !== worker || route.zone_id !== zoneId || !route.enabled) {
        throw new Error(`Cloudflare belum mengonfirmasi domain ${label} yang tepat.`);
      }
    },
    async previous(active) {
      const result = await call('Baca riwayat deployment Cloudflare', `${script}/deployments`);
      const previous = result?.deployments?.find((entry) =>
        entry.versions?.length === 1 && entry.versions[0].percentage === 100 &&
        entry.versions[0].version_id !== active.id);
      const id = previous?.versions[0].version_id;
      const version = versionId.test(id) && await readOwnedVersion('Periksa versi sebelumnya', id);
      if (!version || version.bootstrap) throw new Error(`Belum ada versi ${label} sebelumnya.`);
      return version;
    },
  };
}

export async function smokeLanding(fetcher, origin, projectId, expected, wait = delay) {
  for (const interval of [0, 1000, 2000, 4000, 8000, 16000]) {
    if (interval) await wait(interval);
    let definitiveError = null;
    try {
      const [health, home, style] = await Promise.all([
        request(fetcher, origin + '/health', {}, 'Health landing'),
        request(fetcher, origin + '/', {}, 'Beranda landing'),
        request(fetcher, origin + '/style.css', {}, 'CSS landing'),
      ]);
      const payload = await health.json();
      if (health.ok && payload?.ok === true && payload.projectId === projectId && payload.build === expected &&
          home.ok && home.headers.get('x-tampiloka-build') === expected &&
          home.headers.get('content-type')?.startsWith('text/html') &&
          style.ok && style.headers.get('content-type')?.startsWith('text/css')) return;
      if (health.ok && payload?.ok === true && payload.build === expected && payload.projectId !== projectId) {
        definitiveError = new Error(`Smoke landing gagal di ${origin}: projectId tidak cocok.`);
      }
    } catch {
      // New routes and certificates can take time to propagate.
    }
    if (definitiveError) throw definitiveError;
  }
  throw new Error(`Smoke landing gagal di ${origin}.`);
}
