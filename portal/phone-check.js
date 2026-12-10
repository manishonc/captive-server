/**
 * Does a typed number fit the country on the flag? Answers POST /api/phone-check
 * for the Continue step (form-logic.js, #434).
 *
 * The phone box opens on the venue's country, so a tourist who types their own
 * number without changing the flag would be saved under the venue's code and
 * never get a text. This catches that before it is saved, and says which country
 * the number probably belongs to when one fits.
 *
 * Uses libphonenumber's mobile metadata: only numbers that can receive an SMS or
 * WhatsApp pass. Pure and synchronous, and it never logs the number.
 *
 * Answers:
 *   { valid: true }                                      nothing typed
 *   { valid: true, country, national }                   fits; `country` and `national`
 *                                                        are how the box should show it
 *   { valid: false, reason: 'example' }                  an example number
 *   { valid: false, reason: 'invalid', suggest? }        doesn't fit the flag; `suggest`
 *                                                        is { country, national } when
 *                                                        one likely country fits
 */
'use strict';

const {
  getCountries,
  getCountryCallingCode,
  getExampleNumber,
  isSupportedCountry,
  parsePhoneNumberFromString,
} = require('libphonenumber-js/mobile');
const examples = require('libphonenumber-js/mobile/examples');

const COUNTRIES = getCountries();
const MAX_PHONE_LENGTH = 40;
const MAX_LANGS = 10;

// "<calling code>:<national number>" of every country's example number (the
// placeholders the portal shows), plus the two placeholders it used to show,
// which guests typed in.
const EXAMPLES = new Set(['44:7911123456', '41:791234567']);
for (const country of COUNTRIES) {
  const example = getExampleNumber(country, examples);
  if (example) EXAMPLES.add(`${example.countryCallingCode}:${example.nationalNumber}`);
}

function isExample(parsed) {
  return EXAMPLES.has(`${parsed.countryCallingCode}:${parsed.nationalNumber}`);
}

/** "+91 98765 43210" → "98765 43210": the number as it reads next to the flag. */
function nationalOf(parsed) {
  return parsed.formatInternational().replace(/^\+\d+\s*/, '');
}

function parseIn(value, country) {
  try {
    return parsePhoneNumberFromString(value, country) || null;
  } catch {
    return null;
  }
}

function mobileIn(digits, country) {
  const parsed = parseIn(digits, country);
  return parsed && parsed.isValid() && parsed.country === country ? parsed : null;
}

/**
 * Regions named in the browser's languages, in order: "en-IN" → IN. Plain US
 * English is skipped: it is the factory setting on many phones outside the US,
 * so it says little about where the number is from.
 */
function regionsFrom(langs) {
  const regions = [];
  for (const tag of Array.isArray(langs) ? langs.slice(0, MAX_LANGS) : []) {
    if (typeof tag !== 'string' || tag.length > 35) continue;
    const clean = tag.trim().replace(/_/g, '-');
    if (/^en-us$/i.test(clean)) continue;
    let region = null;
    try {
      region = new Intl.Locale(clean).region || null;
    } catch {
      region = null;
    }
    if (region && /^[A-Z]{2}$/.test(region) && isSupportedCountry(region) && !regions.includes(region)) {
      regions.push(region);
    }
  }
  return regions;
}

function checkPhone(body) {
  const input = body && typeof body === 'object' ? body : {};
  const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
  if (!phone) return { valid: true };
  if (phone.length > MAX_PHONE_LENGTH) return { valid: false, reason: 'invalid' };

  const asked = typeof input.country === 'string' ? input.country.trim().toUpperCase() : '';
  const selected = /^[A-Z]{2}$/.test(asked) && isSupportedCountry(asked) ? asked : null;
  // "00" is the international prefix nearly everywhere, whatever the flag says.
  const international = /^00/.test(phone) ? '+' + phone.slice(2) : phone;
  const typedInternational = international.startsWith('+');

  // 1. Under the flag's country. libphonenumber also reads a typed "+", the
  //    country's own international prefix, and the country code typed without
  //    "+" ("41 79 123 45 67" on +41), so all of those land here.
  const parsed = parseIn(international, selected || undefined);
  if (parsed && parsed.isValid() && parsed.country) {
    if (isExample(parsed)) return { valid: false, reason: 'example' };
    // A code several countries share keeps the guest's flag: a UK number in a
    // Guernsey range stays 🇬🇧 +44. The E.164 number is the same either way.
    const sameCode = selected && getCountryCallingCode(selected) === parsed.countryCallingCode;
    return { valid: true, country: sameCode ? selected : parsed.country, national: nationalOf(parsed) };
  }
  // The guest typed the country code themselves, or there is no flag to work
  // from: nothing better to offer.
  if (typedInternational || !selected) return { valid: false, reason: 'invalid' };

  // 2. Doesn't fit the flag. Where is it a mobile number? The phone's own region
  //    first, else the only country it fits. Several fits and no hint: no guess.
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return { valid: false, reason: 'invalid' };
  const fits = COUNTRIES.filter((country) => country !== selected && mobileIn(digits, country));
  const pick = regionsFrom(input.langs).find((region) => fits.includes(region))
    || (fits.length === 1 ? fits[0] : null);
  if (!pick) return { valid: false, reason: 'invalid' };
  const suggested = mobileIn(digits, pick);
  if (isExample(suggested)) return { valid: false, reason: 'example' };
  return { valid: false, reason: 'invalid', suggest: { country: pick, national: nationalOf(suggested) } };
}

module.exports = { checkPhone, regionsFrom };
