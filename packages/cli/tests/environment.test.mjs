import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseArguments } from '../src/index.mjs';
import { LANDING_SCOPES, normalizeSite, writeLanding } from '../src/landing/config.mjs';
import { deployLanding } from '../src/landing/deploy.mjs';
import { ENVIRONMENTS, environmentProfile, landingWorkerName, posWorkerName, resolveEnvironment } from '../src/landing/environment.mjs';
import { signInDeployCli } from '../src/landing/identity-auth.mjs';
import { planTursoDatabase, provisionTurso, verifyExistingTursoGeneration, adoptTurso } from '../src/landing/turso-provisioning.mjs';
import { planCafeBackend } from '../src/landing/cafe-container.mjs';
import { cloudflare } from '../src/landing/cloudflare.mjs';
import { cafeWorkerReceipt } from '../src/landing/cafe-worker-proof.mjs';

const stagingIssuer = 'https://auth-staging.tampiloka.site';
const productionIssuer = 'https://auth.tampiloka.site';
const organizationId = 'org_test';

const stagingEnv = {
  TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'clients-staging.example.test',
  TAMPILOKA_IDENTITY_URL: stagingIssuer,
};
const productionEnv = {
  TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX: 'example.test',
  TAMPILOKA_IDENTITY_URL: productionIssuer,
};
const noNetwork = () => assert.fail('Unexpected provider request');

async function project(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-environment-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectId = randomUUID();
  const site = normalizeSite({
    name: 'Kedai', outlets: [{ slug: 'utama', name: 'Outlet Utama' }],
  });
  await writeLanding(directory, site);
  await writeFile(join(directory, 'tampiloka.project.json'), JSON.stringify({ projectId, slug: 'kedai', ...extra }));
  return { directory, projectId, site };
}

// --- Profiles, worker names, resolution guards ---

test('environment profiles expose exact issuers, prefixes, and Infisical slugs', () => {
  assert.equal(ENVIRONMENTS.staging.issuer, stagingIssuer);
  assert.equal(ENVIRONMENTS.production.issuer, productionIssuer);
  assert.equal(ENVIRONMENTS.staging.signInUrl, 'https://staging.tampiloka.site/auth/sign-in');
  assert.equal(ENVIRONMENTS.production.signInUrl, 'https://tampiloka.site/auth/sign-in');
  assert.equal(ENVIRONMENTS.staging.infisicalEnv, 'staging');
  assert.equal(ENVIRONMENTS.production.infisicalEnv, 'prod');
  assert.equal(environmentProfile().id, 'staging');
  assert.throws(() => environmentProfile('prod'), /Environment tidak dikenal: prod\. Gunakan staging atau production\./);
  assert.throws(() => environmentProfile('dev'), /Environment tidak dikenal: dev\./);
  const release = 'a'.repeat(64);
  assert.equal(posWorkerName(release, 'staging'), 'tl-pos-stg-' + 'a'.repeat(32));
  assert.equal(posWorkerName(release, 'production'), 'tl-pos-prd-' + 'a'.repeat(32));
  assert.equal(landingWorkerName('kedai', '0123456789abcdef', 'staging'), 'tl-stg-kedai-0123456789abcdef');
  assert.equal(landingWorkerName('kedai', '0123456789abcdef', 'production'), 'tl-prd-kedai-0123456789abcdef');
  assert.equal(landingWorkerName('kedai', '0123456789abcdef', ENVIRONMENTS.production), 'tl-prd-kedai-0123456789abcdef');
});

test('resolveEnvironment defaults to staging and enforces confirmation and issuer allowlist', () => {
  const resolved = resolveEnvironment(stagingEnv, {});
  assert.equal(resolved.id, 'staging');
  assert.equal(resolved.suffix, 'clients-staging.example.test');
  assert.equal(resolved.issuer, stagingIssuer);
  assert.equal(resolved.otherSuffix, undefined);

  assert.throws(
    () => resolveEnvironment({ ...productionEnv, TAMPILOKA_IDENTITY_URL: stagingIssuer }, { env: 'production', 'confirm-production': true }),
    /TAMPILOKA_IDENTITY_URL tidak cocok dengan environment production\./,
  );
  assert.throws(
    () => resolveEnvironment({ ...stagingEnv, TAMPILOKA_IDENTITY_URL: productionIssuer }, {}),
    /TAMPILOKA_IDENTITY_URL tidak cocok dengan environment staging\./,
  );
  assert.throws(
    () => resolveEnvironment(productionEnv, { env: 'production' }),
    /--env production memerlukan --confirm-production\./,
  );
  assert.throws(
    () => resolveEnvironment(stagingEnv, { env: 'staging', 'confirm-production': true }),
    /--confirm-production hanya berlaku untuk --env production\./,
  );
  assert.throws(() => resolveEnvironment({ /* only staging vars */ ...stagingEnv }, { env: 'production', 'confirm-production': true }),
    /Atur TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX di runtime Infisical production Tampiloka\./);
});

