/**
 * What an SMS actually costs, in segments.
 *
 * Pure — no Firestore, no providers — so the billing text can be tested
 * directly. That matters because SMS is the only channel whose price depends on
 * its content, and getting the content wrong silently under-charges every send.
 *
 * THE TEXT WE PRICE must be the text we send. `dispatchOne` builds the outbound
 * body as:
 *
 *   base message
 *     → resolveVariant(guest language)      ← priced here
 *     → interpolate({{firstName}} etc.)     ← NOT priced (see below)
 *     → swapVenueRatingUrl / swapTrackedLinks  ← NOT priced (see below)
 *     → ensureSmsOptOutSuffix                ← priced here
 *
 * The language variant is the step that matters and the one we can price
 * exactly: it is deterministic and known at estimate time from the audience.
 * Two ways a translation costs more than the English it replaces:
 *
 *   - **Length.** Translations of English run longer (German especially), and
 *     160 characters is a cliff, not a slope. This is the common case.
 *   - **Charset.** Note that German umlauts and Italian/French accents
 *     (ä ö ü ß é à ò …) ARE in GSM-7 and cost nothing extra. What drops a
 *     message to UCS-2 — and the per-segment limit from 160 to 70 — is
 *     typographic punctuation (’ “ ” —, i.e. anything autocorrect produces),
 *     emoji, and Slavic diacritics (ć š ř). A single curly apostrophe pasted in
 *     from a word processor more than doubles the price of a long SMS.
 *
 * Pricing the base body therefore under-charged every multi-language SMS
 * campaign, sometimes by half.
 *
 * Interpolation and link-swapping are deliberately NOT priced:
 *   - interpolation varies per guest and cuts both ways ("{{firstName}}" is 13
 *     characters, most names are shorter), so it is noise rather than bias;
 *   - short links are minted during dispatch and cannot be known while
 *     estimating — and they shorten the body, so ignoring them is conservative.
 * Both are reported honestly in the COGS snapshot instead, so any margin drift
 * shows up on the admin dashboard rather than hiding in the estimate.
 */

import {
  DEFAULT_LANGUAGE,
  normalizeLanguage,
  resolveVariant,
  type SupportedLanguage,
} from './guestLanguage';

// GSM 03.38 basic character set + extension characters (which count double).
const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENDED = '^{}\\[~]|€';

/**
 * Segments a message body will consume (spec §3 SMS note): GSM-7 texts fit 160
 * chars in one segment (153/segment when concatenated); any non-GSM character
 * forces UCS-2 at 70 / 67. Mirrors the CMS composer's preview math.
 */
