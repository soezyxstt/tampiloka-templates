import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { planTursoDatabase, provisionTurso, runInfisical } from '../src/landing/turso-provisioning.mjs';

const plan = {
  environment: 'staging', issuer: 'https://identity.example.test', organizationId: 'org_test',
  projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d', serviceId: 'svc_cafe_test',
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
};

function fixture(secretPath = env.TAMPILOKA_INFISICAL_CAFE_PATH) {
  const scopedEnv = { ...env, TAMPILOKA_INFISICAL_CAFE_PATH: secretPath };
  const state = new Map();
  const calls = [];
  const f = { state, calls, database: null, issuedTokens: 0 };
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
    if (url.hostname === meta.Hostname) {
      assert.equal(init.headers.authorization, 'Bearer ' + sqlToken);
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
    if (init.method === 'GET') {
      if (f.database && f.failLookup) return new Response('fixture-platform-private', { status: 503 });
      return f.database ? Response.json({ database: f.database }) : new Response(null, { status: 404 });
    }
    if (url.pathname.endsWith('/databases')) {
      calls.push('create-db');
      assert.deepEqual(JSON.parse(init.body), { name: target.name, group: target.group });
      f.database = { ...meta };
      if (f.loseCreate) throw new Error('lost response including fixture-platform-private');
      const { group, ...created } = f.database;
      return Response.json({ database: created });
    }
    assert.ok(url.pathname.endsWith('/' + target.name + '/auth/tokens'));
    assert.equal(url.searchParams.get('authorization'), 'full-access');
    calls.push('mint-sql');
    f.issuedTokens++;
    return f.mintResponse?.() ?? Response.json({ jwt: sqlToken });
  }
  f.provision = (runtime = scopedEnv) => provisionTurso(target, plan, outletId, runtime, { fetcher, run });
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