test('resolveEnvironment rejects cross-environment collisions only when both values are present', () => {
  const base = { ...productionEnv, 'confirm-production': undefined };
  assert.throws(
    () => resolveEnvironment({ ...productionEnv, TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'example.test' }, { env: 'production', 'confirm-production': true }),
    /TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX.*TAMPILOKA_STAGING_DOMAIN_SUFFIX.*harus berbeda\./,
  );
  assert.throws(
    () => resolveEnvironment({
      ...productionEnv,
      TAMPILOKA_PRODUCTION_PORTAL_ORIGIN: 'https://app.example.test',
      TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://app.example.test',
    }, { env: 'production', 'confirm-production': true }),
    /TAMPILOKA_PRODUCTION_PORTAL_ORIGIN.*TAMPILOKA_STAGING_PORTAL_ORIGIN.*harus berbeda\./,
  );
  assert.throws(
    () => resolveEnvironment({
      ...productionEnv,
      TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
      TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    }, { env: 'production', 'confirm-production': true }),
    /TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID.*TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID.*harus berbeda\./,
  );
  assert.throws(
    () => resolveEnvironment({
      ...productionEnv,
      TAMPILOKA_CAFE_PRODUCTION_ORIGIN: 'https://pos.example.test',
      TAMPILOKA_CAFE_STAGING_ORIGIN: 'https://pos.example.test',
    }, { env: 'production', 'confirm-production': true }),
    /TAMPILOKA_CAFE_PRODUCTION_ORIGIN.*TAMPILOKA_CAFE_STAGING_ORIGIN.*harus berbeda\./,
  );
  // Absent other-environment vars are normal single-environment runtimes.
  const ok = resolveEnvironment({ ...productionEnv, TAMPILOKA_PRODUCTION_PORTAL_ORIGIN: 'https://app.example.test' },
    { env: 'production', 'confirm-production': true });
  assert.equal(ok.portalOrigin, 'https://app.example.test');
  assert.equal(base.TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX, 'example.test');
});

// --- Parser ---

test('parser accepts --env only for deploy commands and validates values', () => {
  assert.equal(parseArguments(['deploy', '--org', organizationId]).options.env, undefined);
  assert.equal(parseArguments(['deploy', '--org', organizationId, '--env', 'production', '--confirm-production']).options.env, 'production');
  assert.equal(parseArguments(['rollback', '--env', 'staging']).options.env, 'staging');
  assert.equal(parseArguments(['adopt-turso', '--evidence', 'e.json', '--env', 'production', '--confirm-production']).options.env, 'production');

  for (const bad of ['prod', 'dev', 'Production', 'STAGING']) {
    assert.throws(() => parseArguments(['deploy', '--env', bad]), /Environment tidak dikenal/, bad);
  }
  assert.throws(() => parseArguments(['deploy', '--env', 'production']), /--env production memerlukan --confirm-production\./);
  assert.throws(() => parseArguments(['deploy', '--env', 'staging', '--confirm-production']), /hanya berlaku untuk --env production/);
  assert.throws(() => parseArguments(['deploy', '--confirm-production']), /hanya berlaku untuk --env production/);
  assert.throws(() => parseArguments(['deploy', '--env', 'staging', '--env', 'production']), /muncul dua kali/);
  for (const command of ['create', 'doctor', 'list', 'presets']) {
    const args = command === 'create' ? [command, 'kedai'] : [command];
    assert.throws(() => parseArguments([...args, '--env', 'staging']), /tidak berlaku/, command);
    assert.throws(() => parseArguments([...args, '--confirm-production']), /tidak berlaku/, command);
  }
  assert.throws(() => parseArguments(['new-cafe', 'kedai', '--env', 'production', '--confirm-production']), /tidak berlaku/);
});

// --- deployLanding dry-run / preflight isolation ---

test('staging is the default and matches explicit --env staging; production dry-run is prefixed', async (t) => {
  const { directory } = await project(t);
  const options = { dir: directory, org: organizationId, 'dry-run': true, json: true };
  const implicit = await deployLanding(options, { env: stagingEnv, fetcher: noNetwork });
  const explicit = await deployLanding({ ...options, env: 'staging' }, { env: stagingEnv, fetcher: noNetwork });
  assert.deepEqual(explicit, implicit);
  assert.equal(implicit.environment, 'staging');
  assert.match(implicit.worker, /^tl-stg-/);

  const prod = await deployLanding(
    { ...options, env: 'production', 'confirm-production': true },
    { env: productionEnv, fetcher: noNetwork },
  );
  assert.equal(prod.environment, 'production');
  assert.match(prod.worker, /^tl-prd-/);
  assert.equal(prod.origin, 'https://kedai.example.test');
  assert.equal(prod.issuer, productionIssuer);
});

test('production without confirmation fails in deployLanding before any provider call', async (t) => {
  const { directory } = await project(t);
  let calls = 0; let signIns = 0;
  const deps = {
    env: productionEnv,
    fetcher: () => { calls++; assert.fail('provider must not be called'); },
    signIn: () => { signIns++; assert.fail('browser must not open'); },
  };
  await assert.rejects(
    deployLanding({ dir: directory, org: organizationId, 'dry-run': true, env: 'production' }, deps),
    /--env production memerlukan --confirm-production\./,
  );
  assert.equal(calls, 0);
  assert.equal(signIns, 0);
});

test('cross-environment issuers reject before any provider or browser activity', async (t) => {
  const { directory } = await project(t);
  let calls = 0; let signIns = 0;
  const deps = (env) => ({
    env,
    fetcher: () => { calls++; assert.fail('provider must not be called'); },
    signIn: () => { signIns++; assert.fail('browser must not open'); },
  });
  await assert.rejects(
    deployLanding({ dir: directory, org: organizationId, 'dry-run': true, env: 'production', 'confirm-production': true },
      deps({ ...productionEnv, TAMPILOKA_IDENTITY_URL: stagingIssuer })),
    /TAMPILOKA_IDENTITY_URL tidak cocok dengan environment production\./,
  );
  await assert.rejects(
    deployLanding({ dir: directory, org: organizationId, 'dry-run': true },
      deps({ ...stagingEnv, TAMPILOKA_IDENTITY_URL: productionIssuer })),
    /TAMPILOKA_IDENTITY_URL tidak cocok dengan environment staging\./,
  );
  assert.equal(calls, 0);
  assert.equal(signIns, 0);
});

test('production with only staging variables rejects naming the production suffix variable', async (t) => {
  const { directory } = await project(t);
  await assert.rejects(
    deployLanding(
      { dir: directory, org: organizationId, 'dry-run': true, env: 'production', 'confirm-production': true },
      { env: stagingEnv, fetcher: noNetwork },
    ),
    /TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX/,
  );
});

