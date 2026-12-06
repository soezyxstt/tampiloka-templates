import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { parseArguments } from '../src/index.mjs';
import { normalizeSite, writeLanding } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { adoptTurso, planTursoDatabase, provisionTurso, runInfisical, verifyExistingTursoGeneration } from '../src/landing/turso-provisioning.mjs';

const plan = {
  environment: 'staging', origin: 'https://kedai.example.test', issuer: 'https://auth-staging.tampiloka.site', organizationId: 'org_test',
  projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d', serviceId: 'svc_cafe_96edeeb4-203b-4c17-bcc1-4bb8861fe33d',
  slug: 'kedai', primaryOutletSlug: 'garut',
};
const outletId = 'out_garut';
const env = {
  TAMPILOKA_TURSO_ORG: 'tampiloka-test', TAMPILOKA_TURSO_GROUP: 'isolated-staging',
  TAMPILOKA_TURSO_PLATFORM_TOKEN: 'fixture-platform-private',
  TAMPILOKA_INFISICAL_DOMAIN: 'https://vault.example.test',
  TAMPILOKA_INFISICAL_PROJECT_ID: 'dbc021cf-7b12-4bb4-ad3c-8518ac0e1b4d',
  TAMPILOKA_INFISICAL_CAFE_PATH: '/outlets/garut',
  TAMPILOKA_INFISICAL_ACCESS_TOKEN: 'fixture.machine.access',
  INFISICAL_TOKEN: 'unrelated-ambient-token',
};
const target = planTursoDatabase(plan, env);
const sqlToken = [
  Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: 'fixture' })).toString('base64url'),
  'synthetic-signature',
].join('.');
const lease = 'TAMPILOKA_TURSO_PROVISION_LOCK';
const receipt = 'TAMPILOKA_TURSO_DATABASE_RECEIPT';
const managedCredentials = 'TAMPILOKA_TURSO_DATABASE_CREDENTIALS';
const meta = {
  DbId: '6e958ef2-079a-48d7-8f64-dcc36c605ad8', Name: target.name,
  Hostname: `${target.name}-${target.organization}.turso.io`, group: target.group,
  block_reads: false, block_writes: false,
};
const regionalMeta = { ...meta, Hostname: meta.Hostname.replace('.turso.io', '.aws-ap-southeast-1.turso.io') };

function recoveryEvidence() {
  return {
    version: 1,
    isolatedPreReceiptFailure: true,
    before: { http: 404, provisioningKeys: [] },
    after: { http: 200, provisioningKeys: [] },
    binding: {
      environment: plan.environment, origin: plan.origin, issuer: plan.issuer,
      organizationId: plan.organizationId, projectId: plan.projectId, serviceId: plan.serviceId,
      outletSlug: plan.primaryOutletSlug, outletId,
      infisicalDomain: env.TAMPILOKA_INFISICAL_DOMAIN, infisicalProjectId: env.TAMPILOKA_INFISICAL_PROJECT_ID,
      infisicalPath: env.TAMPILOKA_INFISICAL_CAFE_PATH,
    },
    database: {
      name: target.name, organization: target.organization, group: target.group,
      hostname: regionalMeta.Hostname, id: regionalMeta.DbId,
    },
  };
}

