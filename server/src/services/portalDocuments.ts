/**
 * Which Terms / Privacy Policy document a guest gets (CaptivePortal_Documents).
 *
 * One resolver for the guest-facing GET /terms and /privacy-policy (routes/captive.ts) and for the
 * proof of consent stored at login (services/consentProof.ts), so the proof names exactly the
 * document the guest could open.
 *
 * Resolution order: venue override (scope='entity', entityId=venueId) → global platform default
 * (scope='global') → legacy docs written before the scope field existed (identified by a
 * published:true boolean; the CMS writes status instead). Terms lists the canonical CMS type first
 * and the pre-rename alias second.
 */

import { db } from '../firebase';

export const DOC_TYPES_PRIVACY = ['privacy_policy'];
export const DOC_TYPES_TERMS = ['terms_conditions', 'terms_of_service'];

/** venue = the venue's own document; platform_default = HeidiFi's default; legacy = an old published doc. */
export type PortalDocScope = 'venue' | 'platform_default' | 'legacy';

/** What the guest reads. `language` is set only when a translation's text is served. */
export interface PortalDocContent {
  title?: string;
  content?: string;
  language?: string;
}

export interface ResolvedPortalDocument extends PortalDocContent {
  id: string;
  scope: PortalDocScope;
  /** The document's currentVersion when it was read (null on a legacy doc written without one). */
  version: number | null;
}

/** One lookup for the proof of consent: the document, null when nothing is published, 'failed' when the read failed. */
export type DocumentLookup = ResolvedPortalDocument | null | 'failed';

export async function resolveVenueIdFromApmac(apmac: string): Promise<string | null> {
  const mac = String(apmac || '').toLowerCase().trim();
  if (!mac) return null;
  try {
    const snap = await db.collection('CaptivePortal_AccessPoints')
      .where('mac', '==', mac)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0].data().venueId || null;
  } catch (err) {
    console.error('[DOCUMENTS] AP lookup error:', err);
    return null;
  }
}

/**
 * Pick a language variant WITHIN an already-chosen document.
 *
 * Scope resolves before language, deliberately: a venue's own published terms in
 * its default language outrank a translated platform default. Mixing the two
 * tiers per-language would show a guest terms the venue never adopted, which is
 * a worse outcome than showing adopted terms in the wrong language.
 *
 * Variants live under `translations.<code> = { title, content }`; the base
 * title/latestContent are the document's default-language text.
 */
export function pickDocLanguage(
  data: FirebaseFirestore.DocumentData | undefined,
  language: string | null,
): PortalDocContent {
  const base: PortalDocContent = { title: data?.title, content: data?.latestContent };
  if (!language) return base;
  const variant = data?.translations?.[language];
  if (!variant || typeof variant !== 'object') return base;
  const content = typeof variant.content === 'string' && variant.content.trim()
    ? variant.content
    : base.content;
  // A variant with a title but no content is half-authored; take whichever
  // fields are actually present rather than dropping the whole variant.
  return {
    title: typeof variant.title === 'string' && variant.title.trim() ? variant.title : base.title,
    content,
    ...(content !== base.content ? { language } : {}),
  };
}

function docFromSnap(
  snapshot: FirebaseFirestore.QuerySnapshot,
  scope: PortalDocScope,
  language: string | null,
): ResolvedPortalDocument | null {
  if (snapshot.empty) return null;
  const doc = snapshot.docs[0];
  const data = doc.data();
  return {
    id: doc.id,
    scope,
    version: typeof data.currentVersion === 'number' ? data.currentVersion : null,
    ...pickDocLanguage(data, language),
  };
}

export async function resolvePortalDocument(
  types: string[],
  venueId: string | null,
  language: string | null = null,
): Promise<ResolvedPortalDocument | null> {
  const collection = db.collection('CaptivePortal_Documents');

  if (venueId) {
    const overrideSnap = await collection
      .where('type', 'in', types)
      .where('scope', '==', 'entity')
      .where('entityId', '==', venueId)
      .where('status', '==', 'published')
      .limit(1)
      .get();
    const override = docFromSnap(overrideSnap, 'venue', language);
    if (override) {
      console.log(`[DOCUMENTS] Venue override for type in [${types}] venue=${venueId}`);
      return override;
    }
  }

  const globalSnap = await collection
    .where('type', 'in', types)
    .where('scope', '==', 'global')
    .where('status', '==', 'published')
    .limit(1)
    .get();
  const globalDoc = docFromSnap(globalSnap, 'platform_default', language);
  if (globalDoc) return globalDoc;

  const legacySnap = await collection
    .where('type', 'in', types)
    .where('published', '==', true)
    .limit(1)
    .get();
  const legacyDoc = docFromSnap(legacySnap, 'legacy', language);
  if (!legacyDoc) console.warn(`[DOCUMENTS] No published document found for types=[${types}]`);
  return legacyDoc;
}

/** The guest-facing body of GET /terms and /privacy-policy (unchanged: no id, scope or version). */
export function guestDocView(doc: ResolvedPortalDocument): PortalDocContent {
  return {
    title: doc.title,
    content: doc.content,
    ...(doc.language ? { language: doc.language } : {}),
  };
}

async function lookupForProof(types: string[], venueId: string | null, language: string | null): Promise<DocumentLookup> {
  try {
    return await resolvePortalDocument(types, venueId, language);
  } catch (err) {
    console.error('[CONSENT PROOF] document lookup failed:', err);
    return 'failed';
  }
}

/**
 * The Terms / Privacy Policy a guest could open at login, for the proof of consent
 * (services/consentProof.ts): only the ones asked for. Never rejects (a failed read comes back
 * as 'failed'), so a route can start it as soon as it knows the venue and await it later.
 */
export async function lookupConsentDocuments(
  needed: { privacy: boolean; terms: boolean },
  where: { venueId: string | null; apmac?: string | null; language: string | null },
): Promise<{ privacy?: DocumentLookup; terms?: DocumentLookup }> {
  let venueId = where.venueId;
  if ((needed.privacy || needed.terms) && !venueId && where.apmac) {
    // The venue the guest's GET /terms and /privacy-policy found (they match the AP's MAC in lower case).
    venueId = await resolveVenueIdFromApmac(where.apmac);
  }
  const [privacy, terms] = await Promise.all([
    needed.privacy ? lookupForProof(DOC_TYPES_PRIVACY, venueId, where.language) : undefined,
    needed.terms ? lookupForProof(DOC_TYPES_TERMS, venueId, where.language) : undefined,
  ]);
  return { privacy, terms };
}
