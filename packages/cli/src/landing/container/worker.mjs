import { DurableObject } from 'cloudflare:workers';

const port = 8080;
const inactivityMs = 10 * 60 * 1000;
const readinessPath = '/api/v1/deployment';

const runtimeNames = [
  'CAFE_RUNTIME_MODE', 'CAFE_DEMO_DB', 'DATABASE_PROVIDER', 'DATABASE_URL',
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TAMPILOKA_INITIALIZE_TURSO', 'TAMPILOKA_PROJECT_ID',
  'TAMPILOKA_IDENTITY_URL', 'TAMPILOKA_ORG_ID', 'TAMPILOKA_SERVICE_INSTANCE_ID',
  'TAMPILOKA_OUTLET_ID', 'TAMPILOKA_INTROSPECTION_API_KEY', 'OBJECT_STORAGE_PROVIDER', 'CAFE_MEDIA_SECRET',
  'S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_REGION',
  'S3_PUBLIC_URL', 'UPLOADTHING_TOKEN', 'TAMPILOKA_ALLOW_WEAK_TABLE_TOKENS',
];

export class CafeContainer extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(inactivityMs));
    }
  }

  async start() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: 'standard-1',
        enableInternet: true,
        env: Object.fromEntries(runtimeNames.filter((name) => this.env[name]).map((name) => [name, this.env[name]])),
      });
    }
    await container.setInactivityTimeout(inactivityMs);
    const endpoint = container.getTcpPort(port);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        const check = await endpoint.fetch('http://container' + readinessPath, { signal: AbortSignal.timeout(2000) });
        const readiness = await check.json().catch(() => null);
        if (check.ok && readiness?.ready === true && readiness.buildRelease === this.env.TAMPILOKA_CAFE_RELEASE_ID) return;
      } catch {
        // Cold starts and database initialization can delay the initial response.
      }
      await scheduler.wait(500);
    }
    throw new Error('Cafe POS container is not ready');
  }

  async fetch(request) {
    try {
      if (!this.starting && !this.ctx.container.running) {
        this.starting = this.start().finally(() => { this.starting = undefined; });
      }
      await this.starting;
      const url = new URL(request.url);
      url.protocol = 'http:';
      url.hostname = 'container';
      url.port = '';
      const forwarded = new Request(url, request);
      forwarded.headers.delete('host');
      const response = await this.ctx.container.getTcpPort(port).fetch(forwarded, { signal: AbortSignal.timeout(30_000) });
      if (response.status >= 500) {
        await response.body?.cancel();
        return new Response(null, { status: 503 });
      }
      const headers = new Headers(response.headers);
      const location = headers.get('location');
      if (location?.startsWith('http://container/')) headers.set('location', new URL(location).pathname + new URL(location).search);
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      const status = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 504 : 503;
      return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
    }
  }
}

export default {
  fetch(request, env) {
    return env.CAFE_POS.getByName('pos').fetch(request);
  },
};
