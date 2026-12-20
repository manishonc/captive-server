/**
 * The campaign validator's `segment.country` rules (#443), asserted against
 * this PORT. The cms validator (cms/app/api/captive-portal/_lib/campaigns.js)
 * runs the same cases in its own suite: the AI writes campaigns through here,
 * the dashboard through the cms, and both must store the same thing.
 *
 * Run: npx tsx tests/campaignCountry.test.ts   (from captive-server/mcp)
 */

import { validateCampaignInput } from '../src/validation/campaigns';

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

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

type Raw = Record<string, unknown>;

function campaign(segment: unknown): Raw {
  return { name: 'Test', type: 'broadcast', channels: ['email', 'sms'], segment };
}

function validate(input: Raw) {
  return validateCampaignInput(input, { isCreate: true }) as
    | { campaign: Raw }
    | { error: string; field?: string | null; code: string };
}

function storedCountry(segment: unknown): unknown {
  const result = validate(campaign(segment));
  if ('error' in result) throw new Error(`expected success, got ${result.code}: ${result.error}`);
  return (result.campaign.segment as Raw).country;
}

function expectError(segment: unknown, code: string) {
  const result = validate(campaign(segment));
  if (!('error' in result)) throw new Error(`expected error "${code}", got success`);
  assert(result.code === code, `expected code "${code}", got "${result.code}" (${result.error})`);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

console.log('\nsegment.country');

test('absent means every country: nothing is stored', () => {
  assert(storedCountry({ venueIds: [] }) === undefined, 'no country key should be stored');
  assert(storedCountry({ country: null }) === undefined, 'null stores nothing');
});

test('"include" and "exclude" are stored as given', () => {
  assert(same(storedCountry({ country: { mode: 'include', callingCodes: ['91'] } }), { mode: 'include', callingCodes: ['91'] }), 'include');
  assert(same(storedCountry({ country: { mode: 'exclude', callingCodes: ['41'] } }), { mode: 'exclude', callingCodes: ['41'] }), 'exclude');
});

test('"+41" and "0041" are stored as "41", duplicates once', () => {
  const out = storedCountry({ country: { mode: 'exclude', callingCodes: ['+41', '0041', '41', '+49'] } });
  assert(same(out, { mode: 'exclude', callingCodes: ['41', '49'] }), `got ${JSON.stringify(out)}`);
});

test('shared codes are one choice each (+1 US and Canada)', () => {
  assert(same(storedCountry({ country: { mode: 'include', callingCodes: ['1'] } }), { mode: 'include', callingCodes: ['1'] }), '+1');
});

test('no codes means no filter', () => {
  assert(storedCountry({ country: { mode: 'include', callingCodes: [] } }) === undefined, 'empty include');
  assert(storedCountry({ country: { mode: 'exclude', callingCodes: [] } }) === undefined, 'empty exclude');
});

test('an unknown code is rejected, not dropped', () => {
  expectError({ country: { mode: 'include', callingCodes: ['41', '999'] } }, 'unknown_calling_code');
  expectError({ country: { mode: 'include', callingCodes: ['CH'] } }, 'unknown_calling_code');
});

test('a bad mode is rejected', () => {
  expectError({ country: { mode: 'only', callingCodes: ['41'] } }, 'invalid_country_mode');
  expectError({ country: { callingCodes: ['41'] } }, 'invalid_country_mode');
});

test('callingCodes must be a list', () => {
  expectError({ country: { mode: 'include', callingCodes: '41' } }, 'invalid_calling_codes');
  expectError({ country: { mode: 'include' } }, 'invalid_calling_codes');
});

test('country must be an object', () => {
  expectError({ country: '41' }, 'invalid_country');
  expectError({ country: ['41'] }, 'invalid_country');
});

test('the language filter is unaffected', () => {
  const result = validate(campaign({ language: 'de', country: { mode: 'exclude', callingCodes: ['41'] } }));
  if ('error' in result) throw new Error(result.error);
  const segment = result.campaign.segment as Raw;
  assert(segment.language === 'de', 'language kept');
  assert(same(segment.country, { mode: 'exclude', callingCodes: ['41'] }), 'country kept');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
