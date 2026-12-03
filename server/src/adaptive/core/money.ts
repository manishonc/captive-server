/**
 * Money, in one place: the default currency, minor units and how an amount is written.
 *
 * Every amount is stored in minor units of its own currency (Rappen for CHF, cents for USD).
 * HeidiFi priced in CHF only until December 2026; USD is the second launch currency. For CHF
 * every string here is byte-identical to what the call sites wrote before they came here
 * ("CHF 4.50", "CHF 1'350", "5 CHF off"), so the owner pages, emails and tests do not move.
 *
 * Written as:
 *  - CHF → "CHF " then the number, apostrophe thousands ("CHF 1'350", the Swiss way, like the cms);
 *  - USD → "$" then the number, comma thousands ("$4.50", "$1,230");
 *  - any other code → "CODE " then the number, comma thousands ("EUR 1,230").
 *
 * Pure: no Firestore, no packages. It lives in adaptive/core so the pure core (the WhatsApp
 * template code reaches core/schemas.ts) may import it; services import it from here too.
 *
 * mcp keeps a vendored copy (mcp/src/money.ts): keep the two in sync.
 */

export const DEFAULT_CURRENCY = 'CHF';

/** The currencies a tenant can be set up in today (more later). */
export const LAUNCH_CURRENCIES = ['CHF', 'USD'] as const;
export type LaunchCurrency = (typeof LAUNCH_CURRENCIES)[number];

/** An upper-cased three-letter code ("usd" → "USD"), or the fallback for anything else. */
export function normalizeCurrency(value: unknown, fallback: string = DEFAULT_CURRENCY): string {
  if (typeof value !== 'string') return fallback;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : fallback;
}

/** A launch currency ("usd" → "USD"), or null for anything else. */
export function launchCurrencyOrNull(value: unknown): LaunchCurrency | null {
  const code = normalizeCurrency(value, '');
  return (LAUNCH_CURRENCIES as readonly string[]).includes(code) ? (code as LaunchCurrency) : null;
}

/**
 * A venue's local currency (the money its guests and owners read: offers, average spend, the
 * late check-out price): the one saved on the venue (`AdaptiveVenues.currency`), else the
 * tenant's billing currency, else CHF. Only launch currencies count.
 */
export function venueCurrency(saved: unknown, tenantCurrency?: unknown): LaunchCurrency {
  return launchCurrencyOrNull(saved) ?? launchCurrencyOrNull(tenantCurrency) ?? (DEFAULT_CURRENCY as LaunchCurrency);
}

/** Digits after the decimal point (CHF 2, USD 2, JPY 0); 2 when the code is unknown or malformed. */
export function currencyDecimals(code: string): number {
  try {
    const d = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
    return typeof d === 'number' && Number.isInteger(d) && d >= 0 ? d : 2;
  } catch {
    return 2;
  }
}

/** Minor units in one major unit (100 for CHF and USD). */
export function minorFactor(code: string): number {
  return 10 ** currencyDecimals(code);
}

/** Major → minor units, rounded to a whole minor unit (CHF 4.5 → 450). */
export function toMinor(major: number, code: string): number {
  return Math.round(major * minorFactor(code));
}

/** Minor → major units, not rounded (450 → 4.5). */
export function toMajor(minor: number, code: string): number {
  return minor / minorFactor(code);
}

/** Currencies written with a symbol instead of their code. */
const SYMBOLS: Readonly<Record<string, string>> = { USD: '$' };

/** The thousands separator: the apostrophe for CHF (Swiss), a comma otherwise. */
function thousandsSeparator(code: string): string {
  return code.toUpperCase() === 'CHF' ? "'" : ',';
}

export interface FormatMoneyOptions {
  /**
   * How many decimals:
   *  - 'compact' (default): between 0 and 100 the currency's decimals with a trailing ".00"
   *    dropped ("CHF 45", "CHF 4.50"); otherwise a whole number, grouped ("CHF 1'350").
   *  - 'fixed': always the currency's decimals ("CHF 1230.00").
   *  - 'whole': no decimals (`toFixed(0)`: "CHF 5").
   *  - 'exact': a whole amount without decimals, else the currency's decimals ("CHF 5", "CHF 4.50").
   */
  decimals?: 'compact' | 'fixed' | 'whole' | 'exact';
  /** Thousands grouping ('fixed', 'whole' and 'exact' only; 'compact' always groups). Default true. */
  grouping?: boolean;
  /** Between the code and the number (default a space; the emails use a non-breaking space). Not used with a symbol. */
  separator?: string;
  /** The code after the number ("5 CHF"), the admin Compare dialog's style. Not used with a symbol ("$5"). */
  codeAfter?: boolean;
}

function groupDigits(text: string, sep: string): string {
  const m = /^(-?)(\d+)(.*)$/.exec(text);
  if (!m) return text;
  return `${m[1]}${m[2].replace(/\B(?=(\d{3})+(?!\d))/g, sep)}${m[3]}`;
}

/** The number part, without the code or symbol. */
function amountText(minor: number, code: string, opts: FormatMoneyOptions): string {
  const decimals = currencyDecimals(code);
  const major = toMajor(minor, code);
  const sep = thousandsSeparator(code);
  const mode = opts.decimals ?? 'compact';
  if (mode === 'compact') {
    if (major > 0 && major < 100) return major.toFixed(decimals).replace(/\.0+$/, '');
    return Math.round(major).toLocaleString('en-US').replace(/,/g, sep);
  }
  let text: string;
  if (mode === 'fixed') text = major.toFixed(decimals);
  else if (mode === 'whole') text = major.toFixed(0);
  else text = Number.isInteger(major) ? String(major) : major.toFixed(decimals);
  return opts.grouping === false ? text : groupDigits(text, sep);
}

/**
 * Minor units → the amount as owners and guests read it. The code is written as given (only
 * the symbol lookup ignores case), so a stored code always comes back unchanged.
 */
export function formatMoney(minor: number, currency: string, opts: FormatMoneyOptions = {}): string {
  const code = String(currency);
  const amount = amountText(minor, code, opts);
  const symbol = SYMBOLS[code.toUpperCase()];
  if (symbol) return amount.startsWith('-') ? `-${symbol}${amount.slice(1)}` : `${symbol}${amount}`;
  const sep = opts.separator ?? ' ';
  return opts.codeAfter ? `${amount}${sep}${code}` : `${code}${sep}${amount}`;
}
