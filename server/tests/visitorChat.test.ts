/**
 * Tests for chat/visitorChatCore.ts — the website help chat's rules.
 *
 * Run: npx tsx tests/visitorChat.test.ts   (from captive-server/server)
 *
 * No network, no model, no Firestore.
 */

import {
  buildSystem,
  chatClientKey,
  DailyCap,
  MAX_MESSAGE_CHARS,
  MAX_TURNS,
  parseChatRequest,
  pricingLines,
  WindowLimiter,
} from '../src/chat/visitorChatCore';
import type { PublicPricing } from '../src/services/publicPricing';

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

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const q = (content: string) => ({ role: 'user', content });
const a = (content: string) => ({ role: 'assistant', content });

test('accepts a normal chat and trims it', () => {
  const r = parseChatRequest({ lang: 'de', page: '/de/pricing', messages: [q('  Was kostet es? ')] });
  assert(!('error' in r), 'accepted');
  assert(r.lang === 'de' && r.page === '/de/pricing', 'lang and page kept');
  assert(r.messages[0].content === 'Was kostet es?', 'trimmed');
});

test('unknown language falls back to English; the page is reduced to a path', () => {
  const r = parseChatRequest({ lang: 'fr', page: '/x?<script>', messages: [q('hi')] });
  assert(!('error' in r) && r.lang === 'en' && r.page === '/xscript', 'normalised');
});

test('refuses a message over the limit', () => {
  const r = parseChatRequest({ messages: [q('x'.repeat(MAX_MESSAGE_CHARS + 1))] });
  assert('error' in r && r.error === 'too_long', 'too_long');
});

test('refuses more than MAX_TURNS questions', () => {
  const messages = [];
  for (let i = 0; i < MAX_TURNS; i += 1) messages.push(q('q'), a('a'));
  messages.push(q('one more'));
  const r = parseChatRequest({ messages });
  assert('error' in r && r.error === 'too_many_turns', 'too_many_turns');
  const ok = parseChatRequest({ messages: messages.slice(2) });
  assert(!('error' in ok), 'exactly MAX_TURNS is fine');
});

test('refuses empty, out-of-order and malformed chats', () => {
  for (const body of [null, {}, { messages: [] }, { messages: [q('  ')] }]) {
    assert('error' in parseChatRequest(body), `refused ${JSON.stringify(body)}`);
  }
  assert('error' in parseChatRequest({ messages: [a('hi')] }), 'starts with assistant');
  assert('error' in parseChatRequest({ messages: [q('hi'), a('hello')] }), 'ends with assistant');
  assert('error' in parseChatRequest({ messages: [q('hi'), q('again')] }), 'two user turns');
  assert('error' in parseChatRequest({ messages: [{ role: 'user', content: 5 }] }), 'non-string');
  assert('error' in parseChatRequest({ messages: [{ role: 'system', content: 'x' }] }), 'system role');
});

const pricing: PublicPricing = {
  plans: [
    {
      name: 'Starter',
      description: 'One venue',
      marketing: { displayOrder: 1, tagline: 'For one café', badge: '', highlight: false, ctaLabel: '', features: ['Branded login page'] },
      freeTrialDays: null,
      prices: [{ label: 'Monthly', amount: 29, currency: 'chf', interval: 'month' }],
    },
  ],
  trialDays: 14,
  trialRequiresCard: true,
};

test('prices come only from the live feed', () => {
  const lines = pricingLines(pricing);
  assert(lines.includes('Starter') && lines.includes('29 CHF per month'), lines);
  assert(lines.includes('14 days') && lines.includes('card is needed'), 'trial terms');
  assert(pricingLines(null).includes('Do not quote any price'), 'no feed → no prices');
  assert(pricingLines({ ...pricing, plans: [] }).includes('Do not quote any price'), 'empty feed → no prices');
});

test('the system prompt holds the site text, the guides, the rules, and the language', () => {
  const req = parseChatRequest({ lang: 'de', page: '/de', messages: [q('hi')] });
  assert(!('error' in req), 'req');
  const s = buildSystem({ site: 'SITE TEXT HERE', guides: [{ slug: 'create-account', title: 'Create', body: 'Steps' }] }, pricing, req);
  assert(s.fixed.includes('SITE TEXT HERE') && s.fixed.includes('/docs/create-account'), 'grounding in the cached part');
  assert(s.fixed.includes('Never state a price'), 'rules');
  assert(!s.fixed.includes('29 CHF'), 'prices are not in the cached part');
  assert(s.live.includes('29 CHF') && s.live.includes('German') && s.live.includes('/de'), 'live part');
});

test('the per-IP window refuses past the limit and recovers', () => {
  const l = new WindowLimiter(2, 1000);
  assert(l.take('a', 0) && l.take('a', 10), 'two allowed');
  assert(!l.take('a', 20), 'third refused');
  assert(l.take('b', 20), 'other key unaffected');
  assert(l.take('a', 1011), 'allowed after the window');
});

test('the daily cap resets at UTC midnight', () => {
  const c = new DailyCap(1);
  const day1 = Date.UTC(2026, 11, 4, 23, 0);
  assert(c.take(day1) && !c.take(day1 + 1000), 'one per day');
  assert(c.take(Date.UTC(2026, 11, 5, 0, 1)), 'next day');
});

test('the client key is the address the proxy added (the last X-Forwarded-For entry)', () => {
  assert(chatClientKey('1.1.1.1, 2.2.2.2', '9.9.9.9') === '2.2.2.2', 'last entry');
  assert(chatClientKey(undefined, '9.9.9.9') === '9.9.9.9', 'falls back to req.ip');
  assert(chatClientKey('', undefined) === 'unknown', 'unknown');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
