/**
 * Tests for services/creditCurrency.ts — which currency a tenant's credit costs are shown in.
 *
 * Run: npx tsx tests/creditCurrency.test.ts   (from captive-server/server)
 *
 * No Firestore. What these pin:
 *  - A CHF account, or a Users doc without the field, reads the rate card default, as before.
 *  - A USD account sees USD only once the rate card sells credits in USD (enabled, rate > 0);
 *    until then it falls back to the default, so production does not move.
 *  - A lock wins over anything else, and an unknown pick reads as CHF.
 *  - The same answers as cms lib/billing-currency.ts `creditCurrencyForTenant`.
 */

import { creditCurrencyForTenant, tenantBillingCurrency } from '../src/services/creditCurrency';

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

const CHF_ONLY = {
  defaultCurrency: 'CHF',
  currencies: { CHF: { creditsPerUnit: 100, enabled: true }, USD: { creditsPerUnit: 100, enabled: false } },
};
const USD_ON = {
  defaultCurrency: 'CHF',
  currencies: { CHF: { creditsPerUnit: 100, enabled: true }, USD: { creditsPerUnit: 100, enabled: true } },
};

console.log('\ntenantBillingCurrency');

test('missing or unreadable field reads as CHF', () => {
  assertEqual(tenantBillingCurrency(null), 'CHF');
  assertEqual(tenantBillingCurrency({}), 'CHF');
  assertEqual(tenantBillingCurrency({ billingCurrency: 'EUR' }), 'CHF', 'not a launch currency');
  assertEqual(tenantBillingCurrency({ billingCurrency: 42 }), 'CHF');
});

test('a pick or a lock is read as written', () => {
  assertEqual(tenantBillingCurrency({ billingCurrency: 'usd' }), 'USD');
  assertEqual(tenantBillingCurrency({ billingCurrency: 'USD', billingCurrencyLockedAt: 'then' }), 'USD');
});

console.log('\ncreditCurrencyForTenant');

test('CHF account: the default, whatever is enabled', () => {
  assertEqual(creditCurrencyForTenant(CHF_ONLY, { billingCurrency: 'CHF' }), 'CHF');
  assertEqual(creditCurrencyForTenant(USD_ON, {}), 'CHF');
  assertEqual(creditCurrencyForTenant(USD_ON, null), 'CHF');
});

test('USD account falls back to the default while USD credits are off', () => {
  assertEqual(creditCurrencyForTenant(CHF_ONLY, { billingCurrency: 'USD' }), 'CHF');
});

test('USD account gets USD once USD credits are on', () => {
  assertEqual(creditCurrencyForTenant(USD_ON, { billingCurrency: 'USD' }), 'USD');
  assertEqual(creditCurrencyForTenant(USD_ON, { billingCurrency: 'USD', billingCurrencyLockedAt: 'then' }), 'USD');
});

test('enabled without a credit rate does not count', () => {
  const noRate = { defaultCurrency: 'CHF', currencies: { ...USD_ON.currencies, USD: { creditsPerUnit: 0, enabled: true } } };
  assertEqual(creditCurrencyForTenant(noRate, { billingCurrency: 'USD' }), 'CHF');
});

test('no rate card or no default reads as CHF', () => {
  assertEqual(creditCurrencyForTenant(null, { billingCurrency: 'USD' }), 'CHF');
  assertEqual(creditCurrencyForTenant({ currencies: {} }, null), 'CHF');
});

test('a different default stays the fallback', () => {
  const eur = { defaultCurrency: 'EUR', currencies: { EUR: { creditsPerUnit: 100, enabled: true } } };
  assertEqual(creditCurrencyForTenant(eur, { billingCurrency: 'USD' }), 'EUR');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
