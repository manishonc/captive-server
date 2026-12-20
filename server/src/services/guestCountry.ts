/**
 * The guest's country, for the campaign audience's Country filter (#443).
 *
 * The only country we hold for a guest today is their phone number's calling
 * code, so that is what "country" means here: the calling code of the number a
 * text to this guest would go to (toSendableE164). A "+91" the guest typed
 * therefore wins over a "+41" left in the splash picker, exactly as it does
 * when we send. If guest records gain a country from another source later,
 * map it to its calling code in guestCallingCode and every filter follows.
 *
 * Calling codes rather than ISO countries, because a calling code is all a
 * phone number tells us: +1 is the US, Canada and the Caribbean, +7 Russia and
 * Kazakhstan, +44 the UK with Jersey, Guernsey and the Isle of Man. Each shared
 * code is one choice in the filter.
 *
 * The filter only picks guests. Each channel then uses what that guest has:
 * email goes to their email, SMS and WhatsApp to their phone. A guest with no
 * country on file is left out while a filter is on, in both modes (Manish,
 * 2026-12-20): "Everyone except Switzerland" means the guests we know are not
 * Swiss, not "anyone we can't place".
 *
 * MIRROR SITES: repeated because each runs in its own build and none can
 * import from the others:
 *   - captive-server/server/src/services/guestCountry.ts  (this file: send engine)
 *   - captive-server/mcp/src/guestCountry.ts               (AI tools)
 *   - cms/lib/guest-country.js                             (dashboard: preview, validator, guest list)
 * tests/guestCountry.test.ts checks the MCP copy against this one, and this
 * code list against the portal's generated country table.
 */

import { toSendableE164 } from './phone';

/**
 * Every calling code that belongs to a country or territory: the dial codes of
 * the portal's phone box (portal/public/js/country-selector.js COUNTRY_TABLE,
 * generated from libphonenumber-js). ITU calling codes are prefix-free, so a
 * full international number starts with exactly one of them, or none.
 * Non-geographic codes (+800 freephone, +870 Inmarsat, +882 networks) are left
 * out on purpose: a number like that has no country.
 */
export const CALLING_CODES: readonly string[] = [
  '1', '7',
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47',
  '48', '49', '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65',
  '66', '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
  '211', '212', '213', '216', '218', '220', '221', '222', '223', '224', '225', '226', '227', '228',
  '229', '230', '231', '232', '233', '234', '235', '236', '237', '238', '239', '240', '241', '242',
  '243', '244', '245', '246', '247', '248', '249', '250', '251', '252', '253', '254', '255', '256',
  '257', '258', '260', '261', '262', '263', '264', '265', '266', '267', '268', '269', '290', '291',
  '297', '298', '299', '350', '351', '352', '353', '354', '355', '356', '357', '358', '359', '370',
  '371', '372', '373', '374', '375', '376', '377', '378', '380', '381', '382', '383', '385', '386',
  '387', '389', '420', '421', '423', '500', '501', '502', '503', '504', '505', '506', '507', '508',
  '509', '590', '591', '592', '593', '594', '595', '596', '597', '598', '599', '670', '672', '673',
  '674', '675', '676', '677', '678', '679', '680', '681', '682', '683', '685', '686', '687', '688',
  '689', '690', '691', '692', '850', '852', '853', '855', '856', '880', '886', '960', '961', '962',
  '963', '964', '965', '966', '967', '968', '970', '971', '972', '973', '974', '975', '976', '977',
  '992', '993', '994', '995', '996', '998',
];

const KNOWN = new Set(CALLING_CODES);

/** The value per-country counts use for guests with no country on file. */
export const UNKNOWN_COUNTRY = 'unknown';

export const COUNTRY_FILTER_MODES = ['include', 'exclude'] as const;
export type CountryFilterMode = (typeof COUNTRY_FILTER_MODES)[number];

/** A campaign segment's `country` field, once read. */
export interface CountryFilter {
  mode: CountryFilterMode;
  /** Calling codes without the "+", e.g. ["41"] for Switzerland. */
  callingCodes: string[];
}

/**
 * "+41" / "41" / "0041" → "41" when it is a known calling code, else null.
 * A calling code never starts with 0, so leading zeros are an international
 * prefix someone typed along with it.
 */
export function normalizeCallingCode(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/\D/g, '').replace(/^0+/, '');
  return KNOWN.has(digits) ? digits : null;
}

/** "+41791234567" → "41"; null when no known calling code starts the number. */
export function callingCodeOf(e164: unknown): string | null {
  const digits = String(e164 ?? '').replace(/\D/g, '');
  // Prefix-free: the first code that matches is the only one that can.
  for (let length = 1; length <= 3 && length <= digits.length; length += 1) {
    const prefix = digits.slice(0, length);
    if (KNOWN.has(prefix)) return prefix;
  }
  return null;
}

/**
 * The guest's country as a calling code, or null when we have none on file:
 * no phone, or a number we could not send a text to either.
 */
export function guestCallingCode(guest: { phone?: unknown; phoneCountryCode?: unknown }): string | null {
  const phone = typeof guest?.phone === 'string' ? guest.phone : '';
  if (!phone.trim()) return null;
  // Read the picker code the way the send path does (any value, as a string).
  const countryCode = guest.phoneCountryCode ? String(guest.phoneCountryCode) : '';
  return callingCodeOf(toSendableE164(countryCode, phone));
}

/**
 * A stored `segment.country` → the filter to apply, or null for "no filter".
 *
 * Lenient on purpose: the validators reject bad input when a campaign is saved,
 * so anything odd that reaches the send path is read as narrowly as it can be
 * understood. Unknown codes are dropped; a filter left with no codes is off.
 */
export function readCountryFilter(raw: unknown): CountryFilter | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { mode?: unknown; callingCodes?: unknown };
  if (value.mode !== 'include' && value.mode !== 'exclude') return null;
  if (!Array.isArray(value.callingCodes)) return null;
  const codes: string[] = [];
  for (const entry of value.callingCodes) {
    const code = normalizeCallingCode(entry);
    if (code && !codes.includes(code)) codes.push(code);
  }
  return codes.length > 0 ? { mode: value.mode, callingCodes: codes } : null;
}

/**
 * Does a guest with this calling code pass a `segment.country` filter?
 *
 * No filter matches everyone, so adding the field cannot shrink an existing
 * campaign's audience. With a filter on, a guest with no country on file is
 * left out whichever the mode.
 */
export function matchesCountryFilter(guestCode: string | null, filter: unknown): boolean {
  const wanted = readCountryFilter(filter);
  if (!wanted) return true;
  if (!guestCode) return false;
  const listed = wanted.callingCodes.includes(guestCode);
  return wanted.mode === 'include' ? listed : !listed;
}