test('domain suffix guards reject nested cross-environment suffixes and wrong labels', async (t) => {
  const { directory } = await project(t);
  const nested = {
    ...productionEnv,
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test',
  };
  await assert.rejects(
    deployLanding(
      { dir: directory, org: organizationId, 'dry-run': true, domain: 'kedai.staging.example.test', env: 'production', 'confirm-production': true },
      { env: nested, fetcher: noNetwork },
    ),
    /bukan suffix staging/,
  );
  // Staging domain under the production suffix only: rejected by the suffix rule.
  await assert.rejects(
    deployLanding(
      { dir: directory, org: organizationId, 'dry-run': true, domain: 'kedai.example.test' },
      { env: { ...stagingEnv, TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test' }, fetcher: noNetwork },
    ),
    /suffix staging/,
  );
  // Production domain carrying an exact staging label under the prod suffix.
  await assert.rejects(
    deployLanding(
      { dir: directory, org: organizationId, 'dry-run': true, domain: 'staging.example.test', env: 'production', 'confirm-production': true },
      { env: productionEnv, fetcher: noNetwork },
    ),
    /Label staging tidak diizinkan untuk domain production\./,
  );
  // Staging domain carrying an exact production label under the staging suffix.
  await assert.rejects(
    deployLanding(
      { dir: directory, org: organizationId, 'dry-run': true, domain: 'production.clients-staging.example.test' },
      { env: stagingEnv, fetcher: noNetwork },
    ),
    /Label production tidak diizinkan untuk domain staging\./,
  );
});

test('collision variables reject in deployLanding before provider calls', async (t) => {
  const { directory } = await project(t);
  let calls = 0;
  const deps = (env) => ({ env, fetcher: () => { calls++; assert.fail('provider must not be called'); } });
  const options = { dir: directory, org: organizationId, 'dry-run': true, env: 'production', 'confirm-production': true };
  await assert.rejects(deployLanding(options, deps({
    ...productionEnv,
    TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: '2'.repeat(32),
  })), /TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID.*TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID/);
  await assert.rejects(deployLanding(options, deps({
    ...productionEnv,
    TAMPILOKA_PRODUCTION_PORTAL_ORIGIN: 'https://app.example.test',
    TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://app.example.test',
  })), /TAMPILOKA_PRODUCTION_PORTAL_ORIGIN.*TAMPILOKA_STAGING_PORTAL_ORIGIN/);
  await assert.rejects(deployLanding(options, deps({
    ...productionEnv, TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'example.test',
  })), /TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX.*TAMPILOKA_STAGING_DOMAIN_SUFFIX/);
  assert.equal(calls, 0);
});

test('production live runs require explicit --domain and --yes; dry-run does not', async (t) => {
  const { directory } = await project(t);
  let calls = 0;
  const deps = { env: productionEnv, fetcher: () => { calls++; assert.fail('provider must not be called'); } };
  await assert.rejects(
    deployLanding({ dir: directory, org: organizationId, env: 'production', 'confirm-production': true }, deps),
    /--env production memerlukan --domain <hostname> dan --yes\./,
  );
  await assert.rejects(
    deployLanding({ dir: directory, org: organizationId, domain: 'kedai.example.test', env: 'production', 'confirm-production': true }, deps),
    /--env production memerlukan --domain <hostname> dan --yes\./,
  );
  assert.equal(calls, 0);
  const dry = await deployLanding(
    { dir: directory, org: organizationId, 'dry-run': true, env: 'production', 'confirm-production': true }, deps);
  assert.equal(dry.environment, 'production');
});

test('production preflight uses the prod issuer and environment-aware browser sign-in', async (t) => {
  const { directory, projectId } = await project(t);
  const origin = 'https://kedai.example.test';
  let signInOptions;
  let coreCalls = 0;
  const plan = await deployLanding(
    {
      dir: directory, org: organizationId, domain: 'kedai.example.test', preflight: true, json: true,
      env: 'production', 'confirm-production': true,
    },
    {
      env: { ...productionEnv, CLIENT_LANDING_PROVISIONING_KEY: 'fixture-key' },
      async signIn(options) {
        signInOptions = options;
        return { token: 'fixture-token', expiresAt: Date.now() + 900_000 };
      },
      async fetcher(url, options) {
        coreCalls++;
        assert.equal(new URL(url).origin, productionIssuer);
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.authorization, 'Bearer fixture-token');
        return Response.json({
          projectId, organizationId, origin, registered: false, serviceType: 'landing',
          clientId: 'tampiloka-landing-' + projectId, redirectUri: origin + '/auth/callback',
          serviceId: 'svc_landing_' + projectId,
        });
      },
    },
  );
  assert.equal(plan.environment, 'production');
  assert.equal(plan.preflight, true);
  assert.equal(coreCalls, 1);
  assert.equal(signInOptions.issuer, productionIssuer);
  assert.equal(signInOptions.environment, 'production');
  assert.equal(ENVIRONMENTS.production.signInUrl, 'https://tampiloka.site/auth/sign-in');
  assert.equal(ENVIRONMENTS.staging.signInUrl, 'https://staging.tampiloka.site/auth/sign-in');
});

test('deployLanding accepts an injected fake environments map (test seam only)', async (t) => {
  const { directory } = await project(t);
  const fake = 'https://identity.example.test';
  const environments = {
    ...ENVIRONMENTS,
    staging: { ...ENVIRONMENTS.staging, issuer: fake },
  };
  const plan = await deployLanding(
    { dir: directory, org: organizationId, 'dry-run': true },
    { env: { ...stagingEnv, TAMPILOKA_IDENTITY_URL: fake }, fetcher: noNetwork, environments },
  );
  assert.equal(plan.issuer, fake);
  assert.match(plan.worker, /^tl-stg-/);
});

// --- Turso ---

const tursoEnv = {
  TAMPILOKA_TURSO_ORG: 'tampiloka-test', TAMPILOKA_TURSO_GROUP: 'isolated',
  TAMPILOKA_TURSO_PLATFORM_TOKEN: 'fixture-platform-secret',
  TAMPILOKA_INFISICAL_DOMAIN: 'https://vault.example.test',
  TAMPILOKA_INFISICAL_PROJECT_ID: 'dbc021cf-7b12-4bb4-ad3c-8518ac0e1b4d',
  TAMPILOKA_INFISICAL_CAFE_PATH: '/outlets/garut',
  TAMPILOKA_INFISICAL_ACCESS_TOKEN: 'fixture.machine.access',
};
const tursoStagingPlan = {
  environment: 'staging', origin: 'https://kedai.clients-staging.example.test', issuer: stagingIssuer,
  organizationId, projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d',
  serviceId: 'svc_cafe_96edeeb4-203b-4c17-bcc1-4bb8861fe33d', slug: 'kedai', primaryOutletSlug: 'garut',
};
const tursoProductionPlan = {
  ...tursoStagingPlan, environment: 'production', origin: 'https://kedai.example.test', issuer: productionIssuer,
};
const sqlToken = [
  Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: 'fixture' })).toString('base64url'),
  'synthetic-signature',
].join('.');

