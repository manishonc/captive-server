/**
 * Owner-side operations: the playbook gallery, a venue's setups, the checks,
 * the estimate, the guest preview, and saving / turning on / switching /
 * pausing. The CMS (tenant routes) and the MCP tools both call these through
 * `/internal/adaptive/tenants/:tenantUserId/*`; every venue is re-checked
 * against the tenant here, whatever the caller already checked.
 *
 * Nothing here sends a message: there is no engine yet, and the platform kill
 * switch (`AdaptiveConfig/global.killSwitch.sendingPaused`) starts on.
 */

import { parseHolidayKeys } from '../core/scans/holidays';
import { variantEligible } from '../engine/renderSend';
import { getPlaybookHeader, getPlaybookVersion, listPlaybookHeaders } from '../store/definitions';
import {
  applyVenueChanges,
  getAdaptiveVenue,
  getVenuePlaybook,
  GUEST_INFO_KEY,
  listAdaptiveVenues,
  listVenuePlaybooks,
  VenueChangeError,
  type VenueChange,
} from '../store/venueSetups';
import { detectOverlap, getVenues, listTenantVenues, recentCaptureStats, type TenantVenue } from '../store/tenantData';
import { toJson } from '../store/serialize';
import type { AdaptiveVenueDoc, PlaybookHeaderDoc, PlaybookVersionDoc, VenueJourneyConfigDoc } from '../store/types';
import {
  estimateInputSchema,
  pickLang,
  previewInputSchema,
  setupInputSchema,
  type Actor,
  type ChannelContent,
  type SetupInput,
} from '../core/schemas';
import {
  isValidTimeZone,
  preflightTurnOn,
  resolveSetupJourneys,
  validateSetup,
  type PreflightVenue,
  type SetupVenue,
} from '../core/validateSetup';
import { error as issueError, makeReport, type Issue, type ValidationReport } from '../core/issues';
import { estimateMonthly, type EstimateResult } from '../core/estimate';
import { DEFAULT_CURRENCY, venueCurrency } from '../core/money';
import { tenantDefaultVenueCurrency, venueCurrencyOf } from '../store/venueCurrency';
import { journeySmsParts, withSmsSteps } from './estimateSms';
import { pricingLinks } from '../send/links';
import { renderText, sampleValues } from '../core/render';
import type { Channel, Lang, VenueType } from '../core/constants';
import { VENUE_TYPES } from '../core/constants';
import { ApiError, conflict, notFound, validationFailed } from '../api/errors';
import {
  loadCatalogue,
  ownerPlaybookView,
  setupPlaybook,
  setupTemplates,
  templateVersion,
  versionContent,
  type Catalogue,
  type OwnerPlaybookView,
} from './catalogue';
import { getCreditConfig, tenantCreditCurrency } from '../../services/credits';
import { getEntitlements, isLapsedForSending } from '../../services/entitlements';
import { applyAudienceToStats } from './audience';
import { launchAwareOverview } from './startSending';
import { previewVersionsFor, type PreviewVersion } from './previewVersions';
import { venueWhatsAppImageUrl } from '../store/venueWhatsAppImage';
import { loadPreviewBrand } from '../send/designBrand';
import { blocksTemplateText } from '../core/emailBlocks';
import { cachedEngineSettings, whatsappSendingOn } from '../store/engineSettings';

/** PR W3: the channels journeys send on now (the owner screens show WhatsApp as used only when it is). */
async function sendingChannelsNow(): Promise<Channel[]> {
  const on = await cachedEngineSettings()
    .then(whatsappSendingOn)
    .catch(() => false);
  return on ? ['sms', 'email', 'whatsapp'] : ['sms', 'email'];
}

function asVenueType(t: string | null): VenueType {
  return (VENUE_TYPES as readonly string[]).includes(t ?? '') ? (t as VenueType) : 'other';
}

function setupVenue(v: TenantVenue): SetupVenue {
  return { venueId: v.venueId, tenantUserId: v.tenantUserId, venueType: v.venueType, name: v.name };
}

/** Venues of this tenant only; anything else is reported as not found. */
async function ownedVenues(tenantUserId: string, venueIds: string[]): Promise<Map<string, TenantVenue>> {
  const venues = await getVenues([...new Set(venueIds)]);
  const out = new Map<string, TenantVenue>();
  for (const [id, v] of venues) {
    if (!v || v.tenantUserId !== tenantUserId) throw new ApiError('forbidden', `Venue ${id} was not found in this account`);
    out.set(id, v);
  }
  return out;
}

