import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const LANDING_CONFIG = 'landing/site.json';
export const LANDING_SCOPES = 'openid profile';
// Mirrors Identity's NATIVE_WEBVIEW_ORIGINS. These origins are shared by the
// bundled apps, so neither an origin nor a preflight grants staff access.
export const NATIVE_WEBVIEW_ORIGINS = Object.freeze([
  'https://localhost', 'capacitor://localhost', 'http://tauri.localhost', 'tauri://localhost',
]);
export const COMPATIBILITY_DATE = '2026-12-01';
const layouts = ['warm', 'minimal', 'editorial'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const hexColor = /^#[0-9a-f]{6}$/i;

function text(value, path, max, min = 0) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Periksa nilai ${path} (panjang ${min}–${max} karakter).`);
  }
  return value.trim();
}

function object(value, path, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error(`Struktur ${path} tidak valid. Gunakan: ${keys.join(', ')}.`);
  }
  return value;
}

export function hostname(value) {
  if (typeof value !== 'string') throw new Error('Hostname belum diatur.');
  const labels = value.toLowerCase().split('.');
  if (value.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)) ||
      labels.some((label) => !slug.test(label) || label.length > 63)) {
    throw new Error('Gunakan hostname DNS tanpa protokol, port, atau path.');
  }
  return labels.join('.');
}

function httpsUrl(value, path, { originOnly = false } = {}) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        !url.hash && !url.port && (!originOnly || url.href === `${url.origin}/`)) {
      hostname(url.hostname);
      return originOnly ? url.origin : url.href;
    }
  } catch {
    // The input can contain sensitive text; report only the field name.
  }
  throw new Error(`${path} harus berisi URL HTTPS yang valid.`);
}

export const configuredOrigin = (value, name) => httpsUrl(value, name, { originOnly: true });

function normalizeLinks(links) {
  if (!Array.isArray(links) || links.length > 4) throw new Error('links harus berupa daftar berisi maksimal empat tautan.');
  return links.map((link, index) => {
    const path = `links[${index}]`;
    object(link, path, ['label', 'url']);
    return {
      label: text(link.label, `${path}.label`, 55, 1),
      url: httpsUrl(text(link.url, `${path}.url`, 2048, 1), `${path}.url`),
    };
  });
}

function normalizeOutlets(outlets) {
  if (!Array.isArray(outlets) || outlets.length > 50) throw new Error('outlets harus berupa daftar berisi maksimal 50 outlet.');
  const slugs = new Set();
  return outlets.map((outlet, index) => {
    const path = `outlets[${index}]`;
    object(outlet, path, ['slug', 'name', 'timezone', 'address']);
    const id = text(outlet.slug, `${path}.slug`, 63, 2);
    if (!slug.test(id) || slugs.has(id)) throw new Error(`${path}.slug harus unik dan memakai huruf kecil, angka, atau tanda hubung.`);
    slugs.add(id);
    const timezone = text(outlet.timezone ?? 'Asia/Jakarta', `${path}.timezone`, 100, 2);
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      throw new Error(`${path}.timezone harus memakai zona waktu IANA.`);
    }
    return {
      slug: id,
      name: text(outlet.name, `${path}.name`, 100, 2),
      timezone,
      address: text(outlet.address ?? '', `${path}.address`, 250),
    };
  });
}

export function normalizeSite(value) {
  object(value, 'landing/site.json', ['name', 'logo', 'email', 'whatsapp', 'address', 'theme', 'accent', 'headline', 'description', 'outlets', 'links']);
  const email = text(value.email ?? '', 'email', 254);
  if (email && !/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(email)) {
    throw new Error('Gunakan alamat email kontak yang valid.');
  }
  const whatsapp = text(value.whatsapp ?? '', 'whatsapp', 16);
  if (whatsapp && !/^62\d{8,13}$/.test(whatsapp)) throw new Error('WhatsApp gunakan format 628..., tanpa spasi atau tanda +.');
  const theme = value.theme ?? 'warm';
  if (!layouts.includes(theme)) throw new Error(`Tema landing harus ${layouts.join(', ')}.`);
  const accent = value.accent ?? '#9E3E1A';
  if (typeof accent !== 'string' || !hexColor.test(accent)) throw new Error('Warna landing harus #RRGGBB.');
  const name = text(value.name, 'name', 100, 1);

  return {
    name,
    logo: value.logo ? httpsUrl(text(value.logo, 'logo', 2048, 1), 'logo') : '',
    email,
    whatsapp,
    address: text(value.address ?? '', 'address', 250),
    theme,
    accent: accent.toUpperCase(),
    headline: text(value.headline ?? name, 'headline', 120, 1),
    description: text(value.description ?? '', 'description', 500),
    outlets: normalizeOutlets(value.outlets ?? []),
    links: normalizeLinks(value.links ?? []),
  };
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`Gagal membaca JSON ${label}.`);
  }
}

export async function landingOptions(target, options) {
  const content = options.landing ? await readJson(resolve(options.landing), '--landing') : {};
  object(content, '--landing', ['headline', 'description', 'links']);
  return normalizeSite({
    ...content,
    name: options.name || target,
    whatsapp: options.phone,
    logo: options.logo,
    email: options.email,
    address: options.address,
    theme: options['landing-theme'],
    accent: options['landing-accent'] || options.color,
    outlets: options.outlets ? await readJson(resolve(options.outlets), '--outlets') : [],
  });
}

export async function writeLanding(directory, site) {
  await mkdir(join(directory, 'landing'), { recursive: true });
  await writeFile(join(directory, LANDING_CONFIG), JSON.stringify(site, null, 2) + '\n', { flag: 'wx' });
  await writeFile(join(directory, 'landing/style.css'), await readFile(new URL('./style.css', import.meta.url)), { flag: 'wx' });
}

export async function loadLanding(directory) {
  const project = await readJson(join(directory, 'tampiloka.project.json'), 'tampiloka.project.json');
  if (!uuid.test(project.projectId) || typeof project.slug !== 'string' || !slug.test(project.slug)) {
    throw new Error('Proyek belum memiliki ID dan slug landing. Buat melalui tampiloka create versi ini.');
  }
  const site = normalizeSite(await readJson(join(directory, LANDING_CONFIG), LANDING_CONFIG));
  const style = await readFile(join(directory, 'landing/style.css'), 'utf8')
    .catch(() => { throw new Error('Gagal membaca landing/style.css.'); });
  return { projectId: project.projectId, slug: project.slug, template: project.template, site, style };
}

export async function cafeConfigDigest(directory) {
  const config = await readJson(join(directory, 'config/cafe.json'), 'config/cafe.json');
  const canonical = JSON.stringify(config, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export async function buildLanding({ projectId, site, style }, origin, issuer, cafe = null, environment = 'staging') {
  const worker = await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
  const snapshot = { projectId, site, origin, issuer, style, scopes: LANDING_SCOPES, cafe, environment,
    ...(cafe?.nativePos && { nativeOrigins: NATIVE_WEBVIEW_ORIGINS }),
  };
  const digest = createHash('sha256').update(worker).update(COMPATIBILITY_DATE).update(JSON.stringify(snapshot)).digest('hex');
  const code = `const config = ${JSON.stringify({ ...snapshot, digest })};\n${worker}`;
  if (Buffer.byteLength(code) > 256 * 1024) throw new Error('Landing melebihi batas ukuran build 256 KiB.');
  return {
    code, digest,
    ...(cafe?.configDigest && { configDigest: cafe.configDigest }),
    ...(cafe?.release && { backendRelease: cafe.release }),
  };
}