function fixture(secretPath = env.TAMPILOKA_INFISICAL_CAFE_PATH, selected = target) {
  const scopedEnv = { ...env, TAMPILOKA_INFISICAL_CAFE_PATH: secretPath };
  const state = new Map();
  const calls = [];
  const f = { state, calls, database: null, createMetadata: meta, issuedTokens: 0, lookups: 0 };
  async function run(args, runtime, options = {}) {
    assert.equal(runtime.INFISICAL_TOKEN, env.TAMPILOKA_INFISICAL_ACCESS_TOKEN);
    assert.equal(runtime.TAMPILOKA_TURSO_PLATFORM_TOKEN, undefined);
    assert.deepEqual(args.slice(0, 2), ['secrets-manager', 'secrets']);
    assert.deepEqual(args.slice(3, 11), [
      '--domain', env.TAMPILOKA_INFISICAL_DOMAIN, '--projectId', env.TAMPILOKA_INFISICAL_PROJECT_ID,
      '--env', 'staging', '--path', secretPath,
    ]);
    for (const value of [sqlToken, env.TAMPILOKA_INFISICAL_ACCESS_TOKEN, env.TAMPILOKA_TURSO_PLATFORM_TOKEN]) {
      assert.equal(args.some((arg) => arg.includes(value)), false);
    }
    if (args[2] === 'get') {
      assert.equal(options.collect, true);
      assert.ok(args.includes('--include-imports=false'));
      return JSON.stringify([...state].map(([secretKey, secretValue]) => ({ secretKey, secretValue })));
    }
    if (args[2] === 'create') {
      assert.ok(args.includes('/dev/stdin'));
      const lines = options.input.trimEnd().split('\n');
      assert.equal(lines.length, 1);
      const [key, value] = lines[0].split('=');
      if (key !== lease) assert.ok(state.has(lease));
      if (state.has(key)) throw new Error('fixture create conflict');
      if (f.lateSecretWrite && key === managedCredentials) {
        f.finishWrite = () => state.set(key, value);
        throw new Error('fixture write still pending');
      }
      state.set(key, value);
      if (f.loseSecretResponse && key === managedCredentials) throw new Error('fixture lost response');
      return '';
    }
    assert.equal(args[2], 'delete');
    assert.ok(args.includes(lease));
    state.delete(lease);
    return '';
  }
  async function fetcher(endpoint, init) {
    const url = new URL(endpoint);
    assert.equal(init.redirect, 'error');
    if (url.hostname === f.database?.Hostname) {
      assert.equal(init.headers.authorization, 'Bearer ' + sqlToken);
      assert.equal(url.protocol, 'https:');
      assert.equal(url.pathname, '/v2/pipeline');
      if (f.failProbe) return new Response(null, { status: 502 });
      const { requests: [execute, close] } = JSON.parse(init.body);
      assert.deepEqual(close, { type: 'close' });
      let rows = [];
      if (f.badOwner) rows = execute.stmt.sql.includes('sqlite_master') ? [['tampiloka_cafe_owner']] : [['1', 'different-project']];
      return Response.json({ results: [
        { type: 'ok', response: { result: { rows: rows.map((row) => row.map((value) => ({ value }))) } } },
        { type: 'ok' },
      ] });
    }
    assert.equal(url.hostname, 'api.turso.tech');
    assert.equal(init.headers.authorization, 'Bearer ' + env.TAMPILOKA_TURSO_PLATFORM_TOKEN);
    assert.ok(state.has(lease));
    const collection = `/v1/organizations/${selected.organization}/databases`;
    if (init.method === 'GET') {
      f.lookups++;
      assert.equal(url.pathname, collection + '/' + selected.name);
      if (f.database && f.failLookup) return new Response('fixture-platform-private', { status: 503 });
      return f.database ? Response.json({ database: f.database }) : new Response(null, { status: 404 });
    }
    if (url.pathname === collection) {
      calls.push('create-db');
      assert.deepEqual(JSON.parse(init.body), { name: selected.name, group: selected.group });
      f.database = { ...f.createMetadata };
      if (f.loseCreate) throw new Error('lost response including fixture-platform-private');
      if (f.createStatus) return new Response(null, { status: f.createStatus });
      const { group, ...created } = f.database;
      return Response.json({ database: { ...created, Hostname: f.createResponseHostname ?? created.Hostname } });
    }
    assert.ok(url.pathname.endsWith('/' + selected.name + '/auth/tokens'));
    assert.equal(url.searchParams.get('authorization'), 'full-access');
    calls.push('mint-sql');
    f.issuedTokens++;
    return f.mintResponse?.() ?? Response.json({ jwt: sqlToken });
  }
  f.provision = (runtime = scopedEnv) => provisionTurso(selected, plan, outletId, runtime, { fetcher, run });
  f.adopt = (evidence = recoveryEvidence(), runtime = scopedEnv) =>
    adoptTurso(selected, plan, outletId, evidence, runtime, { fetcher, run });
  f.deps = { fetcher, run };
  return f;
}