async function livePlaybook(key: string, version?: number): Promise<{ header: PlaybookHeaderDoc; version: PlaybookVersionDoc }> {
  const header = await getPlaybookHeader(key);
  if (!header || !header.publishedVersion) throw notFound('This playbook is not available');
  const n = version ?? header.publishedVersion;
  const v = await getPlaybookVersion(key, n);
  if (!v || v.state !== 'published') throw notFound(`Version ${n} of this playbook is not available`);
  return { header, version: v };
}

// ── Reads ────────────────────────────────────────────────────────────────────

export interface GalleryPlaybook extends OwnerPlaybookView {
  fitsVenueIds: string[];
}

export async function getGallery(tenantUserId: string): Promise<{ playbooks: GalleryPlaybook[]; guestInfo: OwnerPlaybookView | null }> {
  const [venues, headers, cat] = await Promise.all([listTenantVenues(tenantUserId), listPlaybookHeaders(), loadCatalogue()]);
  const offered = headers.filter((h) => h.status === 'published' && h.publishedVersion).sort((a, b) => a.sortOrder - b.sortOrder);
  const versions = await Promise.all(offered.map((h) => getPlaybookVersion(h.key, h.publishedVersion as number)));

  const playbooks: GalleryPlaybook[] = [];
  let guestInfo: OwnerPlaybookView | null = null;
  offered.forEach((h, i) => {
    const v = versions[i];
    if (!v) return;
    const view = ownerPlaybookView(h.key, v.version, versionContent(v), cat);
    if (h.kind === 'utility') {
      if (!guestInfo || h.key === GUEST_INFO_KEY) guestInfo = view;
      return;
    }
    const fits = venues.filter((venue) => view.venueTypes.includes(asVenueType(venue.venueType))).map((venue) => venue.venueId);
    playbooks.push({ ...view, fitsVenueIds: fits });
  });
  return { playbooks, guestInfo };
}

export async function getOverview(tenantUserId: string) {
  const [venues, adaptive, setups, headers, cat] = await Promise.all([
    listTenantVenues(tenantUserId),
    listAdaptiveVenues(tenantUserId),
    listVenuePlaybooks(tenantUserId),
    listPlaybookHeaders(),
    loadCatalogue(),
  ]);
  const [overlap, tenantCurrency] = await Promise.all([detectOverlap(tenantUserId, venues.map((v) => v.venueId)), tenantDefaultVenueCurrency(tenantUserId)]);
  const byVenue = new Map(adaptive.map((a) => [a.venueId, a]));
  const headerOf = new Map(headers.map((h) => [h.key, h]));

  const out = venues.map((v) => {
    const av = byVenue.get(v.venueId) ?? null;
    const venueSetups = setups
      .filter((s) => s.venueId === v.venueId)
      .map((s) => {
        const h = headerOf.get(s.playbookKey);
        return {
          playbookKey: s.playbookKey,
          name: h?.name ?? { en: s.playbookKey },
          icon: h?.icon ?? 'layers',
          kind: s.kind,
          state: s.state,
          playbookVersion: s.playbookVersion,
          latestPublishedVersion: h?.publishedVersion ?? null,
          configVersion: s.configVersion,
          journeysOn: Object.entries(s.journeys)
            .filter(([, j]) => j.enabled)
            .map(([key]) => ({ journeyKey: key, name: cat.templates.get(key)?.header.name ?? { en: key } })),
          lastEditedAt: toJson(s.lastEditedAt),
        };
      });
    return {
      venueId: v.venueId,
      name: v.name,
      venueType: asVenueType(v.venueType),
      address: v.address,
      venueTimezone: v.timezone,
      timezone: av?.timezone ?? v.timezone,
      // The venue's local currency: its own pick, else the account's billing currency.
      currency: venueCurrency(av?.currency, tenantCurrency),
      adaptive: av
        ? {
            status: av.status,
            activePlaybookKey: av.activePlaybookKey,
            activatedAt: toJson(av.activatedAt),
            guestInfo: { enabled: Boolean(av.utility?.enabled) },
            overlapAcknowledgedAt: toJson(av.overlap?.acknowledgedAt ?? null),
            estimate: av.estimate ? toJson(av.estimate) : null,
          }
        : null,
      setups: venueSetups,
      overlap: overlap.get(v.venueId) ?? { legacyOnConnectChannels: [], automations: [] },
    };
  });
  return {
    accountOn: adaptive.some((a) => a.status === 'on' || a.status === 'paused'),
    sendingLive: !cat.config.killSwitch.sendingPaused,
    sendingChannels: await sendingChannelsNow(),
    venues: out,
    // PR D: sendingLive follows the account's launch mode (+ sendingPaused, needsStartSending per venue).
    ...(await launchAwareOverview(tenantUserId, adaptive, out)),
  };
}

