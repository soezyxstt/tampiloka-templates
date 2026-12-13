import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hostname as runnerHostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { configuredOrigin } from './config.mjs';
import { environmentProfile } from './environment.mjs';

const RETRYABLE_HTTP = new Set([429, 502, 503, 504]);
const GET_RETRY_DELAYS = [150, 300];

const leaseKey = 'TAMPILOKA_TURSO_PROVISION_LOCK';
const receiptKey = 'TAMPILOKA_TURSO_DATABASE_RECEIPT';
const credentialsKey = 'TAMPILOKA_TURSO_DATABASE_CREDENTIALS';
const urlKey = 'TURSO_DATABASE_URL';
const tokenKey = 'TURSO_AUTH_TOKEN';
const stateKeys = new Set([leaseKey, receiptKey, credentialsKey, urlKey, tokenKey]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const slug = /^[a-z0-9][a-z0-9-]{0,62}$/;
const jwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isTursoHostname(value) {
  // Validate the raw authority before constructing either the HTTPS or libsql URL.
  return typeof value === 'string' && value.length <= 253 && value.endsWith('.turso.io') &&
    value.split('.').every((label) => dnsLabel.test(label));
}

function setting(env, name, pattern, label = 'staging') {
  const value = env[name];
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Atur ${name} untuk provisioning Turso ${label} Tampiloka.`);
  }
  return value;
}

export function planTursoDatabase(plan, env, selection) {
  const profile = environmentProfile(plan.environment);
  const organization = setting(env, 'TAMPILOKA_TURSO_ORG', slug, profile.label);
  const group = setting(env, 'TAMPILOKA_TURSO_GROUP', slug, profile.label);
  const binding = [profile.id, plan.issuer, plan.organizationId, plan.projectId, plan.serviceId, plan.primaryOutletSlug];
  let nameBinding = binding;
  let generation;
  let outletId;
  let scope;
  if (selection !== undefined) {
    const match = typeof selection === 'string' && /^(out_[a-zA-Z0-9_-]{1,96}):([a-z0-9][a-z0-9-]{0,31})$/.exec(selection);
    if (!match || match[0] !== selection) throw new Error('--turso-generation harus <outlet-id>:<id> dengan ID generasi 1–32 huruf kecil, angka, atau tanda hubung.');
    [, outletId, generation] = match;
    scope = infisicalScope(env, profile.id);
    nameBinding = [...binding, outletId, organization, group, ...scope, generation];
  }
  const suffix = createHash('sha256').update(JSON.stringify(nameBinding)).digest('hex').slice(0, 20);
  const name = `${profile.tursoPrefix}${plan.slug.slice(0, 12).replace(/-+$/, '')}-${suffix}`;
  return { organization, group, name, binding, environment: profile.id, ...(generation && { generation, outletId, scope }) };
}

const pipeToInfisical = `
# Use a real anonymous pipe for /dev/stdin and keep the pipeline in its own job.
set -m
cancelled=0
trap 'cancelled=1' TERM
cat | "$@" &
job=$!
group=$(jobs -p %%)
stop() {
  trap '' TERM
  if [[ -n "$group" ]]; then
    kill -KILL -- "-$group" 2>/dev/null || :
  else
    kill -KILL -- "$job" 2>/dev/null || :
  fi
  wait "$job" 2>/dev/null || :
  exit 124
}
trap stop TERM
(( cancelled == 0 )) || stop
wait "$job"
`;

export function runInfisical(args, env, { input, collect = false, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const piped = input !== undefined;
    const command = piped ? '/bin/bash' : 'infisical';
    const commandArgs = piped ? ['-c', pipeToInfisical, 'tampiloka-infisical', 'infisical', ...args] : args;
    const child = spawn(command, commandArgs, {
      env, stdio: [piped ? 'pipe' : 'ignore', collect ? 'pipe' : 'ignore', 'ignore'],
    });
    let output = '';
    let timedOut = false;
    let failed = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill(piped ? 'SIGTERM' : 'SIGKILL');
    }, timeout);
    child.stdout?.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.on('error', () => { failed = true; });
    child.on('close', (code) => {
      clearTimeout(timer);
      // For stdin writes, the shell handles termination and waits for both pipeline children.
      if (timedOut) reject(new Error('Waktu Infisical CLI habis. Periksa status operasi sebelum melanjutkan.'));
      else if (failed || code !== 0) reject(new Error('Infisical CLI gagal.'));
      else resolve(output);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function infisicalScope(env, environment = 'staging') {
  const domain = configuredOrigin(env.TAMPILOKA_INFISICAL_DOMAIN, 'TAMPILOKA_INFISICAL_DOMAIN');
  const projectId = setting(env, 'TAMPILOKA_INFISICAL_PROJECT_ID', uuid, environmentProfile(environment).label);
  const path = setting(env, 'TAMPILOKA_INFISICAL_CAFE_PATH', /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/, environmentProfile(environment).label);
  return [domain, projectId, environmentProfile(environment).infisicalEnv, path];
}

function infisicalStore(env, run, environment = 'staging') {
  const profile = environmentProfile(environment);
  const scope = infisicalScope(env, profile.id);
  const [domain, projectId, , path] = scope;
  const token = setting(env, 'TAMPILOKA_INFISICAL_ACCESS_TOKEN', jwt, profile.label);
  const inherited = ['PATH', 'HOME', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];
  const runtime = {
    ...Object.fromEntries(inherited.filter((key) => env[key]).map((key) => [key, env[key]])),
    INFISICAL_TOKEN: token, INFISICAL_DISABLE_TELEMETRY: '1',
  };
  const flags = ['--domain', domain, '--projectId', projectId, '--env', profile.infisicalEnv, '--path', path, '--silent', '--log-level=error'];
  const exec = (subcommand, args, options) =>
    run(['secrets-manager', 'secrets', subcommand, ...flags, ...args], runtime, options);
  return {
    scope,
    environment: profile.label,
    async read() {
      let rows;
      try {
        // The child's JSON is consumed only via an anonymous pipe.
        rows = JSON.parse(await exec('get', ['--include-imports=false', '--secret-overriding=false', '--expand=false', '--output', 'json'], { collect: true }));
      } catch {
        throw new Error(`Baca state Turso di folder Infisical ${profile.label} Tampiloka gagal.`);
      }
      const values = Object.create(null);
      if (Array.isArray(rows) || rows === null) {
        for (const { secretKey, secretValue } of rows ?? []) {
          if (!stateKeys.has(secretKey)) continue;
          if (Object.hasOwn(values, secretKey) || typeof secretValue !== 'string') {
            throw new Error('State Turso di Infisical tidak valid.');
          }
          values[secretKey] = secretValue;
        }
        return values;
      }
      throw new Error('State Turso di Infisical tidak valid.');
    },
    async create(key, value) {
      await exec('create', ['--type', 'shared', '--file', '/dev/stdin'], { input: `${key}=${value}\n` });
    },
    async release() {
      await exec('delete', [leaseKey, '--type', 'shared', '--yes']);
    },
  };
}

function pack(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function databaseReceipt(binding, database) {
  return pack({ version: 1, binding, id: database.DbId, hostname: database.Hostname });
}

function databaseBinding(target, outletId, store) {
  const binding = [...target.binding, outletId, target.organization, target.group, target.name, ...store.scope];
  if (target.generation) binding.push(target.generation);
  return binding;
}

function checkReceipt(raw, binding) {
  if (raw === undefined) return;
  let receipt;
  try { receipt = JSON.parse(Buffer.from(raw, 'base64url').toString()); } catch { /* report only the key */ }
  if (typeof receipt?.id !== 'string' || !uuid.test(receipt.id) || !isTursoHostname(receipt.hostname) ||
      databaseReceipt(binding, { DbId: receipt.id, Hostname: receipt.hostname }) !== raw) {
    throw new Error('Receipt Turso tidak cocok dengan database, outlet, atau scope Infisical. Gunakan kembali pilihan generasi pada deploy awal.');
  }
}

function databaseCollection(target) {
  return `https://api.turso.tech/v1/organizations/${target.organization}/databases`;
}

function isDatabaseJwt(value) {
  if (typeof value !== 'string' || !jwt.test(value)) return false;
  try {
    const [header, claims] = value.split('.').slice(0, 2).map((segment) =>
      JSON.parse(Buffer.from(segment, 'base64url').toString()));
    return typeof header?.alg === 'string' && Boolean(header.alg) && header.alg !== 'none' &&
      claims !== null && typeof claims === 'object' && !Array.isArray(claims);
  } catch {
    return false;
  }
}

function storedCredentials(raw) {
  if (raw === undefined) return {};
  let value;
  try { value = JSON.parse(Buffer.from(raw, 'base64url').toString()); } catch { /* report only the key */ }
  if (typeof value?.[urlKey] !== 'string' || typeof value?.[tokenKey] !== 'string' ||
      !isDatabaseJwt(value[tokenKey]) || pack({ [urlKey]: value[urlKey], [tokenKey]: value[tokenKey] }) !== raw) {
    throw new Error(`${credentialsKey} tidak valid.`);
  }
  return value;
}

async function api(fetcher, url, token, { method = 'GET', body, stage, missing = false, mutation = false }) {
  const maxAttempts = method === 'GET' ? GET_RETRY_DELAYS.length + 1 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const base = GET_RETRY_DELAYS[attempt - 1];
      await delay(base + Math.floor(Math.random() * 50));
    }
    let response;
    try {
      response = await fetcher(url, {
        method, redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      throw Object.assign(new Error(`${stage} gagal terhubung atau hasilnya belum pasti.`), { uncertainWrite: mutation });
    }
    if (method === 'GET' && RETRYABLE_HTTP.has(response.status) && attempt + 1 < maxAttempts) {
      await response.body?.cancel().catch(() => {});
      continue;
    }
    if (missing && response.status === 404) return null;
    if (!response.ok) throw new Error(`${stage} gagal (HTTP ${response.status}).`);
    const result = await response.json().catch(() => null);
    if (!result || typeof result !== 'object') {
      throw Object.assign(new Error(`${stage} mengembalikan respons tidak valid.`), { uncertainWrite: mutation });
    }
    return result;
  }
}

function verifyDatabase(database, { name, group }, { created = false } = {}) {
  if (database?.Name !== name || typeof database.DbId !== 'string' || !uuid.test(database.DbId) ||
      !isTursoHostname(database.Hostname) ||
      (!created && (database.group !== group || database.block_reads || database.block_writes))) {
    throw new Error('Identitas database Turso, grup, atau hostname tidak cocok.');
  }
  return database;
}

async function verifyCatalog(fetcher, hostname, sqlToken, plan, outletId) {
  const rows = async (sql) => {
    const result = await api(fetcher, `https://${hostname}/v2/pipeline`, sqlToken, {
      method: 'POST', body: { requests: [{ type: 'execute', stmt: { sql } }, { type: 'close' }] },
      stage: 'Periksa akses dan kepemilikan database Turso',
    });
    const [statement, closed] = result.results ?? [];
    const data = statement?.response?.result?.rows;
    if (statement?.type !== 'ok' || closed?.type !== 'ok' || !Array.isArray(data)) {
      throw new Error('Database Turso menolak pemeriksaan akses.');
    }
    return data;
  };
  const tables = await rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  if (!tables.length) return;
  if (!tables.some(([table]) => table?.value === 'tampiloka_cafe_owner')) {
    throw new Error('Database Turso berisi tabel tanpa penanda kepemilikan Cafe.');
  }
  const owners = await rows('SELECT id, project_id, organization_id, service_id, core_outlet_id, tenant_id, outlet_id FROM tampiloka_cafe_owner LIMIT 2');
  const expected = ['1', plan.projectId, plan.organizationId, plan.serviceId, outletId, `tenant_${plan.slug}`, `outlet_${plan.primaryOutletSlug}`];
  if (owners.length !== 1 || owners[0].length !== expected.length ||
      !expected.every((value, index) => owners[0][index]?.value === value)) {
    throw new Error('Penanda kepemilikan database Turso tidak cocok dengan proyek atau outlet.');
  }
}

async function createState(store, key, value, stage) {
  try {
    await store.create(key, value);
  } catch {
    // A response can be lost after an atomic create commits.
    const state = await store.read().catch(() => null);
    if (state?.[key] === value) return;
    throw Object.assign(new Error(`${stage} gagal. Periksa folder Infisical ${store.environment ?? 'staging'} sebelum mencoba lagi.`), {
      uncertainWrite: state?.[key] === undefined,
    });
  }
}

async function mintDatabaseToken(fetcher, endpoint, platformToken) {
  try {
    const { jwt: value } = await api(fetcher, endpoint + '/auth/tokens?authorization=full-access', platformToken, {
      method: 'POST', stage: 'Terbitkan token database Turso',
    });
    if (!isDatabaseJwt(value)) {
      throw new Error('Turso mengembalikan format token database yang tidak valid.');
    }
    return value;
  } catch (error) {
    // Once minting is requested, a failed or malformed response cannot prove no token was issued.
    throw Object.assign(error, { uncertainWrite: true });
  }
}

async function provisionLocked(target, plan, outletId, env, platformToken, fetcher, store, lease, requireExisting) {
  const state = await store.read();
  if (state[leaseKey] !== lease) throw new Error(`Folder tidak memiliki lock ${leaseKey} milik proses ini.`);
  const path = databaseCollection(target);
  const endpoint = `${path}/${target.name}`;
  const binding = databaseBinding(target, outletId, store);
  if (state[urlKey] !== undefined || state[tokenKey] !== undefined) {
    throw new Error('Folder berisi kredensial Turso yang disiapkan terpisah. Gunakan deploy tanpa --provision-turso.');
  }
  const credentials = storedCredentials(state[credentialsKey]);
  const url = credentials[urlKey];
  const authToken = credentials[tokenKey];
  for (const key of [urlKey, tokenKey]) {
    if (env[key] !== undefined && env[key] !== credentials[key]) throw new Error(`Nilai runtime ${key} tidak cocok dengan folder Infisical tujuan.`);
  }
  if (authToken && !state[receiptKey]) throw new Error('Kredensial Turso tidak memiliki receipt provisioning.');
  const existingReceipt = state[receiptKey];
  checkReceipt(existingReceipt, binding);
  if (requireExisting && (!existingReceipt || !authToken)) {
    throw new Error('Worker aktif memerlukan receipt dan kredensial Turso yang sudah tersimpan untuk generasi ini.');
  }

  const current = await api(fetcher, endpoint, platformToken, { stage: 'Periksa database Turso', missing: true });
  let database;
  if (current) {
    if (!existingReceipt) {
      throw new Error('Database Turso dengan nama ini sudah ada tanpa receipt. Verifikasi kepemilikan sebelum memakai jalur database yang sudah disiapkan.');
    }
    database = verifyDatabase(current.database, target);
    if (databaseReceipt(binding, database) !== existingReceipt) {
      throw new Error('Receipt Turso tidak cocok dengan database, outlet, atau scope Infisical.');
    }
  } else {
    if (existingReceipt !== undefined) throw new Error('Database pada receipt Turso tidak ditemukan. Pulihkan target yang sudah tercatat.');
    let receipt;
    try {
      const created = await api(fetcher, path, platformToken, {
        method: 'POST', body: { name: target.name, group: target.group }, stage: 'Buat database Turso', mutation: true,
      });
      receipt = verifyDatabase(created.database, target, { created: true });
    } catch (error) {
      // For a selected generation, require reconciliation for every unproved create result.
      if (target.generation) error.uncertainWrite = true;
      throw error;
    }
    await createState(store, receiptKey, databaseReceipt(binding, receipt), 'Simpan receipt Turso');
    database = verifyDatabase((await api(fetcher, endpoint, platformToken, { stage: 'Konfirmasi database Turso baru' })).database, target);
    if (database.DbId !== receipt.DbId || database.Hostname !== receipt.Hostname) {
      throw new Error('ID atau hostname database berubah setelah pembuatan Turso.');
    }
  }

  const expectedUrl = `libsql://${database.Hostname}`;
  if (url !== undefined && url !== expectedUrl) throw new Error('URL database Turso pada folder Infisical tidak cocok.');
  const sqlToken = authToken ?? await mintDatabaseToken(fetcher, endpoint, platformToken);
  const values = { [urlKey]: expectedUrl, [tokenKey]: sqlToken };
  // Store the pair in one key. Infisical CLI creates multiple input keys sequentially.
  if (!authToken) await createState(store, credentialsKey, pack(values), 'Simpan kredensial database Turso');
  await verifyCatalog(fetcher, database.Hostname, sqlToken, plan, outletId);
  return { ...values, ...(target.generation && { tursoDatabaseId: database.DbId }) };
}

async function withProvisioningLease(target, store, operation) {
  const lease = pack({
    id: randomUUID(), createdAt: new Date().toISOString(), database: target.name,
    runner: runnerHostname(), pid: process.pid,
  });
  const state = await store.read();
  if (Object.hasOwn(state, leaseKey)) throw new Error(`Folder sedang ditahan oleh ${leaseKey}. Periksa pemilik dan waktu lock sebelum pemulihan.`);
  await createState(store, leaseKey, lease, `Ambil lock ${leaseKey}`);
  let release = true;
  try {
    return await operation(lease);
  } catch (error) {
    // A killed client can leave a provider write in flight. Do not grant a second lease.
    release = !error.uncertainWrite;
    if (!release) throw new Error(`${error.message} ${leaseKey} dipertahankan sampai hasil operasi diperiksa.`);
    throw error;
  } finally {
    if (release) {
      try {
        if ((await store.read())[leaseKey] === lease) {
          await store.release();
        }
      } catch {
        process.stderr.write(`Peringatan: gagal melepaskan ${leaseKey}. Periksa lock di Infisical sebelum mencoba lagi.\n`);
      }
    }
  }
}

// Read-only proof that the Infisical folder already holds the receipt and
// credentials for this exact generation database. It never acquires the
// provisioning lease, contacts Turso, creates a database, or mints a token.
// provisionTurso re-verifies the same binding under the lease (with
// requireExisting on active targets) before anything is published, so a
// race between this check and that one still fails closed.
export async function verifyExistingTursoGeneration(target, outletId, env, { run = runInfisical } = {}) {
  if (!target?.generation) throw new Error('Verifikasi generasi Turso memerlukan target --turso-generation.');
  const store = infisicalStore(env, run, target.environment);
  if (target.outletId !== outletId || !store.scope.every((value, index) => value === target.scope[index])) {
    throw new Error('Scope outlet Core atau Infisical berbeda dari rencana --turso-generation.');
  }
  const state = await store.read();
  if (state[urlKey] !== undefined || state[tokenKey] !== undefined) {
    throw new Error('Folder berisi kredensial Turso yang disiapkan terpisah. Gunakan deploy tanpa --provision-turso.');
  }
  const rawReceipt = state[receiptKey];
  if (rawReceipt === undefined) throw new Error('Receipt Turso untuk generasi ini belum tersimpan.');
  // Exact-pack comparison: the receipt is only valid for the binding built
  // from this generation, database name, Turso org/group, project, service,
  // outlet, and Infisical scope.
  checkReceipt(rawReceipt, databaseBinding(target, outletId, store));
  const receipt = JSON.parse(Buffer.from(rawReceipt, 'base64url').toString());
  const credentials = storedCredentials(state[credentialsKey]);
  if (!credentials[urlKey] || !credentials[tokenKey]) {
    throw new Error('Kredensial Turso untuk generasi ini belum tersimpan.');
  }
  for (const key of [urlKey, tokenKey]) {
    if (env[key] !== undefined && env[key] !== credentials[key]) {
      throw new Error(`Nilai runtime ${key} tidak cocok dengan folder Infisical tujuan.`);
    }
  }
  if (credentials[urlKey] !== `libsql://${receipt.hostname}`) {
    throw new Error('URL database Turso pada folder Infisical tidak cocok dengan receipt generasi ini.');
  }
  return {
    tursoDatabaseName: target.name, tursoDatabaseGeneration: target.generation,
    tursoDatabaseId: receipt.id, outletId,
  };
}

export async function provisionTurso(target, plan, outletId, env, {
  fetcher = fetch, run = runInfisical, requireExisting = false,
} = {}) {
  const store = infisicalStore(env, run, target.environment);
  if (target.generation && (target.outletId !== outletId || !store.scope.every((value, index) => value === target.scope[index]))) {
    throw new Error('Scope outlet Core atau Infisical berbeda dari rencana --turso-generation.');
  }
  const platformToken = setting(env, 'TAMPILOKA_TURSO_PLATFORM_TOKEN', /^[^\s]+$/, environmentProfile(target.environment).label);
  return withProvisioningLease(target, store, (lease) =>
    provisionLocked(target, plan, outletId, env, platformToken, fetcher, store, lease, requireExisting));
}

export async function adoptTurso(target, plan, outletId, evidence, env, { fetcher = fetch, run = runInfisical } = {}) {
  if (target.generation) throw new Error('adopt-turso hanya menerima target Turso standar.');
  // plan.environment / evidence binding.environment are CLI ids
  // (staging|production); store.scope[2] is the Infisical slug
  // (staging|prod) derived through environmentProfile().infisicalEnv.
  // Never compare the two representations directly.
  const profile = environmentProfile(plan.environment);
  const store = infisicalStore(env, run, target.environment ?? profile.id);
  const platformToken = setting(env, 'TAMPILOKA_TURSO_PLATFORM_TOKEN', /^[^\s]+$/, profile.label);
  const [infisicalDomain, infisicalProjectId, infisicalEnv, infisicalPath] = store.scope;
  const expected = {
    environment: profile.id, origin: plan.origin, issuer: plan.issuer, organizationId: plan.organizationId,
    projectId: plan.projectId, serviceId: plan.serviceId, outletSlug: plan.primaryOutletSlug, outletId,
    infisicalDomain, infisicalProjectId, infisicalPath,
  };
  const { id, hostname, organization, group, name } = evidence?.database ?? {};
  if (infisicalEnv !== profile.infisicalEnv || evidence?.version !== 1 || evidence.isolatedPreReceiptFailure !== true ||
      evidence.before?.http !== 404 || evidence.after?.http !== 200 ||
      ![evidence.before, evidence.after].every(({ provisioningKeys }) => Array.isArray(provisioningKeys) && !provisioningKeys.length) ||
      !Object.entries(expected).every(([key, value]) => typeof value === 'string' && value && evidence.binding?.[key] === value) ||
      organization !== target.organization || group !== target.group || name !== target.name ||
      typeof id !== 'string' || !uuid.test(id) || !isTursoHostname(hostname)) {
    throw new Error('Bukti pemulihan Turso tidak cocok dengan database, proyek, outlet, atau scope Infisical.');
  }
  if (env[urlKey] !== undefined || env[tokenKey] !== undefined) {
    throw new Error('Pemulihan receipt Turso memerlukan runtime tanpa kredensial SQL terpisah.');
  }
  return withProvisioningLease(target, store, async (lease) => {
    const state = await store.read();
    if (state[leaseKey] !== lease || [receiptKey, credentialsKey, urlKey, tokenKey].some((key) => Object.hasOwn(state, key))) {
      throw new Error('Pemulihan receipt Turso memerlukan lock milik proses ini dan folder tanpa receipt atau kredensial SQL.');
    }
    const current = await api(fetcher, `${databaseCollection(target)}/${target.name}`, platformToken, {
      stage: 'Konfirmasi database untuk pemulihan Turso', missing: true,
    });
    if (!current) throw new Error('Database untuk pemulihan Turso tidak ditemukan.');
    const database = verifyDatabase(current.database, target);
    if (database.DbId !== id || database.Hostname !== hostname || database.block_reads !== false || database.block_writes !== false) {
      throw new Error('Metadata database Turso saat ini berbeda dari bukti pemulihan.');
    }
    await createState(store, receiptKey, databaseReceipt(databaseBinding(target, outletId, store), database), 'Simpan receipt Turso');
    return { tursoDatabaseName: target.name, tursoDatabaseId: id };
  });
}