test('planTursoDatabase prefixes database names per environment', () => {
  const staging = planTursoDatabase(tursoStagingPlan, tursoEnv);
  assert.match(staging.name, /^tl-stg-kedai-[a-f0-9]{20}$/);
  assert.equal(staging.binding[0], 'staging');
  assert.equal(staging.environment, 'staging');
  const production = planTursoDatabase(tursoProductionPlan, tursoEnv);
  assert.match(production.name, /^tl-prd-kedai-[a-f0-9]{20}$/);
  assert.equal(production.binding[0], 'production');
  assert.equal(production.environment, 'production');
  assert.notEqual(production.name, staging.name);
});

function tursoHarness(target, expectedInfisicalEnv, state = new Map()) {
  const captured = [];
  let database = null;
  const meta = {
    DbId: '6e958ef2-079a-48d7-8f64-dcc36c605ad8', Name: target.name,
    Hostname: `${target.name}-${target.organization}.turso.io`, group: target.group,
    block_reads: false, block_writes: false,
  };
  async function run(args, _runtime, options = {}) {
    captured.push([...args]);
    const idx = args.indexOf('--env');
    assert.equal(args[idx + 1], expectedInfisicalEnv);
    if (args[2] === 'get') {
      return JSON.stringify([...state].map(([secretKey, secretValue]) => ({ secretKey, secretValue })));
    }
    if (args[2] === 'create') {
      const line = options.input.trimEnd();
      const sep = line.indexOf('=');
      state.set(line.slice(0, sep), line.slice(sep + 1));
      return '';
    }
    assert.equal(args[2], 'delete');
    state.delete('TAMPILOKA_TURSO_PROVISION_LOCK');
    return '';
  }
  async function fetcher(url, init = {}) {
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.turso.tech') {
      return Response.json({ results: [
        { type: 'ok', response: { result: { rows: [] } } },
        { type: 'ok' },
      ] });
    }
    const method = init.method || 'GET';
    if (method === 'GET') {
      return database ? Response.json({ database }) : new Response(null, { status: 404 });
    }
    if (parsed.pathname.endsWith('/databases')) {
      database = { ...meta };
      const { group, ...created } = database;
      return Response.json({ database: created });
    }
    return Response.json({ jwt: sqlToken });
  }
  return { state, captured, run, fetcher, meta, setDatabase: (value) => { database = value; } };
}

test('provisionTurso captures the Infisical slug per environment', async () => {
  for (const [plan, slug, prefix] of [
    [tursoStagingPlan, 'staging', /^tl-stg-/],
    [tursoProductionPlan, 'prod', /^tl-prd-/],
  ]) {
    const target = planTursoDatabase(plan, tursoEnv);
    assert.match(target.name, prefix);
    const harness = tursoHarness(target, slug);
    const credentials = await provisionTurso(target, plan, 'out_garut', tursoEnv, harness);
    assert.equal(credentials.TURSO_AUTH_TOKEN, sqlToken);
    assert.ok(harness.captured.length > 0);
    assert.ok(harness.captured.every((args) => args[args.indexOf('--env') + 1] === slug));
  }
});

test('generation receipts are rejected across environments and accepted in their own', async () => {
  const stagingTarget = planTursoDatabase(tursoStagingPlan, tursoEnv, 'out_garut:2');
  const productionTarget = planTursoDatabase(tursoProductionPlan, tursoEnv, 'out_garut:2');

  const shared = new Map();
  const stagingHarness = tursoHarness(stagingTarget, 'staging', shared);
  await provisionTurso(stagingTarget, tursoStagingPlan, 'out_garut', tursoEnv, stagingHarness);
  const prodRun = tursoHarness(productionTarget, 'prod', shared).run;
  await assert.rejects(
    verifyExistingTursoGeneration(productionTarget, 'out_garut', tursoEnv, { run: prodRun }),
    /Receipt Turso tidak cocok/,
  );

  const prodHarness = tursoHarness(productionTarget, 'prod');
  await provisionTurso(productionTarget, tursoProductionPlan, 'out_garut', tursoEnv, prodHarness);
  const verified = await verifyExistingTursoGeneration(productionTarget, 'out_garut', tursoEnv, { run: prodHarness.run });
  assert.equal(verified.tursoDatabaseName, productionTarget.name);
  assert.equal(verified.tursoDatabaseGeneration, '2');
});

function adoptEvidence(plan, target, meta) {
  return {
    version: 1,
    isolatedPreReceiptFailure: true,
    before: { http: 404, provisioningKeys: [] },
    after: { http: 200, provisioningKeys: [] },
    binding: {
      environment: plan.environment, origin: plan.origin, issuer: plan.issuer,
      organizationId: plan.organizationId, projectId: plan.projectId, serviceId: plan.serviceId,
      outletSlug: plan.primaryOutletSlug, outletId: 'out_garut',
      infisicalDomain: tursoEnv.TAMPILOKA_INFISICAL_DOMAIN,
      infisicalProjectId: tursoEnv.TAMPILOKA_INFISICAL_PROJECT_ID,
      infisicalPath: tursoEnv.TAMPILOKA_INFISICAL_CAFE_PATH,
    },
    database: {
      name: target.name, organization: target.organization, group: target.group,
      hostname: meta.Hostname, id: meta.DbId,
    },
  };
}