export async function getSetup(tenantUserId: string, venueId: string, playbookKey: string) {
  await ownedVenues(tenantUserId, [venueId]);
  const setup = await getVenuePlaybook(venueId, playbookKey);
  if (!setup || setup.tenantUserId !== tenantUserId) throw notFound('This venue has no setup for that playbook');
  const [{ header, version }, cat] = await Promise.all([livePlaybook(playbookKey, setup.playbookVersion), loadCatalogue()]);
  const out: { setup: unknown; playbook: OwnerPlaybookView; latestPlaybook?: OwnerPlaybookView } = {
    setup: toJson(setup),
    playbook: ownerPlaybookView(playbookKey, version.version, versionContent(version), cat),
  };
  // PR S: a newer published version (Restaurant growth v2: the scan journeys run). The owner's
  // editor opens it, and saving moves this venue to it; values carry over by blank.
  if (header.publishedVersion && header.publishedVersion > version.version) {
    const latest = await getPlaybookVersion(playbookKey, header.publishedVersion);
    if (latest && latest.state === 'published') out.latestPlaybook = ownerPlaybookView(playbookKey, latest.version, versionContent(latest), cat);
  }
  return out;
}

// ── Checks, estimate, preview ────────────────────────────────────────────────

async function resolveInput(tenantUserId: string, input: SetupInput) {
  const venueIds = [...new Set(input.venueIds)];
  const [{ header, version }, cat, venues, existing] = await Promise.all([
    livePlaybook(input.playbookKey, input.playbookVersion),
    loadCatalogue(),
    getVenues(venueIds),
    Promise.all(venueIds.map((id) => getVenuePlaybook(id, input.playbookKey))),
  ]);
  const playbook = setupPlaybook(header, version);
  const templates = setupTemplates(cat, playbook.content);
  const venueMap = new Map<string, SetupVenue | null>([...venues].map(([id, v]) => [id, v ? setupVenue(v) : null]));
  const existingSetups = existing.every((s) => s && s.tenantUserId === tenantUserId);
  const result = validateSetup({ tenantUserId, venueIds: input.venueIds, journeys: input.journeys, playbook, templates, venues: venueMap, existingSetups });
  return { header, version, playbook, templates, venues, cat, ...result };
}

export async function validateSetupInput(tenantUserId: string, body: unknown): Promise<{ report: ValidationReport }> {
  const input = setupInputSchema.parse(body);
  const { report } = await resolveInput(tenantUserId, input);
  return { report };
}

