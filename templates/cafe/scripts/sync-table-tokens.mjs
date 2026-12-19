#!/usr/bin/env node
// Copy table QR tokens from content/tables.json into an initialized Turso database.
// Run after `npm run cafe -- rotate-table-tokens`. Reads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN from the
// environment, uses bound parameters only, and prints table ids only: never tokens or credentials.
// Older projects can copy this file and table-tokens.mjs into scripts/ and run it with node.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findWeakTableTokens } from './table-tokens.mjs';

const HELP = `Usage: npm run cafe -- sync-table-tokens-to-db [--dir <path>] [--dry-run] [--json]

Updates qr_token in the Turso "tables" table for every table whose token in
content/tables.json differs from the database. Set TURSO_DATABASE_URL and
TURSO_AUTH_TOKEN in the environment (for example with infisical run).
`;

export function parseSyncArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run' || arg === '--json' || arg === '--help') options[arg.slice(2)] = true;
    else if (arg === '--dir' && argv[index + 1] && !argv[index + 1].startsWith('--')) options.dir = argv[++index];
    else throw new Error(`Unknown or incomplete option ${arg}. Use --help.`);
  }
  return options;
}

/** Plan the updates. Pure, so it can be tested without a database. */
export function planTableTokenSync(fileTables, databaseRows) {
  const database = new Map(databaseRows.map(row => [String(row.id), String(row.qr_token ?? '')]));
  const updates = [], missing = [];
  for (const table of fileTables) {
    if (!database.has(table.id)) missing.push(table.id);
    else if (database.get(table.id) !== table.qrToken) updates.push({ id: table.id, qrToken: table.qrToken });
  }
  const fileIds = new Set(fileTables.map(table => table.id));
  const extra = [...database.keys()].filter(id => !fileIds.has(id));
  return { updates, missing, extra };
}

/**
 * All updates commit together or not at all. A batch would commit even when an UPDATE matches no row
 * (for example a table deleted after planning), so each row count is checked inside an interactive
 * transaction and anything unexpected rolls the whole transaction back.
 */
async function applyUpdates(client, updates, outletId) {
  const tx = await client.transaction('write');
  try {
    for (const update of updates) {
      const result = await tx.execute({
        sql: 'UPDATE tables SET qr_token = ? WHERE id = ? AND outlet_id = ?',
        args: [update.qrToken, update.id, outletId],
      });
      if (result.rowsAffected !== 1) {
        await tx.rollback();
        throw new Error(`Rolled back: table ${update.id} changed in the database during the update, so no token was changed. Run the command again.`);
      }
    }
    await tx.commit();
  } finally {
    tx.close();
  }
}

export async function syncTableTokens(options, { env = process.env, connect } = {}) {
  const directory = resolve(options.dir || process.cwd());
  const config = JSON.parse(await readFile(join(directory, 'config', 'cafe.json'), 'utf8'));
  const tenantSlug = config?.venue?.tenantSlug, outletSlug = config?.venue?.outletSlug;
  if (typeof tenantSlug !== 'string' || !tenantSlug || typeof outletSlug !== 'string' || !outletSlug) {
    throw new Error('config/cafe.json needs venue.tenantSlug and venue.outletSlug as text.');
  }
  const tables = JSON.parse(await readFile(join(directory, 'content', 'tables.json'), 'utf8')).tables;
  if (!Array.isArray(tables)) throw new Error('content/tables.json has no tables list.');
  const weak = findWeakTableTokens(tables);
  if (weak.length) throw new Error(`Guessable QR token for table ${weak.join(', ')}. Run npm run cafe -- rotate-table-tokens first.`);
  const url = env.TURSO_DATABASE_URL;
  if (!url || !/^(?:libsql|https|file):/.test(url)) throw new Error('Set TURSO_DATABASE_URL (libsql://...) and TURSO_AUTH_TOKEN in the environment.');
  const client = connect
    ? await connect(url, env.TURSO_AUTH_TOKEN)
    : (await import('@libsql/client')).createClient({ url, authToken: env.TURSO_AUTH_TOKEN });
  try {
    const outlets = await client.execute({
      sql: 'SELECT outlets.id AS id FROM outlets JOIN tenants ON tenants.id = outlets.tenant_id WHERE tenants.slug = ? AND outlets.slug = ?',
      args: [tenantSlug, outletSlug],
    });
    if (outlets.rows.length !== 1) throw new Error('The database has no single outlet for the tenant and outlet slugs in config/cafe.json.');
    const outletId = String(outlets.rows[0].id);
    const rows = await client.execute({ sql: 'SELECT id, qr_token FROM tables WHERE outlet_id = ?', args: [outletId] });
    const plan = planTableTokenSync(tables, rows.rows);
    // A dry run only reads: it never opens a write transaction.
    if (!options['dry-run'] && plan.updates.length) await applyUpdates(client, plan.updates, outletId);
    return { command: 'sync-table-tokens-to-db', dryRun: Boolean(options['dry-run']), updated: plan.updates.map(update => update.id), missingInDatabase: plan.missing, notInFile: plan.extra };
  } finally {
    client.close();
  }
}

export function syncSummary(result) {
  const lines = [result.updated.length
    ? `${result.dryRun ? 'Would update' : 'Updated'} the QR token for table ${result.updated.join(', ')}.`
    : 'The database already has the tokens from content/tables.json. Nothing changed.'];
  if (result.missingInDatabase.length) lines.push(`Not in the database, skipped: ${result.missingInDatabase.join(', ')}.`);
  if (result.notInFile.length) lines.push(`In the database but not in content/tables.json, unchanged: ${result.notInFile.join(', ')}.`);
  if (result.updated.length && !result.dryRun) lines.push('Reprint the QR codes for the updated tables.');
  return lines.join('\n');
}

export async function runSync(argv) {
  const options = parseSyncArguments(argv);
  if (options.help) { process.stdout.write(HELP); return; }
  const result = await syncTableTokens(options);
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${syncSummary(result)}\n`);
}

/** Database errors can echo connection details, so only this script's own messages are shown. */
export function safeSyncError(error) {
  if (error?.code === 'ENOENT' && error.path) return `Missing file: ${error.path}`;
  const own = error instanceof Error && /^(?:Guessable|Set TURSO|The database|Rolled back|config\/cafe\.json|content\/tables|Unknown or)/.test(error.message);
  return own ? error.message : 'Database request failed. Check TURSO_DATABASE_URL, TURSO_AUTH_TOKEN and the database schema.';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runSync(process.argv.slice(2)).catch(error => {
    process.stderr.write(`sync-table-tokens-to-db: ${safeSyncError(error)}\n`);
    process.exitCode = 1;
  });
}
