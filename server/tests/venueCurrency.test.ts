/**
 * Venue local currency (step 4 of multi-currency): what a venue's guests and owner read money in.
 *
 * Run: npx tsx tests/venueCurrency.test.ts   (from captive-server/server)
 *
 * No Firestore. What these pin:
 *  - The venue's currency is its own pick, else the tenant's billing currency, else CHF; only
 *    launch currencies count.
 *  - The late check-out wording ("CHF {{slot.late_checkout_price}}", EN and DE, SMS and email)
 *    reads "$30" for a USD venue and is byte-identical for a CHF venue or values without a currency.
 *  - A missing price is still reported as missing (not hidden by the currency rewrite).
 *  - The owner preview (sampleValues) and the send values (renderValues) carry the currency.
 *  - Credits are priced in the venue's currency when no average spend is saved (dashboard and
 *    weekly email); a saved average spend keeps its own currency.
 */

import { launchCurrencyOrNull, venueCurrency } from '../src/adaptive/core/money';
import { RENDER_CURRENCY, localizePriceBlanks, renderText, sampleValues } from '../src/adaptive/core/render';
import { renderMessage, renderValues } from '../src/adaptive/engine/renderSend';
import { creditsValue } from '../src/adaptive/core/owner/dashboard';
import { venueBlock, type WeeklyInput, type WeeklyVenue } from '../src/adaptive/core/owner/weeklyEmail';
import { setupInputSchema } from '../src/adaptive/core/schemas';
import { SEED } from '../src/adaptive/seed/definitions';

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
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} expected ${e}, got ${a}`);
}

const checkout = SEED.variants.find((v) => v.poolKey === 'stay_checkout' && v.letter === 'A')!;
const texts = [
  checkout.channels.sms!.text,
  checkout.channels.email!.body,
  checkout.locales!.de!.sms!.text,
  (checkout.locales!.de!.email as { body: string }).body,
];

test('venue currency: own pick, else the billing currency, else CHF (launch currencies only)', () => {
  eq(venueCurrency('USD', 'CHF'), 'USD');
  eq(venueCurrency('usd', 'CHF'), 'USD');
  eq(venueCurrency(undefined, 'USD'), 'USD');
  eq(venueCurrency(null, 'CHF'), 'CHF');
  eq(venueCurrency('EUR', 'USD'), 'USD', 'EUR is not a launch currency');
  eq(venueCurrency(undefined, undefined), 'CHF');
  eq(venueCurrency('', 'nonsense'), 'CHF');
  eq(launchCurrencyOrNull('JPY'), null);
});

test('the seeded checkout wording still writes the price as "CHF {{slot.late_checkout_price}}"', () => {
  for (const t of texts) if (!t.includes('CHF {{slot.late_checkout_price}}')) throw new Error(`not found in: ${t}`);
});

test('a CHF venue (or no currency) reads the checkout wording byte for byte as before', () => {
  const base = { 'slot.late_checkout_price': '30', 'guestinfo.checkOutTime': '11:00', 'venue.name': 'Chalet', 'contact.firstName': 'Anna' };
  for (const t of texts) {
    const before = renderText(t, base).text;
    eq(renderText(t, { ...base, [RENDER_CURRENCY]: 'CHF' }).text, before);
    eq(localizePriceBlanks(t, { ...base, [RENDER_CURRENCY]: 'CHF' }), t);
    if (!before.includes('CHF 30')) throw new Error(`expected "CHF 30" in ${before}`);
  }
});

test('a USD venue reads "$30" in EN and DE, SMS and email', () => {
  const values = { 'slot.late_checkout_price': '30', 'guestinfo.checkOutTime': '11:00', [RENDER_CURRENCY]: 'USD' };
  const [smsEn, emailEn, smsDe, emailDe] = texts.map((t) => renderText(t, values).text);
  if (!smsEn.includes('Late check-out until 14:00 is $30.')) throw new Error(smsEn);
  if (!emailEn.includes('Late check-out until 14:00 is $30 – just ask')) throw new Error(emailEn);
  if (!smsDe.includes('kostet $30.')) throw new Error(smsDe);
  if (!emailDe.includes('kostet $30 – frag')) throw new Error(emailDe);
  for (const t of [smsEn, emailEn, smsDe, emailDe]) if (t.includes('CHF')) throw new Error(`CHF left in: ${t}`);
});

test('a missing price stays missing (the send is blocked, not sent as "$")', () => {
  const r = renderText('Late check-out is CHF {{slot.late_checkout_price}}.', { [RENDER_CURRENCY]: 'USD' });
  eq(r.unknown, ['slot.late_checkout_price']);
  eq(r.text, 'Late check-out is CHF {{slot.late_checkout_price}}.');
});

test('other CHF text and other blanks are left alone', () => {
  const v = { [RENDER_CURRENCY]: 'USD', 'offer.label': 'CHF 10 off', 'slot.x': '5' };
  eq(renderText('{{offer.label}} · CHF {{slot.x | default:"0"}} · 5 CHF', v).text, 'CHF 10 off · CHF 5 · 5 CHF');
});

test('the owner preview carries the venue currency (and none without one)', () => {
  const ctx = { lang: 'en' as const, venueName: 'Chalet', slots: { late_checkout_price: 30 }, offers: [] };
  eq(sampleValues(ctx)[RENDER_CURRENCY], undefined);
  eq(sampleValues({ ...ctx, currency: 'USD' })[RENDER_CURRENCY], 'USD');
  eq(renderText(texts[0], sampleValues({ ...ctx, currency: 'USD' })).text.includes('is $30.'), true);
});

test('a real send: SMS and email in the venue currency, CHF unchanged', () => {
  const inputs = {
    lang: 'en' as const,
    tz: 'Europe/Zurich',
    contact: { firstName: 'Anna', lastName: 'Muster' },
    venueName: 'Chalet',
    vars: {},
    slots: { late_checkout_price: 45 },
    offers: [],
    guestInfo: { locales: { en: { checkOutTime: '11:00', hostContactUrl: 'https://example.com/host' } } },
    links: { hub: 'hdf.to/h1b2' },
  };
  const sms = checkout.channels.sms!;
  const chf = renderMessage(sms, 'sms', renderValues({ ...inputs, currency: 'CHF' }));
  const none = renderMessage(sms, 'sms', renderValues(inputs));
  const usd = renderMessage(sms, 'sms', renderValues({ ...inputs, currency: 'USD' }));
  eq(chf.text, none.text);
  if (!chf.text.includes('CHF 45.')) throw new Error(chf.text);
  if (!usd.text.includes('is $45.')) throw new Error(usd.text);
  eq(usd.missing, []);
  eq(usd.fieldsUsed.includes('slot.late_checkout_price'), true);
  const email = renderMessage(checkout.channels.email!, 'email', renderValues({ ...inputs, currency: 'USD' }));
  if (!email.text.includes('is $45 –')) throw new Error(email.text);
});

test('credits are priced in the venue currency when no average spend is saved', () => {
  const perUnit = { CHF: 100, USD: 125 };
  eq(creditsValue(250, { averageSpend: null, creditsPerUnit: perUnit, defaultCurrency: 'USD' }), { amountMinor: 200, currency: 'USD' });
  eq(creditsValue(250, { averageSpend: { amountMinor: 4500, currency: 'CHF' }, creditsPerUnit: perUnit, defaultCurrency: 'USD' }), { amountMinor: 250, currency: 'CHF' });
});

test('weekly email: a venue without an average spend shows its credits in its own currency', () => {
  const week = {
    card: {
      guestsStarted: 3,
      cameBack: 0,
      messages: { total: 3, byChannel: { email: 3 }, service: 0 },
      creditsUsed: { total: 250, byChannel: { email: 250 } },
      estimatedRevenue: null,
      visits: { total: 5, first: 3, revisits: 2 },
    },
  };
  const input = (): WeeklyInput => ({
    lang: 'en',
    weekStart: '2026-11-23',
    weekEnd: '2026-11-29',
    venues: [],
    creditsLeft: 1000,
    creditsPerUnit: { CHF: 100, USD: 125 },
    defaultCurrency: 'CHF',
    dashboardUrl: 'https://example.com',
  });
  const venue = (currency?: string): WeeklyVenue => ({ venueId: 'v1', name: 'Chalet', week: { ...week, ...(currency ? { currency } : {}) }, prev: null, status: 'on' });
  const note = (v: WeeklyVenue) => venueBlock(v, input()).snapshot.map((s) => s.note ?? '').join(' | ');
  if (!note(venue()).includes('CHF 2.50')) throw new Error(note(venue()));
  eq(note(venue('CHF')), note(venue()));
  if (!note(venue('USD')).includes('$2')) throw new Error(note(venue('USD')));
});

test('the setup save takes a currency per venue (launch currencies only), none by default', () => {
  const base = { playbookKey: 'restaurant_growth', venueIds: ['v1'], journeys: {} };
  eq(setupInputSchema.parse(base).currencies, {});
  eq(setupInputSchema.parse({ ...base, currencies: { v1: 'USD' } }).currencies, { v1: 'USD' });
  if (setupInputSchema.safeParse({ ...base, currencies: { v1: 'EUR' } }).success) throw new Error('EUR accepted');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
