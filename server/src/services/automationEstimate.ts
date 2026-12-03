/**
 * The pure half of the automation credit estimate (Ariva #198).
 *
 * `estimateAutomationRun` in campaigns.ts does the reads; everything that turns
 * those reads into numbers lives here, so it can be tested without Firestore:
 *
 *   - per-channel feasibility: can each channel's own budget plus the shared
 *     pool pay for a run, and how many runs does the TIGHTEST channel cover
 *   - runs per month: from the automation's own firings when it has them, or a
 *     first guess from recent Wi-Fi connects when it does not
 *   - the auto-refill state: on/off, floor, pack, channel, and how much of the
 *     monthly CHF cap is left — mirrored from cms `_lib/auto-refill.js`
 *     (`readSettings` + `refillAmountMinor`), which stays the authority for
 *     actually charging anything
 */

import {
  CREDIT_CHANNELS,
  SHARED_KEY,
  allocateReservation,
  availableTotal,
  spendableForChannel,
  type ChannelBalances,
  type CreditChannel,
} from './creditBuckets';
import { DEFAULT_CURRENCY, minorFactor } from '../adaptive/core/money';

// ── Per-channel feasibility ──────────────────────────────────────────────────

export interface AutomationChannelRow {
  channel: CreditChannel;
  /** Credits one run needs on this channel (worst case). */
  needed: number;
  /** What this channel can spend: its own budget plus the shared pool. */
  available: number;
  /** Credits missing to pay ONE run on this channel, after contention. */
  short: number;
  /** Runs this channel alone could pay for, ignoring the other channels. */
  runsCovered: number;
}

export interface AutomationFeasibility {
  perChannel: AutomationChannelRow[];
  /** Runs the wallet covers with every channel paid; null when a run is free. */
  runsAffordable: number | null;
  /** The wallet can pay for one full run on every channel. */
  sufficient: boolean;
  /** Enough credits in total, but on the wrong channels: the fix is "move". */
  sharedContended: boolean;
}

/**
 * Largest k for which k runs can be reserved at once, channel by channel.
 *
 * A run's channels contend for the one shared pool, so "runs covered" is not
 * the minimum of each channel's own answer — two channels can each look able to
 * pay 10 runs from the same 100 shared credits. Asking `allocateReservation`
 * (the same allocator the broadcast claim uses) for k runs answers it exactly;
 * feasibility is monotone in k, so a binary search finds the largest one.
 */
function maxRunsReservable(balances: ChannelBalances, perRun: Record<CreditChannel, number>, hi: number): number {
  let lo = 0;
  let top = Math.max(0, hi);
  while (lo < top) {
    const mid = Math.ceil((lo + top) / 2);
    const need = {} as Record<CreditChannel, number>;
    for (const c of CREDIT_CHANNELS) need[c] = perRun[c] * mid;
    if (allocateReservation(balances, need).ok) lo = mid;
    else top = mid - 1;
  }
  return lo;
}

export function automationFeasibility(
  balances: ChannelBalances | null,
  spendable: number,
  creditsPerChannel: Record<CreditChannel, number>,
): AutomationFeasibility {
  const creditsPerRun = CREDIT_CHANNELS.reduce((s, c) => s + (creditsPerChannel[c] || 0), 0);

  // No wallet reading: fall back to the pooled comparison, as the broadcast
  // estimate does. The estimate is advisory; the send path is the authority.
  if (!balances) {
    const runs = creditsPerRun > 0 ? Math.max(0, Math.floor(spendable / creditsPerRun)) : null;
    return {
      perChannel: CREDIT_CHANNELS.filter((c) => creditsPerChannel[c] > 0).map((c) => ({
        channel: c,
        needed: creditsPerChannel[c],
        available: spendable,
        short: 0,
        runsCovered: Math.max(0, Math.floor(spendable / creditsPerChannel[c])),
      })),
      runsAffordable: runs,
      sufficient: creditsPerRun === 0 || spendable >= creditsPerRun,
      sharedContended: false,
    };
  }

  const one = allocateReservation(balances, creditsPerChannel);
  const perChannel = CREDIT_CHANNELS.filter((c) => creditsPerChannel[c] > 0).map((c) => {
    const available = spendableForChannel(balances, c);
    return {
      channel: c,
      needed: creditsPerChannel[c],
      available,
      short: one.ok ? 0 : one.remaining[c],
      runsCovered: Math.floor(available / creditsPerChannel[c]),
    };
  });

  if (creditsPerRun === 0) {
    return { perChannel, runsAffordable: null, sufficient: true, sharedContended: false };
  }

  // Upper bound for the search: every spendable credit on the wallet.
  let total = availableTotal(balances[SHARED_KEY]);
  for (const c of CREDIT_CHANNELS) total += availableTotal(balances[c]);
  const runsAffordable = one.ok ? maxRunsReservable(balances, creditsPerChannel, Math.floor(total / creditsPerRun)) : 0;

  return {
    perChannel,
    runsAffordable,
    sufficient: one.ok,
    sharedContended: !one.ok && spendable >= creditsPerRun,
  };
}

