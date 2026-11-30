/**
 * Tests for services/consentProof.ts (task #204 item 5): the records the server stores as proof of
 * consent, built from what the portal sends plus what only the server can vouch for.
 *
 * Run: npx tsx tests/consentProof.test.ts   (from captive-server/server)
 *
 * The routes and the document lookups run against the emulator in tests/emulator/consentProof.test.ts.
 */

import {
  CONSENT_PROOF_VERSION,
  buildConsentProof,
  documentRef,
  reconnectConsentUpdates,
  sha256Hex,
  type ConsentAnswers,
  type DocumentLookup,
} from '../src/services/consentProof';
import type { ResolvedPortalDocument } from '../src/services/portalDocuments';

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

const NOTICE = 'By continuing you accept the Terms of Service. The Privacy Policy explains how your details are used for WiFi access.';
const STEP = "I'd like to receive news and offers from this venue by email, SMS or WhatsApp, using the contact details I entered.\n\nI can stop at any time with the unsubscribe link in any email, or by replying STOP to an SMS or WhatsApp message.";
const PHONE_TIME = '2026-11-30T09:00:00.000Z';
const SERVER_TIME = '2026-11-30T09:00:02.500Z';
const CTX = { recordedAt: SERVER_TIME, language: 'de' };

const PRIVACY_DOC: ResolvedPortalDocument = { id: 'doc_privacy', scope: 'venue', version: 3, title: 'Datenschutz', content: 'Unsere Datenschutzerklärung', language: 'de' };
const TERMS_DOC: ResolvedPortalDocument = { id: 'doc_terms', scope: 'platform_default', version: 7, title: 'Terms', content: 'Platform terms text' };
const DOCS: { privacy: DocumentLookup; terms: DocumentLookup } = { privacy: PRIVACY_DOC, terms: TERMS_DOC };

/** What the item 4 portal sends (form-logic.js submitConsent). */
function portal(opts: { marketing: boolean; consentAsked?: boolean; noticeShown?: boolean }): ConsentAnswers {
  const consentAsked = opts.consentAsked ?? true;
  const noticeShown = opts.noticeShown ?? true;
  return {
    privacyPolicyConsent: noticeShown ? { given: true, timestamp: PHONE_TIME, version: '1.0', text: NOTICE } : { given: false, timestamp: PHONE_TIME, version: '1.0' },
    termsConsent: noticeShown ? { given: true, timestamp: PHONE_TIME, version: '1.0', text: NOTICE } : { given: false, timestamp: PHONE_TIME, version: '1.0' },
    marketingConsent: consentAsked
      ? { given: opts.marketing, timestamp: PHONE_TIME, version: '1.0', text: STEP }
      : { given: false, timestamp: PHONE_TIME, version: '1.0' },
    consentAsked,
    noticeShown,
  };
}

console.log('\nconsentProof');

test('a yes on both screens: version 2, server time, hashes, the documents the guest could open', () => {
  const p = buildConsentProof(portal({ marketing: true }), DOCS, CTX);
  assertEqual(p.privacyPolicyConsent, {
    given: true,
    timestamp: PHONE_TIME,
    version: CONSENT_PROOF_VERSION,
    text: NOTICE,
    screenSha256: sha256Hex(NOTICE),
    asked: true,
    recordedAt: SERVER_TIME,
    screenLanguage: 'de',
    document: { id: 'doc_privacy', version: 3, scope: 'venue', language: 'de', sha256: sha256Hex('Unsere Datenschutzerklärung') },
  }, 'privacy');
  assertEqual(p.termsConsent.document, { id: 'doc_terms', version: 7, scope: 'platform_default', sha256: sha256Hex('Platform terms text') }, 'terms document (main text: no language)');
  assertEqual(p.marketingConsent, {
    given: true,
    timestamp: PHONE_TIME,
    version: CONSENT_PROOF_VERSION,
    text: STEP,
    screenSha256: sha256Hex(STEP),
    asked: true,
    recordedAt: SERVER_TIME,
    screenLanguage: 'de',
  }, 'marketing (no document)');
});

test('"No thanks" on the step: not given, the words they said no to are kept', () => {
  const m = buildConsentProof(portal({ marketing: false }), DOCS, CTX).marketingConsent;
  assertEqual([m.given, m.asked, m.text, m.screenSha256], [false, true, STEP, sha256Hex(STEP)], 'explicit no');
});

test('step hidden: our "no" has no words and asked false', () => {
  const m = buildConsentProof(portal({ marketing: false, consentAsked: false }), DOCS, CTX).marketingConsent;
  assertEqual([m.given, m.asked, m.text, m.screenSha256], [false, false, undefined, undefined], 'hidden step');
});

