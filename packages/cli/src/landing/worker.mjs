const { site, projectId, origin, issuer, style, digest, scopes, cafe } = config;
const clientId = `tampiloka-landing-${projectId}`;
const callbackUrl = `${origin}/auth/callback`;
const cookieName = '__Host-tampiloka-login';
const cookieSettings = 'Path=/; SameSite=Lax; Secure; HttpOnly';
const oidcPath = '/api/auth/oauth2/';

function escapeHtml(value) {
  const escaped = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (char) => escaped[char]);
}

function accentInk(color) {
  const channels = color.match(/[\da-f]{2}/gi).map((channel) => parseInt(channel, 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05) ? '#000' : '#fff';
}

function render(content, headers = {}, status = 200) {
  const logo = site.logo ? `<img src="${escapeHtml(site.logo)}" alt="" width="36" height="36">` : '';
  const page = `<!doctype html><html lang="id" data-theme="${site.theme}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(site.name)}</title>
<link rel="stylesheet" href="/style.css"></head><body><header>${logo}${escapeHtml(site.name)}</header><main>${content}</main></body></html>`;
  return new Response(page, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'self'; img-src 'self' ${site.logo ? new URL(site.logo).origin : ''}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      'x-tampiloka-build': digest,
      ...headers,
    },
  });
}

function home() {
  const actions = [
    ...site.links.map(({ label, url }) => `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`),
    site.whatsapp && `<a href="https://wa.me/${site.whatsapp}">Hubungi lewat WhatsApp</a>`,
    site.email && `<a href="mailto:${escapeHtml(encodeURIComponent(site.email))}">Kirim email</a>`,
    cafe && '<a href="/menu">Lihat menu</a>',
    cafe && `<a href="${escapeHtml(cafe.portal)}">Buka kasir di Portal Tampiloka</a>`,
    '<a href="/auth/sign-in">Masuk dengan Tampiloka</a>',
  ].filter(Boolean).join('');
  const outlets = site.outlets.map(({ name, address }) =>
    `<li><strong>${escapeHtml(name)}</strong>${address ? `<p>${escapeHtml(address)}</p>` : ''}</li>`).join('');
  return render(`<section><h1>${escapeHtml(site.headline)}</h1>
${site.description ? `<p>${escapeHtml(site.description)}</p>` : ''}
${site.address ? `<p>${escapeHtml(site.address)}</p>` : ''}
<div class="actions">${actions}</div></section>
${outlets ? `<section><h2>Outlet</h2><ul class="outlets">${outlets}</ul></section>` : ''}`);
}

function base64url(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function startSignIn() {
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const authorize = new URL(oidcPath + 'authorize', issuer);
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: callbackUrl, scope: scopes,
    resource: issuer + oidcPath + 'userinfo', code_challenge: challenge,
    code_challenge_method: 'S256', state,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: authorize.href,
      'set-cookie': `${cookieName}=${state}.${verifier}; Max-Age=300; ${cookieSettings}`,
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    },
  });
}

async function finishSignIn(request, url, fetcher) {
  const clearCookie = { 'set-cookie': `${cookieName}=; Max-Age=0; ${cookieSettings}` };
  const [state, verifier] = (request.headers.get('cookie') ?? '').split(';')
    .map((pair) => pair.trim()).find((pair) => pair.startsWith(cookieName + '='))
    ?.slice(cookieName.length + 1).split('.') ?? [];
  const code = url.searchParams.get('code');
  const failed = (status) => render('<section><h1>Masuk belum selesai</h1><div class="actions"><a href="/auth/sign-in">Coba lagi</a></div></section>', clearCookie, status);
  if (!/^[\w-]{43}$/.test(state ?? '') || !/^[\w-]{43}$/.test(verifier ?? '') || !code ||
      url.searchParams.get('state') !== state || url.searchParams.get('iss') !== issuer || url.searchParams.has('error')) {
    return failed(400);
  }
  try {
    const token = await fetcher(issuer + oidcPath + 'token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, code,
        code_verifier: verifier, redirect_uri: callbackUrl, resource: issuer + oidcPath + 'userinfo',
      }),
    });
    if (!token.ok) return failed(502);
    const { access_token: accessToken } = await token.json();
    if (typeof accessToken !== 'string' || !accessToken) return failed(502);
    const profile = await fetcher(issuer + oidcPath + 'userinfo', {
      headers: { authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!profile.ok) return failed(502);
    const { sub, name } = await profile.json();
    if (typeof sub !== 'string' || !sub) return failed(502);
    return render(`<section><h1>Berhasil masuk</h1>${typeof name === 'string' ? `<p>${escapeHtml(name)}</p>` : ''}<div class="actions"><a href="/">Kembali ke beranda</a></div></section>`, clearCookie);
  } catch {
    return failed(502);
  }
}