test('creates a dedicated database and persists a per-database JWT, then reuses them', async () => {
  const f = fixture();
  assert.match(target.name, /^tl-stg-kedai-[a-f0-9]{20}$/);
  assert.equal(planTursoDatabase({ ...plan, origin: 'https://new.example.test' }, env).name, target.name);
  assert.notEqual(planTursoDatabase({ ...plan, primaryOutletSlug: 'bandung' }, env).name, target.name);
  const credentials = await f.provision();
  assert.deepEqual(credentials, { TURSO_DATABASE_URL: 'libsql://' + meta.Hostname, TURSO_AUTH_TOKEN: sqlToken });
  assert.ok(f.state.has(receipt));
  assert.equal(f.state.has(lease), false);
  assert.deepEqual(JSON.parse(Buffer.from(f.state.get(managedCredentials), 'base64url').toString()), credentials);
  assert.equal(f.state.has('TURSO_AUTH_TOKEN'), false);
  assert.deepEqual(await f.provision({ ...env, ...credentials }), credentials);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
  f.badOwner = true;
  await assert.rejects(f.provision(), /kepemilikan database Turso tidak cocok/);
  assert.ok(f.state.has(managedCredentials));
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('provisions the provider regional hostname for HTTPS and libsql', async () => {
  const f = fixture();
  f.createMetadata = regionalMeta;
  const expectedUrl = 'libsql://' + regionalMeta.Hostname;
  assert.equal((await f.provision()).TURSO_DATABASE_URL, expectedUrl);
  assert.equal((await f.provision()).TURSO_DATABASE_URL, expectedUrl);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

const selectGeneration = (generation = '2') => planTursoDatabase(plan, env, `${outletId}:${generation}`);

test('generation selects a stable database for the exact outlet and provider scope', () => {
  const selected = selectGeneration();
  assert.deepEqual(selectGeneration(), selected);
  assert.notEqual(selected.name, target.name);
  assert.notEqual(selected.name, selectGeneration('3').name);
  for (const [key, value] of Object.entries({
    organizationId: 'org_other', projectId: 'other-project', serviceId: 'other-service',
    primaryOutletSlug: 'other-outlet', issuer: 'https://other.example.test',
  })) {
    assert.notEqual(planTursoDatabase({ ...plan, [key]: value }, env, `${outletId}:2`).name, selected.name, key);
  }
  for (const [key, value] of Object.entries({
    TAMPILOKA_TURSO_ORG: 'other-org', TAMPILOKA_TURSO_GROUP: 'other-group',
    TAMPILOKA_INFISICAL_CAFE_PATH: '/outlets/other',
    TAMPILOKA_INFISICAL_PROJECT_ID: 'cf78566a-50ae-4d43-8c09-3167309d2234',
  })) {
    assert.notEqual(planTursoDatabase(plan, { ...env, [key]: value }, `${outletId}:2`).name, selected.name, key);
  }
  assert.notEqual(planTursoDatabase(plan, env, 'out_other:2').name, selected.name);
  for (const selection of ['', '2', 'out_:2', 'out_garut:', 'out_garut:UPPER', 'out_garut:2\n']) {
    assert.throws(() => planTursoDatabase(plan, env, selection), /--turso-generation harus/);
  }
});

test('a generated receipt can only be reused with its exact selector and cannot overwrite credentials', async () => {
  const selected = selectGeneration();
  const f = fixture(env.TAMPILOKA_INFISICAL_CAFE_PATH, selected);
  f.createMetadata = { ...regionalMeta, Name: selected.name, Hostname: regionalMeta.Hostname.replace(target.name, selected.name) };
  const provision = (selection, options = {}, envOverride = env, id = outletId) =>
    provisionTurso(selection, plan, id, envOverride, { ...f.deps, ...options });
  await assert.rejects(provision(selected, { requireExisting: true }), /Worker aktif memerlukan receipt/);
  await assert.rejects(provision(selected, {}, env, 'out_other'), /berbeda dari rencana/);
  assert.equal(f.state.size, 0);
  assert.equal(f.lookups, 0);
  const generated = await f.provision();
  assert.equal(generated.tursoDatabaseId, f.createMetadata.DbId);
  assert.equal(generated.TURSO_DATABASE_URL, 'libsql://' + f.createMetadata.Hostname);
  const saved = [...f.state];
  const receiptValue = JSON.parse(Buffer.from(f.state.get(receipt), 'base64url').toString());
  assert.deepEqual(receiptValue.binding, [...selected.binding, outletId, selected.organization, selected.group,
    selected.name, ...selected.scope, selected.generation]);
  const lookups = f.lookups;
  for (const selection of [target, selectGeneration('3')]) {
    await assert.rejects(provision(selection), /Receipt Turso tidak cocok/);
    assert.deepEqual([...f.state], saved);
  }
  assert.equal(f.lookups, lookups);
  await assert.rejects(f.adopt(), /adopt-turso hanya menerima target Turso standar/);
  assert.deepEqual(await provision(selectGeneration(), { requireExisting: true }), generated);
  assert.deepEqual([...f.state].sort(), saved.sort());
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('verifyExistingTursoGeneration proves the exact generation without contacting Turso or mutating Infisical', async () => {
  const selected = selectGeneration();
  const f = fixture(env.TAMPILOKA_INFISICAL_CAFE_PATH, selected);
  f.createMetadata = { ...regionalMeta, Name: selected.name, Hostname: regionalMeta.Hostname.replace(target.name, selected.name) };
  const verify = (selection = selected, id = outletId, runtime = env) =>
    verifyExistingTursoGeneration(selection, id, runtime, { run: f.deps.run });

  // No receipt yet: an active target must fail closed instead of creating a database.
  await assert.rejects(verify(), /Receipt Turso untuk generasi ini belum tersimpan/);
  assert.equal(f.state.size, 0);
  assert.deepEqual(f.calls, []);
  assert.equal(f.lookups, 0);
  // A standard (non-generation) target and a foreign outlet are not provable.
  await assert.rejects(verify(target), /memerlukan target --turso-generation/);
  await assert.rejects(verify(selected, 'out_other'), /berbeda dari rencana --turso-generation/);
  assert.equal(f.state.size, 0);

  await f.provision();
  const saved = [...f.state];
  const calls = [...f.calls];
  const lookups = f.lookups;
  assert.deepEqual(await verify(), {
    tursoDatabaseName: selected.name, tursoDatabaseGeneration: '2',
    tursoDatabaseId: f.createMetadata.DbId, outletId,
  });
  assert.deepEqual([...f.state], saved);
  assert.deepEqual(f.calls, calls);
  assert.equal(f.lookups, lookups);

  // A different generation cannot reuse this receipt, and creates/mints nothing.
  await assert.rejects(verify(selectGeneration('3')), /Receipt Turso tidak cocok/);
  assert.deepEqual([...f.state], saved);
  assert.deepEqual(f.calls, calls);
  assert.equal(f.lookups, lookups);

  // Receipt without its stored credentials (or with a URL for another
  // database) is not proof enough for an active target.
  f.state.delete(managedCredentials);
  await assert.rejects(verify(), /Kredensial Turso untuk generasi ini belum tersimpan/);
  f.state.set(managedCredentials, Buffer.from(JSON.stringify({
    TURSO_DATABASE_URL: 'libsql://other.turso.io', TURSO_AUTH_TOKEN: sqlToken,
  })).toString('base64url'));
  await assert.rejects(verify(), /tidak cocok dengan receipt generasi ini/);
  assert.deepEqual(f.calls, calls);
  assert.equal(f.lookups, lookups);
});

test('blocks a new generation when the outlet already holds a different receipt or separate credentials', async () => {
  const f = fixture();
  const selected = selectGeneration();
  await f.provision();
  const saved = [...f.state];
  const lookups = f.lookups;
  const provision = () => provisionTurso(selected, plan, outletId, env, f.deps);
  await assert.rejects(provision(), /Receipt Turso tidak cocok/);
  assert.deepEqual([...f.state], saved);
  f.state.clear();
  f.state.set('TURSO_DATABASE_URL', 'libsql://other.turso.io');
  await assert.rejects(provision(), /kredensial Turso yang disiapkan terpisah/);
  assert.deepEqual([...f.state], [['TURSO_DATABASE_URL', 'libsql://other.turso.io']]);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
  assert.equal(f.lookups, lookups);
});

test('does not choose another generation after an uncertain create or adopt its unreceipted name', async () => {
  const selected = selectGeneration();
  const f = fixture(env.TAMPILOKA_INFISICAL_CAFE_PATH, selected);
  f.createMetadata = { ...regionalMeta, Name: selected.name, Hostname: regionalMeta.Hostname.replace(target.name, selected.name) };
  f.createStatus = 503;
  await assert.rejects(f.provision(), /HTTP 503.*TAMPILOKA_TURSO_PROVISION_LOCK dipertahankan/);
  for (const selection of [selected, selectGeneration('3'), target]) {
    await assert.rejects(provisionTurso(selection, plan, outletId, env, f.deps), /Folder sedang ditahan/);
  }
  f.state.delete(lease); // Operator has verified the provider request settled.
  await assert.rejects(f.provision(), /sudah ada tanpa receipt/);
  assert.deepEqual(f.calls, ['create-db']);
  assert.equal(f.state.size, 0);
});

test('rejects unsafe Turso authorities before writing a receipt or minting', async () => {
  for (const Hostname of [
    'turso.io', 'not-turso.io', 'db.turso.io.example.test', 'db.turso.io.',
    'db..turso.io', 'db.-region.turso.io', 'db.region-.turso.io', 'db.re_gion.turso.io',
    'db.é.turso.io', 'db.\tregion.turso.io', 'db.region\n.turso.io', 'db.region.turso.io\n',
    `${'a'.repeat(64)}.turso.io`, `${('a'.repeat(63) + '.').repeat(4)}turso.io`,
    'https://' + regionalMeta.Hostname, 'libsql://' + regionalMeta.Hostname,
    'http://' + regionalMeta.Hostname, '//' + regionalMeta.Hostname,
    regionalMeta.Hostname + ':443', regionalMeta.Hostname + '/',
    regionalMeta.Hostname + '/%2e', regionalMeta.Hostname + '?', regionalMeta.Hostname + '#',
    'user@' + regionalMeta.Hostname, 'evil.example\\@' + regionalMeta.Hostname,
    'db%2eregion.turso.io', [regionalMeta.Hostname],
  ]) {
    const f = fixture();
    f.createMetadata = { ...regionalMeta, Hostname };
    await assert.rejects(f.provision(), /grup, atau hostname tidak cocok/, JSON.stringify(Hostname));
    assert.equal(f.state.size, 0);
    assert.deepEqual(f.calls, ['create-db']);
  }
});

test('recovers a database created before receipt only from explicit evidence and mints once on normal retry', async () => {
  const f = fixture();
  f.createMetadata = regionalMeta;
  // Turso committed the create but the first CLI rejected its response before storing a receipt.
  f.createResponseHostname = 'https://' + regionalMeta.Hostname;
  await assert.rejects(f.provision(), /grup, atau hostname tidak cocok/);
  assert.equal(f.state.size, 0);
  await assert.rejects(f.provision(), /sudah ada tanpa receipt/);
  assert.deepEqual(f.calls, ['create-db']);
  assert.deepEqual(await f.adopt(), { tursoDatabaseName: target.name, tursoDatabaseId: regionalMeta.DbId });
  assert.deepEqual([...f.state.keys()], [receipt]);
  assert.equal(f.issuedTokens, 0);
  const recorded = f.state.get(receipt);
  await assert.rejects(f.adopt(), /folder tanpa receipt/);
  assert.equal(f.state.get(receipt), recorded);
  const credentials = await f.provision();
  assert.equal(credentials.TURSO_DATABASE_URL, 'libsql://' + regionalMeta.Hostname);
  assert.deepEqual(await f.provision(), credentials);
  assert.equal(f.state.get(receipt), recorded);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('rejects recovery evidence for a different target or without the observed isolated transition', async () => {
  const f = fixture();
  f.database = regionalMeta;
  for (const mutate of [
    (evidence) => { evidence.database.group = 'other-group'; },
    (evidence) => { evidence.database.organization = 'other-org'; },
    (evidence) => { evidence.database.name = 'other-name'; },
    (evidence) => { evidence.binding.projectId = 'other-project'; },
    (evidence) => { evidence.binding.outletSlug = 'other-outlet'; },
    (evidence) => { evidence.binding.outletId = 'out_other'; },
    (evidence) => { evidence.binding.infisicalPath = '/outlets/other'; },
    (evidence) => { evidence.before.http = 200; },
    (evidence) => { evidence.after.provisioningKeys = [managedCredentials]; },
    (evidence) => { evidence.isolatedPreReceiptFailure = false; },
  ]) {
    const evidence = recoveryEvidence();
    mutate(evidence);
    await assert.rejects(f.adopt(evidence), /Bukti pemulihan Turso tidak cocok/);
    assert.equal(f.state.size, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('rejects recovery when the current database is missing or differs from the recorded ID, group, or hostname', async () => {
  const f = fixture();
  const otherId = 'cf78566a-50ae-4d43-8c09-3167309d2234';
  const cases = [
    [null, /tidak ditemukan/],
    [{ ...regionalMeta, DbId: otherId }, /berbeda dari bukti/],
    [{ ...regionalMeta, group: 'other-group' }, /grup, atau hostname tidak cocok/],
    [{ ...regionalMeta, Hostname: meta.Hostname }, /berbeda dari bukti/],
    [{ ...regionalMeta, block_writes: undefined }, /berbeda dari bukti/],
  ];
  for (const [database, error] of cases) {
    f.database = database;
    await assert.rejects(f.adopt(), error);
    assert.equal(f.state.size, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('rejects adoption of partial outlet state without changing any existing key', async () => {
  const f = fixture();
  f.database = regionalMeta;
  for (const key of [receipt, managedCredentials, 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', lease]) {
    f.state.set(key, 'existing');
    await assert.rejects(f.adopt(), key === lease ? /Folder sedang ditahan/ : /folder tanpa receipt/);
    assert.deepEqual([...f.state], [[key, 'existing']]);
    f.state.clear();
  }
  await assert.rejects(f.adopt(recoveryEvidence(), { ...env, TURSO_AUTH_TOKEN: sqlToken }), /tanpa kredensial SQL terpisah/);
  assert.deepEqual(f.calls, []);
});

test('adopt-turso uses the live Core outlet and writes only an Infisical receipt', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-turso-adoption-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeLanding(directory, normalizeSite({
    name: 'Kedai Test', outlets: [{ slug: plan.primaryOutletSlug, name: 'Gerai Garut' }],
  }));
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({
    projectId: plan.projectId, slug: plan.slug, template: 'cafe',
  }));
  await mkdir(join(directory, 'config'));
  await writeFile(join(directory, 'config/storage.json'), '{"database":"turso"}');
  const evidencePath = join(directory, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(recoveryEvidence()));
  const argv = ['adopt-turso', '--dir', directory, '--org', plan.organizationId,
    '--domain', new URL(plan.origin).hostname, '--evidence', evidencePath, '--yes'];
  assert.throws(() => parseArguments([...argv, '--provision-turso']), /tidak berlaku/);
  const { command, options } = parseArguments(argv);
  assert.equal(command, 'adopt-turso');
  const f = fixture();
  f.database = regionalMeta;
  const clientId = 'tampiloka-landing-' + plan.projectId;
  const redirectUri = plan.origin + '/auth/callback';
  let coreOutletId = 'out_other';
  const invoke = () => deployLanding({ ...options, adoptTurso: true }, {
    env: {
      ...env, CLIENT_LANDING_PROVISIONING_KEY: 'fixture-provisioning-key', TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'fixture-admin-token',
      TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'example.test', TAMPILOKA_IDENTITY_URL: plan.issuer,
    },
    infisical: f.deps.run,
    async fetcher(endpoint, init) {
      const url = new URL(endpoint);
      if (url.origin !== plan.issuer) return f.deps.fetcher(endpoint, init);
      assert.equal(init.method, 'GET');
      assert.equal(url.searchParams.get('primaryOutletSlug'), plan.primaryOutletSlug);
      return Response.json({ ...plan, clientId, redirectUri, outletId: coreOutletId, registered: false, serviceType: 'cafe' });
    },
  });
  await assert.rejects(invoke(), /Bukti pemulihan Turso tidak cocok/);
  assert.equal(f.state.size, 0);
  coreOutletId = outletId;
  const result = await invoke();
  assert.equal(result.command, 'adopt-turso');
  assert.equal(result.outletId, outletId);
  assert.equal(result.tursoDatabaseId, regionalMeta.DbId);
  assert.deepEqual([...f.state.keys()], [receipt]);
  assert.deepEqual(f.calls, []);
});

test('atomic Infisical lock admits one concurrent provisioner and a lost secret-write response is recoverable', async () => {
  const f = fixture();
  f.loseSecretResponse = true;
  const results = await Promise.allSettled([f.provision(), f.provision()]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = results.find(({ status }) => status === 'rejected');
  assert.match(rejected.reason.message, /TAMPILOKA_TURSO_PROVISION_LOCK/);
  assert.equal(JSON.parse(Buffer.from(f.state.get(managedCredentials), 'base64url').toString()).TURSO_AUTH_TOKEN, sqlToken);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('resumes a failed read after receipt before any token mint was attempted', async () => {
  const f = fixture();
  f.failLookup = true;
  await assert.rejects(f.provision(), (error) =>
    /HTTP 503/.test(error.message) && !error.message.includes(env.TAMPILOKA_TURSO_PLATFORM_TOKEN));
  assert.ok(f.state.has(receipt));
  assert.equal(f.state.has(lease), false);
  assert.equal(f.state.has(managedCredentials), false);
  assert.deepEqual(f.calls, ['create-db']);
  f.failLookup = false;
  assert.equal((await f.provision()).TURSO_AUTH_TOKEN, sqlToken);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

for (const status of [502, 503, 504]) {
  test(`keeps the lock when Turso commits a mint before a gateway returns HTTP ${status}`, async () => {
    const f = fixture();
    f.mintResponse = () => new Response('fixture-platform-private', { status });
    await assert.rejects(f.provision(), (error) => error.message.includes(`HTTP ${status}`) &&
      /TAMPILOKA_TURSO_PROVISION_LOCK dipertahankan/.test(error.message) &&
      !error.message.includes(env.TAMPILOKA_TURSO_PLATFORM_TOKEN));
    assert.ok(f.state.has(receipt));
    assert.equal(f.state.has(managedCredentials), false);
    await assert.rejects(f.provision(), /Folder sedang ditahan/);
    assert.equal(f.issuedTokens, 1);
    assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
  });
}

for (const [label, body] of [['missing JWT', {}], ['invalid JWT', { jwt: 'fixture.invalid.token' }]]) {
  test(`keeps the lock when a successful mint response has a ${label}`, async () => {
    const f = fixture();
    f.mintResponse = () => Response.json(body);
    await assert.rejects(f.provision(), (error) => /format token database yang tidak valid/.test(error.message) &&
      /TAMPILOKA_TURSO_PROVISION_LOCK dipertahankan/.test(error.message) &&
      !error.message.includes('fixture.invalid.token'));
    assert.ok(f.state.has(receipt));
    assert.equal(f.state.has(managedCredentials), false);
    await assert.rejects(f.provision(), /Folder sedang ditahan/);
    assert.equal(f.issuedTokens, 1);
    assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
  });
}

test('fails closed for an unknown database, including a request interrupted before its receipt', async () => {
  const f = fixture();
  f.loseCreate = true;
  await assert.rejects(f.provision(), (error) =>
    /hasilnya belum pasti/.test(error.message) && !error.message.includes(env.TAMPILOKA_TURSO_PLATFORM_TOKEN));
  await assert.rejects(f.provision(), /Folder sedang ditahan/);
  f.state.delete(lease); // Simulate documented operator reconciliation after the request settled.
  await assert.rejects(f.provision(), /sudah ada tanpa receipt/);
  assert.deepEqual(f.calls, ['create-db']);
  assert.equal(f.state.size, 0);
});

test('retains the lease while a secret write may still complete remotely', async () => {
  const f = fixture();
  f.lateSecretWrite = true;
  await assert.rejects(f.provision(), /TAMPILOKA_TURSO_PROVISION_LOCK dipertahankan/);
  await assert.rejects(f.provision(), /Folder sedang ditahan/);
  assert.equal(f.state.has(managedCredentials), false);
  f.finishWrite();
  f.state.delete(lease); // Operator has verified the deferred write finished.
  assert.equal((await f.provision()).TURSO_AUTH_TOKEN, sqlToken);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('reuses the saved token after a transient database connectivity failure', async () => {
  const f = fixture();
  f.failProbe = true;
  await assert.rejects(f.provision(), /Periksa akses dan kepemilikan database Turso gagal \(HTTP 502\)/);
  assert.ok(f.state.has(managedCredentials));
  f.failProbe = false;
  assert.equal((await f.provision()).TURSO_AUTH_TOKEN, sqlToken);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('rejects a replaced database or mismatched folder binding without minting or overwriting credentials', async () => {
  const f = fixture();
  const credentials = await f.provision();
  f.database.DbId = 'cf78566a-50ae-4d43-8c09-3167309d2234';
  await assert.rejects(f.provision(), /Receipt Turso tidak cocok/);
  await assert.rejects(f.provision({ ...env, TURSO_DATABASE_URL: 'libsql://unrelated.turso.io' }), /Nilai runtime TURSO_DATABASE_URL tidak cocok/);
  assert.deepEqual(JSON.parse(Buffer.from(f.state.get(managedCredentials), 'base64url').toString()), credentials);
  assert.deepEqual(f.calls, ['create-db', 'mint-sql']);
});

test('rejects a copied receipt and credentials when only the Infisical folder changes', async () => {
  const original = fixture();
  await original.provision();
  const other = fixture('/outlets/copied');
  other.database = original.database;
  for (const [key, value] of original.state) other.state.set(key, value);
  await assert.rejects(other.provision(), /Receipt Turso tidak cocok/);
  assert.deepEqual([...other.state], [...original.state]);
  assert.deepEqual(other.calls, []);
});

test('timeout waits for the pipe and delayed Infisical child to terminate', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux process group inspection');
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-infisical-child-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = join(directory, 'started');
  const late = join(directory, 'late');
  const syntheticInput = 'FIXTURE=sentinel-only\n';
  await writeFile(join(directory, 'infisical'), `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
if (readFileSync('/dev/stdin', 'utf8') !== 'FIXTURE=sentinel-only\\n') process.exit(2);
const group = Number(readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[2]);
writeFileSync(process.env.FIXTURE_STARTED, JSON.stringify({ pid: process.pid, group }));
process.on('SIGTERM', () => {});
setTimeout(() => writeFileSync(process.env.FIXTURE_LATE, 'late'), 9000);
`, { mode: 0o700 });
  await assert.rejects(runInfisical([], {
    PATH: [directory, process.env.PATH].join(delimiter), FIXTURE_STARTED: started, FIXTURE_LATE: late,
  }, { input: syntheticInput, timeout: 2000 }), (error) =>
    /Waktu Infisical CLI habis/.test(error.message) && !error.message.includes(syntheticInput.trim()));
  const { pid, group } = JSON.parse(await readFile(started, 'utf8'));
  assert.ok(pid > 1 && group > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
  await assert.rejects(readFile(late), { code: 'ENOENT' });
});

test('documented Infisical invocation keeps dummy access tokens out of shell traces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-infisical-docs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const docs = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const command = docs.match(/```sh\n(\(\n  set \+x\n[\s\S]*?\n\))\n```/)?.[1];
  assert.ok(command);
  await writeFile(join(directory, 'infisical'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const separator = args.indexOf('--');
if (args[0] !== 'run' || !args.includes('--log-level=error') || separator < 0 ||
  process.env.DEBUG || process.env.INFISICAL_LOG_LEVEL || process.env.NODE_OPTIONS ||
  process.env.INFISICAL_TOKEN !== 'marker-fixture-only') process.exit(2);
const child = spawnSync(args[separator + 1], args.slice(separator + 2), {
  env: { ...process.env, DEBUG: 'verbose', NODE_OPTIONS: 'marker-dummy-node-option' }, stdio: 'inherit',
});
process.exit(child.status ?? 3);
`, { mode: 0o700 });
  await writeFile(join(directory, 'tampiloka'), '#!/bin/sh\ntest -z "$DEBUG" && test -z "$NODE_OPTIONS"\n', { mode: 0o700 });
  const result = spawnSync('/bin/bash', ['-x', '-c', command], {
    env: {
      PATH: [directory, process.env.PATH].join(delimiter), TAMPILOKA_INFISICAL_ACCESS_TOKEN: 'marker-fixture-only',
      DEBUG: 'verbose', INFISICAL_LOG_LEVEL: 'trace', NODE_OPTIONS: 'marker-dummy-node-option',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.includes('marker-'), false);
  assert.equal(result.stderr.includes('marker-'), false);
});
