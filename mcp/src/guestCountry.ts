/**
 * The guest's country, for the campaign audience's Country filter (#443).
 *
 * PORT, KEEP IN SYNC with server/src/services/guestCountry.ts (the send engine,
 * which is the authority: it decides who actually gets a message) and with
 * server/src/services/phone.ts toSendableE164 below. The MCP builds from its
 * own folder, so it cannot import them. server/tests/guestCountry.test.ts runs
 * both copies over the same numbers and fails when they disagree. The cms keeps
 * a third copy in cms/lib/guest-country.js.
 *
 * A guest's country is the calling code of the number a text to them would go
 * to, so a "+91" the guest typed wins over a "+41" left in the splash picker.
 * Shared codes (+1 US/Canada/Caribbean, +7 Russia/Kazakhstan, +44 UK and the
 * Crown Dependencies) are one choice each. With a filter on, a guest with no
 * country on file is left out in both modes.
 */

/** Calling codes of every country or territory (see the server copy). */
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

export interface CountryFilter {
  mode: CountryFilterMode;
  /** Calling codes without the "+", e.g. ["41"] for Switzerland. */
  callingCodes: string[];
}

// ── toSendableE164, ported from server/src/services/phone.ts ────────────────

const MAX_E164_DIGITS = 15;
const MIN_E164_DIGITS = 7;
/** Calling codes whose national numbers keep their leading 0. */
const KEEPS_LEADING_ZERO = new Set(['39', '225', '226', '229', '241', '242', '378', '992']);

function digitsOf(value: string): string {
  return String(value || '').replace(/\D/g, '');
}

function finalize(digits: string): string | null {
  if (digits.length < MIN_E164_DIGITS || digits.length > MAX_E164_DIGITS) return null;
  return `+${digits}`;
}

function normalizeE164(phoneCountryCode: string, phone: string): string | null {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  if (raw.startsWith('+')) return finalize(digitsOf(raw));
  const typed = digitsOf(raw);
  if (!typed) return null;
  if (typed.startsWith('00')) return finalize(typed.slice(2));
  const cc = digitsOf(phoneCountryCode);
  if (!cc) return null;
  const national = typed.startsWith('0') && !KEEPS_LEADING_ZERO.has(cc) ? typed.slice(1) : typed;
  if (!national) return null;
  return finalize(cc + national);
}

/** The number an SMS or WhatsApp message to this guest goes to. */
export function toSendableE164(phoneCountryCode: string, phone: string): string | null {
  const strict = normalizeE164(phoneCountryCode, phone);
  if (strict || digitsOf(phoneCountryCode)) return strict;
  const typed = digitsOf(phone);
  if (!typed || typed.startsWith('0')) return null;
  return finalize(typed);
}

// ── Country ────────────────────────────────────────────────────────────────

/** "+41" / "41" / "0041" → "41" when it is a known calling code, else null. */
export function normalizeCallingCode(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/\D/g, '').replace(/^0+/, '');
  return KNOWN.has(digits) ? digits : null;
}

/** "+41791234567" → "41"; null when no known calling code starts the number. */
export function callingCodeOf(e164: unknown): string | null {
  const digits = String(e164 ?? '').replace(/\D/g, '');
  for (let length = 1; length <= 3 && length <= digits.length; length += 1) {
    const prefix = digits.slice(0, length);
    if (KNOWN.has(prefix)) return prefix;
  }
  return null;
}

/** The guest's country as a calling code, or null when we have none on file. */
export function guestCallingCode(guest: { phone?: unknown; phoneCountryCode?: unknown }): string | null {
  const phone = typeof guest?.phone === 'string' ? guest.phone : '';
  if (!phone.trim()) return null;
  // Read the picker code the way the send path does (any value, as a string).
  const countryCode = guest.phoneCountryCode ? String(guest.phoneCountryCode) : '';
  return callingCodeOf(toSendableE164(countryCode, phone));
}

/** A stored `segment.country` → the filter to apply, or null for "no filter". */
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

/** Does a guest with this calling code pass a `segment.country` filter? */
export function matchesCountryFilter(guestCode: string | null, filter: unknown): boolean {
  const wanted = readCountryFilter(filter);
  if (!wanted) return true;
  if (!guestCode) return false;
  const listed = wanted.callingCodes.includes(guestCode);
  return wanted.mode === 'include' ? listed : !listed;
}