export async function estimate(
  tenantUserId: string,
  body: unknown,
): Promise<EstimateResult & { revenueCurrency: string | null; basis: string; returnRate: number; avgSpendMinor: number }> {
  const input = estimateInputSchema.parse(body);
  const venues = await ownedVenues(tenantUserId, input.venueIds);
  const [{ header, version }, cat, stats, rateCard] = await Promise.all([
    livePlaybook(input.playbookKey, input.playbookVersion),
    loadCatalogue(),
    recentCaptureStats(tenantUserId, [...venues.keys()]),
    getCreditConfig(),
  ]);
  // Who gets messages (PR D): price only the guests each venue's choice lets us reach, with the verified counts.
  const audienceByVenue = await applyAudienceToStats([...venues.keys()], stats, input.audience);
  const playbook = setupPlaybook(header, version);
  const templates = setupTemplates(cat, playbook.content);
  const { journeys } = resolveSetupJourneys(input.journeys, playbook, templates);
  const hints = playbook.content.estimateHints;
  const journeyInputs = Object.entries(journeys)
    .filter(([, j]) => j.enabled)
    .map(([key, j]) => {
      const t = templates.get(key);
      // PR S: Holidays sends once per picked day a year — its hint is per day.
      const holidaySlot = Object.entries(t?.definition.slots ?? {}).find(([, d]) => d.type === 'holidays')?.[0];
      const perPick = holidaySlot ? Math.max(1, parseHolidayKeys(j.slots[holidaySlot]).length) : 1;
      return {
        journeyKey: key,
        purpose: t?.header.purpose ?? 'marketing',
        avgTouchesPerGuest: (hints.avgTouchesPerGuest[key] ?? 1) * perPick,
        ...(perPick > 1 ? { runs: perPick } : {}),
        ladder: t?.definition.channelLadder ?? (['email'] as Channel[]),
      };
    });
  // The tenant's credit currency: their billing currency once credits are sold in it, else the default.
  const currency = (await tenantCreditCurrency(tenantUserId, rateCard)) || DEFAULT_CURRENCY;
  // The revenue is the venues' money (their local currency); null when the picked venues differ.
  const venueCurrencies = await Promise.all(
    [...venues.keys()].map(async (id) => input.currencies?.[id] ?? venueCurrencyOf(await getAdaptiveVenue(id).catch(() => null), tenantUserId)),
  );
  const revenueCurrency = venueCurrencies.every((c) => c === venueCurrencies[0]) ? venueCurrencies[0] ?? null : null;
  const result = estimateMonthly(
    [...venues.keys()].map((id) => ({ venueId: id, ...(stats.get(id) ?? { captures30d: 0, optedIn30d: 0, withPhone: 0, emailOnly: 0 }) })),
    journeyInputs,
    {
      email: rateCard.channelRates.email.creditsPerMessage,
      sms: rateCard.channelRates.sms.creditsPerSegment,
      creditsPerUnit: rateCard.currencies[currency]?.creditsPerUnit ?? 100,
      currency,
    },
    { returnRate: hints.returnRate, avgSpendMinor: hints.avgSpend.amountMinor },
  );
  // PR F0: SMS priced the way the engine sends it — an SMS-first journey's first message by SMS at
  // the parts its wording takes at each venue (its own name), the follow-ups on the next rung
  // (email); the estimate above priced every touch as a one-part SMS.
  const estimateVenues = [...venues.keys()].map((id) => ({ venueId: id, ...(stats.get(id) ?? { captures30d: 0, optedIn30d: 0, withPhone: 0, emailOnly: 0 }) }));
  const smsLink = Object.values(pricingLinks(['offer']))[0] ?? '';
  const journeysWithParts = journeyInputs.map((j) => {
    const t = templates.get(j.journeyKey);
    const smsParts: Record<string, number> = {};
    for (const [venueId, v] of venues) {
      smsParts[venueId] = t
        ? journeySmsParts({ definition: t.definition, variants: cat.variants, venueName: v?.name || 'Your venue', slots: journeys[j.journeyKey]?.slots ?? {}, offers: playbook.content.offerMenuDefaults, link: smsLink })
        : 1;
    }
    return { ...j, smsParts };
  });
  const estimatePrices = {
    email: rateCard.channelRates.email.creditsPerMessage,
    sms: rateCard.channelRates.sms.creditsPerSegment,
    creditsPerUnit: rateCard.currencies[currency]?.creditsPerUnit ?? 100,
    currency,
  };
  Object.assign(result, withSmsSteps(result, estimateVenues, journeysWithParts, estimatePrices));
  Object.assign(result, { audience: audienceByVenue });
  return { ...result, revenueCurrency, basis: 'Guests who said yes to messages in the last 30 days', returnRate: hints.returnRate, avgSpendMinor: hints.avgSpend.amountMinor };
}

export interface PreviewMessage {
  nodeId: string;
  channel: 'sms' | 'email' | 'whatsapp' | 'page';
  when: string;
  why: string;
  variantName: string | null;
  subject?: string;
  preheader?: string;
  text: string;
  unknown: string[];
  /** PR PV: the message on every channel it can go by (absent on the rating page). */
  versions?: PreviewVersion[];
}

function contentFor(channels: ChannelContent, locales: Record<string, Partial<ChannelContent> | undefined>, lang: Lang, channel: 'sms' | 'email') {
  return locales[lang]?.[channel] ?? channels[channel];
}

