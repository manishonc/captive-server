/**
 * Which currency a tenant's credit prices are shown in ("≈ CHF 12 a month").
 *
 * Mirrors cms lib/billing-currency.ts `creditCurrencyForTenant`; keep the two in step. The tenant
 * (the owner's `Users/{uid}` doc) carries a `billingCurrency` ("CHF" | "USD"); a payment locks it
 * (`billingCurrencyLockedAt`). Credits are sold in that currency when the rate card has it
 * enabled with a credit rate; otherwise in the rate card's default, which is what every tenant
 * saw before. So a CHF account, or any account while only CHF credits are switched on, reads
 * exactly as before.
 *
 * Pure: no Firestore. services/credits.ts `tenantCreditCurrency` reads the Users doc.
 */

import { DEFAULT_CURRENCY, LAUNCH_CURRENCIES, normalizeCurrency } from '../adaptive/core/money';

export interface CreditRateCardLike {
  defaultCurrency?: string | null;
  currencies?: Record<string, { creditsPerUnit?: number; enabled?: boolean } | null | undefined> | null;
}

export interface BillingFields {
  billingCurrency?: unknown;
  billingCurrencyLockedAt?: unknown;
}

/** The account's billing currency: the locked one once paid, else its pick when we sell in it, else CHF. */
export function tenantBillingCurrency(userData: BillingFields | null | undefined): string {
  const at = userData?.billingCurrencyLockedAt;
  if (at !== undefined && at !== null && at !== '') return normalizeCurrency(userData?.billingCurrency);
  const code = normalizeCurrency(userData?.billingCurrency, '');
  return (LAUNCH_CURRENCIES as readonly string[]).includes(code) ? code : DEFAULT_CURRENCY;
}

/** The billing currency when the rate card sells credits in it, else the rate card's default. */
export function creditCurrencyForTenant(
  config: CreditRateCardLike | null | undefined,
  userData: BillingFields | null | undefined,
): string {
  const wanted = tenantBillingCurrency(userData);
  const entry = config?.currencies?.[wanted];
  if (entry?.enabled && Number(entry.creditsPerUnit) > 0) return wanted;
  const fallback = config?.defaultCurrency;
  return typeof fallback === 'string' && fallback ? fallback : DEFAULT_CURRENCY;
}
