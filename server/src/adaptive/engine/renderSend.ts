/**
 * Rendering a real message: the guest's name, the venue, the offer on the
 * journey, the owner's blanks, Guest info and links. Uses the same `renderText`
 * as the CMS preview (core/render.ts, unchanged); dates are passed as noon UTC of
 * the local day so its UTC date filter prints the right day.
 *
 * Unknown values are reported, never sent raw: a Wi-Fi card without Guest info
 * is blocked, not sent with "{{guestinfo.wifiName}}" in it.
 */

import { RENDER_CURRENCY, renderText, type RenderValues } from '../core/render';
import { canonicalField, parseMergeExpressions } from '../core/registry';
import { isI18n, pickLang, type ChannelContent, type I18n, type Offer, type SlotValue } from '../core/schemas';
import type { Channel, Lang } from '../core/constants';
import type { ContactDoc } from '../store/engineTypes';
import type { VariantDoc } from '../store/types';
import { localDateForRender } from '../core/runtime/time';
import { evaluateCondition, factsFrom } from '../core/runtime/conditions';
import { smsCheaperText, smsSafeText } from '../core/runtime/smsParts';
import type { StayTimes } from '../stays/times';
import { occasionMergeValues } from '../core/scans/occasions';
import { waBodyValues } from '../core/whatsapp/sendValues';
import type { WaCompiled, WaSource } from '../core/whatsapp/template';
import { blocksTemplateText } from '../core/emailBlocks';

export type LinkKind = 'offer' | 'rating' | 'hub' | 'booking' | 'unsubscribe';

export interface RenderInputs {
  lang: Lang;
  tz: string;
  contact: Pick<ContactDoc, 'firstName' | 'lastName'>;
  venueName: string;
  vars: Record<string, unknown>;
  slots: Record<string, SlotValue>;
  offers: Offer[];
  guestInfo: Record<string, any> | null;
  links: Partial<Record<LinkKind, string>>;
  /** A stay journey's booking (read fresh), with the venue-level check-in/out times (D-C20). */
  stay?: { checkInAt: number; checkOutAt: number; nights: number; times: StayTimes } | null;
  /** PR A7: the regular's Bring-a-friend code (or a same-length stand-in for pricing). */
  referralCode?: string | null;
  /** The venue's currency: a price written "CHF {{slot.…}}" is sent in it (core/render.ts). */
  currency?: string;
}

const GUEST_INFO_FIELDS = [
  'wifiName',
  'wifiPassword',
  'doorCode',
  'keyInstructions',
  'checkInTime',
  'checkOutTime',
  'houseRules',
  'hostContactUrl',
  'openingHours',
  'menuUrl',
  'localTips',
  'directBookingUrl',
  // PR D: the rest of the Guest info form (the info page shows them; they count as content).
  'trashRules',
  'parking',
  'emergencyNumbers',
  'extraNotes',
];

function slotText(value: SlotValue, lang: Lang, offers: Offer[]): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return pickLang(value as I18n, lang);
  if (typeof value === 'string') {
    const offer = offers.find((o) => o.offerKey === value);
    return offer ? pickLang(offer.label, lang) : value;
  }
  return String(value);
}

export function renderValues(i: RenderInputs): RenderValues {
  const values: RenderValues = {
    'contact.firstName': i.contact.firstName ?? '',
    'contact.lastName': i.contact.lastName ?? '',
    'venue.name': i.venueName,
  };
  if (i.currency) values[RENDER_CURRENCY] = i.currency;
  for (const [kind, url] of Object.entries(i.links)) if (url) values[`link.${kind}`] = url;

  const label = i.vars.offerLabel;
  if (label && isI18n(label)) values['offer.label'] = pickLang(label, i.lang);
  if (typeof i.vars.offerDays === 'number') values['offer.days'] = String(i.vars.offerDays);
  if (typeof i.vars.offerExpiresAt === 'number') values['offer.expiryDate'] = localDateForRender(new Date(i.vars.offerExpiresAt), i.tz);

  for (const [key, value] of Object.entries(i.slots)) values[`slot.${key}`] = slotText(value, i.lang, i.offers);
  if (i.referralCode) values['referral.code'] = i.referralCode;
  // PR S: a scan journey's occasion — the holiday and its day, the slow time.
  Object.assign(values, occasionMergeValues(i.vars, i.lang));

  // Each field in the guest's language, else English (PR D): a German block that lacks the
  // Wi-Fi name still gets the English one, instead of blocking the whole card.
  for (const f of GUEST_INFO_FIELDS) {
    const v = guestInfoField(i.guestInfo, i.lang, f);
    if (v) {
      values[`guestinfo.${f}`] = v;
      values[`guestinfo.secret.${f}`] = v;
    }
  }
  if (i.stay) {
    values['stay.checkInDate'] = localDateForRender(new Date(i.stay.checkInAt), i.tz);
    values['stay.checkOutDate'] = localDateForRender(new Date(i.stay.checkOutAt), i.tz);
    values['stay.nights'] = String(i.stay.nights);
    // The times the stay was scheduled with, in every language — or none: the 15:00 / 10:00
    // scheduling fallback is never printed, so a checkout message without a valid time in
    // Guest info is skipped as guest_info_missing (fail closed).
    for (const [field, time] of [['checkInTime', i.stay.times.checkIn], ['checkOutTime', i.stay.times.checkOut]] as const) {
      if (time) {
        values[`guestinfo.${field}`] = time;
        values[`guestinfo.secret.${field}`] = time;
      } else {
        delete values[`guestinfo.${field}`];
        delete values[`guestinfo.secret.${field}`];
      }
    }
  }
  return values;
}

