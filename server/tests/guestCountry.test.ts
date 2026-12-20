/**
 * The campaign Country filter's rules (#443): services/guestCountry.ts, and a
 * guard that the MCP's port still agrees with it.
 *
 * Run: npx tsx tests/guestCountry.test.ts   (from captive-server/server)
 *
 * Pure: no Firestore, no credentials. What is asserted here decides who gets a
 * campaign:
 *   - a guest's country is the calling code of the number we would text, so a
 *     "+91" the guest typed beats a "+41" left in the picker
 *   - no filter matches everyone, so the field cannot shrink an old campaign
 *   - with a filter on, a guest with no country on file is left out in BOTH
 *     modes (Manish, 2026-12-20)
 *   - the code list is the portal's generated country table, and the MCP copy
 *     (mcp/src/guestCountry.ts) gives the same answers as this one
 *
 * The cms keeps a third copy (app/api/captive-portal/_lib/guest-country.js)
 * with the same GUESTS table in its own suite.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { toSendableE164 } from '../src/services/phone';
import * as server from '../src/services/guestCountry';
import * as mcp from '../../mcp/src/guestCountry';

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
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}: got ${a}, want ${b}`);
}

const { callingCodeOf, guestCallingCode, matchesCountryFilter, normalizeCallingCode, readCountryFilter } = server;

/**
 * [what the guest is, picker code, what they typed, the country we read].
 * Shared with the cms suite: keep the two tables identical.
 */
const GUESTS: Array<[string, string, string, string | null]> = [
  ['Swiss, typed with the trunk 0', '+41', '079 123 45 67', '41'],
  ['Indian who typed +91 under a +41 picker', '+41', '+91 98765 43210', '91'],
  ['German', '+49', '0151 23456789', '49'],
  ['American', '+1', '202 555 0123', '1'],
  ['Canadian (shares +1 with the US)', '+1', '416 555 0123', '1'],
  ['Kazakh (shares +7 with Russia)', '+7', '701 123 4567', '7'],
  ['Jersey (shares +44 with the UK)', '+44', '07797 123456', '44'],
  ['"00" international prefix under a +44 picker', '+44', '0041 79 123 45 67', '41'],
  ['Italian landline keeps its 0', '+39', '06 1234 5678', '39'],
  ['Luxembourg, a three-digit code', '+352', '621 123 456', '352'],
  ['no picker code, full international digits', '', '41791234567', '41'],
  ['no picker code, national digits (no country)', '', '079 123 45 67', null],
  ['no phone at all', '+41', '', null],
  ['only spaces', '+41', '   ', null],
  ['too short to send to', '+41', '12', null],
  ['a non-geographic +882 number', '+41', '+882 1234 5678', null],
];

console.log('\nA guest\'s country');
for (const [label, picker, typed, want] of GUESTS) {
  test(`${label} → ${want ?? 'none'}`, () => {
    expect(guestCallingCode({ phoneCountryCode: picker, phone: typed }), want, 'server');
  });
}
test('is the start of the number a text would go to', () => {
  for (const [, picker, typed, want] of GUESTS) {
    if (!want) continue;
    const sendable = toSendableE164(picker, typed) || '';
    if (!sendable.startsWith(`+${want}`)) throw new Error(`${typed}: sends to ${sendable}, country ${want}`);
  }
});
test('odd field types are read the way the send path reads them', () => {
  // materializeAudience keeps a phone only when it is a string...
  expect(guestCallingCode({ phone: 41791234567 as unknown as string }), null, 'number phone');
  // ...and passes any picker value on to toE164, which reads its digits.
  expect(guestCallingCode({ phone: '079 123 45 67', phoneCountryCode: 41 as unknown as string }), '41', 'number picker');
  expect(guestCallingCode({ phone: '079 123 45 67', phoneCountryCode: null as unknown as string }), null, 'null picker');
  expect(guestCallingCode({}), null, 'empty');
});

console.log('\ncallingCodeOf');
test('one-, two- and three-digit codes', () => {
  expect(callingCodeOf('+12025550123'), '1', '+1');
  expect(callingCodeOf('+41791234567'), '41', '+41');
  expect(callingCodeOf('+352621123456'), '352', '+352');
});
test('nothing to read → null', () => {
  expect(callingCodeOf(''), null, 'empty');
  expect(callingCodeOf(null), null, 'null');
  expect(callingCodeOf('+'), null, 'plus only');
});

console.log('\nnormalizeCallingCode');
test('"+41", "41", "0041", 41 → "41"', () => {
  expect(normalizeCallingCode('+41'), '41', '+41');
  expect(normalizeCallingCode('41'), '41', '41');
  expect(normalizeCallingCode('0041'), '41', '0041');
  expect(normalizeCallingCode(41), '41', 'number');
});
test('unknown or empty codes → null', () => {
  expect(normalizeCallingCode('999'), null, '999');
  expect(normalizeCallingCode('882'), null, 'non-geographic');
  expect(normalizeCallingCode('CH'), null, 'ISO letters');
  expect(normalizeCallingCode(''), null, 'empty');
  expect(normalizeCallingCode(undefined), null, 'undefined');
});