test('adoptTurso accepts production evidence (CLI id + prod slug) and rejects staging evidence', async () => {
  const prodTarget = planTursoDatabase(tursoProductionPlan, tursoEnv);
  const harness = tursoHarness(prodTarget, 'prod');
  harness.setDatabase({ ...harness.meta });
  const evidence = adoptEvidence(tursoProductionPlan, prodTarget, harness.meta);
  const adopted = await adoptTurso(prodTarget, tursoProductionPlan, 'out_garut', evidence, tursoEnv, harness);
  assert.deepEqual(adopted, { tursoDatabaseName: prodTarget.name, tursoDatabaseId: harness.meta.DbId });

  // CLI-id mismatch alone (binding.environment staging under a prod plan) fails closed.
  const harness2 = tursoHarness(prodTarget, 'prod');
  harness2.setDatabase({ ...harness2.meta });
  const wrongEnv = adoptEvidence(tursoProductionPlan, prodTarget, harness2.meta);
  wrongEnv.binding.environment = 'staging';
  await assert.rejects(
    adoptTurso(prodTarget, tursoProductionPlan, 'out_garut', wrongEnv, tursoEnv, harness2),
    /Bukti pemulihan Turso tidak cocok/,
  );
  assert.equal(harness2.state.size, 0);

  // Full staging evidence (staging name + binding) under a production plan also fails.
  const stagingTarget = planTursoDatabase(tursoStagingPlan, tursoEnv);
  const stagingHarness = tursoHarness(stagingTarget, 'staging');
  const stagingEvidence = adoptEvidence(tursoStagingPlan, stagingTarget, stagingHarness.meta);
  const harness3 = tursoHarness(prodTarget, 'prod');
  harness3.setDatabase({ ...harness3.meta });
  await assert.rejects(
    adoptTurso(prodTarget, tursoProductionPlan, 'out_garut', stagingEvidence, tursoEnv, harness3),
    /Bukti pemulihan Turso tidak cocok/,
  );
  assert.equal(harness3.state.size, 0);
});

// --- Cafe backend, Cloudflare binding, receipts ---

async function cafeFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-environment-cafe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'tampiloka-cafe');
  const projectDir = join(directory, 'client');
  const put = async (root, path, content) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  };
  await put(source, 'package.json', { name: 'tampiloka-cafe' });
  await put(source, 'apps/starter/app/api/v1/deployment/route.ts', 'export {}');
  await put(source, 'packages/cafe-core/routes/api/deployment.ts', 'export const release = process.env.TAMPILOKA_CAFE_BUILD_RELEASE;');
  await put(projectDir, 'config/cafe.json', {
    modules: ['catalog', 'ordering', 'cashier'], venue: { tenantSlug: 'kedai', outletSlug: 'utama' },
  });
  await put(projectDir, 'config/storage.json', { database: 'turso', objectStorage: 's3' });
  await put(projectDir, 'content/menu.json', { source: 'client', sample: false });
  await put(projectDir, 'content/tables.json', []);
  const git = (args) => execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Cafe source']);
  return { directory, projectDir, source, commit: git(['rev-parse', 'HEAD']) };
}

test('planCafeBackend prefixes the POS worker per environment and diverges releases', async (t) => {
  const { projectDir, source, commit } = await cafeFixture(t);
  const options = { 'cafe-source': source, 'cafe-ref': commit };
  const base = {
    projectId: '96edeeb4-203b-4c17-bcc1-4bb8861fe33d', organizationId,
    serviceId: 'svc_cafe_x', slug: 'kedai', primaryOutletSlug: 'utama',
  };
  const stagingPlan = {
    ...base, environment: 'staging', origin: 'https://kedai.clients-staging.example.test', issuer: stagingIssuer,
  };
  const productionPlan = {
    ...base, environment: 'production', origin: 'https://kedai.example.test', issuer: productionIssuer,
  };
  const staging = await planCafeBackend(projectDir, options, stagingPlan, null, 'https://portal.example.test');
  const production = await planCafeBackend(projectDir, options, productionPlan, null, 'https://portal.example.test');
  assert.match(staging.worker, /^tl-pos-stg-[a-f0-9]{32}$/);
  assert.match(production.worker, /^tl-pos-prd-[a-f0-9]{32}$/);
  assert.notEqual(production.release, staging.release);
  assert.equal(production.environment, 'production');
  assert.equal(staging.environment, 'staging');
});

const cfProjectId = '99999999-9999-4999-8999-999999999999';
async function currentOwned(environment, service) {
  const worker = environment === 'production' ? 'tl-prd-test' : 'tl-stg-test';
  const domain = environment === 'production' ? 'kedai.example.test' : 'kedai.clients-staging.example.test';
  const owner = `Tampiloka landing ${cfProjectId} ${domain}`;
  const release = 'd'.repeat(64);
  const versionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ok = (result) => Response.json({ success: true, result });
  const cloud = cloudflare({
    accountId: '1'.repeat(32), zoneId: '2'.repeat(32), token: 'fixture', worker, domain, projectId: cfProjectId,
    environment, env: {},
    async fetcher(url) {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/deployments')) {
        return ok({ deployments: [{ id: '11111111-1111-4111-8111-111111111111', versions: [{ version_id: versionId, percentage: 100 }] }] });
      }
      return ok({
        id: versionId,
        annotations: {
          'workers/message': `${owner} config-sha256=${'c'.repeat(64)} backend-release=${release}`,
          'workers/tag': 'a'.repeat(64),
        },
        resources: { bindings: [{ name: 'CAFE_BACKEND', type: 'service', service, environment: 'production', entrypoint: 'CafeBackend' }] },
      });
    },
  });
  return cloud.current();
}

