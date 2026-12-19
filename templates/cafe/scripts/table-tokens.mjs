// Table QR token strength, shared by `cafe init`, `cafe doctor`, `cafe rotate-table-tokens`,
// `catalog:validate` and `tampiloka doctor`. Keep the rule identical to findWeakTableTokens in
// tampiloka-cafe packages/cafe-core/src/catalog/schema.ts: production refuses weaker tokens.
// Never print token values. Report table ids only.
import { randomBytes } from 'node:crypto';

export const MIN_TABLE_TOKEN_LENGTH = 22;
export const MIN_TABLE_TOKEN_DISTINCT = 10;

export function isWeakTableToken(token) {
  return typeof token !== 'string'
    || token.length < MIN_TABLE_TOKEN_LENGTH
    || !/^[A-Za-z0-9_-]+$/.test(token)
    || new Set(token).size < MIN_TABLE_TOKEN_DISTINCT;
}

/** Ids of tables whose qrToken is weak. */
export function findWeakTableTokens(tables) {
  return (Array.isArray(tables) ? tables : []).filter(table => isWeakTableToken(table?.qrToken)).map(table => String(table?.id));
}

/** 128 random bits as 22 URL-safe characters. Retries the rare draw with fewer than 10 distinct characters. */
export function generateTableToken() {
  for (;;) {
    const token = randomBytes(16).toString('base64url');
    if (!isWeakTableToken(token)) return token;
  }
}

/**
 * Returns a copy of a content/tables.json document with new tokens. With `onlyWeak`, strong tokens are kept,
 * so QR codes that are already printed for those tables keep working. Returns the rotated table ids.
 */
export function rotateTableTokens(document, { onlyWeak = false } = {}) {
  const next = structuredClone(document);
  const tables = Array.isArray(next?.tables) ? next.tables : [];
  const used = new Set(tables.map(table => table.qrToken));
  const rotated = [];
  for (const table of tables) {
    if (onlyWeak && !isWeakTableToken(table.qrToken)) continue;
    let token;
    do token = generateTableToken(); while (used.has(token));
    used.add(token);
    table.qrToken = token;
    rotated.push(String(table.id));
  }
  return { document: next, rotated };
}

/**
 * Severity for doctor and catalog:validate. Client content (sample:false) is what a database is seeded from,
 * so weak tokens there fail. The sample catalog cannot seed a client database and only warns.
 */
export function weakTableTokenStatus(menu, weakIds) {
  if (!weakIds.length) return 'pass';
  return menu?.sample === true ? 'warn' : 'fail';
}
