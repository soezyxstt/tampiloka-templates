import { setTimeout as delay } from 'node:timers/promises';
import { COMPATIBILITY_DATE } from './config.mjs';
import { CAFE_WORKERS_ENTRYPOINT, cafeWorkerVersionId as versionId, unverifiedCafeWorker } from './cafe-worker-proof.mjs';

const api = 'https://api.cloudflare.com/client/v4';
const digest = /^[0-9a-f]{64}$/;
const notFound = Symbol('worker not found');

export async function request(fetcher, url, init, stage) {
  try {
    return await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch {
    throw new Error(`${stage} gagal terhubung atau melebihi waktu tunggu.`);
  }
}

export function cloudflare({ accountId, zoneId, token, worker, domain, projectId, fetcher }) {
  const account = `/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${worker}`;
  const owner = `Tampiloka landing ${projectId} ${domain}`;

  async function call(stage, path, { method = 'GET', json, form, optional = false, missing = null } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    if (json) headers['content-type'] = 'application/json';
    const response = await request(fetcher, api + path, {
      method, headers, body: form ?? (json && JSON.stringify(json)),
    }, stage);
    const payload = await response.json().catch(() => null);
    const code = payload?.errors?.[0]?.code;
    if (optional && code === 10007 && [400, 404].includes(response.status)) return missing;
    if (!response.ok || payload?.success !== true) {
      const suffix = Number.isInteger(code) ? `, kode ${code}` : '';
      throw new Error(`${stage} gagal (HTTP ${response.status}${suffix}).`);
    }
    return payload.result;
  }

  async function assertCafeBackendRoutesClear(cafe) {
    const stage = 'Periksa Workers Routes backend POS';
    // Public routes select the Worker, while only a service binding can select CafeBackend.
    // The independently verified default handler denies HTTP even on routes outside this zone.
    const routes = await call(stage, `/zones/${zoneId}/workers/routes`);
    if (!Array.isArray(routes) || routes.some((route) =>
      typeof route?.pattern !== 'string' || (route.script != null && typeof route.script !== 'string'))) {
      throw new Error(`${stage}: daftar route tidak valid.`);
    }
    if (routes.some(({ script }) => script === cafe.worker)) {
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
      throw new Error('Hostname digunakan atau konfigurasi rute Cloudflare berubah. Periksa domain staging.');
    }
    return existing[0] ?? null;
  }

  function ownedVersion(version) {
    const message = version?.annotations?.['workers/message'];
    const fingerprintPrefix = owner + ' config-sha256=';
    const fingerprint = message?.startsWith(fingerprintPrefix) &&
      /^([a-f0-9]{64})(?: backend-release=([a-f0-9]{64}))?$/.exec(message.slice(fingerprintPrefix.length));
    const configDigest = fingerprint?.[1] ?? null;
    const backendRelease = fingerprint?.[2] ?? null;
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
        (binding?.type !== 'service' || binding.service !== 'tl-pos-stg-' + backendRelease.slice(0, 32) ||
          (binding.environment != null && binding.environment !== 'production') ||
          (binding.entrypoint != null && binding.entrypoint !== CAFE_WORKERS_ENTRYPOINT)))) {
      throw new Error('Binding POS tidak cocok dengan metadata rilis Worker.');
    }
    return {
      id: version.id, digest: version.annotations['workers/tag'], configDigest, backendRelease,
      missingBackendRelease, bindingDetails, backendEntrypoint: binding?.entrypoint ?? null,
    };
  }

  async function readOwnedVersion(stage, id) {
    const version = ownedVersion(await call(stage, `${script}/versions/${id}`));
    if (version.id !== id) throw new Error('Cloudflare mengembalikan detail untuk versi Worker yang berbeda.');
    return version;
  }

  async function current() {
    const result = await call('Periksa deployment Cloudflare', `${script}/deployments`, { optional: true });
    if (!result) return null;
    if (!Array.isArray(result.deployments)) throw new Error('Daftar deployment Cloudflare tidak valid.');
    const active = result.deployments[0];
    if (!active) return null;
    if (!versionId.test(active.id) || active.versions?.length !== 1 || active.versions[0].percentage !== 100 ||
        !versionId.test(active.versions[0].version_id)) {
      throw new Error('Worker memakai pembagian trafik atau respons deployment yang tidak didukung.');
    }
    const version = await readOwnedVersion('Periksa versi aktif Cloudflare', active.versions[0].version_id);
    return { ...version, deploymentId: active.id };
  }

  async function findVersions() {
    const result = await call('Periksa versi Worker', `${script}/versions?per_page=50`, { optional: true });
    if (!result) return [];
    if (!Array.isArray(result.items) || !result.items.length) {
      throw new Error('Worker sudah ada tanpa riwayat versi yang dapat diperiksa.');
    }
    return result.items.map(ownedVersion);
  }

  return {
    current,
    assertCafeBackendRoutesClear,
    async preflight() {
      const zone = await call('Periksa zona Cloudflare', `/zones/${zoneId}`);
      if (zone?.id !== zoneId || zone.status !== 'active' || zone.account?.id !== accountId ||
          !domain.endsWith('.' + zone.name)) {
        throw new Error('Domain harus subdomain dari zona Cloudflare aktif milik akun staging.');
      }
      const route = await inspectDomain();
      const routes = await call('Periksa cakupan Worker', `${account}/domains?${new URLSearchParams({ service: worker })}`);
      if (!Array.isArray(routes) || routes.some((item) => item.hostname !== domain)) {
        throw new Error('Worker sudah tersambung ke hostname lain.');
      }
      if (!route) {
        const records = await call('Periksa DNS staging', `/zones/${zoneId}/dns_records?${new URLSearchParams({ 'name.exact': domain })}`);
        if (!Array.isArray(records) || records.length) throw new Error('Domain sudah memiliki record DNS.');
      }
      return { route, previous: await current() };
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
        throw new Error('Worker POS memiliki state di luar rilis staging ini.');
      }
      const version = await call('Periksa versi Worker POS', `${backend}/versions/${active[0].version_id}`);
      if (version?.annotations?.['workers/message'] !== cafe.owner || version.annotations?.['workers/tag'] !== cafe.release) {
        throw new Error('Worker POS memiliki versi di luar rilis staging ini.');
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
    async prepare(build, cafeBinding, cafeEntrypoint) {
      const existing = (await findVersions()).find((version) =>
        version.digest === build.digest && version.configDigest === (build.configDigest ?? null) &&
        version.backendRelease === (build.backendRelease ?? null) && !version.missingBackendRelease);
      if (existing) {
        if (!cafeEntrypoint) return existing;
        const details = await readOwnedVersion('Periksa binding versi POS', existing.id);
        if (details.backendEntrypoint === cafeEntrypoint) return details;
      }
      const body = new FormData();
      body.set('metadata', new Blob([JSON.stringify({
        main_module: 'worker.mjs',
        compatibility_date: COMPATIBILITY_DATE,
        compatibility_flags: ['fetch_redirect_error'],
        ...(cafeBinding && { bindings: [{
          name: 'CAFE_BACKEND', type: 'service', service: cafeBinding, environment: 'production',
          ...(cafeEntrypoint && { entrypoint: cafeEntrypoint }),
        }] }),
        annotations: {
          'workers/message': owner + (build.configDigest ? ' config-sha256=' + build.configDigest : '') +
            (build.backendRelease ? ' backend-release=' + build.backendRelease : ''),
          'workers/tag': build.digest,
        },
      })], { type: 'application/json' }));
      body.set('worker.mjs', new Blob([build.code], { type: 'application/javascript+module' }), 'worker.mjs');
      const version = await call('Unggah versi Worker', `${script}/versions`, { method: 'POST', form: body });
      if (!versionId.test(version?.id)) throw new Error('Cloudflare belum mengembalikan ID versi Worker. Ulangi deploy.');
      return {
        id: version.id, digest: build.digest, configDigest: build.configDigest ?? null,
        backendRelease: build.backendRelease ?? null, backendEntrypoint: cafeEntrypoint ?? null,
      };
    },
    async enablePreview(version) {
      await call('Aktifkan URL verifikasi versi', `${script}/subdomain`, {
        method: 'POST', json: { enabled: false, previews_enabled: true },
      });
      const settings = await call('Baca URL verifikasi versi', `${script}/subdomain`);
      const suffix = settings?.preview_url_suffix;
      if (!settings?.previews_enabled || typeof suffix !== 'string' ||
          !new RegExp(`^-${worker}\\.[a-z0-9-]+\\.workers\\.dev$`).test(suffix)) {
        throw new Error('URL verifikasi versi tidak tersedia. Periksa subdomain workers.dev akun staging.');
      }
      return `https://${version.id.slice(0, 8)}${suffix}`;
    },
    async disablePreview() {
      await call('Nonaktifkan URL verifikasi versi', `${script}/subdomain`, {
        method: 'POST', json: { enabled: false, previews_enabled: false },
      });
    },
    async release(version) {
      const result = await call('Terapkan versi Worker staging', `${script}/deployments`, {
        method: 'POST',
        json: { strategy: 'percentage', versions: [{ percentage: 100, version_id: version.id }] },
      });
      if (!versionId.test(result?.id) || result.versions?.[0]?.version_id !== version.id) {
        throw new Error('Cloudflare belum mengonfirmasi ID deployment staging.');
      }
      return result.id;
    },
    async attach() {
      if (await inspectDomain()) return;
      const records = await call('Periksa DNS sebelum memasang domain', `/zones/${zoneId}/dns_records?${new URLSearchParams({ 'name.exact': domain })}`);
      if (!Array.isArray(records) || records.length) throw new Error('Domain sudah memiliki record DNS.');
      const route = await call('Pasang domain Worker', `${account}/domains`, {
        method: 'PUT', json: { hostname: domain, service: worker, zone_id: zoneId, enabled: true, previews_enabled: false },
      });
      if (!route?.id || route.hostname !== domain || route.service !== worker || route.zone_id !== zoneId || !route.enabled) {
        throw new Error('Cloudflare belum mengonfirmasi domain staging yang tepat.');
      }
    },
    async previous(active) {
      const result = await call('Baca riwayat deployment Cloudflare', `${script}/deployments`);
      const previous = result?.deployments?.find((entry) =>
        entry.versions?.length === 1 && entry.versions[0].percentage === 100 &&
        entry.versions[0].version_id !== active.id);
      if (!versionId.test(previous?.versions[0].version_id)) throw new Error('Belum ada versi staging sebelumnya.');
      return await readOwnedVersion('Periksa versi sebelumnya', previous.versions[0].version_id);
    },
  };
}

export async function smokeLanding(fetcher, origin, projectId, expected, wait = delay) {
  for (const interval of [0, 1000, 2000, 4000, 8000, 16000]) {
    if (interval) await wait(interval);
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
    } catch {
      // New routes and certificates can take time to propagate.
    }
  }
  throw new Error(`Smoke landing gagal di ${origin}.`);
}
