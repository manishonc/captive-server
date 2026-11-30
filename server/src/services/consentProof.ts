/**
 * Proof of consent on the guest record (task #204 item 5, GDPR / Swiss FADP).
 *
 * The portal says what the guest answered and which words were on screen. The server adds what
 * only it can vouch for, so each ConsentRecord shows WHAT the guest agreed to and WHEN:
 *  - `recordedAt`: the server's clock (`timestamp` stays the phone's);
 *  - `screenSha256`: SHA-256 of the words on screen (`text`); Adaptive's consent ledger keeps the
 *    marketing one as `sourceRef.consentTextHash`;
 *  - `asked`: those words were on screen (`noticeShown` for the Terms / Privacy notice under the
 *    login button, `consentAsked` for the marketing step); absent from older portal builds;
 *  - `screenLanguage`: the language the guest used on the splash (absent on one-language venues);
 *  - `document` (Terms / Privacy Policy, when given): the published document the guest could open
 *    at that moment, resolved exactly like GET /terms and /privacy-policy (portalDocuments.ts):
 *    its id, version (currentVersion), scope, translation and a SHA-256 of its text.
 *    `null` = nothing was published.
 *
 * A record is rebuilt from known fields only, so nothing else a client sends (a made-up
 * `document`, say) is stored. A yes counts only when its words were on screen: a record sent as
 * given while the request says the notice or the step was hidden is stored as not given.
 * Records with these fields have `version: '2'`; earlier records ('1.0') are left as they are.
 *
 * Checking a record later: open CaptivePortal_Documents/{document.id}/versions, take the newest row
 * with `version` ≤ document.version and the same `language` (none on both = the document's main
 * text). SHA-256 of that row's `content` = document.sha256 → it is the text the guest could open.
 */

import { createHash } from 'crypto';
import type { ConsentDocumentRef, ConsentRecord } from '../types/captive';
// Types only: this module stays free of Firestore (the lookups are portalDocuments.ts).
import type { DocumentLookup, ResolvedPortalDocument } from './portalDocuments';

/** ConsentRecord.version of a record that carries the proof fields. */
export const CONSENT_PROOF_VERSION = '2';

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** What both login routes receive from the portal: the three records, and whether their words were on screen. */
export interface ConsentAnswers {
  privacyPolicyConsent?: unknown;
  termsConsent?: unknown;
  marketingConsent?: unknown;
  noticeShown?: unknown;
  consentAsked?: unknown;
}

export interface ConsentProof {
  privacyPolicyConsent: ConsentRecord;
  termsConsent: ConsentRecord;
  marketingConsent: ConsentRecord;
}

interface SentRecord {
  given: boolean;
  timestamp: string | null;
  text: string | null;
}

function sentRecord(raw: unknown): SentRecord {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    given: r.given === true,
    timestamp: typeof r.timestamp === 'string' && r.timestamp ? r.timestamp : null,
    text: typeof r.text === 'string' && r.text ? r.text : null,
  };
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function documentRef(doc: ResolvedPortalDocument): ConsentDocumentRef {
  const content = typeof doc.content === 'string' ? doc.content : '';
  return {
    id: doc.id,
    version: doc.version,
    scope: doc.scope,
    ...(doc.language ? { language: doc.language } : {}),
    sha256: sha256Hex(content),
    ...(content.trim() ? {} : { empty: true as const }),
  };
}

function documentFields(lookup: DocumentLookup | undefined): Partial<ConsentRecord> {
  if (lookup === undefined) return {};
  if (lookup === 'failed') return { documentLookupFailed: true };
  return { document: lookup ? documentRef(lookup) : null };
}

interface RecordContext {
  recordedAt: string;
  screenLanguage: string | null;
}

function proofRecord(
  sent: SentRecord,
  given: boolean,
  text: string | null,
  asked: boolean | undefined,
  ctx: RecordContext,
  extra: Partial<ConsentRecord> = {},
): ConsentRecord {
  return {
    given,
    timestamp: sent.timestamp ?? ctx.recordedAt,
    version: CONSENT_PROOF_VERSION,
    ...(text !== null ? { text, screenSha256: sha256Hex(text) } : {}),
    ...(asked !== undefined ? { asked } : {}),
    recordedAt: ctx.recordedAt,
    ...(ctx.screenLanguage ? { screenLanguage: ctx.screenLanguage } : {}),
    ...extra,
  };
}

/** A Terms / Privacy record is given only when the guest passed the notice that names it. */
function documentGiven(answers: ConsentAnswers, raw: unknown): boolean {
  return sentRecord(raw).given && flag(answers.noticeShown) !== false;
}

/** Which documents to look up for this login: the ones the guest accepted (their records need a `document`). */
export function documentsNeeded(answers: ConsentAnswers): { privacy: boolean; terms: boolean } {
  return {
    privacy: documentGiven(answers, answers.privacyPolicyConsent),
    terms: documentGiven(answers, answers.termsConsent),
  };
}

/** The three records for one login, from the portal's answers and the documents looked up for them. */
export function buildConsentProof(
  answers: ConsentAnswers,
  docs: { privacy?: DocumentLookup; terms?: DocumentLookup },
  ctx: { recordedAt: string; language: string | null },
): ConsentProof {
  const noticeShown = flag(answers.noticeShown);
  const consentAsked = flag(answers.consentAsked);
  const rc: RecordContext = { recordedAt: ctx.recordedAt, screenLanguage: ctx.language };

  const privacy = sentRecord(answers.privacyPolicyConsent);
  const privacyGiven = documentGiven(answers, answers.privacyPolicyConsent);
  const terms = sentRecord(answers.termsConsent);
  const termsGiven = documentGiven(answers, answers.termsConsent);
  // Marketing: a yes needs the step on screen; a no the guest tapped keeps the words they said no to.
  const marketing = sentRecord(answers.marketingConsent);
  const marketingGiven = marketing.given && consentAsked !== false;

  return {
    privacyPolicyConsent: proofRecord(
      privacy, privacyGiven, privacyGiven ? privacy.text : null, noticeShown, rc,
      privacyGiven ? documentFields(docs.privacy) : {},
    ),
    termsConsent: proofRecord(
      terms, termsGiven, termsGiven ? terms.text : null, noticeShown, rc,
      termsGiven ? documentFields(docs.terms) : {},
    ),
    marketingConsent: proofRecord(marketing, marketingGiven, consentAsked === false ? null : marketing.text, consentAsked, rc),
  };
}

/**
 * What a returning guest's answers replace on their record. Only a real answer replaces one: a
 * Terms / Privacy record the guest accepted again (it may name a newer version), and the marketing
 * record when the guest saw the step and tapped yes or no, with `marketingOptIn` following it.
 * A hidden step's "no" is ours, not the guest's, so it never erases their yes.
 */
export function reconnectConsentUpdates(proof: ConsentProof): Record<string, unknown> {
  return {
    ...(proof.privacyPolicyConsent.given ? { privacyPolicyConsent: proof.privacyPolicyConsent } : {}),
    ...(proof.termsConsent.given ? { termsConsent: proof.termsConsent } : {}),
    ...(proof.marketingConsent.asked === true
      ? { marketingConsent: proof.marketingConsent, marketingOptIn: proof.marketingConsent.given }
      : {}),
  };
}
