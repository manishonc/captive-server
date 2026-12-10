/**
 * The number check behind POST /api/phone-check (phone-check.js, #434).
 *
 * Run: node tests/phone-check.test.cjs        (from captive-server/portal)
 *
 * The phone box opens on the venue's country. A tourist who types their own
 * number under it must hear about it before the number is saved under the
 * wrong code, and get a one-tap switch when one likely country fits.
 */

const { checkPhone, regionsFrom } = require('../phone-check');

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed += 1; console.log('  ✓ ' + msg); }
  else { failed += 1; console.error('  ✗ ' + msg); }
}
const check = (phone, country, langs) => checkPhone({ phone, country, langs: langs || [] });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('\nFits the flag');
{
  ok(same(check('', 'CH'), { valid: true }), 'nothing typed: nothing to check');
  ok(same(check('079 555 12 34', 'CH'), { valid: true, country: 'CH', national: '79 555 12 34' }),
    'Swiss number with trunk 0 on +41');
  ok(same(check('79 555 12 34', 'CH'), { valid: true, country: 'CH', national: '79 555 12 34' }),
    'Swiss number without trunk 0 on +41');
  ok(same(check('41 79 555 12 34', 'CH'), { valid: true, country: 'CH', national: '79 555 12 34' }),
    'country code typed without "+" is read, and the box gets the national number');
}

console.log('\nTyped with a country code');
{
  ok(same(check('+91 98765 43210', 'CH'), { valid: true, country: 'IN', national: '98765 43210' }),
    '"+91 …" under +41 → 🇮🇳 +91 and "98765 43210"');
  ok(same(check('0091 98765 43210', 'CH'), { valid: true, country: 'IN', national: '98765 43210' }),
    '"0091 …" under +41 → India');
  ok(same(check('00 91 98765 43210', 'US'), { valid: true, country: 'IN', national: '98765 43210' }),
    '"00" is international even where the flag\'s own prefix is 011');
  ok(same(check('+1 416 555 0199', 'CH'), { valid: true, country: 'CA', national: '416 555 0199' }),
    '"+1 416 …" → Canada, not the +1 main country');
  ok(check('+41 79 555 12 34', 'GB').country === 'CH', '"+41 …" under +44 → Switzerland');
  ok(same(check('+999 1234', 'CH'), { valid: false, reason: 'invalid' }), 'an impossible "+" number: invalid, no guess');
}

console.log('\nA shared dial code keeps the guest\'s flag');
{
  ok(check('416 555 0199', 'US').country === 'US', 'a Toronto number under 🇺🇸 +1 stays US (same E.164 either way)');
}

console.log('\nDoesn\'t fit the flag: the suggestion');
{
  ok(same(check('98765 43210', 'CH', ['en-IN', 'en']),
    { valid: false, reason: 'invalid', suggest: { country: 'IN', national: '98765 43210' } }),
    'Indian number under +41 on an en-IN phone → suggest India');
  ok(same(check('98765 43210', 'CH', ['en-US']), { valid: false, reason: 'invalid' }),
    'same number on a plain en-US phone fits five countries → no guess');
  ok(same(check('91 98765 43210', 'CH'),
    { valid: false, reason: 'invalid', suggest: { country: 'IN', national: '98765 43210' } }),
    '"91 98765 43210" (code without "+") → suggest India with the national number');
  ok(same(check('07412 345678', 'CH', ['en-GB']),
    { valid: false, reason: 'invalid', suggest: { country: 'GB', national: '7412 345678' } }),
    'UK number under +41 on an en-GB phone → suggest UK');
  ok(same(check('0176 12345678', 'CH', ['de-DE']),
    { valid: false, reason: 'invalid', suggest: { country: 'DE', national: '176 12345678' } }),
    'German number on a de-DE phone → suggest Germany');
  ok(same(check('0176 12345678', 'CH', ['de']), { valid: false, reason: 'invalid' }),
    'same number, language with no region, several fits → no guess');
  ok(same(check('138 0013 8000', 'CH'),
    { valid: false, reason: 'invalid', suggest: { country: 'CN', national: '138 0013 8000' } }),
    'a number that fits one country only → suggest it with no language hint');
  ok(same(check('044 668 18 00', 'CH', ['de-CH']), { valid: false, reason: 'invalid' }),
    'a Swiss landline is not a mobile number');
  ok(same(check('12', 'CH'), { valid: false, reason: 'invalid' }), 'too short');
}

console.log('\nExample numbers never pass');
{
  ok(check('78 123 45 67', 'CH').reason === 'example', 'the Swiss example the box shows');
  ok(check('078 123 45 67', 'CH').reason === 'example', '… typed with its trunk 0');
  ok(check('+41 78 123 45 67', 'GB').reason === 'example', '… typed internationally under another flag');
  ok(check('7911 123456', 'GB').reason === 'example', 'the old UK placeholder "7911 123456"');
  ok(check('79 123 45 67', 'CH').reason === 'example', 'the old de/fr/it placeholder "79 123 45 67"');
  ok(check('7400 123456', 'CH', ['en-GB']).reason === 'example', 'the UK example typed under +41 on an en-GB phone');
}

console.log('\nNumbers whose leading 0 is part of the number');
{
  ok(same(check('07 07 07 07 07', 'CI'), { valid: true, country: 'CI', national: '07 07 07 0707' }),
    "Côte d'Ivoire keeps its 0");
}

console.log('\nBad input never throws');
{
  ok(same(checkPhone(null), { valid: true }), 'no body');
  ok(same(checkPhone({ phone: 42 }), { valid: true }), 'phone not a string');
  ok(same(check('x'.repeat(50), 'CH'), { valid: false, reason: 'invalid' }), 'over 40 characters');
  ok(same(check('079 555 12 34', 'ZZ'), { valid: false, reason: 'invalid' }), 'unknown country, national number');
  ok(check('079 555 12 34', 'ch').country === 'CH', 'lowercase country code');
  ok(same(checkPhone({ phone: '98765 43210', country: 'CH', langs: 'en-IN' }), { valid: false, reason: 'invalid' }),
    'langs not an array is ignored');
}

console.log('\nregionsFrom');
{
  ok(same(regionsFrom(['en-IN', 'hi-IN', 'en']), ['IN']), 'en-IN, hi-IN → IN once');
  ok(same(regionsFrom(['en-US']), []), 'plain US English says nothing');
  ok(same(regionsFrom(['en-us', 'de_CH']), ['CH']), 'lowercase and underscores (WebKit) are read');
  ok(same(regionsFrom(['es-419', 'not a tag', 42, 'x'.repeat(40)]), []), 'numeric regions and junk are skipped');
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