/** Guest info has something on it (any language) — else the info page would be empty (D-C21). */
export function guestInfoHasContent(guestInfo: Record<string, any> | null): boolean {
  const locales = (guestInfo?.locales ?? {}) as Record<string, Record<string, unknown> | undefined>;
  return Object.values(locales).some((l) => GUEST_INFO_FIELDS.some((f) => typeof l?.[f] === 'string' && (l[f] as string).trim().length > 0));
}

/** One Guest info field in the guest's language, else English. */
export function guestInfoField(guestInfo: Record<string, any> | null, lang: Lang, field: string): string | null {
  for (const l of [lang, 'en']) {
    const v = guestInfo?.locales?.[l]?.[field];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

const SLOT_FIELD = /\{\{\s*slot\.([A-Za-z0-9_]+)/g;

/**
 * Wording a guest can get with these owner values (D-C22): its `when` holds (read against
 * `slot.*`), and every `{{slot.X}}` it uses has a value — not 0, not cleared — so a late
 * checkout "for CHF 0" is never sent. Wording without a `when` is judged by the slots alone.
 */
export function variantEligible(v: Pick<VariantDoc, 'channels' | 'locales'> & { when?: VariantDoc['when'] }, slots: Record<string, SlotValue>): boolean {
  if (v.when && !evaluateCondition(v.when, factsFrom({ slot: slots }))) return false;
  const text = JSON.stringify([v.channels ?? {}, v.locales ?? {}]);
  for (const m of text.matchAll(SLOT_FIELD)) {
    const value = slots[m[1]];
    if (value === undefined || value === null || value === '' || value === 0) return false;
  }
  return true;
}

/** The wording for one channel in the guest's language (English fallback). */
export function variantContent(
  variant: Pick<VariantDoc, 'channels' | 'locales'>,
  channel: Channel,
  lang: Lang,
): { content: NonNullable<ChannelContent[Channel]>; locale: Lang; fallback: boolean } | null {
  const own = variant.locales?.[lang]?.[channel];
  if (own) return { content: own as NonNullable<ChannelContent[Channel]>, locale: lang, fallback: false };
  const base = variant.channels?.[channel];
  if (base) return { content: base as NonNullable<ChannelContent[Channel]>, locale: 'en', fallback: lang !== 'en' };
  return null;
}

export interface RenderedMessage {
  subject?: string;
  text: string;
  /** Merge fields with no value — the send is blocked when this isn't empty. */
  missing: string[];
  fieldsUsed: string[];
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Guest info fields an SMS carries exactly as typed (the secrets are also filled without `secret.`). */
const SMS_EXACT_GUEST_INFO = new Set(['wifiName', 'wifiPassword', 'doorCode', 'keyInstructions']);

/**
 * PR F0: merge values an SMS carries exactly as typed — codes, the Wi-Fi name, links and web
 * addresses (by field, and any value that is one: a blank of type url, say `slot.review_url`).
 */
export function smsKeepsExact(field: string, value?: string): boolean {
  if (field.startsWith('guestinfo.secret.') || field.startsWith('link.') || field.endsWith('Url')) return true;
  if (value !== undefined && /^\s*https?:\/\//i.test(value)) return true;
  return field.startsWith('guestinfo.') && SMS_EXACT_GUEST_INFO.has(field.slice('guestinfo.'.length));
}

/**
 * PR W3: a WhatsApp "wording" — one approved template of the message (whatsapp/pick.ts
 * `usableWaTemplates`). Meta sends the template; we fill its `{{1}}`, `{{2}}`… and the link button.
 */
export interface WaTemplateContent {
  kind: 'wa_template';
  templateId: string;
  name: string;
  /** Meta's language code of the template (`en`, `de`, an imported `en_US`). */
  language: string;
  source: Pick<WaSource, 'body' | 'footer'>;
  compiled: Pick<WaCompiled, 'params' | 'button'>;
  /** Meta's index of the link button we fill (our templates have one button). */
  buttonIndex: number;
  /** PR image header: the picture at the top (the venue's WhatsApp picture), when the template has an image header. */
  headerImage?: { link: string } | null;
}

/**
 * Renders one channel's content. For email, merge values are HTML-escaped (a name
 * comes from a public form) and subjects are kept to one line. WhatsApp (PR W3): the
 * template's body as the guest reads it (+ its footer); every `{{n}}` needs a value
 * (one line, never empty) and the link button its link — else the field is missing.
 */
export function renderMessage(content: any, channel: Channel, values: RenderValues): RenderedMessage {
  const missing = new Set<string>();
  const fields = new Set<string>();
  const fillWith = (text: string, safe: RenderValues) => {
    for (const e of parseMergeExpressions(text)) fields.add(canonicalField(e.name));
    const r = renderText(text, safe);
    r.unknown.forEach((u) => missing.add(u));
    return r.text;
  };
  const fill = (text: string, html: boolean) =>
    fillWith(text, html ? Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === undefined ? v : escapeHtml(v)])) : values);
  if (channel === 'sms') {
    // PR F0: typographic punctuation in the values (a name typed on a phone) would make the SMS Unicode.
    // Codes, the Wi-Fi name and links go exactly as typed; the cleaned text only when it makes the SMS GSM-7 without more parts (smsCheaperText).
    const template = String(content.text ?? '');
    const smsValues: RenderValues = Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, v === undefined || smsKeepsExact(k, v) ? v : smsSafeText(v)]),
    );
    const text = smsCheaperText(fillWith(template, values), fillWith(template, smsValues));
    return { text, missing: [...missing], fieldsUsed: [...fields] };
  }
  if (channel === 'email') {
    const subject = fill(String(content.subject ?? ''), false).replace(/[\r\n]+/g, ' ').trim();
    if (content.bodyFormat === 'blocks') {
      // The design draws the blocks (send/design/); here they are read as plain text for the text part,
      // the stored preview and the merge-field checks. A body that isn't valid blocks is never sent.
      const template = blocksTemplateText(String(content.body ?? ''));
      if (template === null) return { subject, text: '', missing: [...missing, 'email.blocks'], fieldsUsed: [...fields] };
      return { subject, text: fill(template, false), missing: [...missing], fieldsUsed: [...fields] };
    }
    const body = fill(String(content.body ?? ''), content.bodyFormat === 'html');
    return { subject, text: body, missing: [...missing], fieldsUsed: [...fields] };
  }
  if (channel === 'whatsapp') {
    const c = content as WaTemplateContent | null;
    if (!c || c.kind !== 'wa_template' || !c.source || !c.compiled) return { text: '', missing: ['whatsapp'], fieldsUsed: [] };
    const body = waBodyValues(c.source, c.compiled, values);
    const fields = new Set(c.compiled.params.map((p) => p.field));
    const missing = new Set(body.missing);
    const button = c.compiled.button?.field;
    if (button) {
      fields.add(button);
      if (!values[button]) missing.add(button);
    }
    return { text: [body.text, c.source.footer].filter(Boolean).join('\n'), missing: [...missing], fieldsUsed: [...fields] };
  }
  return { text: '', missing: [channel], fieldsUsed: [] };
}

