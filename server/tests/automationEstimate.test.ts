/**
 * Tests for services/automationEstimate.ts — the automation editor's credit
 * estimate (Ariva #198).
 *
 * Run: npx tsx tests/automationEstimate.test.ts   (from captive-server/server)
 *
 * No Firestore. What these pin:
 *  - An empty SMS budget next to a full email budget is NOT "fine": the run is
 *    insufficient, the SMS row is short, and with enough credits overall the
 *    fix is "move" (sharedContended), not "add".
 *  - Runs covered come from the allocator, so two channels drawing on one
 *    shared pool are not each credited with the whole pool.
 *  - Runs per month: own firings scaled to 30 days, marked early under a week;
 *    a first guess when it has never fired; the busiest message index is the
 *    firing count (a guest without a phone still counts once).
 *  - Auto-refill mirrors cms auto-refill.js: pack priced at the channel rate
 *    (email when channel-less), cap left this month on the UTC month, a
 *    single-channel pack only helps that channel.
 */

import {
  autoRefillView,
  automationFeasibility,
  automationMonthly,
  amountMinorForMessages,
  currentCapMonth,
  firingsFromSends,
  type RefillConfig,
} from '../src/services/automationEstimate';
import { emptyChannelBalances, type ChannelBalances } from '../src/services/creditBuckets';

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

