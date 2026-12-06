import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { signInDeployCli } from '../src/landing/identity-auth.mjs';

const issuer = 'https://auth-staging.tampiloka.site';
const sampleToken = 'fixture.access.token';

test('exchanges a single loopback callback using the verifier and bounds token lifetime', async () => {
  let authorize;
  let callback;
  const session = await signInDeployCli({
    issuer,
    async openBrowser(href) {
      authorize = new URL(href);
      assert.equal(authorize.origin + authorize.pathname, issuer + '/api/auth/oauth2/authorize');
      assert.equal(authorize.searchParams.get('client_id'), 'tampiloka-deploy-cli');
      assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorize.searchParams.get('scope'), 'tampiloka:workspaces');
      callback = new URL(authorize.searchParams.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      assert.equal(callback.pathname, '/oauth/callback');
      assert.match(callback.port, /^\d+$/);
      callback.search = new URLSearchParams({ code: 'fixture-code', state: 'wrong', iss: issuer });
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('state', authorize.searchParams.get('state'));
      callback.searchParams.set('iss', 'https://other.test');
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('iss', issuer);
      const response = await fetch(callback);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    },
    fetcher: async (url, options) => {
      assert.equal(url, issuer + '/api/auth/oauth2/token');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('code'), 'fixture-code');
      assert.equal(options.body.get('redirect_uri'), authorize.searchParams.get('redirect_uri'));
      assert.equal(options.body.get('resource'), issuer);
      assert.equal(options.body.has('client_secret'), false);
      const challenge = createHash('sha256').update(options.body.get('code_verifier')).digest('base64url');
      assert.equal(challenge === authorize.searchParams.get('code_challenge'), true);
      return Response.json({ access_token: sampleToken, token_type: 'Bearer', scope: 'tampiloka:workspaces', expires_in: 900 });
    },
  });
  assert.equal(session.token === sampleToken, true);
  assert.ok(session.expiresAt > Date.now() + 850_000);
  await assert.rejects(fetch(callback));
});

test('aborts without exchanging a code when consent is denied or the browser times out', async () => {
  const fetcher = () => assert.fail('token exchange must not run');
  await assert.rejects(signInDeployCli({
    issuer, fetcher,
    async openBrowser(href) {
      const authorize = new URL(href);
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: authorize.searchParams.get('state'), iss: issuer, error: 'access_denied' });
      assert.equal((await fetch(callback)).status, 403);
    },
  }), /Otorisasi Identity ditolak/);
  await assert.rejects(signInDeployCli({
    issuer, fetcher, timeout: 20, openBrowser: () => new Promise(() => {}),
  }), /Waktu otorisasi Identity habis/);
  await assert.rejects(signInDeployCli({
    issuer: 'https://auth.tampiloka.site', fetcher, openBrowser: fetcher,
  }), /issuer Identity staging/);
});
