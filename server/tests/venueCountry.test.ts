/**
 * The country the splash phone box opens on (task #434).
 *
 * Run: npx tsx tests/venueCountry.test.ts   (from captive-server/server)
 *
 * Every portal design used to open on 🇬🇧 +44. It now opens on the venue's own
 * country, read from the venue doc's locale, then its time zone, then CH.
 * Pure: no Firestore.
 */

import { DEFAULT_PHONE_COUNTRY, venueCountryOf } from '../src/services/venueCountry';
import { countryForTimeZone } from '../src/adaptive/core/runtime/phoneCountry';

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

function expect(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: got ${String(actual)}, want ${String(expected)}`);
}

console.log('\nFrom the locale');
test('de-CH → CH', () => expect(venueCountryOf({ locale: 'de-CH' }), 'CH', 'country'));
test('fr_CH (underscore) → CH', () => expect(venueCountryOf({ locale: 'fr_CH' }), 'CH', 'country'));
test('de-AT → AT, even with a Swiss time zone', () =>
  expect(venueCountryOf({ locale: 'de-AT', timezone: 'Europe/Zurich' }), 'AT', 'country'));
test('lowercase region is fine: en-in → IN', () => expect(venueCountryOf({ locale: 'en-in' }), 'IN', 'country'));
test('a script subtag is skipped: zh-Hant-TW → TW', () => expect(venueCountryOf({ locale: 'zh-Hant-TW' }), 'TW', 'country'));

console.log('\nFrom the time zone when the locale has no region');
test('"de" + Europe/Berlin → DE', () => expect(venueCountryOf({ locale: 'de', timezone: 'Europe/Berlin' }), 'DE', 'country'));
test('Europe/Vaduz → LI', () => expect(venueCountryOf({ timezone: 'Europe/Vaduz' }), 'LI', 'country'));
test('Europe/Zurich → CH', () => expect(venueCountryOf({ timezone: 'Europe/Zurich' }), 'CH', 'country'));
test('numeric region ("es-419") is ignored', () =>
  expect(venueCountryOf({ locale: 'es-419', timezone: 'Europe/Rome' }), 'IT', 'country'));

console.log('\nSwitzerland when nothing says otherwise');
test('no venue doc', () => expect(venueCountryOf(undefined), DEFAULT_PHONE_COUNTRY, 'country'));
test('null locale and time zone', () =>
  expect(venueCountryOf({ locale: null, timezone: null }), 'CH', 'country'));
test('free text locale', () => expect(venueCountryOf({ locale: 'Swiss German' }), 'CH', 'country'));
test('a zone with several countries or none in the table', () =>
  expect(venueCountryOf({ timezone: 'America/New_York' }), 'CH', 'country'));
test('not a string', () => expect(venueCountryOf({ locale: 41, timezone: ['Europe/Berlin'] }), 'CH', 'country'));
test('the default is CH', () => expect(DEFAULT_PHONE_COUNTRY, 'CH', 'default'));

console.log('\ncountryForTimeZone');
test('Asia/Kolkata → IN', () => expect(countryForTimeZone('Asia/Kolkata'), 'IN', 'country'));
test('unknown → null', () => expect(countryForTimeZone('Mars/Olympus'), null, 'country'));
test('empty → null', () => expect(countryForTimeZone(''), null, 'country'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
