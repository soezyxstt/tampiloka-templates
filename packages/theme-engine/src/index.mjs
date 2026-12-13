/** Composition owns geometry. Brand identity owns color, font and assets. */
export const layouts = Object.freeze({
  editorial: { name: 'Editorial', description: 'Foto pembuka, cerita singkat, dan koleksi terbuka.' },
  market: { name: 'Market', description: 'Kategori tetap terlihat, pencarian utama, dan grid padat.' },
  atelier: { name: 'Atelier', description: 'Koleksi visual dengan ukuran gambar yang beragam.' },
  compact: { name: 'Compact', description: 'Daftar produk dan pembelian cepat dalam satu baris.' },
});
/**
 * Warm, low-glare palettes for shopping and food ordering. Every pair below is
 * checked against AGENTS.md: text/muted >= 4.5:1 on canvas and surface,
 * onAction >= 4.5:1 on action, accent >= 4.5:1 on canvas, focus >= 3:1.
 * IDs are a public config contract; change values, never rename IDs.
 */
export const palettes = Object.freeze({
  sand: { name: 'Sand', canvas: '#f7f5f1', surface: '#ffffff', text: '#2a2420', muted: '#6b635b', action: '#2a2420', onAction: '#ffffff', border: '#e3ddd5', focus: '#9a5a3a', accent: '#a4492a' },
  ink: { name: 'Ink', canvas: '#f6f6f6', surface: '#ffffff', text: '#1c1c1e', muted: '#5e5e66', action: '#1c1c1e', onAction: '#ffffff', border: '#e0e0e3', focus: '#4a5578', accent: '#a4492a' },
  forest: { name: 'Forest', canvas: '#f3f6f2', surface: '#ffffff', text: '#1a2e23', muted: '#55675b', action: '#245a40', onAction: '#ffffff', border: '#d5dfd5', focus: '#2f7a55', accent: '#8a5a1f' },
});
export const cardVariants = Object.freeze(['open', 'framed', 'soft']);
export const buttonVariants = Object.freeze(['solid', 'outline']);
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_RE = /^(?:rgba?|hsla?|hwb|ok?lab|ok?lch)\(\s*(?:[0-9.+-]+(?:%|deg|rad|grad|turn)?|none)(?:[\s,/]+(?:[0-9.+-]+(?:%|deg|rad|grad|turn)?|none)){2,3}\s*\)$/i;

const BRAND_TOKEN_ENTRIES = Object.freeze([
  ['canvas', '--brand-canvas'],
  ['surface', '--brand-surface'],
  ['text', '--brand-text'],
  ['muted', '--brand-muted'],
  ['action', '--brand-action'],
  ['onAction', '--brand-on-action'],
  ['border', '--brand-border'],
  ['focus', '--brand-focus'],
  ['accent', '--brand-accent'],
]);

const PALETTE_VARS = Object.freeze(
  Object.fromEntries(
    Object.entries(palettes).map(([id, p]) => [
      id,
      Object.freeze(Object.fromEntries(BRAND_TOKEN_ENTRIES.map(([key, cssVar]) => [cssVar, p[key]]))),
    ]),
  ),
);

function isValidColor(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) || FUNC_COLOR_RE.test(trimmed);
}

export function resolveAppearance(input) {
  const safe = input && typeof input === 'object' ? input : {};
  return {
    layout: Object.hasOwn(layouts, safe.layout) ? safe.layout : 'editorial',
    palette: Object.hasOwn(palettes, safe.palette) ? safe.palette : 'sand',
    card: cardVariants.includes(safe.card) ? safe.card : 'open',
    button: buttonVariants.includes(safe.button) ? safe.button : 'solid',
  };
}

export function brandVariables(palette = 'sand', overrides) {
  const paletteId = Object.hasOwn(palettes, palette) ? palette : 'sand';
  const baseVars = PALETTE_VARS[paletteId];
  if (!overrides || typeof overrides !== 'object') return { ...baseVars };
  const result = { ...baseVars };
  for (const [key, cssVar] of BRAND_TOKEN_ENTRIES) {
    if (Object.hasOwn(overrides, key) && isValidColor(overrides[key])) {
      result[cssVar] = overrides[key].trim();
    }
  }
  return result;
}
