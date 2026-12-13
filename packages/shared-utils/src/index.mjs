/** Shared presentation helpers; no business rules or stored customer data. */
const CURRENCY_FORMATTERS = new Map();
const MAX_CURRENCY_FORMATTERS = 100;
const ZERO_DECIMAL_CURRENCIES = new Set(['IDR', 'JPY', 'KRW', 'VND']);

function getCurrencyFormatter(locale, currency) {
  const normalizedCurrency = String(currency).toUpperCase();
  const key = `${locale}|${normalizedCurrency}`;
  let formatter = CURRENCY_FORMATTERS.get(key);
  if (formatter) return formatter;
  const options = { style: 'currency', currency: normalizedCurrency };
  if (ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency)) {
    options.maximumFractionDigits = 0;
  }
  formatter = new Intl.NumberFormat(locale, options);
  if (CURRENCY_FORMATTERS.size >= MAX_CURRENCY_FORMATTERS) {
    CURRENCY_FORMATTERS.delete(CURRENCY_FORMATTERS.keys().next().value);
  }
  CURRENCY_FORMATTERS.set(key, formatter);
  return formatter;
}

export function cn(...values) {
  const out = [];
  const seen = new Set();
  const stack = [...values].reverse();
  while (stack.length) {
    const item = stack.pop();
    if (!item) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (Array.isArray(item) && !seen.has(item)) {
      seen.add(item);
      for (let i = item.length - 1; i >= 0; i--) stack.push(item[i]);
    }
  }
  return out.join(' ');
}

export function formatCurrency(value, locale = 'id-ID', currency = 'IDR') {
  let numeric;
  if (typeof value === 'number') numeric = value;
  else if (typeof value === 'bigint') numeric = Number(value);
  else if (typeof value === 'string' && value.trim() !== '') numeric = Number(value);
  else numeric = NaN;
  if (!Number.isFinite(numeric)) throw new TypeError('Currency value must be finite.');
  return getCurrencyFormatter(locale, currency).format(numeric);
}

export function slugify(value) {
  if (value == null) return '';
  return String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/g, '');
}

export function initials(value) {
  if (value == null) return '';
  const trimmed = String(value).trim();
  if (!trimmed) return '';
  return trimmed.split(/\s+/).slice(0, 2).map(word => [...word][0] || '').join('').toUpperCase();
}