// ── Runs per month ───────────────────────────────────────────────────────────

/**
 * Where the runs-per-month number came from, so the Review step can say how
 * much to trust it:
 *   history        the automation's own firings over at least a week
 *   early_history  it has fired, but for less than a week — scaled up, shaky
 *   first_guess    never fired (draft, or just turned on): recent Wi-Fi
 *                  connects of guests it would have fired for
 *   no_data        nothing to go on (the lookups failed)
 */
export type MonthlyBasis = 'history' | 'early_history' | 'first_guess' | 'no_data';

export const MONTH_DAYS = 30;
/** Below this much history the scaled number is marked as early. */
export const MIN_HISTORY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AutomationMonthly {
  runsPerMonth: number;
  basis: MonthlyBasis;
  /** Days of history behind the number (history bases only). */
  windowDays: number | null;
  /** Worst-case credits a month: runs × the per-run price. */
  creditsPerMonth: number;
  /** The same in money, minor units (Rappen for CHF). */
  costPerMonthMinor: number;
  currency: string;
}

/**
 * Firings counted from the automation's own send records.
 *
 * One firing writes at most one record per message (sent, failed or held), so
 * the busiest message index is the number of firings — a guest without a phone
 * still counts once through their email record. Records are what we count, not
 * guests: the same guest reconnecting five times is five firings.
 *
 * `times` are the records' scheduled times in ms; only the last 30 days count.
 * The window is 30 days, or less when the earliest record is newer (the
 * automation has not been running that long).
 */
export function firingsFromSends(
  records: Array<{ at: number | null; messageIndex: number | null }>,
  now: number,
): { firings: number; windowDays: number } | null {
  const since = now - MONTH_DAYS * DAY_MS;
  let earliest = Infinity;
  const perIndex = new Map<number, number>();
  for (const r of records) {
    if (r.at === null || !Number.isFinite(r.at)) continue;
    if (r.at < earliest) earliest = r.at;
    if (r.at < since) continue;
    const idx = r.messageIndex ?? 0;
    perIndex.set(idx, (perIndex.get(idx) ?? 0) + 1);
  }
  if (earliest === Infinity) return null;
  const firings = Math.max(0, ...perIndex.values());
  const windowDays = Math.min(MONTH_DAYS, Math.max(1, (now - earliest) / DAY_MS));
  return { firings, windowDays };
}

export function automationMonthly(input: {
  creditsPerRun: number;
  history: { firings: number; windowDays: number } | null;
  /** First-guess firings over the last 30 days; null when the lookup failed. */
  guess30d: number | null;
  creditsPerUnit: number;
  currency: string;
}): AutomationMonthly {
  let runsPerMonth = 0;
  let basis: MonthlyBasis = 'no_data';
  let windowDays: number | null = null;

  if (input.history && input.history.firings > 0) {
    windowDays = Math.round(input.history.windowDays * 10) / 10;
    runsPerMonth = Math.round((input.history.firings * MONTH_DAYS) / input.history.windowDays);
    basis = input.history.windowDays >= MIN_HISTORY_DAYS ? 'history' : 'early_history';
  } else if (input.guess30d !== null) {
    runsPerMonth = Math.max(0, Math.round(input.guess30d));
    basis = 'first_guess';
  }

  const creditsPerMonth = runsPerMonth * Math.max(0, input.creditsPerRun);
  const costPerMonthMinor =
    input.creditsPerUnit > 0 ? Math.round((creditsPerMonth * minorFactor(input.currency)) / input.creditsPerUnit) : 0;
  return { runsPerMonth, basis, windowDays, creditsPerMonth, costPerMonthMinor, currency: input.currency };
}

// ── Auto-refill and the monthly cap ──────────────────────────────────────────

export interface RefillConfig {
  defaultCurrency: string;
  currencies: Record<string, { creditsPerUnit: number }>;
  channelRates: {
    email: { creditsPerMessage: number };
    sms: { creditsPerSegment: number };
    whatsapp: { creditsPerMessage: number };
  };
}