test('cloudflare ownedVersion accepts only the POS binding prefix of its environment', async () => {
  const release32 = 'd'.repeat(32);
  assert.equal((await currentOwned('production', 'tl-pos-prd-' + release32)).backendRelease, 'd'.repeat(64));
  await assert.rejects(currentOwned('production', 'tl-pos-stg-' + release32), /Binding POS tidak cocok/);
  assert.equal((await currentOwned('staging', 'tl-pos-stg-' + release32)).backendRelease, 'd'.repeat(64));
  await assert.rejects(currentOwned('staging', 'tl-pos-prd-' + release32), /Binding POS tidak cocok/);
});

test('cafeWorkerReceipt is segmented per environment with cross-environment reads returning null', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-environment-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: directory };
  const account = 'A'.repeat(32);
  const release = 'a'.repeat(64);
  const version = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const production = cafeWorkerReceipt(account, release, env, 'production');
  assert.equal(await production.read(), null);
  await production.prepare();
  await production.record(version);
  assert.equal(await production.read(), version);
  assert.equal(
    await readFile(join(directory, 'tampiloka', 'cafe-workers', 'a'.repeat(32), 'production', release + '.version'), 'utf8'),
    version + '\n',
  );
  const staging = cafeWorkerReceipt(account, release, env, 'staging');
  assert.equal(await staging.read(), null);
  assert.equal(await cafeWorkerReceipt(account, release, env).read(), null);
});

test('cafeWorkerReceipt falls back to the legacy unsegmented receipt for staging only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-environment-legacy-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: directory };
  const account = 'A'.repeat(32);
  const release = 'a'.repeat(64);
  const legacyVersion = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const legacyPath = join(directory, 'tampiloka', 'cafe-workers', 'a'.repeat(32), release + '.version');
  await mkdir(dirname(legacyPath), { recursive: true });
  await writeFile(legacyPath, legacyVersion + '\n');

  // Pre-PR #70 staging receipts live at the unsegmented path.
  assert.equal(await cafeWorkerReceipt(account, release, env, 'staging').read(), legacyVersion);
  assert.equal(await cafeWorkerReceipt(account, release, env).read(), legacyVersion);
  // Production must never fall back to the legacy unsegmented path.
  assert.equal(await cafeWorkerReceipt(account, release, env, 'production').read(), null);
});

test('cafeWorkerReceipt prefers the segmented receipt over the legacy unsegmented receipt for staging', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tampiloka-environment-segmented-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: directory };
  const account = 'A'.repeat(32);
  const release = 'a'.repeat(64);
  const legacyVersion = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const segmentedVersion = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const accountDirectory = join(directory, 'tampiloka', 'cafe-workers', 'a'.repeat(32));
  await mkdir(join(accountDirectory, 'staging'), { recursive: true });
  await writeFile(join(accountDirectory, release + '.version'), legacyVersion + '\n');
  await writeFile(join(accountDirectory, 'staging', release + '.version'), segmentedVersion + '\n');

  assert.equal(await cafeWorkerReceipt(account, release, env, 'staging').read(), segmentedVersion);
  assert.equal(await cafeWorkerReceipt(account, release, env).read(), segmentedVersion);
});