export function smsSegments(content: string): number {
  const text = String(content ?? '');
  if (text.length === 0) return 1;

  let gsm = true;
  let septets = 0;
  for (const ch of text) {
    if (GSM7_BASIC.includes(ch)) septets += 1;
    else if (GSM7_EXTENDED.includes(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }

  if (gsm) return septets <= 160 ? 1 : Math.ceil(septets / 153);
  const chars = [...text].length;
  return chars <= 70 ? 1 : Math.ceil(chars / 67);
}

// CTIA compliance: every marketing SMS must carry opt-out instructions. The
// line is appended unless the author already wrote their own (keep the lines
// and patterns in sync with the CMS MessageBuilder preview,
// cms/app/components/captive-tenant/campaigns/preview/sms-opt-out.ts).
//
// The line is in the language of the text being sent, and an opt-out the
// author wrote in English, German, French or Italian is recognised, so a German
// SMS never gets a second, English instruction on top of its own.
//
// Same wording as Adaptive's STOP_LINES (adaptive/send/compose.ts). Every line
// keeps the literal word STOP, which is what Twilio and services/optOut.ts
// listen for, and stays GSM-7 (é is in the basic set), so it never changes the
// encoding.
export const SMS_OPT_OUT_LINES: Record<SupportedLanguage, string> = {
  en: 'Reply STOP to unsubscribe',
  de: 'Antworte STOP zum Abmelden',
  fr: 'Répondez STOP pour vous désabonner',
  it: 'Rispondi STOP per disiscriverti',
};

// An opt-out the author already wrote, in any supported language. Each pattern
// needs the word STOP next to a reply verb or an unsubscribe word, so a plain
// "STOP by our bar" does not count and still gets the line. Erring the other
// way would ship an SMS with no opt-out at all.
export const SMS_OPT_OUT_PATTERNS: readonly RegExp[] = [
  // en: "Reply STOP …", "STOP to unsubscribe / opt out / cancel"
  /\breply\s+stop\b|\bstop\b.{0,20}(unsubscribe|opt.?out|cancel)/i,
  // de: "Antworte(n Sie) (mit) STOP …", "STOP zum Abmelden / Abbestellen / Austragen",
  //     "Zum Abmelden STOP senden"
  /\bantworte[nt]?\s+(sie\s+)?(mit\s+)?stop\b|\bstop\b.{0,30}(abmeld|abbestell|austrag)|(abmeld|abbestell|austrag)\w*.{0,30}\bstop\b/i,
  // fr: "Répondez (par) STOP …", "STOP pour vous désabonner / désinscrire", "STOP au 36…"
  /\br[ée]pond(ez|s)?\s+(par\s+)?stop\b|\bstop\b.{0,30}(d[ée]sabonn|d[ée]sinscri)|(d[ée]sabonn|d[ée]sinscri)\S*.{0,30}\bstop\b|\bstop\s+(sms\s+)?au\s+\d/i,
  // it: "Rispondi (con) STOP …", "STOP per disiscriverti / cancellarti"
  /\brispond(i|ete)\s+(con\s+)?stop\b|\bstop\b.{0,30}(disiscri|cancellar)|(disiscri|cancellar)\w*.{0,30}\bstop\b/i,
];

/** Does this SMS already carry opt-out instructions, in any supported language? */
export function hasSmsOptOut(content: string): boolean {
  const text = String(content ?? '');
  return SMS_OPT_OUT_PATTERNS.some((re) => re.test(text));
}

/**
 * The text plus the opt-out line in `language`, unless the text already has
 * one. An unknown or missing language gets the English line, as before.
 */
export function ensureSmsOptOutSuffix(content: string, language?: unknown): string {
  const safe = String(content ?? '');
  if (hasSmsOptOut(safe)) return safe;
  const lang = normalizeLanguage(language) ?? DEFAULT_LANGUAGE;
  return `${safe}\n${SMS_OPT_OUT_LINES[lang]}`;
}

/**
 * The language the guest's SMS is really written in: their language when the
 * message has a non-empty SMS variant for it, otherwise the base copy's
 * language (the default). A German guest on an untranslated campaign reads the
 * base text, so they get the base-language line, not a German line under an
 * English message.
 */
export function smsTextLanguage(msg: BillableMessage, language: unknown): SupportedLanguage {
  const code = normalizeLanguage(language);
  if (!code) return DEFAULT_LANGUAGE;
  const variant = msg?.translations?.[code]?.content;
  return typeof variant === 'string' && variant.trim() ? code : DEFAULT_LANGUAGE;
}

/** Minimal shape needed to price a message — a subset of CampaignMessage. */
export interface BillableMessage {
  content?: string;
  translations?: Record<string, Record<string, unknown>> | null;
}

/**
 * The exact text an SMS is billed on for one guest: their language variant
 * plus the CTIA opt-out line in that variant's language.
 *
 * Every pricing path — estimate, reservation, in-run budget check, settle
 * breakdown and COGS snapshot — must go through this one function, or the
 * reservation and the debit will disagree about what a message cost.
 */
export function smsBillingText(msg: BillableMessage, language: unknown): string {
  const resolved = resolveVariant(msg, language);
  return ensureSmsOptOutSuffix(String(resolved.content ?? ''), smsTextLanguage(msg, language));
}

/** Segments one guest's copy of an SMS will consume. */
export function smsSegmentsFor(msg: BillableMessage, language: unknown): number {
  return smsSegments(smsBillingText(msg, language));
}