export interface AutoRefillView {
  enabled: boolean;
  /** Set up enough to ever fire (floor and pack both set). */
  configured: boolean;
  /** Refill when spendable drops below this many credits. */
  thresholdCredits: number;
  /** Pack size in messages of `channel` ("2,000 SMS worth"). */
  refillMessages: number;
  /** The channel the pack buys for; null = the shared pool, any channel. */
  channel: CreditChannel | null;
  /** One pack, in credits and money. */
  packCredits: number;
  packAmountMinor: number;
  /** Monthly ceiling in minor units of `currency`; 0 = no cap. */
  monthlyCapMinor: number;
  spentThisMonthMinor: number;
  /** What the cap still allows this month; null when there is no cap. */
  capLeftMinor: number | null;
  /** Whole packs the cap still allows this month; null when there is no cap. */
  refillsLeftThisMonth: number | null;
  currency: string;
  /** Why auto-refill switched itself off (cms DISABLED_REASONS keys). */
  disabledReason: string | null;
  /** The channels a refill can top up for THIS automation. */
  helpsChannels: CreditChannel[];
  /** This automation's month fits inside what the cap has left; null = no cap or refill off. */
  capCoversMonth: boolean | null;
}

/** UTC month key — the same boundary cms `currentCapMonth` resets the cap on. */
export function currentCapMonth(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** cms credit-buckets.js `amountMinorForMessages`, verbatim. */
export function amountMinorForMessages(
  creditsPerUnit: number,
  creditsPerMessage: number,
  messages: number,
  currency: string = DEFAULT_CURRENCY,
): number {
  if (!(creditsPerUnit > 0) || !(creditsPerMessage > 0)) return 0;
  return Math.ceil((messages * creditsPerMessage * minorFactor(currency)) / creditsPerUnit);
}

export function autoRefillView(
  raw: unknown,
  config: RefillConfig,
  usedChannels: CreditChannel[],
  costPerMonthMinor: number,
  now = new Date(),
  /**
   * The tenant's credit currency (creditCurrency.ts). cms charges a refill only in it, and stops
   * auto-refill instead when the settings were saved in another currency; the view says the same.
   * Omitted: the saved currency, else the rate card's default, as before.
   */
  tenantCurrency: string | null = null,
): AutoRefillView {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const month = currentCapMonth(now);
  const savedCurrency = typeof r.currency === 'string' && r.currency ? r.currency : null;
  // Saved in another currency than credits are sold in now: cms turns it off at the next refill.
  const currencyChanged = Boolean(tenantCurrency && savedCurrency && savedCurrency !== tenantCurrency);
  const enabled = r.enabled === true && !currencyChanged;
  const thresholdCredits = Number(r.thresholdCredits) || 0;
  const refillMessages = Number(r.refillMessages) || 0;
  const channel = (CREDIT_CHANNELS as string[]).includes(r.channel) ? (r.channel as CreditChannel) : null;
  const monthlyCapMinor = Number(r.monthlyCapMinor) || 0;
  const spentThisMonthMinor = r.capMonth === month ? Number(r.spentThisMonthMinor) || 0 : 0;
  const currency = tenantCurrency || savedCurrency || config.defaultCurrency;

  // refillAmountMinor: a channel-less pack is priced at the email rate.
  const perUnit = config.currencies?.[currency]?.creditsPerUnit || 0;
  const priceChannel = channel || 'email';
  const rate =
    priceChannel === 'sms'
      ? config.channelRates?.sms?.creditsPerSegment
      : config.channelRates?.[priceChannel]?.creditsPerMessage;
  const packAmountMinor = refillMessages > 0 ? amountMinorForMessages(perUnit, Number(rate) || 0, refillMessages, currency) : 0;
  const packCredits = Math.floor((packAmountMinor * perUnit) / minorFactor(currency));

  const configured = thresholdCredits > 0 && refillMessages > 0 && packAmountMinor > 0;
  const capLeftMinor = monthlyCapMinor > 0 ? Math.max(0, monthlyCapMinor - spentThisMonthMinor) : null;
  const refillsLeftThisMonth =
    capLeftMinor === null ? null : packAmountMinor > 0 ? Math.floor(capLeftMinor / packAmountMinor) : 0;

  // A pack earmarked for SMS does nothing for a starved WhatsApp budget.
  const helpsChannels = channel ? usedChannels.filter((c) => c === channel) : [...usedChannels];

  const capCoversMonth =
    enabled && configured && capLeftMinor !== null ? capLeftMinor >= costPerMonthMinor : null;

  return {
    enabled,
    configured,
    thresholdCredits,
    refillMessages,
    channel,
    packCredits,
    packAmountMinor,
    monthlyCapMinor,
    spentThisMonthMinor,
    capLeftMinor,
    refillsLeftThisMonth,
    currency,
    disabledReason:
      typeof r.disabledReason === 'string' ? r.disabledReason : currencyChanged && r.enabled === true ? 'currency_changed' : null,
    helpsChannels,
    capCoversMonth,
  };
}
