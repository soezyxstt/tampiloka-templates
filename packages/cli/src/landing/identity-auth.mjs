import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { request } from './cloudflare.mjs';
import { environmentProfile } from './environment.mjs';
const CLIENT_ID = 'tampiloka-deploy-cli';
const SCOPE = 'tampiloka:workspaces';
const CALLBACK_PATH = '/oauth/callback';
const BROWSER_ENV = [
  'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
];

async function launchBrowser(url) {
  const env = Object.fromEntries(BROWSER_ENV
    .filter(name => process.env[name] !== undefined)
    .map(name => [name, process.env[name]]));
  const command = {
    darwin: ['open', url],
    win32: ['rundll32.exe', 'url.dll,FileProtocolHandler', url],
  }[process.platform] ?? ['xdg-open', url];
  const [executable, ...args] = command;
  const child = spawn(executable, args, { env, stdio: 'ignore', windowsHide: true });
  child.unref();
  try {
    const [status] = await once(child, 'exit');
    if (status !== 0) throw new Error();
  } catch {
    throw new Error('Browser tidak dapat dibuka. Jalankan CLI pada perangkat dengan browser default.');
  }
}

export async function signInDeployCli({
  issuer, environment = 'staging', fetcher = fetch, openBrowser = launchBrowser, timeout = 5 * 60_000,
}) {
  const expected = environmentProfile(environment).issuer;
  if (issuer !== expected) throw new Error(`Login CLI memerlukan issuer Identity ${environment} Tampiloka.`);
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  let host;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 });

  const respond = (response, status, message) => {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      Connection: 'close',
    });
    response.end(message);
  };
  const code = new Promise((resolve, reject) => {
    server.on('request', (incoming, response) => {
      if (incoming.method !== 'GET' || incoming.headers.host !== host ||
          !incoming.url?.startsWith(CALLBACK_PATH + '?')) {
        return respond(response, 404, 'Halaman tidak ditemukan.');
      }
      const params = new URLSearchParams(incoming.url.slice(CALLBACK_PATH.length + 1));
      if (params.getAll('state').length !== 1 || params.get('state') !== state) {
        return respond(response, 400, 'Callback otorisasi tidak valid.');
      }
      if (params.has('error') && !params.has('code')) {
        respond(response, 403, 'Akses ditolak. Kembali ke terminal.');
        reject(new Error('Otorisasi Identity ditolak.'));
        return;
      }
      if (params.getAll('iss').length !== 1 || params.get('iss') !== issuer ||
          params.getAll('code').length !== 1 || !/^[\w.-]{1,512}$/.test(params.get('code') ?? '') ||
          params.has('error')) {
        return respond(response, 400, 'Callback otorisasi tidak valid.');
      }
      respond(response, 200, 'Otorisasi diterima. Tutup tab ini dan kembali ke terminal.');
      resolve(params.get('code'));
    });
  });
  const expires = AbortSignal.timeout(timeout);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    host = '127.0.0.1:' + server.address().port;
    const redirectUri = 'http://' + host + CALLBACK_PATH;
    const authorize = new URL('/api/auth/oauth2/authorize', issuer);
    authorize.search = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', resource: issuer,
      scope: SCOPE, state, prompt: 'consent',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const deadline = new Promise((_, reject) => expires.addEventListener('abort',
      () => reject(new Error('Waktu otorisasi Identity habis. Jalankan ulang perintah.')), { once: true }));
    if (expires.aborted) throw new Error('Waktu otorisasi Identity habis. Jalankan ulang perintah.');
    const authorizationCode = await Promise.race([
      code,
      // Some launchers stay attached until the browser closes. Only a launch
      // failure should take precedence over the browser's OAuth callback.
      Promise.resolve(openBrowser(authorize.href)).then(() => deadline),
      deadline,
    ]);
    const response = await request(fetcher, issuer + '/api/auth/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: CLIENT_ID, resource: issuer,
        code: authorizationCode, code_verifier: verifier, redirect_uri: redirectUri,
      }),
    }, `Pertukaran kode Identity ${environment}`);
    if (!response.ok) throw new Error(`Pertukaran kode Identity ${environment} gagal (HTTP ${response.status}).`);
    const result = await response.json().catch(() => null);
    if (!result || !/^Bearer$/i.test(result.token_type) ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(result.access_token) ||
        result.scope !== SCOPE || !Number.isInteger(result.expires_in) ||
        result.expires_in <= 0 || result.expires_in > 900 || result.refresh_token) {
      throw new Error(`Respons token Identity ${environment} tidak sesuai registrasi CLI.`);
    }
    return { token: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
