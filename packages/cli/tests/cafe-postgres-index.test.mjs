import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const endpoint = process.env.CAFE_TEST_POSTGRES_URL;
const cafeSource = process.env.CAFE_TEST_CAFE_SOURCE;

test('managed PostgreSQL rejects a partial substitute for the full idempotency index', {
  skip: !endpoint || !cafeSource ? 'set CAFE_TEST_POSTGRES_URL and CAFE_TEST_CAFE_SOURCE for the disposable integration test' : false,
}, async (t) => {
  const url = new URL(endpoint);
  assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname), 'Use a disposable loopback database');
  const cafe = resolve(cafeSource, 'packages/cafe-core');
  const require = createRequire(join(cafe, 'package.json'));
  const { Client } = require('pg');
  const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
  const model = await import(pathToFileURL(join(cafe, 'src/db/schema.ts')));
  const root = await mkdtemp(join(tmpdir(), 'tampiloka-cafe-index-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'packages'));
  await mkdir(join(root, 'apps/starter/config'), { recursive: true });
  const next = join(root, 'apps/starter/node_modules/next/dist/bin');
  await mkdir(next, { recursive: true });
  await writeFile(join(next, 'next.js'), "process.stdout.write('Next startup reached\\n');\n");
  await symlink(cafe, join(root, 'packages/cafe-core'));
  await writeFile(join(root, 'apps/starter/config/cafe.json'), JSON.stringify({ venue: { tenantSlug: 'kedai', outletSlug: 'garut' } }));
  for (const file of ['initialize', 'postgres', 'start']) {
    const runtime = new URL(`../src/landing/container/${file}.mjs`, import.meta.url);
    await writeFile(join(root, `tampiloka-${file}.mjs`), await readFile(runtime));
  }
  const env = {
    PATH: process.env.PATH, DATABASE_URL: endpoint, DATABASE_PROVIDER: 'postgresql',
    CAFE_RUNTIME_MODE: 'production', CAFE_DEMO_DB: '0',
    TAMPILOKA_PROJECT_ID: 'project_test', TAMPILOKA_ORG_ID: 'org_test',
    TAMPILOKA_SERVICE_INSTANCE_ID: 'svc_test', TAMPILOKA_OUTLET_ID: 'core_garut',
  };
  function run(args, status) {
    const result = spawnSync(process.execPath, [join(root, 'tampiloka-start.mjs'), ...args], {
      env, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, status, `Cafe entry ${args[0] ?? 'startup'} exit status`);
    if (status) assert.match(result.stderr, /Cafe POS startup failed/);
    return result.stdout;
  }
  const client = new Client({ connectionString: endpoint });
  await client.connect();
  t.after(() => client.end());
  const existing = await client.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' LIMIT 1");
  assert.equal(existing.rowCount, 0, 'The database must be empty');
  const snapshot = generateDrizzleJson(model);
  for (const ddl of await generateMigration(generateDrizzleJson({}), snapshot)) await client.query(ddl);
  await client.query("INSERT INTO tenants (id,slug,name) VALUES ('tenant_kedai','kedai','Kedai')");
  await client.query("INSERT INTO outlets (id,tenant_id,slug,name,address) VALUES ('outlet_garut','tenant_kedai','garut','Garut','Garut')");

  const index = 'order_requests_outlet_idempotency_unique';
  const marker = async () => (await client.query("SELECT to_regclass('public.tampiloka_cafe_owner') AS marker")).rows[0].marker;
  const version = async () => (await client.query('SELECT schema_version FROM tampiloka_cafe_owner WHERE id = 1')).rows[0].schema_version;
  async function replaceIndex(predicate = '') {
    await client.query('DROP INDEX ' + index);
    await client.query('CREATE UNIQUE INDEX ' + index + ' ON order_requests (outlet_id, idempotency_key)' + predicate);
  }
  const partial = " WHERE idempotency_key <> 'excluded'";
  await replaceIndex(partial);
  run(['--adopt-postgres'], 1);
  assert.equal(await marker(), null);

  await replaceIndex();
  const expected = run(['--schema-version'], 0).trim();
  run(['--adopt-postgres'], 0);
  run(['--check-postgres'], 0);
  assert.match(run([], 0), /Next startup reached/);
  await replaceIndex(partial);
  run([], 1);
  run(['--check-postgres'], 1);
  run(['--adopt-postgres'], 1);
  assert.equal(await version(), expected);

  const { sqliteSchema } = await import(pathToFileURL(join(cafe, 'src/db/sqlite.ts')));
  const { schemaVersion } = await import(pathToFileURL(join(root, 'tampiloka-initialize.mjs')));
  const legacy = schemaVersion(sqliteSchema());
  await client.query('UPDATE tampiloka_cafe_owner SET schema_version = $1 WHERE id = 1', [legacy]);
  run(['--adopt-postgres'], 1);
  assert.equal(await version(), legacy);
  await replaceIndex();
  run(['--adopt-postgres'], 0);
  assert.equal(await version(), expected);
});
