import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudflare } from '../src/landing/cloudflare.mjs';

const accountId = '1'.repeat(32);
const zoneId = '2'.repeat(32);
const worker = 'tl-stg-test';
const domain = 'kedai.clients-staging.example.test';
const projectId = '99999999-9999-4999-8999-999999999999';
const owner = `Tampiloka landing ${projectId} ${domain}`;
const versionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherVersionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const deploymentId = '11111111-1111-4111-8111-111111111111';
const otherDeploymentId = '22222222-2222-4222-8222-222222222222';
const account = `/client/v4/accounts/${accountId}/workers`;
const script = `${account}/scripts/${worker}`;
const success = (result) => Response.json({ success: true, result });

function releaseFixture({ postResult, readbacks = [] }) {
  const calls = { posts: 0, deploymentReads: 0, waits: [] };
  const cloud = cloudflare({
    accountId, zoneId, token: 'fixture', worker, domain, projectId, env: {},
    async fetcher(url, init = {}) {
      const { pathname } = new URL(url);
      const method = init.method || 'GET';
      if (pathname === script + '/deployments' && method === 'POST') {
        calls.posts++;
        assert.deepEqual(JSON.parse(init.body), {
          strategy: 'percentage', versions: [{ percentage: 100, version_id: versionId }],
        });
        return success(postResult);
      }
      if (pathname === script + '/deployments' && method === 'GET') {
        calls.deploymentReads++;
        const deployments = readbacks[Math.min(calls.deploymentReads - 1, readbacks.length - 1)] ?? [];
        return success({ deployments });
      }
      if (method === 'GET' && pathname.startsWith(script + '/versions/')) {
        const id = pathname.split('/').at(-1);
        assert.ok([versionId, otherVersionId].includes(id), pathname);
        return success({
          id,
          annotations: { 'workers/message': owner, 'workers/tag': 'c'.repeat(64) },
          resources: { bindings: [] },
        });
      }
      assert.fail(`Unexpected request: ${method} ${pathname}`);
    },
  });
  return {
    calls,
    release: () => cloud.release({ id: versionId }, async (interval) => { calls.waits.push(interval); }),
  };
}

const activeDeployment = (id, deployedVersionId) => ({
  id, versions: [{ version_id: deployedVersionId, percentage: 100 }],
});

for (const command of ['deploy', 'rollback']) {
  test(`release accepts an id-only POST response after read-back confirms it (${command})`, async () => {
    const fixture = releaseFixture({
      postResult: { id: deploymentId },
      readbacks: [[activeDeployment(deploymentId, versionId)]],
    });
    assert.equal(await fixture.release(), deploymentId);
    assert.equal(fixture.calls.posts, 1);
    assert.equal(fixture.calls.deploymentReads, 1);
    assert.deepEqual(fixture.calls.waits, []);
  });
}

test('release retries the id-only read-back until the new deployment is active', async () => {
  const fixture = releaseFixture({
    postResult: { id: deploymentId },
    readbacks: [
      [activeDeployment(otherDeploymentId, otherVersionId)],
      [activeDeployment(deploymentId, versionId)],
    ],
  });
  assert.equal(await fixture.release(), deploymentId);
  assert.equal(fixture.calls.deploymentReads, 2);
  assert.deepEqual(fixture.calls.waits, [1000]);
});

for (const [name, readbacks] of [
  ['a different version', [[activeDeployment(deploymentId, otherVersionId)]]],
  ['a different deployment id', [[activeDeployment(otherDeploymentId, versionId)]]],
  ['a missing deployment id', [[{ versions: [{ version_id: versionId, percentage: 100 }] }]]],
  ['no active deployment', [[]]],
]) {
  test(`release fails closed when the id-only read-back shows ${name}`, async () => {
    const fixture = releaseFixture({ postResult: { id: deploymentId }, readbacks });
    await assert.rejects(fixture.release(), /belum mengonfirmasi ID deployment staging/);
    assert.equal(fixture.calls.deploymentReads, 3);
    assert.deepEqual(fixture.calls.waits, [1000, 2000]);
  });
}

for (const [name, postResult] of [
  ['missing id', {}],
  ['empty id', { id: '' }],
  ['malformed id', { id: 'not-a-uuid' }],
  ['non-string id', { id: 12345 }],
  ['null result', null],
]) {
  test(`release fails closed on a POST response with ${name} and does not read back`, async () => {
    const fixture = releaseFixture({
      postResult,
      readbacks: [[activeDeployment(deploymentId, versionId)]],
    });
    await assert.rejects(fixture.release(), /belum mengonfirmasi ID deployment staging/);
    assert.equal(fixture.calls.posts, 1);
    assert.equal(fixture.calls.deploymentReads, 0);
  });
}

test('release accepts a POST response that echoes versions at 100% without read-back', async () => {
  const fixture = releaseFixture({
    postResult: { id: deploymentId, versions: [{ version_id: versionId, percentage: 100 }] },
    readbacks: [[activeDeployment(otherDeploymentId, otherVersionId)]],
  });
  assert.equal(await fixture.release(), deploymentId);
  assert.equal(fixture.calls.deploymentReads, 0);
});

for (const [name, versions] of [
  ['a different version', [{ version_id: otherVersionId, percentage: 100 }]],
  ['a partial percentage', [{ version_id: versionId, percentage: 50 }]],
  ['multiple versions', [
    { version_id: versionId, percentage: 50 },
    { version_id: otherVersionId, percentage: 50 },
  ]],
  ['an empty versions array', []],
  ['a non-array versions value', 'confirmed'],
  ['a null versions value', null],
]) {
  test(`release fails closed on a POST versions echo with ${name}`, async () => {
    const fixture = releaseFixture({
      postResult: { id: deploymentId, versions },
      readbacks: [[activeDeployment(deploymentId, versionId)]],
    });
    await assert.rejects(fixture.release(), /belum mengonfirmasi ID deployment staging/);
    assert.equal(fixture.calls.deploymentReads, 0);
  });
}
