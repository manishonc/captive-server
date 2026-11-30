/**
 * Tests for services/consentPageUpgrade.ts (task #204 item 4).
 *
 * Run: npx tsx tests/consentPageUpgrade.test.ts   (from captive-server/server)
 *
 * The CMS saved the whole consent page, so most venues store the OLD platform default word for word.
 * Those fields must switch to the new marketing-only default; text a venue wrote must not move; and a
 * translation of an upgraded field must go, because it translates the old consent.
 */

import { LEGACY_CONSENT_PAGE_V1, isLegacyConsentValue, withLegacyConsentUpgraded } from '../src/services/consentPageUpgrade';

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

const legacy = () => JSON.parse(JSON.stringify(LEGACY_CONSENT_PAGE_V1));

test('a page saved with the old default loses every consent field (the new default fills them)', () => {
  const out = withLegacyConsentUpgraded({ templateId: 'classic', consentPage: legacy() });
  assertEqual(out.consentPage, {});
  assertEqual(out.templateId, 'classic', 'other settings kept');
});

test('the old paragraphs match despite different line breaks and spacing', () => {
  const wrapped = LEGACY_CONSENT_PAGE_V1.bodyParagraphs.map((p) => p.replace(/, /g, ',\n        '));
  assertEqual(isLegacyConsentValue('bodyParagraphs', wrapped), true);
});

test('text the venue wrote is kept, next to upgraded default fields', () => {
  const cp = { ...legacy(), bodyParagraphs: ['Our own marketing words.'], heading: 'Bleib dran' };
  const out = withLegacyConsentUpgraded({ consentPage: cp });
  assertEqual(out.consentPage, { heading: 'Bleib dran', bodyParagraphs: ['Our own marketing words.'] });
});

test('one old paragraph plus one of their own is the venue\'s text', () => {
  const cp = { bodyParagraphs: [LEGACY_CONSENT_PAGE_V1.bodyParagraphs[0], 'Extra line.'] };
  assertEqual(withLegacyConsentUpgraded({ consentPage: cp }).consentPage, cp);
});

test('an empty subheading (hidden on purpose) is kept', () => {
  const out = withLegacyConsentUpgraded({ consentPage: { ...legacy(), subheading: '' } });
  assertEqual(out.consentPage, { subheading: '' });
});

test('translations of upgraded fields are dropped, translations of venue text kept', () => {
  const doc = {
    consentPage: { ...legacy(), heading: 'Our heading' },
    languages: {
      enabled: true,
      available: ['en', 'de'],
      translations: {
        de: {
          title: 'WLAN',
          consentPage: { heading: 'Unsere Überschrift', bodyParagraphs: ['Alte Einwilligung'], acceptButtonText: 'Akzeptieren' },
        },
        fr: { title: 'WiFi' },
      },
    },
  };
  const out = withLegacyConsentUpgraded(doc);
  assertEqual(out.languages.translations.de, { title: 'WLAN', consentPage: { heading: 'Unsere Überschrift' } });
  assertEqual(out.languages.translations.fr, { title: 'WiFi' });
  assertEqual(out.languages.enabled, true, 'language settings kept');
});

test('the stored document is not modified', () => {
  const doc = { consentPage: legacy(), languages: { translations: { de: { consentPage: { acceptButtonText: 'Ja' } } } } };
  const before = JSON.stringify(doc);
  withLegacyConsentUpgraded(doc);
  assertEqual(JSON.stringify(doc), before);
});

test('a page with no old default comes back as the same object', () => {
  const doc = { consentPage: { heading: 'Mine', bodyParagraphs: ['Mine.'] } };
  if (withLegacyConsentUpgraded(doc) !== doc) throw new Error('expected the same object back');
});

test('no consent page at all is left alone', () => {
  const doc = { title: 'x' };
  if (withLegacyConsentUpgraded(doc) !== doc) throw new Error('expected the same object back');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