console.log('\nreadCountryFilter');
test('absent or malformed → no filter', () => {
  expect(readCountryFilter(undefined), null, 'undefined');
  expect(readCountryFilter(null), null, 'null');
  expect(readCountryFilter('41'), null, 'string');
  expect(readCountryFilter({ mode: 'only', callingCodes: ['41'] }), null, 'bad mode');
  expect(readCountryFilter({ mode: 'include', callingCodes: '41' }), null, 'codes not a list');
});
test('no codes → no filter', () => {
  expect(readCountryFilter({ mode: 'include', callingCodes: [] }), null, 'empty include');
  expect(readCountryFilter({ mode: 'exclude', callingCodes: ['999'] }), null, 'only unknown codes');
});
test('codes are normalized, deduplicated, unknown ones dropped', () => {
  expect(
    readCountryFilter({ mode: 'exclude', callingCodes: ['+41', '41', '999', '0091'] }),
    { mode: 'exclude', callingCodes: ['41', '91'] },
    'filter',
  );
});

console.log('\nmatchesCountryFilter');
test('no filter matches everyone, guests with no country too', () => {
  expect(matchesCountryFilter('41', undefined), true, 'swiss');
  expect(matchesCountryFilter(null, undefined), true, 'no country');
  expect(matchesCountryFilter(null, { mode: 'include', callingCodes: [] }), true, 'empty filter');
});
test('"Only these" keeps the listed countries', () => {
  const only = { mode: 'include', callingCodes: ['91'] };
  expect(matchesCountryFilter('91', only), true, 'india');
  expect(matchesCountryFilter('41', only), false, 'swiss');
});
test('"Everyone except" drops the listed countries', () => {
  const except = { mode: 'exclude', callingCodes: ['41'] };
  expect(matchesCountryFilter('41', except), false, 'swiss');
  expect(matchesCountryFilter('49', except), true, 'german');
});
test('with a filter on, no country on file is left out in both modes', () => {
  expect(matchesCountryFilter(null, { mode: 'include', callingCodes: ['91'] }), false, 'include');
  expect(matchesCountryFilter(null, { mode: 'exclude', callingCodes: ['41'] }), false, 'exclude');
});
test('the plan\'s five test guests: except CH → 3, only IN → 1', () => {
  const five = [
    { phoneCountryCode: '+41', phone: '079 123 45 67' },
    { phoneCountryCode: '+41', phone: '+91 98765 43210' },
    { phoneCountryCode: '+49', phone: '0151 23456789' },
    { phoneCountryCode: '+1', phone: '202 555 0123' },
    { phoneCountryCode: '+41', phone: '' },
  ];
  const count = (filter: unknown) => five.filter((g) => matchesCountryFilter(guestCallingCode(g), filter)).length;
  expect(count(undefined), 5, 'no filter');
  expect(count({ mode: 'exclude', callingCodes: ['41'] }), 3, 'except Switzerland');
  expect(count({ mode: 'include', callingCodes: ['91'] }), 1, 'only India');
});

console.log('\nThe code list');
test('is the set of dial codes in the portal\'s generated country table', () => {
  const source = readFileSync(join(__dirname, '../../portal/public/js/country-selector.js'), 'utf8');
  const start = source.indexOf('var COUNTRY_TABLE = [');
  const end = source.indexOf('];', start);
  if (start < 0 || end < 0) throw new Error('COUNTRY_TABLE not found');
  const table = JSON.parse(source.slice(start + 'var COUNTRY_TABLE = '.length, end + 1).replace(/,\s*\]$/, ']')) as string[][];
  const portal = Array.from(new Set(table.map((row) => row[1]))).sort();
  expect([...server.CALLING_CODES].sort(), portal, 'codes');
});
test('is prefix-free, so a number starts with at most one code', () => {
  for (const a of server.CALLING_CODES) {
    for (const b of server.CALLING_CODES) {
      if (a !== b && b.startsWith(a)) throw new Error(`${a} is a prefix of ${b}`);
    }
  }
});

console.log('\nThe MCP copy agrees');
test('same code list', () => expect(mcp.CALLING_CODES, server.CALLING_CODES, 'codes'));
test('same country for every test guest', () => {
  for (const [, picker, typed] of GUESTS) {
    const guest = { phoneCountryCode: picker, phone: typed };
    expect(mcp.guestCallingCode(guest), server.guestCallingCode(guest), typed);
    expect(mcp.toSendableE164(picker, typed), toSendableE164(picker, typed), `sendable ${typed}`);
  }
});
test('same filter reading and matching', () => {
  const filters: unknown[] = [
    undefined,
    { mode: 'include', callingCodes: [] },
    { mode: 'include', callingCodes: ['+91', '91'] },
    { mode: 'exclude', callingCodes: ['41', '999'] },
    { mode: 'nope', callingCodes: ['41'] },
  ];
  for (const filter of filters) {
    expect(mcp.readCountryFilter(filter), server.readCountryFilter(filter), JSON.stringify(filter));
    for (const code of ['41', '91', null]) {
      expect(mcp.matchesCountryFilter(code, filter), server.matchesCountryFilter(code, filter), `${code} ${JSON.stringify(filter)}`);
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