export async function preview(tenantUserId: string, body: unknown): Promise<{ journeyKey: string; lang: Lang; venueName: string; messages: PreviewMessage[]; sendingChannels: Channel[] }> {
  const input = previewInputSchema.parse(body);
  let venueName = 'Your venue';
  if (input.venueId) venueName = (await ownedVenues(tenantUserId, [input.venueId])).get(input.venueId)?.name ?? venueName;
  // Prices in the wording (the late check-out price, an offer amount) in the venue's currency.
  const currency = input.currency
    ? input.currency
    : input.venueId
    ? await venueCurrencyOf(await getAdaptiveVenue(input.venueId).catch(() => null), tenantUserId)
    : await tenantDefaultVenueCurrency(tenantUserId);
  const [{ header, version }, cat] = await Promise.all([livePlaybook(input.playbookKey, input.playbookVersion), loadCatalogue()]);
  const content = versionContent(version);
  const entry = content.journeys.find((j) => j.journeyKey === input.journeyKey);
  if (!entry) throw notFound('That journey is not part of this playbook');
  const found = templateVersion(cat, input.journeyKey, entry.templateVersion);
  if (!found) throw notFound('Journey not found');
  const playbook = setupPlaybook(header, version);
  const { journeys } = resolveSetupJourneys({ [input.journeyKey]: { enabled: true, slots: input.slots } }, playbook, setupTemplates(cat, content));
  const slots = journeys[input.journeyKey]?.slots ?? {};
  const baseValues = sampleValues({ lang: input.lang, venueName, slots, offers: content.offerMenuDefaults, currency });

  const messages: PreviewMessage[] = found.definition.previewSteps.map((step) => {
    // PR S: a step may show another offer blank (Win-back's stages).
    const values = step.offerSlot ? sampleValues({ lang: input.lang, venueName, slots, offers: content.offerMenuDefaults, offerSlot: step.offerSlot, currency }) : baseValues;
    const base = { nodeId: step.nodeId, ...(step.offerSlot ? { offerSlot: step.offerSlot } : {}), channel: step.channel, when: pickLang(step.when, input.lang), why: pickLang(step.why, input.lang) };
    if (step.channel === 'page' || !step.pool) {
      const staff = typeof slots.staff_name === 'string' ? slots.staff_name : '';
      return { ...base, channel: 'page' as const, variantName: null, text: staff, unknown: [] };
    }
    // The first wording these values allow (PR S: Holidays has one with the booking link, one without).
    const pool = cat.variants.filter((v) => v.poolKey === step.pool && v.status === 'active').sort((a, b) => a.letter.localeCompare(b.letter));
    const variant = pool.find((v) => variantEligible(v, slots)) ?? pool[0];
    if (!variant) return { ...base, variantName: null, text: '', unknown: [] };
    const wanted = step.channel === 'whatsapp' ? 'email' : step.channel;
    const channel = contentFor(variant.channels, variant.locales as Record<string, Partial<ChannelContent>>, input.lang, wanted)
      ? wanted
      : wanted === 'sms'
        ? 'email'
        : 'sms';
    const c = contentFor(variant.channels, variant.locales as Record<string, Partial<ChannelContent>>, input.lang, channel);
    if (!c) return { ...base, variantName: variant.name, text: '', unknown: [] };
    if (channel === 'email') {
      const email = c as NonNullable<ChannelContent['email']>;
      const subject = renderText(email.subject, values);
      const pre = renderText(email.preheader || '', values);
      // A blocks wording reads as text, as the engine reads it; never the raw JSON.
      const template = email.bodyFormat === 'blocks' ? blocksTemplateText(email.body) : email.body;
      const bodyText = template === null ? { text: '', unknown: ['email.blocks'] } : renderText(template, values);
      return {
        ...base,
        channel: 'email' as const,
        variantName: variant.name,
        subject: subject.text,
        preheader: pre.text,
        text: bodyText.text,
        unknown: [...new Set([...subject.unknown, ...pre.unknown, ...bodyText.unknown])],
      };
    }
    const sms = renderText((c as NonNullable<ChannelContent['sms']>).text, values);
    return { ...base, channel: 'sms' as const, variantName: variant.name, text: sms.text, unknown: sms.unknown };
  });
  // The email as guests see it: the account's branding (no branding saved: the neutral look).
  const [brand, poweredBy] = await Promise.all([
    loadPreviewBrand(tenantUserId, input.venueId, venueName),
    getEntitlements(tenantUserId)
      .then((e) => !e.flags?.hidePoweredBy)
      .catch(() => true),
  ]);
  // PR PV: each message on every channel it can go by (the engine picks the channel per guest).
  const versions = await previewVersionsFor({
    journeyKey: input.journeyKey,
    definition: found.definition,
    steps: found.definition.previewSteps,
    cat,
    lang: input.lang,
    venueName,
    slots,
    offers: content.offerMenuDefaults,
    currency,
    design: { brand, poweredBy },
    // PR image header: the venue's picture decides which WhatsApp templates its guests get.
    ...(input.venueId ? { venueImage: await venueWhatsAppImageUrl(tenantUserId, input.venueId) } : {}),
  });
  messages.forEach((m, i) => {
    const v = versions[i];
    if (v) m.versions = v;
  });
  return { journeyKey: input.journeyKey, lang: input.lang, venueName, messages, sendingChannels: await sendingChannelsNow() };
}