function isCafeRoute(path) {
  return ['/api/v1', '/api/snapshot', '/api/attendance', '/menu', '/staff', '/t', '/_next', '/images', '/brand']
    .some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

const cafeHeaders = ['authorization', 'content-type', 'x-tampiloka-outlet-id', 'x-tampiloka-service-id'];
// Allow a 50-line Cafe quote with UTF-8 notes and modifier IDs.
const NATIVE_POS_BODY_LIMIT = 128 * 1024;

async function readNativePosBody(stream, cors) {
  if (!stream) return new Response(null, { status: 403, headers: cors });
  const reader = stream.getReader();
  const bytes = new Uint8Array(NATIVE_POS_BODY_LIMIT);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (value.byteLength > bytes.length - length) {
        void reader.cancel().catch(() => {});
        return new Response(null, { status: 413, headers: cors });
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return new Response(null, { status: 403, headers: cors });
  } finally {
    reader.releaseLock();
  }
}

function hasWorkspaceToken(authorization) {
  const token = /^Bearer ([\w-]+)\.([\w-]+)\.[\w-]+$/i.exec(authorization ?? '');
  if (!token) return false;
  try {
    const parse = (part) => JSON.parse(atob(part.replaceAll('-', '+').replaceAll('_', '/')));
    const header = parse(token[1]);
    const claims = parse(token[2]);
    // This gates the original bearer only. Cafe independently authenticates
    // its signature, issuer, audience, user, and bound outlet and service.
    return header.typ === 'at+jwt' && typeof claims.scope === 'string' &&
      claims.scope.split(' ').includes('tampiloka:workspaces');
  } catch {
    return false;
  }
}

async function nativePosGate(request, url, cors) {
  const { method, headers } = request;
  if (headers.has('cookie')) return new Response(null, { status: 401, headers: cors });
  if (method === 'OPTIONS') {
    const requestedMethod = headers.get('access-control-request-method');
    const fields = (headers.get('access-control-request-headers') ?? '').toLowerCase().split(',').map(value => value.trim());
    if (!['GET', 'POST'].includes(requestedMethod) || !fields.every(field => cafeHeaders.includes(field)) ||
        cafeHeaders.some(field => (field !== 'content-type' || requestedMethod === 'POST') && !fields.includes(field))) {
      return new Response(null, { status: 403, headers: cors });
    }
    return new Response(null, { status: 204, headers: {
      ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': cafeHeaders.join(', '),
      vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    } });
  }
  if (!['GET', 'POST'].includes(method)) return new Response(null, { status: 403, headers: cors });
  if (!hasWorkspaceToken(headers.get('authorization'))) return new Response(null, { status: 401, headers: cors });
  const { outletSlug, serviceId } = cafe.nativePos;
  if (!headers.get('x-tampiloka-outlet-id')?.trim() || headers.get('x-tampiloka-service-id') !== serviceId) {
    return new Response(null, { status: 403, headers: cors });
  }
  if (method === 'GET') {
    if (url.searchParams.get('surface') !== 'staff' || url.searchParams.get('outlet') !== outletSlug) {
      return new Response(null, { status: 403, headers: cors });
    }
  } else {
    if (headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return new Response(null, { status: 415, headers: cors });
    }
    const bytes = await readNativePosBody(request.body, cors);
    if (bytes instanceof Response) return bytes;
    let command;
    try { command = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Reject malformed JSON below. */ }
    if (command?.surface !== 'staff' || command.payload?.outletSlug !== outletSlug) {
      return new Response(null, { status: 403, headers: cors });
    }
    return bytes;
  }
  return null;
}

async function proxyCafe(request, url, fetcher, binding) {
  const incomingOrigin = request.headers.get('origin');
  const native = config.nativeOrigins?.includes(incomingOrigin) &&
    ['/api/v1/snapshot', '/api/snapshot'].includes(url.pathname);
  const crossOrigin = native || incomingOrigin === cafe.portal;
  if (incomingOrigin && incomingOrigin !== origin && !crossOrigin) {
    return new Response(null, { status: 403 });
  }
  const allowedMethods = ['GET', 'HEAD', 'POST'];
  if (url.pathname === '/api/v1/media') allowedMethods.push('DELETE');
  const cors = crossOrigin ? { 'access-control-allow-origin': incomingOrigin, vary: 'Origin' } : {};
  let body = request.body;
  if (native) {
    const result = await nativePosGate(request, url, { ...cors, 'cache-control': 'private, no-store' });
    if (result instanceof Response) return result;
    body = result;
  } else if (request.method === 'OPTIONS') {
    const requestedMethod = request.headers.get('access-control-request-method');
    const headerList = request.headers.get('access-control-request-headers');
    const requestedHeaders = headerList === null ? [] : headerList.toLowerCase().split(',').map((name) => name.trim());
    if (!incomingOrigin || !allowedMethods.includes(requestedMethod) ||
        requestedHeaders.some((name) => !cafeHeaders.includes(name))) {
      return new Response(null, { status: 403 });
    }
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': incomingOrigin,
        'access-control-allow-methods': allowedMethods.join(', '),
        'access-control-allow-headers': cafeHeaders.join(', '),
        vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
      },
    });
  }
  const managed = cafe.binding ?? cafe.container;
  if (managed && !binding) return new Response(null, { status: 503, headers: cors });
  const target = new URL(managed ? origin : cafe.backend);
  const forward = managed ? (input, init) => binding.fetch(input, init) : fetcher;
  target.pathname = url.pathname === '/api/snapshot' ? '/api/v1/snapshot' : url.pathname;
  target.search = url.search;
  const headers = native
    ? new Headers([...request.headers].filter(([name]) => name === 'origin' || cafeHeaders.includes(name)))
    : new Headers(request.headers);
  for (const name of ['host', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded']) headers.delete(name);
  const cookies = (headers.get('cookie') ?? '').split(';')
    .filter((cookie) => cookie.trim() && !cookie.trim().startsWith(cookieName + '='));
  if (cookies.length) headers.set('cookie', cookies.join(';'));
  else headers.delete('cookie');
  try {
    const response = await forward(target.href, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      ...(native && { credentials: 'omit' }),
    });
    const outgoing = new Headers(response.headers);
    if (native) outgoing.delete('set-cookie');
    for (const name of [...outgoing.keys()]) {
      if (name.startsWith('access-control-')) outgoing.delete(name);
    }
    if (crossOrigin) {
      outgoing.set('access-control-allow-origin', incomingOrigin);
      outgoing.append('vary', 'Origin');
    }
    const location = outgoing.get('location');
    if (location) {
      const redirect = new URL(location, target);
      if (redirect.origin !== target.origin) return new Response(null, { status: 502, headers: cors });
      outgoing.set('location', redirect.pathname + redirect.search + redirect.hash);
    }
    outgoing.set('x-robots-tag', 'noindex');
    if (url.pathname.startsWith('/api/')) outgoing.set('cache-control', 'private, no-store');
    return new Response(response.body, { status: response.status, headers: outgoing });
  } catch (error) {
    const status = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 504 : 502;
    return new Response(null, { status, headers: cors });
  }
}

