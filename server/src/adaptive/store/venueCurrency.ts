/**
 * A venue's local currency (core/money.ts `venueCurrency`) with its Firestore read: the
 * `currency` saved on `CaptivePortal_AdaptiveVenues/{venueId}` (beside the time zone), else the
 * tenant's billing currency (`Users/{tenantUserId}`, services/creditCurrency.ts), else CHF.
 *
 * The tenant's currency is cached for a few minutes: the send path asks once per message.
 * A failed read counts as CHF, as every venue read before venue currencies existed.
 */

import { db } from '../../firebase';
import { DEFAULT_CURRENCY, launchCurrencyOrNull, venueCurrency, type LaunchCurrency } from '../core/money';
import { tenantBillingCurrency } from '../../services/creditCurrency';
import { COL } from './collections';

const TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; currency: LaunchCurrency }>();

/** The tenant's billing currency: what a venue without its own currency uses. */
export async function tenantDefaultVenueCurrency(tenantUserId: string | null | undefined): Promise<LaunchCurrency> {
  if (!tenantUserId) return DEFAULT_CURRENCY as LaunchCurrency;
  const hit = cache.get(tenantUserId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.currency;
  let currency = DEFAULT_CURRENCY as LaunchCurrency;
  try {
    const snap = await db.collection(COL.tenantUsers).doc(tenantUserId).get();
    currency = venueCurrency(null, tenantBillingCurrency(snap.exists ? (snap.data() as Record<string, unknown>) : null));
  } catch (err) {
    console.error('[ADAPTIVE] billing currency read failed, venue currency counts as CHF:', err);
    return currency;
  }
  cache.set(tenantUserId, { at: Date.now(), currency });
  return currency;
}

/** The venue's currency from its Adaptive doc (no read when the doc carries one). */
export async function venueCurrencyOf(
  av: { currency?: unknown; tenantUserId?: string | null } | null | undefined,
  tenantUserId?: string | null,
): Promise<LaunchCurrency> {
  const saved = launchCurrencyOrNull(av?.currency);
  if (saved) return saved;
  return tenantDefaultVenueCurrency(tenantUserId ?? av?.tenantUserId ?? null);
}

/** Tests: forget the cached tenant currencies. */
export function clearVenueCurrencyCache(): void {
  cache.clear();
}