// ── Writes ───────────────────────────────────────────────────────────────────

function guestInfoJourneys(view: OwnerPlaybookView): Record<string, VenueJourneyConfigDoc> {
  const out: Record<string, VenueJourneyConfigDoc> = {};
  for (const j of view.journeys) {
    out[j.journeyKey] = {
      enabled: j.defaultEnabled,
      templateVersion: j.templateVersion,
      slots: Object.fromEntries(j.slots.map((s) => [s.key, s.default])),
    };
  }
  return out;
}

async function guestInfoWrite(cat: Catalogue, enabled: boolean) {
  const header = await getPlaybookHeader(GUEST_INFO_KEY);
  if (!header || !header.publishedVersion) throw notFound('Guest info is not available yet');
  const version = await getPlaybookVersion(GUEST_INFO_KEY, header.publishedVersion);
  if (!version) throw notFound('Guest info is not available yet');
  const view = ownerPlaybookView(GUEST_INFO_KEY, version.version, versionContent(version), cat);
  return { enabled, playbookVersion: version.version, journeys: guestInfoJourneys(view) };
}

function preflightVenue(v: TenantVenue, av: AdaptiveVenueDoc | null, tz: string | null, lapsed: boolean, overlap: { legacyOnConnectChannels: Channel[]; automations: Array<{ campaignId: string; name: string }> }, ack: boolean): PreflightVenue {
  const previouslyAcked = Boolean(av?.overlap?.acknowledgedAt);
  return { venueId: v.venueId, name: v.name, timezone: tz, lapsed, overlap, overlapAcknowledged: ack || previouslyAcked };
}

function mapVenueError(err: unknown): never {
  if (err instanceof VenueChangeError) throw err.code === 'not_found' ? notFound(err.message) : conflict(err.message);
  throw err;
}

/**
 * Save the owner's setup for one or more venues, and — when `activate` is set —
 * run the pre-flight and turn it on in the same transaction.
 */