export function handleRequest(request, fetcher = fetch, env = {}) {
  const url = new URL(request.url);
  const mediaDelete = url.pathname === '/api/v1/media' && request.method === 'DELETE';
  if (cafe && isCafeRoute(url.pathname) && (mediaDelete || ['GET', 'HEAD', 'POST', 'OPTIONS'].includes(request.method))) {
    // Preview probes may check backend readiness but never carry client credentials.
    if (url.origin !== origin && (request.method !== 'GET' || request.headers.has('authorization') || request.headers.has('cookie'))) {
      return new Response(null, { status: 403 });
    }
    return proxyCafe(request, url, fetcher, env.CAFE_BACKEND);
  }
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
  if (url.pathname === '/health') {
    return Response.json({ ok: true, projectId, build: digest }, {
      headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
    });
  }
  if (url.pathname === '/style.css') {
    return new Response(`:root { --accent: ${site.accent}; --accent-ink: ${accentInk(site.accent)}; }\n${style}`, {
      headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  }
  if (url.pathname === '/') return home();
  if (url.origin === origin && url.pathname === '/auth/sign-in') return startSignIn();
  if (url.origin === origin && url.pathname === '/auth/callback') return finishSignIn(request, url, fetcher);
  return render('<section><h1>Halaman tidak ditemukan</h1><div class="actions"><a href="/">Kembali ke beranda</a></div></section>', {}, 404);
}

export default { fetch: (request, env) => handleRequest(request, fetch, env) };
