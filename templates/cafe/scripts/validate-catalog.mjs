#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { validateCatalogContent } from '../src/catalog/schema.ts';
import { findWeakTableTokens, weakTableTokenStatus } from './table-tokens.mjs';

try {
  const menu = JSON.parse(await readFile(resolve('content/menu.json'), 'utf8'));
  const tables = JSON.parse(await readFile(resolve('content/tables.json'), 'utf8'));
  const valid = validateCatalogContent(menu, tables);
  // Report table ids only; token values must never reach logs.
  const weak = findWeakTableTokens(valid.tables.tables);
  const status = weakTableTokenStatus(valid.menu, weak);
  if (status === 'fail') {
    throw new Error(`Guessable QR token for table ${weak.join(', ')}. Production refuses these tokens and the POS will not start. Run npm run cafe -- rotate-table-tokens and reprint those QR codes.`);
  }
  if (status === 'warn') {
    console.warn(`Warning: guessable QR token for table ${weak.join(', ')}. This is allowed only while the menu is sample content. Run npm run cafe -- rotate-table-tokens before you set sample:false.`);
  }
  console.log(`Catalog valid: ${valid.menu.items.length} items, ${valid.menu.categories.length} categories, ${valid.tables.tables.length} tables. sample=${valid.menu.sample}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