function assertEqual(actual: unknown, expected: unknown, label?: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label || 'value'}: got ${a}, want ${b}`);
}

function balances(spec: Record<string, [number, number, number?]>): ChannelBalances {
  const out = emptyChannelBalances();
  for (const [key, [subscription, purchased, reserved]] of Object.entries(spec)) {
    out[key] = { subscription, purchased, reserved: reserved ?? 0 };
  }
  return out;
}

const CONFIG: RefillConfig = {
  defaultCurrency: 'CHF',
  currencies: { CHF: { creditsPerUnit: 100 } },
  channelRates: { email: { creditsPerMessage: 1 }, sms: { creditsPerSegment: 15 }, whatsapp: { creditsPerMessage: 12 } },
};

const DAY = 24 * 60 * 60 * 1000;

console.log('\nper-channel feasibility');

test('empty SMS budget with a full email budget is insufficient and says move', () => {
  // 5,000 email credits, no SMS, no shared. Run = 1 email + 15 SMS.
  const b = balances({ email: [5000, 0] });
  const f = automationFeasibility(b, 5000, { email: 1, sms: 15, whatsapp: 0 });
  assertEqual(f.sufficient, false, 'sufficient');
  assertEqual(f.runsAffordable, 0, 'runsAffordable');
  assertEqual(f.sharedContended, true, 'sharedContended');
  const sms = f.perChannel.find((r) => r.channel === 'sms')!;
  assertEqual([sms.needed, sms.available, sms.short, sms.runsCovered], [15, 0, 15, 0], 'sms row');
  const email = f.perChannel.find((r) => r.channel === 'email')!;
  assertEqual([email.short, email.runsCovered], [0, 5000], 'email row');
  assertEqual(f.perChannel.map((r) => r.channel), ['email', 'sms'], 'only used channels');
});

test('genuinely empty wallet is insufficient and says add, not move', () => {
  const f = automationFeasibility(balances({ shared: [10, 0] }), 10, { email: 1, sms: 15, whatsapp: 0 });
  assertEqual([f.sufficient, f.sharedContended], [false, false]);
});

test('runs covered counts the shared pool once, not once per channel', () => {
  // 300 shared credits; a run takes 15 SMS + 12 WhatsApp = 27. Each channel
  // alone "covers" 20 or 25 runs; together they cover floor(300/27) = 11.
  const b = balances({ shared: [300, 0] });
  const f = automationFeasibility(b, 300, { email: 0, sms: 15, whatsapp: 12 });
  assertEqual(f.sufficient, true);
  assertEqual(f.runsAffordable, 11, 'runsAffordable');
  assertEqual(f.perChannel.map((r) => r.runsCovered), [20, 25], 'per-channel alone');
});

test('the tightest channel sets the runs', () => {
  // SMS has 150 of its own (10 runs), email has 1,000 (1,000 runs), no shared.
  const f = automationFeasibility(balances({ sms: [150, 0], email: [1000, 0] }), 1150, { email: 1, sms: 15, whatsapp: 0 });
  assertEqual(f.runsAffordable, 10);
});

test('reserved credits are not spendable', () => {
  const f = automationFeasibility(balances({ shared: [100, 0, 90] }), 10, { email: 0, sms: 15, whatsapp: 0 });
  assertEqual([f.sufficient, f.runsAffordable], [false, 0]);
});

test('a free run (no messages yet) is not insufficient', () => {
  const f = automationFeasibility(balances({}), 0, { email: 0, sms: 0, whatsapp: 0 });
  assertEqual([f.sufficient, f.runsAffordable, f.perChannel.length], [true, null, 0]);
});

test('no wallet reading falls back to the pooled numbers', () => {
  const f = automationFeasibility(null, 100, { email: 1, sms: 15, whatsapp: 0 });
  assertEqual([f.sufficient, f.runsAffordable, f.sharedContended], [true, 6, false]);
});

console.log('\nruns per month');

test('firings = busiest message index in the last 30 days', () => {
  const now = Date.UTC(2026, 10, 30);
  const recs = [
    // 3 firings at index 0 (email), 2 of them also got the SMS at index 1.
    { at: now - 2 * DAY, messageIndex: 0 },
    { at: now - 2 * DAY, messageIndex: 1 },
    { at: now - 3 * DAY, messageIndex: 0 },
    { at: now - 3 * DAY, messageIndex: 1 },
    { at: now - 4 * DAY, messageIndex: 0 },
    // older than 30 days: sets the window, not the count
    { at: now - 45 * DAY, messageIndex: 0 },
  ];
  assertEqual(firingsFromSends(recs, now), { firings: 3, windowDays: 30 });
});

test('a young automation reports its real window', () => {
  const now = Date.UTC(2026, 10, 30);
  const h = firingsFromSends([{ at: now - 2 * DAY, messageIndex: 0 }, { at: now - DAY, messageIndex: 0 }], now)!;
  assertEqual([h.firings, h.windowDays], [2, 2]);
});

test('no records means no history', () => {
  assertEqual(firingsFromSends([], Date.now()), null);
});

test('history over a week scales to 30 days and prices in CHF', () => {
  const m = automationMonthly({
    creditsPerRun: 30,
    history: { firings: 40, windowDays: 15 },
    guess30d: null,
    creditsPerUnit: 100,
    currency: 'CHF',
  });
  assertEqual([m.runsPerMonth, m.basis, m.creditsPerMonth, m.costPerMonthMinor], [80, 'history', 2400, 2400]);
});

test('under a week of history is marked early', () => {
  const m = automationMonthly({ creditsPerRun: 16, history: { firings: 6, windowDays: 3 }, guess30d: 99, creditsPerUnit: 100, currency: 'CHF' });
  assertEqual([m.runsPerMonth, m.basis], [60, 'early_history']);
});

test('never fired uses the first guess', () => {
  const m = automationMonthly({ creditsPerRun: 16, history: null, guess30d: 25, creditsPerUnit: 100, currency: 'CHF' });
  assertEqual([m.runsPerMonth, m.basis, m.creditsPerMonth, m.costPerMonthMinor], [25, 'first_guess', 400, 400]);
});

test('history with zero firings in the window falls back to the guess', () => {
  const m = automationMonthly({ creditsPerRun: 16, history: { firings: 0, windowDays: 30 }, guess30d: 4, creditsPerUnit: 100, currency: 'CHF' });
  assertEqual([m.runsPerMonth, m.basis], [4, 'first_guess']);
});

test('nothing to go on is no_data', () => {
  const m = automationMonthly({ creditsPerRun: 16, history: null, guess30d: null, creditsPerUnit: 100, currency: 'CHF' });
  assertEqual([m.runsPerMonth, m.basis, m.costPerMonthMinor], [0, 'no_data', 0]);
});

console.log('\nauto-refill and cap');

const NOV = new Date(Date.UTC(2026, 10, 15));

test('absent settings read as off', () => {
  const v = autoRefillView(null, CONFIG, ['email', 'sms'], 2400, NOV);
  assertEqual([v.enabled, v.configured, v.capLeftMinor, v.capCoversMonth], [false, false, null, null]);
});

test('SMS pack priced at the SMS rate, cap left this month', () => {
  // 200 SMS × 15 credits = 3,000 credits = CHF 30.00
  const v = autoRefillView(
    { enabled: true, thresholdCredits: 200, refillMessages: 200, channel: 'sms', monthlyCapMinor: 5000, spentThisMonthMinor: 3000, capMonth: currentCapMonth(NOV) },
    CONFIG,
    ['email', 'sms'],
    2400,
    NOV,
  );
  assertEqual([v.packCredits, v.packAmountMinor, v.capLeftMinor, v.refillsLeftThisMonth], [3000, 3000, 2000, 0]);
  assertEqual(v.helpsChannels, ['sms'], 'SMS pack only helps SMS');
  assertEqual(v.capCoversMonth, false, 'CHF 20 left < CHF 24 a month');
});

test('last month spend does not count against this month', () => {
  const v = autoRefillView(
    { enabled: true, thresholdCredits: 200, refillMessages: 2000, monthlyCapMinor: 5000, spentThisMonthMinor: 5000, capMonth: '2026-10' },
    CONFIG,
    ['sms', 'whatsapp'],
    1000,
    NOV,
  );
  // Channel-less pack: 2,000 at the email rate = 2,000 credits = CHF 20.
  assertEqual([v.channel, v.packCredits, v.spentThisMonthMinor, v.capLeftMinor, v.refillsLeftThisMonth], [null, 2000, 0, 5000, 2]);
  assertEqual(v.helpsChannels, ['sms', 'whatsapp'], 'shared pack helps every used channel');
  assertEqual(v.capCoversMonth, true);
});

test('no cap means capLeft is null, not zero', () => {
  const v = autoRefillView({ enabled: true, thresholdCredits: 100, refillMessages: 100, channel: 'whatsapp' }, CONFIG, ['whatsapp'], 9999, NOV);
  assertEqual([v.monthlyCapMinor, v.capLeftMinor, v.refillsLeftThisMonth, v.capCoversMonth, v.packCredits], [0, null, null, null, 1200]);
});

test('switched off by the CMS keeps its reason', () => {
  const v = autoRefillView({ enabled: false, disabledReason: 'card_declined', thresholdCredits: 1, refillMessages: 1 }, CONFIG, ['email'], 0, NOV);
  assertEqual([v.enabled, v.disabledReason], [false, 'card_declined']);
});

test('amountMinorForMessages matches the cms formula', () => {
  assertEqual(amountMinorForMessages(100, 15, 7), 105);
  assertEqual(amountMinorForMessages(100, 1, 1), 1);
  assertEqual(amountMinorForMessages(0, 15, 7), 0);
});

console.log('\ncredit currency (multi-currency step 3)');

const USD_CONFIG: RefillConfig = {
  ...CONFIG,
  currencies: { ...CONFIG.currencies, USD: { creditsPerUnit: 100 } },
};

test('a USD tenant sees the month and the pack in USD, same numbers as CHF', () => {
  const chf = automationMonthly({ creditsPerRun: 16, history: null, guess30d: 25, creditsPerUnit: 100, currency: 'CHF' });
  const usd = automationMonthly({ creditsPerRun: 16, history: null, guess30d: 25, creditsPerUnit: 100, currency: 'USD' });
  assertEqual([usd.costPerMonthMinor, usd.currency], [chf.costPerMonthMinor, 'USD']);
  const v = autoRefillView(
    { enabled: true, thresholdCredits: 200, refillMessages: 200, channel: 'sms', monthlyCapMinor: 5000, currency: 'USD' },
    USD_CONFIG,
    ['sms'],
    2400,
    NOV,
    'USD',
  );
  assertEqual([v.enabled, v.currency, v.packAmountMinor, v.packCredits, v.disabledReason], [true, 'USD', 3000, 3000, null]);
});

test('CHF tenant: passing the tenant currency changes nothing', () => {
  const raw = { enabled: true, thresholdCredits: 200, refillMessages: 200, channel: 'sms', monthlyCapMinor: 5000, currency: 'CHF' };
  const before = autoRefillView(raw, CONFIG, ['sms'], 2400, NOV);
  const after = autoRefillView(raw, CONFIG, ['sms'], 2400, NOV, 'CHF');
  assertEqual(after, before);
  const unsaved = { ...raw, currency: undefined };
  assertEqual(autoRefillView(unsaved, CONFIG, ['sms'], 2400, NOV, 'CHF'), autoRefillView(unsaved, CONFIG, ['sms'], 2400, NOV));
});

test('settings saved in CHF read as off once credits are sold in USD', () => {
  const v = autoRefillView(
    { enabled: true, thresholdCredits: 200, refillMessages: 200, channel: 'sms', monthlyCapMinor: 5000, currency: 'CHF' },
    USD_CONFIG,
    ['sms'],
    2400,
    NOV,
    'USD',
  );
  assertEqual([v.enabled, v.disabledReason, v.currency, v.capCoversMonth], [false, 'currency_changed', 'USD', null]);
});

test('amountMinorForMessages uses the currency minor unit', () => {
  assertEqual(amountMinorForMessages(100, 15, 7, 'USD'), 105);
  assertEqual(amountMinorForMessages(100, 15, 7, 'JPY'), 2);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
