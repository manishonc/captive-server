/**
 * Venue automation review ask: asked on every login until the guest rates,
 * never again once rated (services/venueReviewAskRules.ts, venueReviewAsk.ts).
 *
 * Pins:
 *  - which messages count as a review ask (built-in rating template, rating
 *    link or {{ratingUrl}} in SMS/email, default WhatsApp rating button);
 *  - what counts as "rated" on a send record;
 *  - every venue automation send loop (captive.ts and socialWifiWebhook.ts,
 *    3 channels each) runs the gate right after its empty-message check.
 *
 * Run: npx tsx tests/venueReviewAsk.test.ts   (from captive-server/server)
 * No Firestore, no credentials.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { anySendRated, isReviewAskMessage } from '../src/services/venueReviewAskRules';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}\n    ${(error as Error).message}`);
  }
}

function eq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
}

const RATE = 'https://visit.askheidi.app/venue123/rate';

console.log('\nisReviewAskMessage');

test('built-in rating template counts on every channel', () => {
  eq(isReviewAskMessage({ builtInTemplateId: 'boost-google-rating', content: 'hi' }, 'sms', RATE), true, 'sms');
  eq(isReviewAskMessage({ builtInTemplateId: 'boost-google-rating-email', subject: 's', body: 'b' }, 'email', RATE), true, 'email');
  eq(isReviewAskMessage({ builtInTemplateId: 'boost-google-rating-whatsapp', components: [] }, 'whatsapp', RATE), true, 'wa');
});

test('SMS with the rating link or {{ratingUrl}} counts', () => {
  eq(isReviewAskMessage({ content: `Rate us: ${RATE}` }, 'sms', RATE), true, 'literal url');
  eq(isReviewAskMessage({ content: 'Rate us: {{ratingUrl}}' }, 'sms', RATE), true, 'merge tag');
});

test('SMS without a rating link does not count', () => {
  eq(isReviewAskMessage({ content: 'Welcome! 10% off today.' }, 'sms', RATE), false, 'promo');
  eq(isReviewAskMessage({ content: 'https://visit.askheidi.app/other-venue/rate' }, 'sms', RATE), false, 'other venue');
});

test('email: link in body or subject counts, plain email does not', () => {
  eq(isReviewAskMessage({ subject: 'Hi', body: 'Rate us {{ratingUrl}}' }, 'email', RATE), true, 'body');
  eq(isReviewAskMessage({ subject: `Rate ${RATE}`, body: 'x' }, 'email', RATE), true, 'subject');
  eq(isReviewAskMessage({ subject: 'Hi', body: 'See you soon' }, 'email', RATE), false, 'plain');
});

test('WhatsApp: default send (rating button injected) counts, custom components do not', () => {
  eq(isReviewAskMessage({ templateName: 'restaurant_feedback_request' }, 'whatsapp', RATE), true, 'feedback template');
  eq(isReviewAskMessage({ templateName: 'welcome_offer' }, 'whatsapp', RATE), true, 'no components → rate button injected');
  eq(isReviewAskMessage({ templateName: 'welcome_offer', components: [{ type: 'body' }] }, 'whatsapp', RATE), false, 'custom components');
});

console.log('\nanySendRated');

test('no sends, or sends with no rating → not rated', () => {
  eq(anySendRated([]), false, 'empty');
  eq(anySendRated([{ rating: null, ratedAt: null }, {}]), false, 'nulls');
});

test('any send with a rating or ratedAt → rated', () => {
  eq(anySendRated([{ rating: null }, { rating: 2, ratedAt: {} }]), true, 'rating');
  eq(anySendRated([{ rating: null, ratedAt: { seconds: 1 } }]), true, 'ratedAt only');
});

console.log('\nevery send loop runs the gate');

const SRC = join(__dirname, '..', 'src', 'routes');
for (const file of ['captive.ts', 'socialWifiWebhook.ts']) {
  const src = readFileSync(join(SRC, file), 'utf8');
  for (const [cfg, channel, guard] of [
    ['smsConfig', 'sms', 'if (!msg.content) continue;'],
    ['whatsappConfig', 'whatsapp', 'if (!msg.templateName || !msg.languageCode) continue;'],
    ['emailConfig', 'email', 'if (!msg.subject || !msg.body) continue;'],
  ] as const) {
    test(`${file} ${channel}: gate built before the loop, checked right after the empty-message check`, () => {
      const loop = src.indexOf(`for (let i = 0; i < ${cfg}.messages.length; i++) {`);
      if (loop < 0) throw new Error('loop not found');
      const before = src.slice(Math.max(0, loop - 200), loop);
      if (!/const skipReviewAsk = reviewAskGate\(venueId, wifiGuestId, '[^']+'\);/.test(before)) throw new Error('gate not built before loop');
      const g = src.indexOf(guard, loop);
      const after = src.slice(g + guard.length, g + guard.length + 80);
      if (!after.trimStart().startsWith(`if (await skipReviewAsk(msg, '${channel}', i)) continue;`)) throw new Error('gate not checked after guard');
    });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