test('a yes is not stored when the request says its words were not on screen', () => {
  const answers = portal({ marketing: true, consentAsked: false, noticeShown: false });
  // A client claiming yes anyway.
  answers.marketingConsent = { given: true, timestamp: PHONE_TIME, version: '1.0', text: STEP };
  answers.privacyPolicyConsent = { given: true, timestamp: PHONE_TIME, version: '1.0', text: NOTICE };
  answers.termsConsent = { given: true, timestamp: PHONE_TIME, version: '1.0', text: NOTICE };
  const p = buildConsentProof(answers, DOCS, CTX);
  assertEqual([p.marketingConsent.given, p.marketingConsent.text], [false, undefined], 'marketing');
  assertEqual([p.privacyPolicyConsent.given, p.privacyPolicyConsent.text, p.privacyPolicyConsent.document], [false, undefined, undefined], 'privacy');
  assertEqual([p.termsConsent.given, p.termsConsent.asked], [false, false], 'terms');
});

test('the venue switched the Privacy link off: notice shown, Privacy not given and no document', () => {
  const answers = portal({ marketing: true });
  answers.privacyPolicyConsent = { given: false, timestamp: PHONE_TIME, version: '1.0' };
  const p = buildConsentProof(answers, DOCS, CTX);
  assertEqual([p.privacyPolicyConsent.given, p.privacyPolicyConsent.asked, 'document' in p.privacyPolicyConsent], [false, true, false], 'privacy');
  assertEqual(p.termsConsent.given, true, 'terms still given');
});

test('fields the client makes up are not stored', () => {
  const answers = portal({ marketing: true });
  answers.privacyPolicyConsent = {
    given: true,
    timestamp: PHONE_TIME,
    version: '9',
    text: NOTICE,
    document: { id: 'fake', version: 99, scope: 'venue', sha256: '00' },
    screenSha256: 'bad',
    recordedAt: '2000-01-01T00:00:00.000Z',
    asked: false,
    extra: 'x',
  };
  const r = buildConsentProof(answers, DOCS, CTX).privacyPolicyConsent;
  assertEqual([r.version, r.recordedAt, r.screenSha256, r.asked, r.document?.id, 'extra' in r], ['2', SERVER_TIME, sha256Hex(NOTICE), true, 'doc_privacy', false], 'rebuilt');
});

test('an older portal (no flags): answers kept as sent, no asked field', () => {
  const answers: ConsentAnswers = {
    privacyPolicyConsent: { given: true, timestamp: PHONE_TIME, version: '1.0', text: 'old shared text' },
    termsConsent: { given: true, timestamp: PHONE_TIME, version: '1.0', text: 'old shared text' },
    marketingConsent: { given: true, timestamp: PHONE_TIME, version: '1.0', text: 'old shared text' },
  };
  const p = buildConsentProof(answers, DOCS, { recordedAt: SERVER_TIME, language: null });
  assertEqual([p.marketingConsent.given, 'asked' in p.marketingConsent, 'asked' in p.privacyPolicyConsent, 'screenLanguage' in p.marketingConsent], [true, false, false, false], 'old portal');
  assertEqual(p.privacyPolicyConsent.document?.id, 'doc_privacy', 'document still recorded');
});

test('nothing sent: not given, timestamp falls back to the server time', () => {
  const p = buildConsentProof({}, {}, { recordedAt: SERVER_TIME, language: null });
  assertEqual(p.marketingConsent, { given: false, timestamp: SERVER_TIME, version: '2', recordedAt: SERVER_TIME }, 'marketing');
  assertEqual(p.privacyPolicyConsent.given, false, 'privacy');
});

test('a string "true" is not a yes', () => {
  const p = buildConsentProof({ marketingConsent: { given: 'true', text: STEP }, consentAsked: true }, {}, CTX);
  assertEqual(p.marketingConsent.given, false, 'given');
});

test('document lookups: nothing published → null; a failed read is noted; an empty document is flagged', () => {
  const none = buildConsentProof(portal({ marketing: true }), { privacy: null, terms: 'failed' }, CTX);
  assertEqual(none.privacyPolicyConsent.document, null, 'nothing published');
  assertEqual([none.termsConsent.documentLookupFailed, 'document' in none.termsConsent], [true, false], 'read failed');
  assertEqual(documentRef({ id: 'e', scope: 'legacy', version: null, content: '  ' }).empty, true, 'empty');
  assertEqual(documentRef({ id: 'e', scope: 'legacy', version: null }).sha256, sha256Hex(''), 'no content hashes as empty');
});

test('reconnect: only the guest\'s real answers replace the stored ones', () => {
  assertEqual(Object.keys(reconnectConsentUpdates(buildConsentProof(portal({ marketing: false }), DOCS, CTX))).sort(),
    ['marketingConsent', 'marketingOptIn', 'privacyPolicyConsent', 'termsConsent'], 'all three after both screens');
  const hidden = reconnectConsentUpdates(buildConsentProof(portal({ marketing: false, consentAsked: false }), DOCS, CTX));
  assertEqual(Object.keys(hidden).sort(), ['privacyPolicyConsent', 'termsConsent'], 'hidden step keeps marketing');
  assertEqual(reconnectConsentUpdates(buildConsentProof(portal({ marketing: false }), DOCS, CTX)).marketingOptIn, false, 'no → opt-in false');
  const noNotice = reconnectConsentUpdates(buildConsentProof(portal({ marketing: true, noticeShown: false }), DOCS, CTX));
  assertEqual(Object.keys(noNotice).sort(), ['marketingConsent', 'marketingOptIn'], 'no notice keeps Terms / Privacy');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
