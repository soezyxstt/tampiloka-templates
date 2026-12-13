import configured from "../config/booking.json" with { type: "json" };
import { presetContent } from "../content/presets.ts";
import {
  capabilities,
  LEVELS,
  PRESETS,
  type Bootstrap,
  type BusinessSettings,
  type Level,
  type Preset,
  type Resource,
  type Service,
  type Location,
  type ServiceCategory,
} from "../src/domain/model.ts";
import { settingsInput } from "../src/domain/content-validation.ts";
import { choice, fail } from "../src/domain/validation.ts";
import type { Env, ScopeRow, Session, Statement } from "./types.ts";
import { now } from "./types.ts";
import {
  clientRateLimitId,
  digest,
  random,
  rateLimit,
  uid,
} from "./security.ts";
export const q = (env: Env, sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql).bind(...values);
export const all = async <T>(
  env: Env,
  sql: string,
  ...values: unknown[]
): Promise<T[]> => (await q(env, sql, ...values).all<T>()).results;
const scopeCache = new WeakMap<Session, ScopeRow>();
const configCache = new WeakMap<Session, BusinessSettings>();
const envConfigCache = new WeakMap<Env, BusinessSettings>();
let defaultDeploymentConfig: BusinessSettings | undefined;
export function clearSessionCache(s: Session) {
  scopeCache.delete(s);
  configCache.delete(s);
}
export async function scopeRow(
  env: Env,
  s: Session,
  fresh = false,
): Promise<ScopeRow> {
  if (!fresh) {
    const cached = scopeCache.get(s);
    if (cached) return cached;
  }
  const row = await q(
    env,
    "SELECT * FROM scopes WHERE id=?",
    s.scope,
  ).first<ScopeRow>();
  if (!row)
    fail(401, "SESSION_EXPIRED", "Your session expired. Reload this page.");
  scopeCache.set(s, row);
  return row;
}
export function deploymentConfig(env: Env): BusinessSettings {
  if (!env.BOOKING_CONFIG) {
    if (defaultDeploymentConfig) return defaultDeploymentConfig;
  } else {
    const cached = envConfigCache.get(env);
    if (cached) return cached;
  }
  const input = { ...configured, ...env.BOOKING_CONFIG },
    preset = choice(input.preset, PRESETS, "Preset"),
    base = presetContent(preset).config;
  const merged = {
    ...base,
    ...input,
    brand: { ...base.brand, ...input.brand },
    policy: { ...base.policy, ...("policy" in input ? input.policy : {}) },
    level: choice(input.level, LEVELS, "Level"),
  } as BusinessSettings;
  const validated = settingsInput(merged, merged);
  if (!env.BOOKING_CONFIG) defaultDeploymentConfig = validated;
  else envConfigCache.set(env, validated);
  return validated;
}
export function units(
  env: Env,
  scope: string,
  resource: string,
  capacity: number,
): Statement[] {
  return [
    q(
      env,
      "DELETE FROM resource_units WHERE scope=? AND resource=? AND unit>=?",
      scope,
      resource,
      capacity,
    ),
    q(
      env,
      "INSERT OR IGNORE INTO resource_units(scope,resource,unit) SELECT ?,?,CAST(value AS INTEGER) FROM json_each(?)",
      scope,
      resource,
      JSON.stringify(Array.from({ length: capacity }, (_, i) => i)),
    ),
  ];
}
function seed(env: Env, scope: string, demo: boolean): Statement[] {
  const initial = deploymentConfig(env),
    state = {
      preset: initial.preset,
      level: demo ? "full" : initial.level,
      layout: initial.layout,
      palette: initial.palette,
      ...(demo ? { photoVersion: 1 } : {}),
    };
  const statements = [
    q(
      env,
      "INSERT OR IGNORE INTO scopes(id,demo,state_json,secret,created_at,expires_at) VALUES(?,?,?,?,?,?)",
      scope,
      Number(demo),
      JSON.stringify(state),
      random(),
      now(env),
      demo ? now(env) + 86400000 : null,
    ),
  ];
  statements.push(...seedPreset(env, scope, initial.preset));
  return statements;
}
export function seedPreset(env: Env, scope: string, preset: Preset): Statement[] {
  const initial = deploymentConfig(env);
  const content = presetContent(preset),
    cfg = preset === initial.preset ? initial : content.config;
  const statements: Statement[] = [];
  statements.push(
    q(
      env,
      "INSERT OR IGNORE INTO settings(scope,preset,config_json) VALUES(?,?,?)",
      scope,
      preset,
      JSON.stringify(cfg),
    ),
  );
  const records = [
    ...content.services.map((data) => ({
      kind: "service",
      id: data.id,
      data,
    })),
    ...content.resources.map((data) => ({
      kind: "resource",
      id: data.id,
      data,
    })),
    ...content.locations.map((data) => ({
      kind: "location",
      id: data.id,
      data,
    })),
    ...content.categories.map((data) => ({
      kind: "category",
      id: `${preset}-${data.id}`,
      data,
    })),
  ];
  statements.push(
    q(
      env,
      "INSERT OR IGNORE INTO entities(scope,preset,kind,id,data) SELECT ?,?,json_extract(value,'$.kind'),json_extract(value,'$.id'),json_extract(value,'$.data') FROM json_each(?)",
      scope,
      preset,
      JSON.stringify(records),
    ),
  );
  const subjects = [
    ...content.resources.map((r) => [r.id, r.capacity] as const),
    ...content.locations.map((r) => [`loc:${r.id}`, r.capacity] as const),
    ...content.services.map((r) => [`svc:${r.id}`, r.capacity] as const),
  ];
  const values = subjects.flatMap(([resource, capacity]) =>
    Array.from({ length: capacity }, (_, unit) => ({ resource, unit })),
  );
  statements.push(
    q(
      env,
      "INSERT OR IGNORE INTO resource_units(scope,resource,unit) SELECT ?,json_extract(value,'$.resource'),json_extract(value,'$.unit') FROM json_each(?)",
      scope,
      JSON.stringify(values),
    ),
  );
  return statements;
}
export function cookie(request: Request, token: string, maxAge: number) {
  return `tl_booking_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`;
}
export async function sessionFor(
  request: Request,
  env: Env,
  force = false,
): Promise<Session> {
  const demo = env.DEMO_MODE === "true";
  const token = force
    ? undefined
    : request.headers
        .get("cookie")
        ?.split(";")
        .map((x) => x.trim())
        .find((x) => x.startsWith("tl_booking_session="))
        ?.slice("tl_booking_session=".length);
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const hash = await digest(token),
      row = await q(
        env,
        "SELECT s.*,c.demo,c.expires_at AS scope_expiry,json_extract(c.state_json,'$.photoVersion') AS photo_version FROM sessions s JOIN scopes c ON c.id=s.scope WHERE hash=?",
        hash,
      ).first<{
        scope: string;
        principal: string;
        role: Session["role"];
        expires_at: number;
        scope_expiry: number | null;
        photo_version: number | null;
        demo: number;
      }>();
    if (
      row &&
      row.expires_at > now(env) &&
      (row.scope_expiry === null || row.scope_expiry > now(env)) &&
      Boolean(row.demo) === demo
    ) {
      if (demo && row.photo_version == null) await refreshDemoPhotos(env, row.scope);
      return {
        hash,
        scope: row.scope,
        principal: row.principal,
        role: row.role,
        demo,
      };
    }
  }
  let stage = "session_rate_limit";
  try {
  await rateLimit(
    env,
    "session:" + (await digest(clientRateLimitId(request, env))),
    120,
    3600,
  );
  const raw = random(),
    hash = await digest(raw),
    scope = demo ? uid("demo_") : "business",
    principal = uid("visitor_"),
    ttl = demo ? 86400 : 30 * 86400;
  stage = "session_scope_lookup";
  const exists = await q(
    env,
    "SELECT id FROM scopes WHERE id=?",
    scope,
  ).first();
  stage = "session_seed_batch";
  await env.DB.batch([
    ...(exists ? [] : seed(env, scope, demo)),
    q(
      env,
      "INSERT INTO sessions(hash,scope,principal,role,expires_at) VALUES(?,?,?,'customer',?)",
      hash,
      scope,
      principal,
      now(env) + ttl * 1000,
    ),
  ]);
  return {
    hash,
    scope,
    principal,
    role: "customer",
    demo,
    cookie: cookie(request, raw, ttl),
  };
  } catch (error) {
    console.error(JSON.stringify({ stage, name: error instanceof Error ? error.name : "Error" }));
    throw error;
  }
}
export async function configFor(
  env: Env,
  s: Session,
): Promise<BusinessSettings> {
  const cached = configCache.get(s);
  if (cached) return cached;
  const scope = await scopeRow(env, s),
    state = JSON.parse(scope.state_json),
    deployed = deploymentConfig(env);
  const preset: Preset = s.demo
    ? choice(state.preset, PRESETS, "Preset")
    : deployed.preset;
  const row = await q(
    env,
    "SELECT config_json FROM settings WHERE scope=? AND preset=?",
    s.scope,
    preset,
  ).first<{ config_json: string }>();
  if (!row)
    fail(503, "CONFIG_NOT_FOUND", "Business configuration is not initialized.");
  const config = JSON.parse(row.config_json) as BusinessSettings;
  const resolved: BusinessSettings = {
    ...config,
    preset,
    level: s.demo ? state.level : deployed.level,
    ...(s.demo ? { layout: state.layout, palette: state.palette } : {}),
    brand: { ...config.brand, ...(s.demo ? { whatsapp: "", email: "" } : {}) },
  };
  configCache.set(s, resolved);
  return resolved;
}
export async function entities<T>(
  env: Env,
  s: Session,
  kind: string,
  preset: Preset,
): Promise<T[]> {
  return (
    await all<{ data: string }>(
      env,
      "SELECT data FROM entities WHERE scope=? AND kind=? AND preset=? ORDER BY rowid",
      s.scope,
      kind,
      preset,
    )
  ).map((r) => JSON.parse(r.data) as T);
}
// Upgrade stored fixtures once, before a returning demo visitor reads or edits
// them. Clients and new demo sessions never enter this branch.
async function refreshDemoPhotos(env: Env, scope: string) {
  const previousDetail: Record<Preset, string[]> = {
    medical: ["general", "family", "skin", "intro"],
    aesthetic: ["scalp"],
    detailing: [],
    consulting: ["strategy", "portfolio", "intro"],
  };
  const previousAlt: Record<Preset, [string, string]> = {
    medical: ["Ruang layanan kesehatan, foto ilustrasi", "A healthcare space, illustrative photo"],
    aesthetic: ["Handuk dan perlengkapan perawatan", "Towels and treatment supplies"],
    detailing: ["Perawatan kendaraan di area kerja", "Vehicle care in a service bay"],
    consulting: ["Ruang pertemuan profesional", "A professional meeting space"],
  };
  const pending = "EXISTS (SELECT 1 FROM scopes WHERE id=? AND demo=1 AND json_extract(state_json,'$.photoVersion') IS NULL)";
  const statements: Statement[] = [];
  const rows = await all<{ preset: Preset }>(
    env, "SELECT preset FROM settings WHERE scope=?", scope,
  );
  for (const { preset } of rows) {
    const defaults = presetContent(preset);
    const { brand } = defaults.config;
    const oldCover = `/images/${preset}.webp`;
    const oldDetailIds = new Set(previousDetail[preset].map((slug) => `${preset}-${slug}`));
    for (const service of defaults.services) {
      const oldImage = oldDetailIds.has(service.id) ? `/images/${preset}-detail.webp` : oldCover;
      statements.push(q(env, `UPDATE entities SET data=json_set(data, '$.image', ?)
        WHERE scope=? AND kind='service' AND id=? AND json_extract(data, '$.image')=? AND ${pending}`,
        service.image, scope, service.id, oldImage, scope));
    }
    statements.push(q(env, `UPDATE settings SET config_json=json_set(
        json_insert(config_json, '$.brand.visitPhoto', json(?)),
        '$.brand.heroImage', ?, '$.brand.heroAlt', json(?))
      WHERE scope=? AND preset=? AND json_extract(config_json, '$.brand.heroImage')=?
        AND json_extract(config_json, '$.brand.heroAlt.id')=? AND json_extract(config_json, '$.brand.heroAlt.en')=?
        AND ${pending}`, JSON.stringify(brand.visitPhoto ?? null), brand.heroImage, JSON.stringify(brand.heroAlt),
      scope, preset, oldCover, ...previousAlt[preset], scope));
  }
  statements.push(q(env, `UPDATE scopes SET state_json=json_set(state_json, '$.photoVersion', 1),
    revision=revision+1 WHERE id=? AND ${pending}`, scope, scope));
  await env.DB.batch(statements);
}
export async function bootstrap(
  env: Env,
  s: Session,
  staff = false,
): Promise<Bootstrap> {
  const config = await configFor(env, s),
    [services, resources, locations, categories, scope] = await Promise.all([
      entities<Service>(env, s, "service", config.preset),
      entities<Resource>(env, s, "resource", config.preset),
      entities<Location>(env, s, "location", config.preset),
      entities<ServiceCategory>(env, s, "category", config.preset),
      scopeRow(env, s),
    ]);
  return {
    demo: s.demo,
    config,
    capabilities: capabilities(config.level),
    role: s.role,
    revision: scope.revision,
    services: services.filter((x) => staff || x.active),
    resources: resources.filter((x) => staff || x.active),
    locations: locations.filter((x) => staff || x.active),
    categories,
    paymentConfigured: s.demo || Boolean(env.MIDTRANS_SERVER_KEY),
    ticketConfigured:
      s.demo || Boolean(env.TICKET_SECRET && env.TICKET_SECRET.length >= 32),
  };
}
/** Abort the whole SQL transaction when a conditional mutation affected no row. */
export function changedGuard(env: Env): Statement[] {
  const key = uid();
  return [
    q(env, "INSERT INTO mutation_guards(id,ok) VALUES(?,changes())", key),
    q(env, "DELETE FROM mutation_guards WHERE id=?", key),
  ];
}
/** Booking reads and schedule edits must use the same configuration revision. */
export function revisionGuard(
  env: Env,
  s: Session,
  revision: number,
): Statement[] {
  const key = uid();
  return [
    q(
      env,
      "INSERT INTO mutation_guards(id,ok) VALUES(?,CASE WHEN (SELECT revision FROM scopes WHERE id=?)=? THEN 1 ELSE 0 END)",
      key,
      s.scope,
      revision,
    ),
    q(env, "DELETE FROM mutation_guards WHERE id=?", key),
  ];
}
export function bumpRevision(
  env: Env,
  s: Session,
  revision: number,
): Statement[] {
  return [
    q(
      env,
      "UPDATE scopes SET revision=revision+1 WHERE id=? AND revision=?",
      s.scope,
      revision,
    ),
    ...changedGuard(env),
  ];
}
export async function expire(env: Env, s?: Session, bookingId?: string) {
  const stamp = now(env);
  const where = `status IN('requested','pending_confirmation','awaiting_payment') AND expires_at IS NOT NULL AND expires_at<=?${s ? " AND scope=?" : ""}${bookingId ? " AND id=?" : ""}`,
    args = [
      stamp,
      ...(s ? [s.scope] : []),
      ...(bookingId ? [bookingId] : []),
    ];
  const due = await q(
    env,
    `SELECT 1 AS hit FROM bookings WHERE ${where} LIMIT 1`,
    ...args,
  ).first();
  if (!due) return;
  const expired = await all<{ id: string; scope: string }>(
    env,
    `UPDATE bookings SET status='expired',payment_status=CASE WHEN paid_amount>refunded_amount THEN 'refund_due' ELSE payment_status END,refund_eligible=paid_amount-refunded_amount,expires_at=NULL,version=version+1,updated_at=? WHERE ${where} RETURNING id,scope`,
    stamp,
    ...args,
  );
  if (expired.length) {
    await env.DB.batch(
      expired.map((b) =>
        q(
          env,
          "INSERT INTO booking_events(id,scope,booking_id,action,actor,note,at) VALUES(?,?,?,'expired','system','Reservation expired',?)",
          uid("ev_"),
          b.scope,
          b.id,
          stamp,
        ),
      ),
    );
  }
}
