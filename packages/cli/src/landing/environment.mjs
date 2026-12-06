import { configuredOrigin, hostname } from './config.mjs';

export const ENVIRONMENTS = Object.freeze({
  staging: Object.freeze({
    id: 'staging', label: 'staging', infisicalEnv: 'staging',
    domainSuffixVar: 'TAMPILOKA_STAGING_DOMAIN_SUFFIX',
    portalOriginVar: 'TAMPILOKA_STAGING_PORTAL_ORIGIN',
    zoneIdVar: 'TAMPILOKA_STAGING_CLOUDFLARE_ZONE_ID',
    cafeOriginVar: 'TAMPILOKA_CAFE_STAGING_ORIGIN',
    issuer: 'https://auth-staging.tampiloka.site',
    signInUrl: 'https://staging.tampiloka.site/auth/sign-in',
    landingWorkerPrefix: 'tl-stg-', posWorkerPrefix: 'tl-pos-stg-',
    tursoPrefix: 'tl-stg-',
  }),
  production: Object.freeze({
    id: 'production', label: 'production', infisicalEnv: 'prod',
    domainSuffixVar: 'TAMPILOKA_PRODUCTION_DOMAIN_SUFFIX',
    portalOriginVar: 'TAMPILOKA_PRODUCTION_PORTAL_ORIGIN',
    zoneIdVar: 'TAMPILOKA_PRODUCTION_CLOUDFLARE_ZONE_ID',
    cafeOriginVar: 'TAMPILOKA_CAFE_PRODUCTION_ORIGIN',
    issuer: 'https://auth.tampiloka.site',
    signInUrl: 'https://tampiloka.site/auth/sign-in',
    landingWorkerPrefix: 'tl-prd-', posWorkerPrefix: 'tl-pos-prd-',
    tursoPrefix: 'tl-prd-',
  }),
});

export function environmentProfile(id = 'staging', environments = ENVIRONMENTS) {
  const profile = environments?.[id];
  if (!profile) throw new Error(`Environment tidak dikenal: ${id}. Gunakan staging atau production.`);
  return profile;
}

function profileOf(profileOrId) {
  if (profileOrId === undefined || profileOrId === null || typeof profileOrId === 'string') {
    return environmentProfile(profileOrId ?? 'staging');
  }
  return profileOrId;
}

export function posWorkerName(release, profileOrId) {
  const profile = profileOf(profileOrId);
  return `${profile.posWorkerPrefix}${release.slice(0, 32)}`;
}

export function landingWorkerName(slug, workerSuffix, profileOrId) {
  const profile = profileOf(profileOrId);
  return `${profile.landingWorkerPrefix}${slug.slice(0, 29).replace(/-+$/, '')}-${workerSuffix}`;
}

function required(env, name, label) {
  if (!env[name]) throw new Error(`Atur ${name} di runtime Infisical ${label} Tampiloka.`);
  return env[name];
}

export function resolveEnvironment(env, options = {}, environments = ENVIRONMENTS) {
  const profile = environmentProfile(options.env ?? 'staging', environments);
  if (profile.id === 'production' && options['confirm-production'] !== true) {
    throw new Error('--env production memerlukan --confirm-production.');
  }
  if (options['confirm-production'] === true && profile.id !== 'production') {
    throw new Error('--confirm-production hanya berlaku untuk --env production.');
  }

  const suffix = hostname(required(env, profile.domainSuffixVar, profile.label));
  const otherId = profile.id === 'production' ? 'staging' : 'production';
  const other = environments?.[otherId];
  const otherSuffix = other?.domainSuffixVar && env[other.domainSuffixVar]
    ? hostname(env[other.domainSuffixVar])
    : undefined;
  if (otherSuffix !== undefined && otherSuffix === suffix) {
    throw new Error(`Suffix domain ${profile.domainSuffixVar} dan ${other.domainSuffixVar} harus berbeda.`);
  }

  const issuer = configuredOrigin(required(env, 'TAMPILOKA_IDENTITY_URL', profile.label), 'TAMPILOKA_IDENTITY_URL');
  if (issuer !== profile.issuer) {
    throw new Error(`TAMPILOKA_IDENTITY_URL tidak cocok dengan environment ${profile.label}.`);
  }

  const optionalOrigin = (varName) => (varName && env[varName] ? configuredOrigin(env[varName], varName) : undefined);
  const portalOrigin = optionalOrigin(profile.portalOriginVar);
  const cafeOrigin = optionalOrigin(profile.cafeOriginVar);
  const otherPortalOrigin = optionalOrigin(other?.portalOriginVar);
  const otherCafeOrigin = optionalOrigin(other?.cafeOriginVar);
  const zoneId = profile.zoneIdVar && env[profile.zoneIdVar] ? env[profile.zoneIdVar] : undefined;
  const otherZoneId = other?.zoneIdVar && env[other.zoneIdVar] ? env[other.zoneIdVar] : undefined;

  if (portalOrigin !== undefined && otherPortalOrigin !== undefined && portalOrigin === otherPortalOrigin) {
    throw new Error(`${profile.portalOriginVar} dan ${other.portalOriginVar} harus berbeda.`);
  }
  if (cafeOrigin !== undefined && otherCafeOrigin !== undefined && cafeOrigin === otherCafeOrigin) {
    throw new Error(`${profile.cafeOriginVar} dan ${other.cafeOriginVar} harus berbeda.`);
  }
  if (zoneId !== undefined && otherZoneId !== undefined && zoneId === otherZoneId) {
    throw new Error(`${profile.zoneIdVar} dan ${other.zoneIdVar} harus berbeda.`);
  }

  return Object.freeze({
    ...profile, suffix, otherSuffix, issuer, portalOrigin, cafeOrigin, zoneId,
  });
}
