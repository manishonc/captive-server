/**
 * The number a welcome text, WhatsApp or campaign message goes to.
 *
 * Run: npx tsx tests/sendableE164.test.ts   (from captive-server/server)
 *
 * The toE164s in twilio.ts and whatsapp.ts used to glue the country code onto
 * whatever the guest typed, which breaks the ways guests commonly type a number
 * (task #434):
 *
 *   "+91 98765 43210" on +44  →  +44919876543210  (the guest's own "+" ignored)
 *   "079 123 45 67"   on +41  →  +410791234567    (trunk 0 kept)
 *   "07911 123456"    on +44  →  +4407911123456   (trunk 0 kept)
 *
 * Both now delegate to toSendableE164 in phone.ts. Pure: no credentials needed.
 */

import { normalizeE164, toSendableE164 } from '../src/services/phone';
import { toE164 as toE164Sms } from '../src/services/twilio';
import { toE164 as toE164WhatsApp } from '../src/services/whatsapp';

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

function expect(actual: string | null, expected: string | null, label: string) {
  if (actual !== expected) throw new Error(`${label}: got ${actual}, want ${expected}`);
}

console.log('\nThe numbers that broke');
test('a typed "+" wins over the selected country', () => {
  expect(toE164Sms('+44', '+91 98765 43210'), '+919876543210', 'sms');
});
test('the trunk 0 is dropped (CH)', () => {
  expect(toE164Sms('+41', '079 123 45 67'), '+41791234567', 'sms');
});
test('the trunk 0 is dropped (GB)', () => {
  expect(toE164Sms('+44', '07911 123456'), '+447911123456', 'sms');
});
test('"00" is an international prefix', () => {
  expect(toE164Sms('+44', '0041 79 123 45 67'), '+41791234567', 'sms');
});

console.log('\nSMS and WhatsApp build the same number');
const CASES: Array<[string, string]> = [
  ['+41', '79 123 45 67'],
  ['+41', '079 123 45 67'],
  ['+44', '+91 98765 43210'],
  ['+91', '98765 43210'],
  ['', '41791234567'],
  ['', '+41791234567'],
  ['+225', '07 07 07 07 07'],
  ['+41', '12'],
];
for (const [cc, phone] of CASES) {
  test(`${cc || '(no code)'} ${phone}`, () => {
    expect(toE164WhatsApp(cc, phone), toE164Sms(cc, phone), 'whatsapp vs sms');
  });
}

console.log('\nNumbers that are already right stay right');
test('national number without trunk 0', () => {
  expect(toE164Sms('+41', '79 123 45 67'), '+41791234567', 'sms');
});
test('country code without "+"', () => {
  expect(toE164Sms('41', '791234567'), '+41791234567', 'sms');
});
test('Indian number on +91', () => {
  expect(toE164Sms('+91', '98765 43210'), '+919876543210', 'sms');
});

console.log('\nWhere the leading 0 is part of the number');
test("Côte d'Ivoire mobile keeps its 0", () => {
  expect(normalizeE164('+225', '07 07 07 07 07'), '+2250707070707', 'normalizeE164');
  expect(toE164Sms('+225', '07 07 07 07 07'), '+2250707070707', 'sms');
});
test('Italian landline keeps its 0', () => {
  expect(normalizeE164('+39', '06 1234 5678'), '+390612345678', 'normalizeE164');
});
test('Italian mobile is unchanged', () => {
  expect(normalizeE164('+39', '312 345 6789'), '+393123456789', 'normalizeE164');
});
test('Gabon mobile keeps its 0', () => {
  expect(normalizeE164('+241', '06 03 12 34'), '+24106031234', 'normalizeE164');
});

console.log('\nNo country code saved: the old reading still works');
test('bare international digits are taken as is', () => {
  expect(toSendableE164('', '41791234567'), '+41791234567', 'toSendableE164');
});
test('a "+" number is taken as is', () => {
  expect(toSendableE164('', '+41 79 123 45 67'), '+41791234567', 'toSendableE164');
});
test('digits starting with 0 cannot be international: null, not a failed send', () => {
  expect(toSendableE164('', '079 123 45 67'), null, 'toSendableE164');
});
test('the strict helper still refuses to guess', () => {
  expect(normalizeE164('', '41791234567'), null, 'normalizeE164');
});

console.log('\nUnusable input');
test('empty phone', () => {
  expect(toE164Sms('+41', ''), null, 'sms');
});
test('too short', () => {
  expect(toE164Sms('+41', '12'), null, 'sms');
});
test('too long for E.164', () => {
  expect(toE164Sms('+41', '1234567890123456'), null, 'sms');
});
test('no digits', () => {
  expect(toE164Sms('+41', 'call me'), null, 'sms');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