export async function saveSetups(tenantUserId: string, body: unknown, actor: Actor) {
  const input = setupInputSchema.parse(body);
  const venueIds = [...new Set(input.venueIds)];
  const resolved = await resolveInput(tenantUserId, { ...input, venueIds });
  if (!resolved.report.ok) throw validationFailed('Some settings need fixing before saving', resolved.report.issues);

  const owned = await ownedVenues(tenantUserId, venueIds);
  const [overlaps, existing] = await Promise.all([detectOverlap(tenantUserId, venueIds), Promise.all(venueIds.map((id) => getAdaptiveVenue(id)))]);
  const avOf = new Map(venueIds.map((id, i) => [id, existing[i]]));

  const issues: Issue[] = [...resolved.report.issues];

  // Resolve per venue: blanks the owner didn't send keep that venue's current values.
  const current = await Promise.all(venueIds.map((id) => getVenuePlaybook(id, input.playbookKey)));
  const journeysOf = new Map<string, Record<string, VenueJourneyConfigDoc>>();
  venueIds.forEach((id, i) => {
    const per = resolveSetupJourneys(input.journeys, resolved.playbook, resolved.templates, current[i]?.journeys);
    for (const issue of per.issues) {
      if (issue.severity === 'error') issues.push({ ...issue, message: `${owned.get(id)!.name}: ${issue.message}` });
    }
    journeysOf.set(id, per.journeys);
  });

  const tzOf = new Map<string, string | null>();
  for (const id of venueIds) {
    const given = input.timezones[id];
    if (given !== undefined && given !== '' && !isValidTimeZone(given)) {
      issues.push(issueError('F01', `${owned.get(id)!.name}: “${given}” isn't a time zone`, `venues.${id}.timezone`));
    }
    tzOf.set(id, given ? given : avOf.get(id)?.timezone ?? owned.get(id)!.timezone);
  }
  // The venue's local currency: the owner's pick in this save, else the saved one, else the account's.
  const tenantCurrency = await tenantDefaultVenueCurrency(tenantUserId);
  const currencyOf = new Map(venueIds.map((id) => [id, venueCurrency(input.currencies[id] ?? avOf.get(id)?.currency, tenantCurrency)]));
  if (issues.some((i) => i.severity === 'error')) throw validationFailed('Some settings need fixing before saving', issues);

  let estimateByVenue = new Map<string, { creditsPerMonth: number; revenuePerMonthMinor: number; currency: string }>();
  if (input.activate) {
    const lapsed = await isLapsedForSending(tenantUserId);
    const preflight = preflightTurnOn(
      venueIds.map((id) => preflightVenue(owned.get(id)!, avOf.get(id) ?? null, tzOf.get(id) ?? null, lapsed, overlaps.get(id)!, input.overlapAck[id] === true)),
      {
        enabledLadders: Object.entries(resolved.journeys).filter(([, j]) => j.enabled).map(([k]) => resolved.templates.get(k)?.definition.channelLadder ?? []),
        whatsappSending: (await sendingChannelsNow()).includes('whatsapp'),
        needsStayCalendar: [...owned.values()].some((v) => asVenueType(v.venueType) === 'airbnb') && ownerPlaybookView(input.playbookKey, resolved.version.version, resolved.playbook.content, resolved.cat).needsStayCalendar,
      },
    );
    issues.push(...preflight);
    if (preflight.some((i) => i.severity === 'error')) throw validationFailed('A few things are needed before turning on', preflight);
    try {
      const est = await estimate(tenantUserId, { playbookKey: input.playbookKey, playbookVersion: resolved.version.version, venueIds, journeys: input.journeys });
      estimateByVenue = new Map(
        est.perVenue.map((p) => [p.venueId, { creditsPerMonth: p.credits, revenuePerMonthMinor: p.revenueMinor, currency: currencyOf.get(p.venueId) ?? est.currency }]),
      );
    } catch (err) {
      console.error('[ADAPTIVE] estimate at turn-on failed (continuing):', err);
    }
    // The audience chosen in this same save is priced in the stored turn-on estimate (PR D).
    if (input.audience) {
      try {
        const withChoice = await estimate(tenantUserId, { playbookKey: input.playbookKey, playbookVersion: resolved.version.version, venueIds, journeys: input.journeys, audience: input.audience });
        estimateByVenue = new Map(
          withChoice.perVenue.map((p) => [p.venueId, { creditsPerMonth: p.credits, revenuePerMonthMinor: p.revenueMinor, currency: currencyOf.get(p.venueId) ?? withChoice.currency }]),
        );
      } catch (err) {
        console.error('[ADAPTIVE] estimate with the audience choice failed (continuing):', err);
      }
    }
  }

  const gi = input.guestInfo === undefined ? undefined : await guestInfoWrite(resolved.cat, input.guestInfo);
  const offerMenu = resolved.playbook.content.offerMenuDefaults;
  const hints = resolved.playbook.content.estimateHints;
  const changes: VenueChange[] = venueIds.map((id) => {
    const venue = owned.get(id)!;
    const overlap = overlaps.get(id)!;
    return {
      venueId: id,
      tenantUserId,
      businessType: asVenueType(venue.venueType),
      timezone: tzOf.get(id) ?? null,
      ...(input.currencies[id] ? { currency: input.currencies[id] } : {}),
      overlap: { ...overlap, acknowledged: input.overlapAck[id] === true },
      // The playbook's average spend is a platform number: the same number in the venue's currency.
      avgSpendPerVisit: hints.avgSpend.amountMinor ? { amountMinor: hints.avgSpend.amountMinor, currency: currencyOf.get(id) ?? hints.avgSpend.currency } : null,
      estimate: estimateByVenue.get(id) ?? null,
      setup: { playbookKey: input.playbookKey, playbookVersion: resolved.version.version, journeys: journeysOf.get(id) ?? resolved.journeys, offerMenu },
      activateKey: input.activate ? input.playbookKey : undefined,
      guestInfo: gi,
      audience: input.audience?.[id],
    };
  });

  // Guests already in these journeys move to the new values at their next step (plan §3.10).
  if (input.applyToInFlight === true) for (const c of changes) if (c.setup) c.setup.applyToInFlight = true;
  const results = await applyVenueChanges(changes, actor).catch(mapVenueError);
  return { ok: true, results, report: makeReport(issues.filter((i) => i.severity !== 'error')) };
}

