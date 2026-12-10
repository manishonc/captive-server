import { db } from '../firebase';
import { DEFAULT_PHONE_COUNTRY, venueCountryOf } from './venueCountry';

/**
 * Resolve a venue's display name for use in marketing messages.
 *
 * Source of truth is `CaptivePortal_Venues/{venueId}.venue_name`. The
 * EntityMarketing doc does NOT store a venueName, so callers that fall back to
 * `marketingDoc.data()?.venueName` always got an empty value — use this instead.
 *
 * @param venueId        Venue id (the part after `venue_` in the marketing doc id)
 * @param fallbackName   Optional cached name (e.g. a venueName field if one ever exists)
 */
export async function getVenueName(venueId: string, fallbackName?: string): Promise<string> {
  if (venueId) {
    try {
      const venueDoc = await db.collection('CaptivePortal_Venues').doc(venueId).get();
      const name = venueDoc.data()?.venue_name;
      if (name) return String(name);
    } catch (err) {
      console.error('[VENUE NAME LOOKUP ERROR]', err);
    }
  }
  return fallbackName || '';
}

const PHONE_COUNTRY_TTL_MS = 60_000;
const phoneCountryCache = new Map<string, { country: string; at: number }>();

/**
 * The country the splash phone box opens on (ISO 3166-1 alpha-2), read from
 * `CaptivePortal_Venues/{venueId}` — see venueCountry.ts for the rules. Cached
 * for a minute per venue like referralOpenAt, because /splash-config runs on
 * every portal hit. Never throws: any failure answers 'CH'.
 */
export async function getVenuePhoneCountry(venueId: string | null | undefined, now = Date.now()): Promise<string> {
  if (!venueId) return DEFAULT_PHONE_COUNTRY;
  const hit = phoneCountryCache.get(venueId);
  if (hit && now - hit.at < PHONE_COUNTRY_TTL_MS) return hit.country;
  let country = DEFAULT_PHONE_COUNTRY;
  try {
    const venueDoc = await db.collection('CaptivePortal_Venues').doc(venueId).get();
    country = venueCountryOf(venueDoc.data());
  } catch (err) {
    console.error('[VENUE COUNTRY LOOKUP ERROR]', err);
  }
  phoneCountryCache.set(venueId, { country, at: now });
  if (phoneCountryCache.size > 2000) phoneCountryCache.clear();
  return country;
}