/** PR W3: Meta's values for a rendered WhatsApp template (`renderMessage` said nothing is missing). */
export function whatsappParams(content: WaTemplateContent, values: RenderValues): string[] {
  return waBodyValues(content.source, content.compiled, values).params;
}

/**
 * Which links a send may carry — shared by the engine and the owner's test send (PR D), so a test
 * shows what a guest would get. The booking link: the guest's language, else English (validate it
 * with `validBookingUrl`). The info page (D-C21): only when Guest info has something on it, and
 * Local tips only when there are tips. The offer: only when the journey holds one.
 */
export function linkGates(guestInfo: Record<string, any> | null, lang: Lang, pool: string, hasOffer: boolean, slotBookingUrl?: unknown) {
  return {
    // PR S: a journey's own booking-link blank (Holidays' table booking link) comes first.
    bookingRaw: (typeof slotBookingUrl === 'string' && slotBookingUrl.trim() ? slotBookingUrl.trim() : null) ?? guestInfoField(guestInfo, lang, 'directBookingUrl'),
    hub: guestInfoHasContent(guestInfo) && (pool !== 'local_tips' || guestInfoField(guestInfo, lang, 'localTips') !== null),
    offer: hasOffer,
  };
}

/** Why a missing value blocks a send, in the gate's words. */
export function missingReason(missing: string[]): string {
  // The info page link is withheld when Guest info is empty (or has no tips, for Local tips).
  if (missing.some((m) => m.startsWith('guestinfo.') || m === 'link.hub')) return 'guest_info_missing';
  if (missing.includes('link.booking')) return 'booking_link_missing';
  return `missing_value:${missing[0]}`;
}

/** Placeholder links for test runs (nothing is minted, nothing is sent). */
export const DRY_RUN_LINKS: Record<LinkKind, string> = {
  offer: '[offer link]',
  rating: '[rating link]',
  hub: '[info page link]',
  booking: '[booking link]',
  unsubscribe: '[unsubscribe link]',
};
