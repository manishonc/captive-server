/**
 * Venue automation sends are never lost (services/venueSendQueue.ts).
 *
 * Pins:
 *  - which provider errors are retried (network, 429, 5xx, Meta's transient codes)
 *    and which are final (bad number, STOP, template problems);
 *  - no venue send path waits in a `setTimeout` any more, and all 6 of them
 *    (captive.ts + socialWifiWebhook.ts, SMS / WhatsApp / email) go through
 *    `deliverVenueSend`, never straight to a provider;
 *  - the adaptive-worker runs `venue_send` tasks, and doesn't arm a rollup for them.
 *
 * Run: npx tsx tests/venueSendQueue.test.ts   (from captive-server/server)
 * No Firestore, no credentials.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { isTransientSendError } from '../src/services/venueSendRules';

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

function assert(cond: unknown, message: string) {
  if (!cond) throw new Error(message);
}

const src = (p: string) => readFileSync(join(__dirname, '..', 'src', p), 'utf8');
const waErr = (code: number, msg = 'x') => new Error(`[WHATSAPP API ERROR] ${code}: ${msg}`);
const httpErr = (status: number, code?: number) => Object.assign(new Error(`HTTP ${status}`), { status, code });

console.log('\nvenueSendQueue — which failures are retried');

test('network errors (no HTTP answer) are retried', () => {
  assert(isTransientSendError(new Error('fetch failed')), 'fetch failed');
  assert(isTransientSendError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'ECONNRESET');
});

test('Meta rate limits, server errors and "try later" codes are retried', () => {
  for (const code of [130429, 131000, 131016, 131048, 131056, 80007, 1, 2, 4, 429, 500, 503]) {
    assert(isTransientSendError(waErr(code)), `Meta ${code} should be retried`);
  }
});

test('Meta refusals are final: bad number, template problems, bad parameters', () => {
  for (const code of [131026, 131030, 131008, 131009, 132000, 132001, 132015, 100, 400]) {
    assert(!isTransientSendError(waErr(code)), `Meta ${code} should be final`);
  }
});

test('Twilio / Brevo: 429, 408 and 5xx are retried, other 4xx are final', () => {
  assert(isTransientSendError(httpErr(429, 20429)), '429');
  assert(isTransientSendError(httpErr(408)), '408');
  assert(isTransientSendError(httpErr(503)), '503');
  assert(!isTransientSendError(httpErr(400, 21211)), 'Twilio 21211 invalid number');
  assert(!isTransientSendError(httpErr(400, 21610)), 'Twilio 21610 STOP');
  assert(!isTransientSendError(httpErr(401)), '401');
  assert(isTransientSendError({ response: { status: 502 }, message: 'bad gateway' }), 'response.status 502');
  assert(!isTransientSendError({ statusCode: 400, message: 'invalid email' }), 'statusCode 400');
});

console.log('\nvenueSendQueue — every venue send path uses it');

const captive = src('routes/captive.ts');
const social = src('routes/socialWifiWebhook.ts');

test('no venue send waits in memory (setTimeout) any more', () => {
  assert(!/setTimeout\s*\(/.test(captive), 'captive.ts still has a setTimeout');
  assert(!/setTimeout\s*\(/.test(social), 'socialWifiWebhook.ts still has a setTimeout');
});

test('no venue send path calls a provider directly', () => {
  for (const [name, text] of [['captive.ts', captive], ['socialWifiWebhook.ts', social]] as const) {
    assert(!/\bscheduleSms\s*\(/.test(text), `${name} calls scheduleSms directly`);
    assert(!/\bsendEmail\s*\(/.test(text), `${name} calls sendEmail directly`);
    assert(!/\bsendWhatsAppTemplate\s*\(/.test(text), `${name} calls sendWhatsAppTemplate directly`);
  }
});

test('all 6 send loops hand their message to deliverVenueSend', () => {
  for (const [name, text] of [['captive.ts', captive], ['socialWifiWebhook.ts', social]] as const) {
    const calls = text.match(/await deliverVenueSend\(/g) ?? [];
    assert(calls.length === 3, `${name}: ${calls.length} deliverVenueSend calls, expected 3`);
    for (const ch of ['sms', 'whatsapp', 'email']) {
      assert(new RegExp(`deliverVenueSend\\(\\s*\\{\\s*channel: '${ch}'`).test(text), `${name}: no ${ch} deliverVenueSend`);
    }
  }
});

test('the adaptive-worker runs venue_send tasks and arms no rollup for them', () => {
  const worker = src('adaptive/worker/worker.ts');
  assert(/case 'venue_send':[\s\S]{0,400}runVenueSendTask\(/.test(worker), 'worker has no venue_send case');
  assert(/task\.kind !== 'venue_send'\)/.test(worker), 'worker arms a rollup for venue_send');
  assert(/\| 'venue_send'/.test(src('adaptive/queue/firestoreQueue.ts')), 'TaskKind lacks venue_send');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed) process.exit(1);