test('staging rollback to a pre-PR #70 release with only a legacy unsegmented receipt succeeds', async (t) => {
  const { directory, projectId } = await project(t, { template: 'cafe' });
  const stateHome = join(directory, 'state');
  const accountId = '1'.repeat(32);
  const zoneId = '2'.repeat(32);
  const domain = 'kedai.clients-staging.example.test';
  const origin = 'https://' + domain;
  const portal = 'https://portal.staging.example.test';
  const backendRelease = 'e'.repeat(64);
  const posWorker = 'tl-pos-stg-' + backendRelease.slice(0, 32);
  const backendVersionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const activeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const targetDigest = 'a'.repeat(64);
  const targetConfig = 'c'.repeat(64);

  // Pre-PR #70 staging receipt: unsegmented path only, no segmented file.
  const legacyReceipt = join(stateHome, 'tampiloka', 'cafe-workers', accountId, backendRelease + '.version');
  await mkdir(dirname(legacyReceipt), { recursive: true });
  await writeFile(legacyReceipt, backendVersionId + '\n');

  const env = {
    XDG_STATE_HOME: stateHome,
    ...stagingEnv,
    TAMPILOKA_STAGING_PORTAL_ORIGIN: portal,
    TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID: zoneId,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare',
    CLIENT_LANDING_PROVISIONING_KEY: 'fixture-key',
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'fixture-admin-token',
  };
  const options = { dir: directory, org: organizationId, domain, yes: true, rollback: true };
  const plan = await deployLanding({ ...options, 'dry-run': true }, { env, fetcher: noNetwork });
  assert.equal(plan.environment, 'staging');
  assert.equal(plan.serviceType, 'cafe');

  const account = `/client/v4/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${plan.worker}`;
  const zone = `/client/v4/zones/${zoneId}`;
  const route = { id: 'route1', hostname: domain, service: plan.worker, zone_id: zoneId, enabled: true };
  const deployments = [
    { id: '22222222-2222-4222-8222-222222222222', versions: [{ version_id: activeId, percentage: 100 }] },
    { id: randomUUID(), versions: [{ version_id: targetId, percentage: 100 }] },
  ];
  const versionSpecs = new Map([
    [targetId, { digest: targetDigest, configDigest: targetConfig, backendRelease, worker: posWorker }],
    [activeId, { digest: 'b'.repeat(64), configDigest: 'b'.repeat(64) }],
  ]);
  function landingVersion(id) {
    const spec = versionSpecs.get(id);
    const config = spec.configDigest ? ' config-sha256=' + spec.configDigest : '';
    const backend = spec.backendRelease ? ' backend-release=' + spec.backendRelease : '';
    const bindings = spec.backendRelease ? [{
      name: 'CAFE_BACKEND', type: 'service', service: spec.worker, entrypoint: 'CafeBackend',
    }] : [];
    return {
      id,
      annotations: {
        'workers/message': `Tampiloka landing ${projectId} ${domain}${config}${backend}`,
        'workers/tag': spec.digest,
      },
      resources: { bindings },
    };
  }
  const published = [];
  const proof = [];
  const success = (result) => Response.json({ success: true, result });
  const fetcher = async (url, init = {}) => {
    const { origin: base, pathname, searchParams } = new URL(url);
    const method = init.method || 'GET';
    if (base === stagingIssuer) {
      if (pathname === '/.well-known/openid-configuration') {
        return Response.json({
          issuer: stagingIssuer,
          authorization_endpoint: stagingIssuer + '/api/auth/oauth2/authorize',
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (pathname === '/api/auth/oauth2/authorize') {
        const next = new URL('https://staging.tampiloka.site/auth/sign-in');
        next.search = searchParams.toString();
        next.searchParams.set('exp', '1800000000');
        next.searchParams.set('ba_iat', '1799999400000');
        for (const name of [...next.searchParams.keys(), 'ba_param'].sort()) next.searchParams.append('ba_param', name);
        next.searchParams.set('sig', 'fixture');
        return Response.redirect(next.href);
      }
      assert.match(pathname, /\/v1\/organizations\/org_test\/client-landings\//);
      return Response.json({
        projectId, organizationId, origin, clientId: plan.clientId, redirectUri: plan.redirectUri,
        serviceId: plan.serviceId, serviceType: plan.serviceType, outletId: 'out_test', registered: true,
      });
    }
    if (base === origin) {
      if (pathname === '/auth/sign-in') {
        const destination = new URL(stagingIssuer + '/api/auth/oauth2/authorize');
        destination.search = new URLSearchParams({
          client_id: plan.clientId,
          redirect_uri: plan.redirectUri,
          scope: LANDING_SCOPES,
          response_type: 'code',
          resource: stagingIssuer + '/api/auth/oauth2/userinfo',
          code_challenge_method: 'S256',
          state: 's'.repeat(43),
          code_challenge: 'c'.repeat(43),
        }).toString();
        return Response.redirect(destination.href);
      }
      const spec = versionSpecs.get(deployments[0].versions[0].version_id);
      if (pathname === '/health') return Response.json({ ok: true, projectId, build: spec.digest });
      if (pathname === '/') return new Response('<html></html>', { headers: { 'content-type': 'text/html', 'x-tampiloka-build': spec.digest } });
      if (pathname === '/style.css') return new Response('', { headers: { 'content-type': 'text/css' } });
      if (pathname === '/api/v1/deployment') return Response.json({
        ready: true, projectId, organizationId, issuer: stagingIssuer,
        serviceId: plan.serviceId, outletId: 'out_test',
        tenantSlug: 'kedai', outletSlug: 'utama',
        databaseTenantId: 'tenant_kedai', databaseOutletId: 'outlet_utama',
        configDigest: spec.configDigest, buildRelease: spec.backendRelease,
      });
      if (pathname === '/api/v1/snapshot') return Response.json({ error: { code: 'AUTH_TOKEN_REQUIRED' } }, { status: 401 });
      if (pathname === '/api/snapshot') {
        assert.equal(searchParams.get('surface'), 'staff');
        if (method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: {
            'access-control-allow-origin': portal,
            'access-control-allow-methods': 'GET',
            'access-control-allow-headers': init.headers['access-control-request-headers'],
          } });
        }
        assert.equal(init.headers.origin, portal);
        assert.equal(init.headers.authorization, 'Bearer fixture-admin-token');
        assert.equal(init.headers['x-tampiloka-outlet-id'], 'out_test');
        assert.equal(init.headers['x-tampiloka-service-id'], plan.serviceId);
        return Response.json({
          data: { runtime: { demo: false }, outlet: { id: 'outlet_utama', tenantId: 'tenant_kedai', slug: 'utama' } },
        }, { headers: { 'access-control-allow-origin': portal } });
      }
      assert.fail(`Unexpected landing request: ${method} ${pathname}`);
    }
    assert.equal(base, 'https://api.cloudflare.com');
    if (pathname === zone) return success({ id: zoneId, status: 'active', account: { id: accountId }, name: 'example.test' });
    if (pathname === zone + '/workers/routes') {
      proof.push('routes');
      return success([]);
    }
    if (pathname === account + '/domains') {
      if (searchParams.get('service') === posWorker) {
        proof.push('domains');
        return success([]);
      }
      return success([route]);
    }
    if (pathname.startsWith(`${account}/scripts/${posWorker}/`)) {
      assert.equal(method, 'GET');
      if (pathname.endsWith('/deployments')) {
        proof.push('deployment');
        return success({ deployments: [{ versions: [{ version_id: backendVersionId, percentage: 100 }] }] });
      }
      if (pathname.endsWith('/versions/' + backendVersionId)) {
        proof.push('handlers');
        return success({
          id: backendVersionId,
          annotations: { 'workers/message': `Tampiloka POS ${projectId} ${backendRelease}`, 'workers/tag': backendRelease },
          resources: { script: { handlers: ['fetch'], named_handlers: [{ name: 'CafeBackend', handlers: ['fetch'] }] } },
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
      published.push(deployment.versions[0].version_id);
      return success({ id: deployment.id });
    }
    const id = pathname.split('/').at(-1);
    assert.equal(pathname, `${script}/versions/${id}`);
    return success(landingVersion(id));
  };

  const result = await deployLanding(options, { env, fetcher, wait: async () => {}, report: () => {} });
  assert.equal(result.environment, 'staging');
  assert.equal(result.verified, true);
  assert.equal(result.versionId, targetId);
  assert.equal(result.build, targetDigest);
  assert.deepEqual(published, [targetId]);
  assert.equal(deployments[0].versions[0].version_id, targetId);
  // assertLandingReleaseBackend verified the POS Worker from the legacy receipt only.
  assert.deepEqual(proof, ['deployment', 'handlers', 'subdomain', 'domains', 'routes']);
});

// --- Rollback under production ---

test('production rollback rejects naming the production portal variable before any release', async (t) => {
  const { directory, projectId } = await project(t, { template: 'cafe' });
  const accountId = '1'.repeat(32);
  const zoneId = '2'.repeat(32);
  const domain = 'kedai.example.test';
  const origin = 'https://' + domain;
  const env = {
    ...productionEnv,
    // Only the staging portal variable is set.
    TAMPILOKA_STAGING_PORTAL_ORIGIN: 'https://app-staging.example.test',
    TAMPILOKA_STAGING_DOMAIN_SUFFIX: 'staging.example.test',
    CLOUDFLARE_ACCOUNT_ID: accountId,
    TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID: zoneId,
    CLOUDFLARE_API_TOKEN: 'fixture-cloudflare',
    CLIENT_LANDING_PROVISIONING_KEY: 'fixture-key',
    TAMPILOKA_IDENTITY_ADMIN_TOKEN: 'fixture-admin',
  };
  const options = {
    dir: directory, org: organizationId, domain, yes: true, rollback: true,
    env: 'production', 'confirm-production': true,
  };
  const dry = await deployLanding({ ...options, rollback: true, 'dry-run': true }, { env, fetcher: noNetwork });
  assert.equal(dry.environment, 'production');
  assert.match(dry.worker, /^tl-prd-/);

  const account = `/client/v4/accounts/${accountId}/workers`;
  const script = `${account}/scripts/${dry.worker}`;
  const activeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const deployments = [
    { id: '11111111-1111-4111-8111-111111111111', versions: [{ version_id: activeId, percentage: 100 }] },
    { id: '22222222-2222-4222-8222-222222222222', versions: [{ version_id: targetId, percentage: 100 }] },
  ];
  const versions = new Map([activeId, targetId].map((id) => [id, {
    id,
    annotations: {
      'workers/message': `Tampiloka landing ${projectId} ${domain} config-sha256=${'c'.repeat(64)} backend-release=${'d'.repeat(64)}`,
      'workers/tag': 'a'.repeat(64),
    },
    resources: { bindings: [{ name: 'CAFE_BACKEND', type: 'service', service: 'tl-pos-prd-' + 'd'.repeat(32), environment: 'production', entrypoint: 'CafeBackend' }] },
  }]));
  const route = { id: 'route1', hostname: domain, service: dry.worker, zone_id: zoneId, enabled: true };
  let releasePosts = 0;
  const ok = (result) => Response.json({ success: true, result });
  const fetcher = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.origin === productionIssuer) {
      return Response.json({
        projectId, organizationId, origin, clientId: dry.clientId, redirectUri: dry.redirectUri,
        serviceId: dry.serviceId, serviceType: 'cafe', outletId: 'out_test', registered: true,
      });
    }
    assert.equal(parsed.origin, 'https://api.cloudflare.com');
    const method = init.method || 'GET';
    if (parsed.pathname === `/client/v4/zones/${zoneId}`) {
      return ok({ id: zoneId, status: 'active', name: 'example.test', account: { id: accountId } });
    }
    if (parsed.pathname === account + '/domains') return ok([route]);
    if (parsed.pathname === script + '/deployments') {
      if (method === 'POST') releasePosts++;
      return ok({ deployments });
    }
    if (parsed.pathname.startsWith(script + '/versions/')) {
      return ok(versions.get(parsed.pathname.split('/').at(-1)));
    }
    assert.fail(`Unexpected provider read: ${method} ${parsed.pathname}`);
  };
  await assert.rejects(
    deployLanding(options, { env, fetcher, wait: async () => {}, report: () => {} }),
    /TAMPILOKA_PRODUCTION_PORTAL_ORIGIN/,
  );
  assert.equal(releasePosts, 0);
});

// --- Identity browser sign-in ---

async function runSignIn(issuer, environment) {
  let sawAuthorize;
  const session = await signInDeployCli({
    issuer, environment,
    async openBrowser(href) {
      sawAuthorize = new URL(href);
      assert.equal(sawAuthorize.origin + sawAuthorize.pathname, issuer + '/api/auth/oauth2/authorize');
      const callback = new URL(sawAuthorize.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({
        code: 'fixture-code', state: sawAuthorize.searchParams.get('state'), iss: issuer,
      });
      assert.equal((await fetch(callback)).status, 200);
    },
    async fetcher(url, options) {
      assert.equal(url, issuer + '/api/auth/oauth2/token');
      assert.equal(options.redirect, 'error');
      return Response.json({ access_token: 'fixture.access.token', token_type: 'Bearer', scope: 'tampiloka:workspaces', expires_in: 900 });
    },
  });
  return session;
}

test('signInDeployCli is environment-aware for issuer validation', async () => {
  const prod = await runSignIn(productionIssuer, 'production');
  assert.equal(prod.token, 'fixture.access.token');
  const staging = await runSignIn(stagingIssuer, 'staging');
  assert.equal(staging.token, 'fixture.access.token');

  const forbidden = () => assert.fail('sign-in must not start');
  await assert.rejects(
    signInDeployCli({ issuer: productionIssuer, fetcher: forbidden, openBrowser: forbidden }),
    /issuer Identity staging/,
  );
  await assert.rejects(
    signInDeployCli({ issuer: stagingIssuer, environment: 'production', fetcher: forbidden, openBrowser: forbidden }),
    /issuer Identity production/,
  );
  await assert.rejects(
    signInDeployCli({ issuer: stagingIssuer, environment: 'prod', fetcher: forbidden, openBrowser: forbidden }),
    /Environment tidak dikenal: prod/,
  );
});
