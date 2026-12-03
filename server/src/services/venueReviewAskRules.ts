/**
 * Repeat rule for the review ask in the per-venue Wi-Fi event automations
 * (venue → Automations; routes/captive.ts and routes/socialWifiWebhook.ts).
 *
 * The rule (Manish, 2026-12-03): a guest is asked to rate on every login
 * until they rate; once they have rated, they are never asked again.
 * Messages that are not a review ask are not limited.
 *
 * Pure functions only (no Firestore), so tests can run them directly.
 * The lookup lives in services/venueReviewAsk.ts.
 */

/** Built-in "Boost Google Business Rating" template ids (cms lib/marketing-builtin-templates.ts). */
const BUILT_IN_RATING_PREFIX = 'boost-google-rating';

/** The approved Meta template the built-in WhatsApp rating automation uses. */
const WHATSAPP_FEEDBACK_TEMPLATE_NAME = 'restaurant_feedback_request';

export type VenueAutomationChannel = 'sms' | 'email' | 'whatsapp';

export interface VenueAutomationMessage {
  builtInTemplateId?: unknown;
  content?: unknown;
  subject?: unknown;
  body?: unknown;
  templateName?: unknown;
  components?: unknown;
}

function mentionsRatingLink(text: unknown, rateUrl: string): boolean {
  if (typeof text !== 'string' || !text) return false;
  return text.includes('{{ratingUrl}}') || text.includes(rateUrl);
}

/**
 * True when this message asks the guest to rate the venue: a built-in rating
 * template, or any message that carries the venue's rating link.
 *
 * WhatsApp: when the owner set no custom components, the sender always
 * injects the "Rate Us" button with the rating link, so that send is a
 * review ask too.
 */
export function isReviewAskMessage(
  msg: VenueAutomationMessage,
  channel: VenueAutomationChannel,
  rateUrl: string,
): boolean {
  if (typeof msg.builtInTemplateId === 'string' && msg.builtInTemplateId.startsWith(BUILT_IN_RATING_PREFIX)) {
    return true;
  }
  if (channel === 'sms') return mentionsRatingLink(msg.content, rateUrl);
  if (channel === 'email') return mentionsRatingLink(msg.subject, rateUrl) || mentionsRatingLink(msg.body, rateUrl);
  return msg.templateName === WHATSAPP_FEEDBACK_TEMPLATE_NAME || !msg.components;
}

/** A send record counts as rated when the rating page stored a rating on it. */
export function anySendRated(sends: Array<{ rating?: unknown; ratedAt?: unknown }>): boolean {
  return sends.some((s) => (s.rating !== null && s.rating !== undefined) || (s.ratedAt !== null && s.ratedAt !== undefined));
}
