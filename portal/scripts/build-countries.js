#!/usr/bin/env node
/**
 * Rewrites the country table inside public/js/country-selector.js from
 * libphonenumber-js: every country it knows, its dial code, its English name
 * and an example mobile number, which the phone box shows as its placeholder.
 *
 * Run after upgrading libphonenumber-js, then commit the result:
 *   node scripts/build-countries.js        (from captive-server/portal)
 *
 * The table is generated rather than hand-kept because the hand-kept one had
 * 50 countries and no examples, so every flag showed the UK's "7911 123456"
 * (#434). The same library checks numbers on POST /api/phone-check, so the
 * placeholder and the check always agree.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { getCountries, getCountryCallingCode, getExampleNumber } = require('libphonenumber-js/mobile');
const examples = require('libphonenumber-js/mobile/examples');
const metadata = require('libphonenumber-js/metadata.mobile.json');
const { version } = require('libphonenumber-js/package.json');

const TARGET = path.join(__dirname, '..', 'public', 'js', 'country-selector.js');
const BEGIN = '// BEGIN GENERATED COUNTRY TABLE';
const END = '// END GENERATED COUNTRY TABLE';

// Intl's English name, except where it is longer than anyone would search for.
const NAMES = { HK: 'Hong Kong', MO: 'Macao', PS: 'Palestine' };
// Extra words the search box matches (English names only; the guest's own
// language is matched at runtime through Intl.DisplayNames).
const ALSO = {
  AE: 'UAE Emirates Dubai',
  CD: 'DRC',
  CI: 'Ivory Coast',
  CZ: 'Czech Republic',
  GB: 'UK Britain England Scotland Wales',
  KR: 'Korea',
  MK: 'Macedonia',
  NL: 'Holland',
  SZ: 'Swaziland',
  TR: 'Turkey',
  US: 'USA America',
  VA: 'Holy See',
};

const english = new Intl.DisplayNames(['en'], { type: 'region' });

const rows = getCountries().map((code) => {
  const example = getExampleNumber(code, examples);
  // "+41 78 123 45 67" → "78 123 45 67": the number as it reads next to the
  // flag, with no trunk 0 (which would be wrong after the dial code).
  const shown = example ? example.formatInternational().replace(/^\+\d+\s*/, '') : '';
  const row = [code, getCountryCallingCode(code), NAMES[code] || english.of(code) || code, shown];
  if (ALSO[code]) row.push(ALSO[code]);
  return row;
});
rows.sort((a, b) => a[2].localeCompare(b[2], 'en'));

// A dial code several countries share opens on its main one (libphonenumber
// lists it first): "+1" → US, "+44" → GB, "+7" → RU.
const shared = {};
for (const [dial, countries] of Object.entries(metadata.country_calling_codes)) {
  if (countries.length > 1) shared[dial] = countries[0];
}

const block = [
  `${BEGIN} (scripts/build-countries.js, libphonenumber-js ${version})`,
  '// [ISO code, dial code, English name, example mobile number, extra search words]',
  'var COUNTRY_TABLE = [',
  ...rows.map((r) => '  ' + JSON.stringify(r) + ','),
  '];',
  '// Main country of each dial code that several countries share.',
  'var SHARED_DIAL_MAIN = ' + JSON.stringify(shared) + ';',
  END,
].join('\n');

const source = fs.readFileSync(TARGET, 'utf8');
const start = source.indexOf(BEGIN);
const end = source.indexOf(END);
if (start === -1 || end === -1 || end < start) {
  console.error(`Markers not found in ${TARGET}`);
  process.exit(1);
}
fs.writeFileSync(TARGET, source.slice(0, start) + block + source.slice(end + END.length));
console.log(`Wrote ${rows.length} countries to ${path.relative(process.cwd(), TARGET)}`);
