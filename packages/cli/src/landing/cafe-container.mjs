import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { COMPATIBILITY_DATE } from './config.mjs';
import { assertCafeWorkerEntry, cafeWorkerEntryPath, readCafeWorkerUpload } from './cafe-worker-proof.mjs';
import { environmentProfile, posWorkerName } from './environment.mjs';

const commitHash = /^[0-9a-f]{40}$/;
const runtimeRevision = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;
const imageExtension = /\.(?:avif|gif|ico|jpg|jpeg|png|svg|webp)$/i;
const runtimes = ['Dockerfile', 'start.mjs', 'initialize.mjs', 'postgres.mjs', 'worker.mjs'];
const STAGE_WRITE_CONCURRENCY = 24;
const GIT_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_COLLECT_BYTES = 256 * 1024;

async function run(command, args, {
  cwd,
  env = buildEnvironment(),
  input,
  collect = false,
  preserveWhitespace = false,
  stage,
  timeoutMs = BUILD_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_COLLECT_BYTES,
  // Only a stderr line matching this pattern is ever surfaced; everything else is discarded.
  reportLine,
}) {
  return await new Promise((resolve, reject) => {
    const useGroup = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd,
      env,
      detached: useGroup,
      stdio: [input ? 'pipe' : 'ignore', collect ? 'pipe' : 'ignore', reportLine ? 'pipe' : 'ignore'],
    });
    let stderr = '';
    if (reportLine) child.stderr.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8');
    });
    const chunks = [];
    let stdoutBytes = 0;
    let truncated = false;
    let timedOut = false;
    const killChild = () => {
      try {
        if (useGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* process already exited */ }
    };
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs) : null;
    if (collect) child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxOutputBytes) {
        truncated = true;
        killChild();
        return;
      }
      chunks.push(buf);
    });
    child.on('error', () => {
      if (timer) clearTimeout(timer);
      reject(new Error(`${stage} gagal dijalankan.`));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${stage} melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik).`));
        return;
      }
      if (truncated) {
        reject(new Error(`${stage} menghasilkan output melebihi batas ${maxOutputBytes} byte.`));
        return;
      }
      if (code === 0) {
        const stdout = Buffer.concat(chunks).toString('utf8');
        resolve(preserveWhitespace ? stdout : stdout.trim());
      } else {
        const reported = reportLine ? stderr.split('\n').find((line) => reportLine.test(line)) : undefined;
        reject(new Error(`${stage} gagal (exit ${code ?? 'signal'}).` + (reported ? ' ' + reported.trim() : '')));
      }
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function buildEnvironment(source = process.env) {
  const passthrough = [
    'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT',
    'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'XDG_RUNTIME_DIR',
    'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
  ];
  return {
    ...Object.fromEntries(passthrough.filter((key) => source[key]).map((key) => [key, source[key]])),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG: 'none',
  };
}

async function projectFiles(directory) {
  const paths = ['config/cafe.json', 'content/menu.json', 'content/tables.json'];
  async function assets(location) {
    const entries = await readdir(join(directory, location), { withFileTypes: true })
      .catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = join(location, entry.name);
      if (entry.isDirectory()) await assets(path);
      else if (entry.isFile() && imageExtension.test(entry.name) && !/^(?:credential|service[-_]account)/i.test(entry.name)) paths.push(path);
    }
  }
  for (const location of ['public/brand', 'public/images']) await assets(location);
  await Promise.all(paths.map(async (path) => {
    const entry = await lstat(join(directory, path));
    if (!entry.isFile()) throw new Error('Berkas konfigurasi dan konten Cafe harus berupa file lokal biasa.');
    if (entry.size > 10 * 1024 * 1024) throw new Error('Satu berkas Cafe melampaui batas staging 10 MiB.');
  }));
  const files = new Map();
  let size = 0;
  for (const path of paths.sort()) {
    const content = await readFile(join(directory, path));
    size += content.length;
    if (size > 75 * 1024 * 1024) throw new Error('Berkas Cafe melampaui batas staging 75 MiB.');
    files.set(path, content);
  }
  return files;
}

export async function planCafeBackend(directory, options, plan, turso, portal) {
  const profile = environmentProfile(plan.environment);
  const workers = options['cafe-runtime'] === 'workers';
  const source = resolve(options['cafe-source']);
  const selection = options['cafe-ref'] ?? 'HEAD';
  if (selection !== 'HEAD' && !commitHash.test(selection)) throw new Error('--cafe-ref harus SHA commit Git lengkap.');
  const sourceCommit = await run('git', ['-C', source, 'rev-parse', '--verify', selection + '^{commit}'], {
    stage: 'Periksa revisi sumber Cafe', collect: true, timeoutMs: GIT_TIMEOUT_MS,
  });
  if (!commitHash.test(sourceCommit)) throw new Error('Git tidak mengembalikan commit sumber Cafe yang valid.');
  const gitChecks = [
    run('git', ['-C', source, 'show', sourceCommit + ':package.json'], {
      stage: 'Baca manifest sumber Cafe', collect: true, timeoutMs: GIT_TIMEOUT_MS,
    }),
    run('git', ['-C', source, 'cat-file', '-e', sourceCommit + ':apps/starter/app/api/v1/deployment/route.ts'], {
      stage: 'Periksa kontrak kesiapan Cafe pada revisi tersebut', timeoutMs: GIT_TIMEOUT_MS,
    }),
    run('git', ['-C', source, 'grep', '-q', 'TAMPILOKA_CAFE_BUILD_RELEASE', sourceCommit, '--', 'packages/cafe-core/routes/api/deployment.ts'], {
      stage: 'Periksa dukungan identitas rilis Cafe pada revisi tersebut', timeoutMs: GIT_TIMEOUT_MS,
    }),
  ];
  if (workers) {
    gitChecks.push(
      run('git', ['-C', source, 'show', sourceCommit + ':apps/starter/wrangler.pos.jsonc'], {
        stage: 'Periksa dukungan Cafe Workers pada revisi tersebut',
        collect: true, timeoutMs: GIT_TIMEOUT_MS,
      }),
      run('git', ['-C', source, 'show', sourceCommit + ':' + cafeWorkerEntryPath], {
        stage: 'Periksa entrypoint privat Cafe Workers pada revisi tersebut',
        collect: true, preserveWhitespace: true, timeoutMs: GIT_TIMEOUT_MS,
      }),
    );
  }
  const [packageManifest, , , workerConfig, workerEntry] = await Promise.all(gitChecks);
  if (JSON.parse(packageManifest).name !== 'tampiloka-cafe') throw new Error('--cafe-source harus menunjuk checkout tampiloka-cafe.');
  if (workers) {
    if (JSON.parse(workerConfig).main !== 'worker/entry.mjs') throw new Error('Konfigurasi Cafe Workers harus memakai entrypoint privat.');
    assertCafeWorkerEntry(workerEntry);
  }
  const packageRevision = options['cafe-runtime-revision'] ?? '1';
  if (!runtimeRevision.test(packageRevision)) throw new Error('--cafe-runtime-revision harus berisi maksimal 40 karakter huruf, angka, titik, garis bawah atau hubung.');
  const provider = JSON.parse(await readFile(join(directory, 'config/storage.json'), 'utf8'));
  const database = provider.database;
  const storage = provider.objectStorage;
  if (workers && (database !== 'turso' || storage !== 's3')) {
    throw new Error('Cafe Workers memerlukan Turso dan object storage S3 (R2).');
  }
  if (!['turso', 'postgresql'].includes(database)) throw new Error('Deploy container Cafe memerlukan Turso atau PostgreSQL.');
  if (!['s3', 'uploadthing'].includes(storage)) throw new Error('Object storage Cafe tidak dikenal.');
  const initialize = Boolean(options['init-database'] || turso);
  if (initialize && database !== 'turso') throw new Error(`Inisialisasi atau provisioning otomatis memerlukan database Turso ${profile.label}.`);
  const files = await projectFiles(directory);
  if (initialize && JSON.parse(files.get('content/menu.json')).sample !== false) {
    throw new Error('Verifikasi katalog klien dan tetapkan sample=false sebelum menggunakan --init-database.');
  }
  // Production refuses weak table QR tokens and the POS never becomes ready, so stop before any provider change.
  const allowWeakTableTokens = options['allow-weak-table-tokens'] === true;
  const weakTables = await weakTableTokenIds(files);
  if (weakTables.length && !allowWeakTableTokens) {
    throw new Error(`Token QR mudah ditebak untuk meja ${weakTables.join(', ')}. Production menolak token ini dan POS tidak akan berjalan. Jalankan npm run cafe -- rotate-table-tokens, sinkronkan database, lalu deploy ulang.`);
  }
  if (allowWeakTableTokens) {
    process.stderr.write('Peringatan: --allow-weak-table-tokens aktif. POS diizinkan berjalan dengan token QR meja yang mudah ditebak. Rotasi token, lalu deploy ulang tanpa flag ini.\n');
  }
  const cafe = JSON.parse(files.get('config/cafe.json'));
  if (cafe.venue?.tenantSlug !== plan.slug || cafe.venue?.outletSlug !== plan.primaryOutletSlug ||
      !Array.isArray(cafe.modules) || !cafe.modules.includes('cashier') || !cafe.modules.includes('ordering')) {
    throw new Error('Konfigurasi POS Cafe harus cocok dengan slug dan outlet utama serta mengaktifkan cashier dan ordering.');
  }

  const runtimePaths = workers ? ['start.mjs', 'initialize.mjs', 'postgres.mjs'] : runtimes;
  const runtime = new Map(await Promise.all(runtimePaths.map(async (path) =>
    [path, await readFile(new URL('./container/' + path, import.meta.url))])));
  const hash = createHash('sha256');
  hash.update(await readFile(new URL(import.meta.url)));
  if (workers) {
    hash.update('cloudflare-workers');
    hash.update(await readFile(new URL('./cafe-worker-proof.mjs', import.meta.url)));
  }
  hash.update(JSON.stringify({
    sourceCommit, packageRevision, database, storage, initialize, environment: profile.id,
    projectId: plan.projectId, origin: plan.origin, issuer: plan.issuer,
    ...(workers && { portal }),
    organizationId: plan.organizationId, serviceId: plan.serviceId,
    ...(turso && { turso: [turso.organization, turso.group, turso.name] }),
    // The override is a runtime variable, so it must change the release or a redeploy would reuse the old one.
    ...(allowWeakTableTokens && { allowWeakTableTokens }),
  }));
  for (const collection of [files, runtime]) {
    for (const [path, bytes] of collection) hash.update(JSON.stringify([path, bytes.length])).update(bytes);
  }
  const release = hash.digest('hex');
  const worker = posWorkerName(release, profile);
  const owner = `Tampiloka POS ${plan.projectId} ${release}`;
  return { source, sourceCommit, database, storage, initialize, files, runtime, release, worker, owner, workers, portal, environment: profile.id, allowWeakTableTokens };
}

async function weakTableTokenIds(files) {
  // Same rule as production (tampiloka-cafe findWeakTableTokens), from the template shipped with this CLI.
  const { findSourceRoot } = await import('../index.mjs');
  const { findWeakTableTokens } = await import(pathToFileURL(join(await findSourceRoot(), 'templates/cafe/scripts/table-tokens.mjs')).href);
  let tables;
  try { tables = JSON.parse(files.get('content/tables.json')).tables; } catch { throw new Error('content/tables.json bukan JSON valid.'); }
  return findWeakTableTokens(Array.isArray(tables) ? tables : []);
}

export function cafeRuntimeSettings(cafe, plan, outletId, env) {
  const label = environmentProfile(plan?.environment ?? cafe?.environment).label;
  const required = ['TAMPILOKA_INTROSPECTION_API_KEY', 'CAFE_MEDIA_SECRET'];
  if (cafe.database === 'turso') required.push('TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN');
  else required.push('DATABASE_URL');
  if (cafe.storage === 's3') required.push('S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY');
  else required.push('UPLOADTHING_TOKEN');
  for (const name of required) {
    if (typeof env[name] !== 'string' || !env[name].trim()) throw new Error(`Atur ${name} di runtime Infisical ${label} Tampiloka.`);
  }
  if (Buffer.byteLength(env.CAFE_MEDIA_SECRET) < 32) throw new Error('CAFE_MEDIA_SECRET harus berukuran minimal 32 byte.');
  const urlName = cafe.database === 'turso' ? 'TURSO_DATABASE_URL' : 'DATABASE_URL';
  const schemes = cafe.database === 'turso' ? /^libsql:\/\// : /^postgres(?:ql)?:\/\//;
  if (!schemes.test(env[urlName])) throw new Error(`${urlName} harus menunjuk database server ${label}.`);
  if (cafe.storage === 's3') {
    let endpoint;
    try { endpoint = new URL(env.S3_ENDPOINT); } catch { /* report the key name only */ }
    if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('S3_ENDPOINT harus berupa URL HTTPS tanpa kredensial.');
    }
  }
  const optional = cafe.storage === 's3' ? ['S3_REGION', 'S3_PUBLIC_URL'] : [];
  return {
    variables: {
      CAFE_RUNTIME_MODE: 'production',
      CAFE_DEMO_DB: '0',
      DATABASE_PROVIDER: cafe.database,
      OBJECT_STORAGE_PROVIDER: cafe.storage,
      TAMPILOKA_INITIALIZE_TURSO: cafe.initialize ? '1' : '0',
      TAMPILOKA_PROJECT_ID: plan.projectId,
      TAMPILOKA_IDENTITY_URL: plan.issuer,
      TAMPILOKA_ORG_ID: plan.organizationId,
      TAMPILOKA_SERVICE_INSTANCE_ID: plan.serviceId,
      TAMPILOKA_OUTLET_ID: outletId,
      ...(cafe.workers
        ? { TAMPILOKA_PORTAL_ORIGIN: cafe.portal }
        : { TAMPILOKA_CAFE_RELEASE_ID: cafe.release }),
      // Emergency override: only with an explicit deploy --allow-weak-table-tokens, never by default.
      ...(cafe.allowWeakTableTokens === true && { TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS: '1' }),
    },
    secrets: Object.fromEntries([...required, ...optional.filter((name) => env[name])].map((name) => [name, env[name]])),
  };
}

// The exact Cafe commit and selected public client files form the complete build context.
export async function stageCafeBuild(cafe, target) {
  await mkdir(target, { recursive: true });
  await run('/bin/sh', [
    '-c', 'set -e; git -C "$1" archive --format=tar --output="$3/cafe.tar" "$2"; tar -xf "$3/cafe.tar" -C "$3"; rm -- "$3/cafe.tar"',
    'tampiloka-cafe-archive', cafe.source, cafe.sourceCommit, target,
  ], { stage: 'Siapkan konteks build Cafe' });
  const starter = join(target, 'apps/starter');
  const stagedWrites = [];
  const stagedDirs = new Set();
  for (const [path, bytes] of cafe.files) {
    const destination = !cafe.workers ? join(starter, path) : path.startsWith('public/')
      ? join(starter, 'worker-assets', path.slice('public/'.length))
      : join(target, 'packages/cafe-core', path);
    stagedDirs.add(dirname(destination));
    stagedWrites.push([destination, bytes]);
  }
  for (const name of ['start', 'initialize', 'postgres']) {
    stagedWrites.push([join(target, 'tampiloka-' + name + '.mjs'), cafe.runtime.get(name + '.mjs')]);
  }
  const uniqueDirs = [...stagedDirs];
  for (let i = 0; i < uniqueDirs.length; i += STAGE_WRITE_CONCURRENCY) {
    await Promise.all(uniqueDirs.slice(i, i + STAGE_WRITE_CONCURRENCY).map((dir) => mkdir(dir, { recursive: true })));
  }
  let writeCursor = 0;
  await Promise.all(Array.from({ length: Math.min(STAGE_WRITE_CONCURRENCY, stagedWrites.length) }, async () => {
    while (writeCursor < stagedWrites.length) {
      const [destination, bytes] = stagedWrites[writeCursor++];
      await writeFile(destination, bytes);
    }
  }));
  if (cafe.workers) return;
  const configFile = join(starter, 'next.config.ts');
  const nextConfig = await readFile(configFile, 'utf8');
  const entry = 'export default createCafeNextConfig(import.meta.dirname);';
  if (!nextConfig.includes(entry)) throw new Error('Konfigurasi Next.js Cafe berubah. Revisi ini belum mendukung build CLI.');
  const runtimeConfig = nextConfig
    .replace('@tampiloka/cafe-core/next-config', '../../packages/cafe-core/next-config.mjs')
    .replace(entry, `export default createCafeNextConfig(import.meta.dirname, {
  generateBuildId: async () => "${cafe.release}",
  env: { TAMPILOKA_CAFE_BUILD_RELEASE: "${cafe.release}" },
  experimental: { cpus: 2 },
});`);
  await writeFile(join(starter, 'next.config.mjs'), runtimeConfig);
  await rm(configFile);
  await writeFile(join(target, 'Dockerfile'), cafe.runtime.get('Dockerfile'));
  await writeFile(join(target, '.dockerignore'), [
    '**/.env*', '**/.dev.vars*', '**/.git', '**/node_modules', '**/.next', '**/.local', '**/.data',
    '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx',
  ].join('\n') + '\n');
}

export function cafeWranglerConfig(cafe, variables, context) {
  return {
    name: cafe.worker,
    main: 'cafe-container.mjs',
    compatibility_date: COMPATIBILITY_DATE,
    workers_dev: false,
    preview_urls: false,
    vars: variables,
    containers: [{
      class_name: 'CafeContainer', scheduling_policy: 'durable_object',
      images: { base: { dockerfile: join(context, 'Dockerfile'), build_context: context } },
    }],
    durable_objects: { bindings: [{ name: 'CAFE_POS', class_name: 'CafeContainer' }] },
    exports: { CafeContainer: { type: 'durable-object', storage: 'sqlite' } },
  };
}

export async function deployCafeContainer(cafe, settings, env, { dryRun = false } = {}) {
  const wrangler = env.TAMPILOKA_CAFE_WRANGLER ?? join(cafe.source, 'packages/cafe-core/node_modules/wrangler/bin/wrangler.js');
  if (!isAbsolute(wrangler) || basename(wrangler) !== 'wrangler.js') throw new Error('TAMPILOKA_CAFE_WRANGLER harus menunjuk entry point Wrangler dengan path absolut.');
  const manifest = await readFile(join(dirname(wrangler), '../package.json'), 'utf8')
    .then(JSON.parse).catch(() => null);
  if (manifest?.name !== 'wrangler' || manifest.version !== '4.154.0') {
    throw new Error(`Gunakan Wrangler 4.154.0 dari lockfile Cafe untuk container ${cafe.environment ?? 'staging'}.`);
  }
  await run('docker', ['info', '--format', '{{.ServerVersion}}'], { stage: 'Periksa daemon Docker', timeoutMs: GIT_TIMEOUT_MS });

  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-build-'));
  try {
    const context = join(directory, 'app');
    await stageCafeBuild(cafe, context);
    await writeFile(join(directory, 'cafe-container.mjs'), cafe.runtime.get('worker.mjs'));
    await writeFile(join(directory, 'wrangler.json'), JSON.stringify(cafeWranglerConfig(cafe, settings.variables, 'app')));
    const logSink = join(directory, 'wrangler-discard.log');
    await symlink('/dev/null', logSink);
    const wranglerEnv = { ...buildEnvironment(), WRANGLER_LOG_PATH: logSink };
    const args = [
      wrangler, 'deploy', '--config', 'wrangler.json', '--no-autoconfig',
      '--tag', cafe.release, '--message', cafe.owner,
    ];
    if (dryRun) {
      await run(process.execPath, [...args, '--dry-run'], { stage: 'Periksa bundle Wrangler Container', cwd: directory, env: wranglerEnv });
      return;
    }
    const runtime = {
      ...wranglerEnv, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    };
    // cat supplies an OS pipe for Wrangler's /dev/stdin reader without creating a secret file.
    await run('/bin/sh', ['-c', 'cat | "$@"', 'tampiloka-cafe-deploy', process.execPath, ...args, '--secrets-file', '/dev/stdin'], {
      stage: 'Build dan deploy Cloudflare POS Container', cwd: directory,
      env: runtime, input: JSON.stringify(settings.secrets),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const initializerVariables = [
  'CAFE_RUNTIME_MODE', 'CAFE_DEMO_DB', 'DATABASE_PROVIDER', 'TAMPILOKA_INITIALIZE_TURSO',
  'TAMPILOKA_PROJECT_ID', 'TAMPILOKA_ORG_ID', 'TAMPILOKA_SERVICE_INSTANCE_ID', 'TAMPILOKA_OUTLET_ID',
  // Set only by the explicit `--allow-weak-table-tokens` deploy flag; not a secret.
  'TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS',
];

/**
 * The deployed revision's initializer only needs the Turso connection and the
 * ownership binding. Media, storage and Identity secrets stay out of its process.
 */
export function cafeWorkerInitializerEnvironment(runtime, variables, secrets) {
  return {
    ...runtime,
    ...Object.fromEntries(initializerVariables.filter((name) => variables[name] !== undefined).map((name) => [name, variables[name]])),
    TURSO_DATABASE_URL: secrets.TURSO_DATABASE_URL,
    TURSO_AUTH_TOKEN: secrets.TURSO_AUTH_TOKEN,
  };
}

/** Build an exact, private Workers release without running Docker or the Next server. */
export async function deployCafeWorker(cafe, settings, env, { dryRun = false, beforeUpload } = {}) {
  const context = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-worker-'));
  try {
    await stageCafeBuild(cafe, context);
    await run('pnpm', ['install', '--frozen-lockfile', '--child-concurrency=2'], {
      cwd: context, stage: 'Pasang dependensi Cafe Workers dari lockfile',
    });
    const wrangler = join(context, 'packages/cafe-core/node_modules/wrangler/bin/wrangler.js');
    const starter = join(context, 'apps/starter');
    const base = JSON.parse(await readFile(join(starter, 'wrangler.pos.jsonc'), 'utf8'));
    const entry = join(context, cafeWorkerEntryPath);
    if (base.main !== 'worker/entry.mjs' || !(await lstat(entry)).isFile()) {
      throw new Error('Konfigurasi Cafe Workers harus memakai entrypoint privat.');
    }
    assertCafeWorkerEntry(await readFile(entry));
    const { TAMPILOKA_INITIALIZE_TURSO, ...variables } = settings.variables;
    const assets = [...cafe.files.keys()].some(path => path.startsWith('public/'));
    const config = {
      name: cafe.worker,
      main: 'worker/entry.mjs',
      compatibility_date: base.compatibility_date,
      compatibility_flags: base.compatibility_flags,
      workers_dev: false,
      preview_urls: false,
      observability: { enabled: false },
      vars: variables,
      define: { 'process.env.TAMPILOKA_CAFE_BUILD_RELEASE': JSON.stringify(cafe.release) },
      ...(assets && { assets: { directory: './worker-assets', binding: 'CAFE_ASSETS', run_worker_first: true } }),
    };
    await writeFile(join(starter, 'wrangler.release.json'), JSON.stringify(config));
    const logSink = join(context, 'wrangler-discard.log');
    await symlink('/dev/null', logSink);
    const runtime = { ...buildEnvironment(), WRANGLER_LOG_PATH: logSink };
    const args = [wrangler, 'deploy', '--config', 'wrangler.release.json', '--no-autoconfig', '--minify'];
    if (dryRun) {
      await run(process.execPath, [...args, '--dry-run'], {
        cwd: starter, env: runtime, stage: 'Periksa bundle Cafe Workers',
      });
      return;
    }
    await run(process.execPath, ['--experimental-strip-types', 'tampiloka-start.mjs', '--initialize-worker-turso'], {
      cwd: context,
      env: cafeWorkerInitializerEnvironment(runtime, settings.variables, settings.secrets),
      stage: 'Verifikasi kepemilikan dan katalog database Cafe Workers',
      reportLine: /^Cafe POS startup failed: [^\r\n]{1,400}$/,
    });
    // Check the target again after the build and database work, immediately before upload.
    await beforeUpload();
    const output = join(context, 'wrangler-deploy.jsonl');
    await run('/bin/sh', ['-c', 'cat | "$@"', 'tampiloka-cafe-workers-deploy', process.execPath,
      ...args, '--tag', cafe.release, '--message', cafe.owner, '--secrets-file', '/dev/stdin'], {
      cwd: starter,
      env: {
        ...runtime, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
        WRANGLER_OUTPUT_FILE_PATH: output,
      },
      input: JSON.stringify(settings.secrets),
      stage: 'Build dan deploy POS Cafe ke Cloudflare Workers',
    });
    return await readCafeWorkerUpload(output, cafe.worker);
  } finally {
    await rm(context, { recursive: true, force: true });
  }
}
