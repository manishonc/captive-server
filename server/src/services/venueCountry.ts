import { countryForTimeZone } from '../adaptive/core/runtime/phoneCountry';

/**
 * The country the portal's phone box opens on: the venue's own.
 *
 * On venue Wi-Fi every guest shares the venue's internet address, so the venue
 * is the portal's best guess before the guest types anything. Most guests are
 * locals; a tourist's number is caught by the portal's number check
 * (POST /api/phone-check) instead.
 *
 * Venue docs have no country field, so it comes from what they do have:
 *   1. the locale's region   "de-CH"         → CH
 *   2. the time zone          "Europe/Berlin" → DE  (single-zone countries only)
 *   3. Switzerland, where HeidiFi venues are today
 *
 * Pure, so it can be tested without Firestore. The cached lookup that feeds it
 * is getVenuePhoneCountry in venue.ts.
 */
export const DEFAULT_PHONE_COUNTRY = 'CH';

export function venueCountryOf(venue: { locale?: unknown; timezone?: unknown } | null | undefined): string {
  const region = regionOf(venue?.locale);
  if (region) return region;
  const zone = typeof venue?.timezone === 'string' ? countryForTimeZone(venue.timezone.trim()) : null;
  return zone ?? DEFAULT_PHONE_COUNTRY;
}

/** "de-CH" / "de_CH" → "CH". No region, or a numeric one ("es-419") → null. */
function regionOf(locale: unknown): string | null {
  if (typeof locale !== 'string') return null;
  const tag = locale.trim().replace(/_/g, '-');
  if (!tag || tag.length > 35) return null;
  try {
    const region = new Intl.Locale(tag).region;
    return region && /^[A-Z]{2}$/.test(region) ? region : null;
  } catch {
    return null; // free text the CMS let through, e.g. "Swiss German"
  }
}
