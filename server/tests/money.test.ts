/**
 * The shared money helper (adaptive/core/money.ts): the default currency, minor units and how an
 * amount is written — CHF as before, USD with a "$".
 *
 * Run: npx tsx tests/money.test.ts   (from captive-server/server)
 *
 * No Firestore. The load-bearing checks are the "byte-identical" ones: each formatter the call
 * sites had before this helper is copied here as it was, and the helper must write exactly the
 * same CHF string for every amount in a wide sweep. A change that moves one CHF character in an
 * owner email, the voucher or the Compare dialog goes red here first.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  currencyDecimals,
  DEFAULT_CURRENCY,
  formatMoney,
  LAUNCH_CURRENCIES,
  minorFactor,
  normalizeCurrency,
  toMajor,
  toMinor,
} from '../src/adaptive/core/money';
import { fmtMoney } from '../src/adaptive/core/owner/weeklyEmail';
import { offerValue } from '../src/adaptive/send/design';
import { offerText } from '../src/adaptive/core/diff';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${(error as Error).message}`);
  }
}

function eq<T>(actual: T, expected: T, msg = '') {
  if (actual !== expected) throw new Error(`${msg}${msg ? ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ── The formatters as they were before core/money.ts (copied, not imported) ──────────────────

function oldFmtNum(v: number): string {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.round(n).toLocaleString('en-US').replace(/,/g, "'");
}
/** core/owner/weeklyEmail.ts fmtMoney. */
function oldWeekly(minor: number, currency: string): string {
  const major = (typeof minor === 'number' && Number.isFinite(minor) ? minor : 0) / 100;
  if (major > 0 && major < 100) return `${currency} ${major.toFixed(2).replace(/\.00$/, '')}`;
  return `${currency} ${oldFmtNum(major)}`;
}
/** send/design/index.ts offerValue, the amount branch. */
function oldVoucher(value: number, currency: string | undefined): string {
  const major = value / 100;
  return `${currency || 'CHF'} ${Number.isInteger(major) ? String(major) : major.toFixed(2)}`;
}
/** core/diff.ts, an amount offer and the estimate hint. */
function oldCompare(value: number, currency: string | undefined): string {
  return `${(value / 100).toFixed(0)} ${currency ?? 'CHF'}`;
}
/** mcp/src/mcp/tools/adaptiveResultsView.ts formatMoney. */
function oldMcp(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toFixed(2)}`;
}

/** Amounts in minor units: small, round, odd, half-cents' neighbours, big, zero, negative. */
const SWEEP: number[] = (() => {
  const out = new Set<number>([0, 1, 5, 9, 10, 45, 50, 99, 100, 101, 105, 149, 150, 199, 450, 455, 999, 1000, 1005, 4500, 9949, 9950, 9999, 10000, 10001, 10049, 10050, 10099, 123000, 135000, 1234567, 99999999, 123456789012]);
  for (let i = 0; i <= 25000; i += 7) out.add(i);
  for (let i = 0; i <= 2000; i += 1) out.add(i * 113);
  for (const v of [-1, -50, -100, -150, -12345, 0.4, 0.5, 12.5, 1234.5, 99.995]) out.add(v);
  return [...out];
})();

console.log('\nMoney helper (core/money.ts)\n');

test('the default currency is CHF and the launch currencies are CHF and USD', () => {
  eq(DEFAULT_CURRENCY, 'CHF');
  eq(JSON.stringify(LAUNCH_CURRENCIES), JSON.stringify(['CHF', 'USD']));
});

test('normalizeCurrency: an upper-cased three-letter code, or the fallback', () => {
  eq(normalizeCurrency('chf'), 'CHF');
  eq(normalizeCurrency(' usd '), 'USD');
  eq(normalizeCurrency('EUR'), 'EUR');
  eq(normalizeCurrency(''), 'CHF');
  eq(normalizeCurrency('CH'), 'CHF');
  eq(normalizeCurrency('CHFX'), 'CHF');
  eq(normalizeCurrency('C1F'), 'CHF');
  eq(normalizeCurrency(undefined), 'CHF');
  eq(normalizeCurrency(null), 'CHF');
  eq(normalizeCurrency(840), 'CHF');
  eq(normalizeCurrency('xx', 'USD'), 'USD');
});

test('currencyDecimals and minorFactor come from Intl (2 for CHF and USD, 0 for JPY, 2 when unknown)', () => {
  eq(currencyDecimals('CHF'), 2);
  eq(currencyDecimals('USD'), 2);
  eq(currencyDecimals('JPY'), 0);
  eq(currencyDecimals('KWD'), 3);
  eq(currencyDecimals('not a code'), 2);
  eq(currencyDecimals(''), 2);
  eq(minorFactor('CHF'), 100);
  eq(minorFactor('USD'), 100);
  eq(minorFactor('JPY'), 1);
  eq(minorFactor('KWD'), 1000);
});

test('toMinor rounds to a whole minor unit; toMajor divides and does not round', () => {
  eq(toMinor(4.5, 'CHF'), 450);
  eq(toMinor(0.31, 'USD'), 31);
  eq(toMinor(1.005, 'CHF'), Math.round(1.005 * 100));
  eq(toMinor(310 / 100, 'CHF'), 310);
  eq(toMinor(500, 'JPY'), 500);
  eq(toMajor(450, 'CHF'), 4.5);
  eq(toMajor(1, 'USD'), 0.01);
  eq(toMajor(500, 'JPY'), 500);
  // The credit price maths the dashboard, the weekly email and the estimate do (credits ÷ per unit).
  for (const credits of [0, 1, 31, 99, 150, 1234, 98765]) {
    for (const perUnit of [100, 80, 125, 7]) eq(toMinor(credits / perUnit, 'CHF'), Math.round((credits / perUnit) * 100), `${credits}/${perUnit}`);
  }
});

test('CHF compact (the weekly email) is byte-identical to the old fmtMoney for every amount', () => {
  for (const v of SWEEP) {
    eq(formatMoney(v, 'CHF'), oldWeekly(v, 'CHF'), `formatMoney ${v}`);
    eq(fmtMoney(v, 'CHF'), oldWeekly(v, 'CHF'), `fmtMoney ${v}`);
  }
  eq(fmtMoney(Number.NaN, 'CHF'), oldWeekly(Number.NaN, 'CHF'));
  eq(fmtMoney(4500, 'CHF'), 'CHF 45');
  eq(fmtMoney(450, 'CHF'), 'CHF 4.50');
  eq(fmtMoney(135000, 'CHF'), "CHF 1'350");
});

test('CHF voucher (exact, no-break space, no grouping) is byte-identical to the old offerValue', () => {
  for (const v of SWEEP.filter((x) => x > 0)) {
    eq(formatMoney(v, 'CHF', { decimals: 'exact', grouping: false, separator: ' ' }), oldVoucher(v, 'CHF'), `${v}`);
    eq(offerValue({ kind: 'amount', value: v, currency: 'CHF' }, 'en'), oldVoucher(v, 'CHF'), `offerValue ${v}`);
    eq(offerValue({ kind: 'amount', value: v }, 'de'), oldVoucher(v, undefined), `offerValue no currency ${v}`);
    eq(offerValue({ kind: 'amount', value: v, currency: '' }, 'fr'), oldVoucher(v, ''), `offerValue empty currency ${v}`);
  }
  eq(offerValue({ kind: 'amount', value: 450, currency: 'EUR' }, 'en'), 'EUR 4.50');
});

test('CHF Compare dialog (whole, code after) is byte-identical to the old diff.ts text', () => {
  const base = { label: { en: 'Treat' }, expiryDays: 14 } as Parameters<typeof offerText>[0];
  for (const v of SWEEP) {
    eq(formatMoney(v, 'CHF', { decimals: 'whole', grouping: false, codeAfter: true }), oldCompare(v, 'CHF'), `${v}`);
    eq(offerText({ ...base, kind: 'amount', value: v, currency: 'CHF' }), `“Treat” · ${oldCompare(v, 'CHF')} off · 14 days`, `amount ${v}`);
    eq(offerText({ ...base, kind: 'upsell', value: v }), `“Treat” · guest pays ${oldCompare(v, undefined)} · 14 days`, `upsell ${v}`);
  }
});

test('CHF fixed (the MCP results) is byte-identical to the old mcp formatMoney', () => {
  for (const v of SWEEP) eq(formatMoney(v, 'CHF', { decimals: 'fixed', grouping: false }), oldMcp(v, 'CHF'), `${v}`);
});

test('USD: "$" first, comma thousands, in every style', () => {
  eq(formatMoney(450, 'USD'), '$4.50');
  eq(formatMoney(4500, 'USD'), '$45');
  eq(formatMoney(123000, 'USD'), '$1,230');
  eq(formatMoney(123456789, 'USD'), '$1,234,568');
  eq(formatMoney(0, 'USD'), '$0');
  eq(formatMoney(-12345, 'USD'), '-$123');
  eq(formatMoney(450, 'usd'), '$4.50');
  eq(fmtMoney(123000, 'USD'), '$1,230');
  eq(offerValue({ kind: 'amount', value: 450, currency: 'USD' }, 'en'), '$4.50');
  eq(offerValue({ kind: 'amount', value: 500, currency: 'USD' }, 'de'), '$5');
  eq(formatMoney(500, 'USD', { decimals: 'whole', grouping: false, codeAfter: true }), '$5');
  eq(formatMoney(123000, 'USD', { decimals: 'fixed', grouping: false }), '$1230.00');
  eq(formatMoney(123000, 'USD', { decimals: 'fixed' }), '$1,230.00');
});

test('any other code: "CODE " first, comma thousands; the code is written as given', () => {
  eq(formatMoney(450, 'EUR'), 'EUR 4.50');
  eq(formatMoney(123000, 'EUR'), 'EUR 1,230');
  eq(formatMoney(123000, 'GBP', { decimals: 'fixed' }), 'GBP 1,230.00');
  eq(formatMoney(5000, 'JPY'), 'JPY 5,000');
  eq(formatMoney(50, 'JPY'), 'JPY 50');
  eq(formatMoney(450, 'eur'), 'eur 4.50');
  eq(formatMoney(123000, 'CHF', { decimals: 'fixed' }), "CHF 1'230.00");
  eq(formatMoney(123000, 'CHF', { decimals: 'exact', separator: ' ' }), "CHF 1'230");
});

test('the mcp copy (mcp/src/money.ts) has the same code as the source', () => {
  const body = (p: string) => {
    const text = readFileSync(resolve(__dirname, p), 'utf8');
    return text.slice(text.indexOf('export const DEFAULT_CURRENCY'));
  };
  const source = body('../src/adaptive/core/money.ts');
  const copy = body('../../mcp/src/money.ts');
  if (source !== copy) throw new Error('mcp/src/money.ts drifted from server/src/adaptive/core/money.ts');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