/** Turn on (or switch back to) a playbook this venue already has set up. */
export async function activateVenue(tenantUserId: string, venueId: string, body: { playbookKey?: string; overlapAck?: boolean }, actor: Actor) {
  if (!body.playbookKey) throw new ApiError('bad_request', 'Say which playbook to turn on');
  const owned = await ownedVenues(tenantUserId, [venueId]);
  const venue = owned.get(venueId)!;
  const [setup, av, overlaps, lapsed] = await Promise.all([
    getVenuePlaybook(venueId, body.playbookKey),
    getAdaptiveVenue(venueId),
    detectOverlap(tenantUserId, [venueId]),
    isLapsedForSending(tenantUserId),
  ]);
  if (!setup || setup.tenantUserId !== tenantUserId || setup.kind !== 'marketing') throw notFound('This venue has no setup for that playbook');
  const overlap = overlaps.get(venueId)!;
  const preflight = preflightTurnOn([preflightVenue(venue, av, av?.timezone ?? venue.timezone, lapsed, overlap, body.overlapAck === true)], {
    enabledLadders: [],
    needsStayCalendar: false,
  });
  if (preflight.some((i) => i.severity === 'error')) throw validationFailed('A few things are needed before turning on', preflight);
  const results = await applyVenueChanges(
    [
      {
        venueId,
        tenantUserId,
        businessType: asVenueType(venue.venueType),
        overlap: { ...overlap, acknowledged: body.overlapAck === true },
        activateKey: body.playbookKey,
      },
    ],
    actor,
  ).catch(mapVenueError);
  return { ok: true, results };
}

export async function pauseVenue(tenantUserId: string, venueId: string, actor: Actor) {
  const venue = (await ownedVenues(tenantUserId, [venueId])).get(venueId)!;
  const results = await applyVenueChanges([{ venueId, tenantUserId, businessType: asVenueType(venue.venueType), status: 'paused' }], actor).catch(mapVenueError);
  return { ok: true, results };
}

export async function resumeVenue(tenantUserId: string, venueId: string, actor: Actor) {
  const venue = (await ownedVenues(tenantUserId, [venueId])).get(venueId)!;
  const [av, lapsed] = await Promise.all([getAdaptiveVenue(venueId), isLapsedForSending(tenantUserId)]);
  const preflight = preflightTurnOn(
    [{ venueId, name: venue.name, timezone: av?.timezone ?? venue.timezone, lapsed, overlap: { legacyOnConnectChannels: [], automations: [] }, overlapAcknowledged: true }],
    { enabledLadders: [], needsStayCalendar: false },
  );
  if (preflight.some((i) => i.severity === 'error')) throw validationFailed('A few things are needed before resuming', preflight);
  const results = await applyVenueChanges([{ venueId, tenantUserId, businessType: asVenueType(venue.venueType), status: 'on' }], actor).catch(mapVenueError);
  return { ok: true, results };
}

export async function setGuestInfo(tenantUserId: string, venueId: string, enabled: boolean, actor: Actor) {
  const venue = (await ownedVenues(tenantUserId, [venueId])).get(venueId)!;
  const cat = await loadCatalogue();
  const gi = await guestInfoWrite(cat, enabled);
  const results = await applyVenueChanges([{ venueId, tenantUserId, businessType: asVenueType(venue.venueType), guestInfo: gi }], actor).catch(mapVenueError);
  return { ok: true, results };
}
