/**
 * The splash consent step's first platform default (until 30 Nov 2026), kept only to recognise it.
 *
 * That default bundled "use of my personal data" with marketing under one Accept. The new
 * default (CONSENT_PAGE_DEFAULTS in routes/captive.ts) asks about marketing only; the Terms and
 * Privacy Policy moved to a notice under the login button.
 *
 * The CMS has always saved the whole consent page, so most venues hold the OLD default word for
 * word without ever having chosen it. A stored field that still equals the old default is treated
 * as "not customised": it is dropped here and the new default fills it. Text a venue wrote itself
 * is never touched.
 *
 * A translation overlay of a field we upgrade translates the OLD text, so it is dropped too: a
 * German guest must not read a German copy of the consent the venue no longer shows in English.
 *
 * MIRROR NOTE: cms/app/api/captive-portal/_lib/splash-pages.js applies the same rule when the
 * editor loads or saves, so the editor shows what guests see.
 */

export const LEGACY_CONSENT_PAGE_V1 = {
  heading: 'We care about your privacy',
  subheading: 'Stay in touch with us and find out more about the best offers',
  bodyParagraphs: [
    'I consent to the collection and use of my personal data, provided via WiFi portal registration, by this venue for marketing purposes. I understand that I may withdraw my consent at any time, and that this will not affect the legality of any processing carried out prior to my withdrawal.',
    'I also consent to receiving marketing communications from this venue via email or other electronic means. I understand that I can unsubscribe at any time using the method provided in each communication.',
  ],
  acceptButtonText: 'Accept',
  declineButtonText: "I don't want to stay in touch.",
} as const;

export type ConsentTextKey = keyof typeof LEGACY_CONSENT_PAGE_V1;

const KEYS = Object.keys(LEGACY_CONSENT_PAGE_V1) as ConsentTextKey[];

/** Whitespace-insensitive: the text may have been saved with different line breaks or spacing. */
function squash(value: unknown): string | null {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : null;
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** True when the stored value is still the old platform default for that field. */
export function isLegacyConsentValue(key: ConsentTextKey, value: unknown): boolean {
  const legacy = LEGACY_CONSENT_PAGE_V1[key];
  if (Array.isArray(legacy)) {
    if (!Array.isArray(value)) return false;
    const kept = value.map(squash).filter((p): p is string => !!p);
    return kept.length === legacy.length && kept.every((p, i) => p === squash(legacy[i]));
  }
  return squash(value) === squash(legacy);
}

/**
 * Returns a copy of the stored splash document with every consent field that still holds the old
 * default removed (so the current default applies), plus the translation overlays of exactly
 * those fields. Fields and languages the venue authored are left as they are. The input is not
 * modified.
 */
export function withLegacyConsentUpgraded<T extends Record<string, any>>(docData: T): T {
  if (!isObject(docData) || !isObject(docData.consentPage)) return docData;

  const upgraded = KEYS.filter((key) => isLegacyConsentValue(key, docData.consentPage[key]));
  if (!upgraded.length) return docData;

  const consentPage: Record<string, unknown> = { ...docData.consentPage };
  for (const key of upgraded) delete consentPage[key];

  const out: Record<string, any> = { ...docData, consentPage };

  const languages = docData.languages;
  if (isObject(languages) && isObject(languages.translations)) {
    const translations: Record<string, unknown> = {};
    for (const [code, layer] of Object.entries(languages.translations)) {
      if (!isObject(layer) || !isObject(layer.consentPage)) {
        translations[code] = layer;
        continue;
      }
      const overlay: Record<string, unknown> = { ...layer.consentPage };
      for (const key of upgraded) delete overlay[key];
      translations[code] = { ...layer, consentPage: overlay };
    }
    out.languages = { ...languages, translations };
  }

  return out as T;
}
