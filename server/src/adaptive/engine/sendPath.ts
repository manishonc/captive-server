/**
 * One send step, end to end (04-engine-runtime §4–§6):
 *
 *   resume if a send record already exists (a retried task never sends twice)
 *   → time (now, or a slot later in the venue's day)
 *   → facts (contact, consent, blocks, caps, weekly touches, counts, credits)
 *   → channel → wording → render → the send gate → the "why" record
 *   → test run: write a `dry_run` send record and carry on as if sent
 *     live:     mint the links → phase 1 transaction → provider → record → charge
 *               (send/dispatch.ts)
 *
 * PR W3: WhatsApp — while the launch setting `whatsappSending` is on — carries the message's
 * approved templates (whatsapp/pick.ts): they are its WhatsApp "wordings" (`wa:<name>:<lang>`,
 * W1, W2… in rotation, never the bandit), rendered by `renderMessage` and sent with the link
 * button's short link. Its own channel rules: core/runtime/whatsappRules.ts.
 *
 * The SMS is priced on exactly the text that goes out: same-length placeholders
 * for the links until the gate says yes, the STOP line in the guest's language.
 */

import { db } from '../../firebase';
import { COL, contactVenueId } from '../store/collections';
import type { ContactDoc, ContactPointDoc, ContactVenueDoc, JourneySendDoc, NetworkPersonDoc } from '../store/engineTypes';
import type { AdaptiveConfig, JourneyDefinition } from '../core/schemas';
import type { Channel, Lang } from '../core/constants';
import { canonicalField, getNodeContract, parseMergeExpressions } from '../core/registry';
import { sendKeyFor } from '../core/runtime/ids';
import { checkChannel, pickChannel, pickTime, pickVariant, type ChannelCheck, type ChannelFacts, type ChannelRule } from '../core/runtime/pickers';
import { sendZone } from '../core/runtime/deviceTz';
import { checkSystem, runGate, type GateInput, type GateResult } from '../core/runtime/gate';
import { buildDecision, type DecisionRecord } from '../core/runtime/decision';
import { SYSTEM_PRECHECK_CHANNEL, buildReplaySnapshot, noChannelFor, systemGate, type ReplayArgs, type ReplaySnapshot } from '../core/runtime/replay';
import { DAY_MS, HOUR_MS, MINUTE_MS, atLocalTime, durationMs } from '../core/runtime/time';
import { phoneCountry } from '../core/runtime/phoneCountry';
import type { LastTouch } from '../core/runtime/types';
import { ENGINE_VERSION, SCHEMA_VERSION } from '../core/constants';
import { sha256Hex } from '../core/checksum';
import { consentFor, consentState, guestSaidYes } from '../identity/resolve';
import { loadCatalogue } from '../service/catalogue';
import { banditModeFor, whatsappSendingOn, type EngineSettings } from '../store/engineSettings';
import { whatsappBlocked, whatsappRuleFail } from '../core/runtime/whatsappRules';
import { cachedWaPickContext, usableWaTemplates } from '../whatsapp/pick';
import type { StoredTemplate } from '../whatsapp/store';
import { banditSeed, fitBanditBlock, pickSlot, pickWording, segmentOf, sentInSlot, type BanditBlock } from '../core/runtime/bandit';
import { variantArmKey } from '../core/runtime/banditKeys';
import { loadStepArms, type StepArms } from './banditArms';
import { learnCloseTask } from '../bandit/tasks';
import { firestoreScheduler } from '../queue/firestoreQueue';
import { retentionFrom, tsMs } from '../store/time';
import { getCreditConfig, getWalletSnapshot, onCreditsSpent } from '../../services/credits';
import { creditsFor, providerCostFor } from '../send/pricing';
import { spendableForChannel } from '../../services/creditBuckets';
import { getEntitlements } from '../../services/entitlements';
import { smsSegmentCount } from '../core/runtime/smsParts';
import { maskDestination } from '../../services/phone';
import type { ChannelAdapter, Outbound } from '../send/adapters/types';
import { composeEmail, maskSecretValues, smsFinalText } from '../send/compose';
import { loadDesignBrand } from '../send/designBrand';
import { linkKindsUsed, mintLinks, pricingLinks, unsubscribeUrlFor, validBookingUrl } from '../send/links';
import { MAX_DISPATCH_ATTEMPTS, callProvider, chargeSend, claimSend, dispatchLease, markStuckUnknown, recordResult, scheduleChargeRepair, type LiveSend } from '../send/dispatch';
import { newestTouchAt } from '../send/touches';
import { dayKey, raiseAlert } from './alerts';
import { journeyOnState, loadContact, loadGuestInfo, type PinnedConfig, type VenueContext } from './context';
import { DRY_RUN_LINKS, linkGates, missingReason, renderMessage, renderValues, variantContent, variantEligible, whatsappParams, type LinkKind, type WaTemplateContent } from './renderSend';
import { resolveStayTimes } from '../stays/times';
import type { LoadedStay } from '../stays/store';
import { RENDER_CURRENCY, renderText } from '../core/render';
import { venueCurrencyOf } from '../store/venueCurrency';
import { REFERRAL_CODE_STANDIN, friendOfferOf } from '../core/referrals';
import { mintReferralCode } from '../referrals/store';
import { platformLiveSendsSince, venueLiveSendsSince, venueServiceSendsSince } from './counts';
import { instanceRef, type LoadedInstance } from './instanceStore';
import type { EventInput } from './events';
import { eventDoc, eventRef } from './events';
import { usableVenueImage, WA_MEDIA_ERROR_CODES } from '../core/whatsapp/image';
import { headerOf } from '../core/whatsapp/template';
import { markWhatsAppImageBroken } from '../store/venueWhatsAppImage';

type SendConfig = {
  purpose: 'marketing' | 'service';
  pool: string;
  channel: ChannelRule;
  requireDiff?: Array<'channel' | 'variant' | 'slot'>;
  timing: { mode: 'now' | 'slot' | 'local_time'; default?: 'morning' | 'afternoon' | 'evening'; at?: string };
  expireAfter?: string;
  highValue?: boolean;
  urgent?: boolean;
};

export type SendOutcome =
  | {
      kind: 'done';
      outcome: 'sent' | 'skipped';
      touch: LastTouch | null;
      ladderPos?: number;
      /** The instance rev after the send's own transaction (test run / live dispatch bump it). */
      revAfter: number | null;
      suppress: boolean;
      /** The booking was cancelled: the journey ends as `cancelled` (D-C19), it doesn't move on. */
      stayCancelled?: boolean;
      /** Why the stay journey ends: `stay_cancelled`, or `stay_unlinked` (PR D). */
      stayEndReason?: 'stay_cancelled' | 'stay_unlinked';
      events: EventInput[];
    }
  | {
      kind: 'later';
      at: number;
      intendedAt: number;
      slot: string;
      reason: string;
      creditsWaitStartedAt?: number;
      /** The credits rule deferred at this look (whichever rule won the gate). */
      creditsShort?: boolean;
      creditsShortFor?: { channel: string; price: number };
      /** A provider "try again later": how many so far. */
      dispatchAttempts?: number;
      /** Set when this step already bumped the instance (a dispatch that has to wait). */
      revAfter?: number | null;
      /** PR F1: the bandit's slot draw and the wording picked so far (kept in the wait). */
      slotPick?: BanditBlock['slot'];
      variantPick?: { vid: string; method: string; part: BanditBlock['var'] };
      events: EventInput[];
    }
  /** Another worker is in the middle of this send: look again shortly. */
  | { kind: 'busy'; retryAt: number }
  /** The instance moved on while we looked (rev changed): the caller re-reads. */
  | { kind: 'conflict' };

/** The provider adapters (send/adapters/index.ts fills this in the worker). A channel without a ready adapter is not used live. */
export const channelAdapters: Partial<Record<Channel, ChannelAdapter>> = {};

const DISPATCH_BUSY_RETRY_MS = 2 * MINUTE_MS;

/**
 * Test-only hook (never set in production): runs right before a live send's phase-1 claim,
 * so an emulator test can change what the claim re-reads (PR F0: another message's touch).
 */
export const __sendTestHooks: { beforeClaim?: (sendKey: string) => Promise<void>; afterClaim?: (sendKey: string) => Promise<void> } = {};

function lastClickChannel(contact: ContactDoc): Channel | null {
  return contact.engagement?.lastClickChannel ?? null;
}

export interface SendArgs {
  inst: LoadedInstance;
  nodeId: string;
  definition: JourneyDefinition;
  ctx: VenueContext | null;
  pinned: PinnedConfig;
  now: number;
  /** Fired by the send_due timer: the time was already chosen. */
  dueRun: boolean;
  /** When the timer or event that led to this step was due — a late one makes the send stale. */
  reachedAt: number;
  taskDueAt: number;
  settings: EngineSettings;
  workerId: string;
  /** Events earlier steps of this run produced, not yet committed: a live claim writes them (and removes them here). */
  pendingEvents?: EventInput[];
  /** A stay journey's booking, read fresh by `advance` (null when it is gone). */
  stay?: LoadedStay | null;
}

export async function runSend(a: SendArgs): Promise<SendOutcome> {
  const { inst, nodeId, now } = a;
  const node = a.definition.nodes[nodeId];
  const parsed = getNodeContract('send')!.configSchema.safeParse(node?.config ?? {});
  if (!parsed.success) return skipOutcome('bad_step_config', a.now);
  const cfg = parsed.data as SendConfig;
  const sendKey = sendKeyFor(inst.id, nodeId);
  const mode = inst.meta.mode;
  const lang = inst.meta.context.lang;
  const tz = inst.meta.context.venueTz;
  // Send times (slots, fixed times) in the guest's device zone when the journey has one, else the venue's.
  const slotTz = sendZone(inst.meta.context);
  // PR F1: the bandit picks the wording and the slot of this account's marketing sends (off = the rotation).
  const banditOn = cfg.purpose === 'marketing' && banditModeFor(a.settings, inst.meta.tenantUserId) === 'on';
  const segment = segmentOf(inst.meta.context);
  let stepArms: StepArms | null | undefined; // undefined: not read yet; null: unavailable
  const armsFor = async (): Promise<StepArms | null> => {
    if (stepArms === undefined) stepArms = await loadStepArms(inst.meta.venueId, inst.meta.journeyKey, nodeId);
    return stepArms;
  };
  const armsIn = (sa: StepArms) => ({ venue: sa.venue?.segments ?? null, pool: sa.pool?.segments ?? null });
  const sameStepWait = inst.state.waiting?.nodeId === nodeId ? inst.state.waiting : null;
  let slotPart: BanditBlock['slot'] = null;

  // ── 0. Resume: a record for this step means it was already decided ──
  const existing = await db.collection(COL.journeySends).doc(sendKey).get();
  if (existing.exists) {
    const s = existing.data() as JourneySendDoc;
    if (s.status === 'dispatching') {
      const leaseUntil = tsMs(s.dispatchLease?.until) ?? 0;
      if (leaseUntil > Date.now()) return { kind: 'busy', retryAt: now + DISPATCH_BUSY_RETRY_MS };
      // The worker died mid-send: it may have left, so never send again (compare-and-set).
      await markStuckUnknown(sendKey);
    }
    // Accepted but not yet charged (the worker died between the two): charge now.
    if (s.mode === 'live' && s.sentAt && s.credits && s.credits.amount >= 1 && !s.credits.ledgerId) {
      await chargeSend(sendKey).catch(() => scheduleChargeRepair(inst.meta.tenantUserId, inst.meta.venueId, sendKey, now));
    }
    const went = !['failed', 'bounced', 'cancelled'].includes(s.status);
    // Keep the ladder position the send moved to, so "next on ladder" moves on.
    const ladderPos = typeof s.ladderPos === 'number' ? s.ladderPos : a.definition.channelLadder.indexOf(s.channel);
    return {
      kind: 'done',
      outcome: went ? 'sent' : 'skipped',
      touch: went ? { channel: s.channel, variantId: s.variantId ?? '', slot: s.slot, sendKey, purpose: s.purpose, at: tsMs(s.createdAt) ?? now } : null,
      ...(went && ladderPos >= 0 ? { ladderPos } : {}),
      revAfter: null,
      suppress: false,
      events: [],
    };
  }

  const cat = await loadCatalogue();
  const rules: AdaptiveConfig = cat.config;

  // ── 1. Time ──
  let intendedAt = now;
  let slot = 'now';
  let slotRule = 'now';
  if (!a.dueRun) {
    if (now - a.reachedAt > a.settings.safety.staleAfterHours * HOUR_MS) {
      // Reached by a timer that fired long after it was due (the worker was stopped):
      // keep the planned time, so rule 1 skips it as stale instead of sending late.
      intendedAt = a.reachedAt;
      slotRule = 'reached_late';
    } else {
      let timing = cfg.timing;
      if (banditOn && cfg.timing.mode === 'slot') {
        const sa = await armsFor();
        const sp = sa ? pickSlot({ lastSlot: inst.state.lastTouch?.slot ?? null, requireDiffSlot: Boolean(cfg.requireDiff?.includes('slot')), segment, arms: armsIn(sa), seed: banditSeed(sendKey, 'slot') }) : null;
        if (sp) {
          timing = { ...cfg.timing, default: sp.slot };
          slotPart = sp.part;
        }
      }
      const pick = pickTime(timing, now, slotTz, rules.slots, sendKey);
      slot = pick.slot;
      slotRule = slotPart ? `bandit:${slotPart.lvl}` : pick.rule;
      if (pick.at > now + MINUTE_MS) {
        return { kind: 'later', at: pick.at, intendedAt: pick.at, slot, reason: 'slot', ...(slotPart ? { slotPick: slotPart } : {}), events: [] };
      }
    }
  } else {
    intendedAt = inst.state.waiting?.intendedAt ?? a.taskDueAt;
    slot = inst.state.waiting?.slot ?? 'now';
    slotPart = banditOn ? sameStepWait?.slotPick ?? null : null;
    slotRule = slotPart ? `bandit:${slotPart.lvl}` : `slot:${slot}`;
  }

  // ── 2. Facts ──
  const contact = await loadContact(inst.meta.contactId);
  if (!contact || contact.status !== 'active') return skipOutcome('contact_gone', now);

  const [cvSnap, cpEmailSnap, cpPhoneSnap, npSnap, guestInfo, tenantSnap] = await Promise.all([
    db.collection(COL.contactVenues).doc(contactVenueId(inst.meta.contactId, inst.meta.venueId)).get(),
    contact.emailPointId ? db.collection(COL.contactPoints).doc(contact.emailPointId).get() : Promise.resolve(null),
    contact.phonePointId ? db.collection(COL.contactPoints).doc(contact.phonePointId).get() : Promise.resolve(null),
    db.collection(COL.networkPeople).doc(inst.meta.networkId).get(),
    loadGuestInfo(inst.meta.venueId),
    db.collection(COL.tenantUsers).doc(inst.meta.tenantUserId).get(),
  ]);
  const cv = (cvSnap.data() ?? {}) as Partial<ContactVenueDoc>;
  const cpEmail = (cpEmailSnap?.data() ?? null) as ContactPointDoc | null;
  const cpPhone = (cpPhoneSnap?.data() ?? null) as ContactPointDoc | null;
  const np = (npSnap.data() ?? null) as NetworkPersonDoc | null;
  const consent = consentFor(contact, inst.meta.venueId);

  // Wording the owner's values allow (D-C22: no "late check-out for CHF 0"); built once, so
  // the channel check and the pick below see the same list.
  const variants = cat.variants.filter((v) => v.poolKey === cfg.pool && v.status === 'active' && variantEligible(v, a.pinned.slots));
  const unsubscribeReady = Boolean(process.env.UNSUBSCRIBE_SIGNING_SECRET && process.env.SERVER_PUBLIC_URL);

  // PR W3: WhatsApp's wordings are the message's approved templates (guest's language, else English).
  // PR image header: a venue with a WhatsApp picture gets the image templates (plain ones where none).
  const waImage = usableVenueImage(a.ctx?.adaptive?.whatsappImage);
  const waOn = whatsappSendingOn(a.settings);
  const waPool = Boolean(a.definition.pools?.[cfg.pool]?.channels.includes('whatsapp'));
  const waPick =
    waOn && waPool
      ? await cachedWaPickContext()
          .then((ctx) => usableWaTemplates(ctx, { journeyKey: inst.meta.journeyKey, poolKey: cfg.pool }, lang, { image: Boolean(waImage) }))
          .catch((err) => {
            // The registry couldn't be read: WhatsApp has no wording this time, the ladder moves on.
            console.warn('[ADAPTIVE] WhatsApp templates not read:', (err as Error)?.message ?? err);
            return null;
          })
      : null;
  // A step that must differ in wording (welcome's "same channel" follow-up) never repeats the last
  // template — in any language (one name = one message and its translations): with none left,
  // WhatsApp has no wording for it and the step uses another channel or none.
  const lastVid = inst.state.lastTouch?.variantId ?? null;
  const lastWaName = lastVid?.startsWith('wa:') ? lastVid.slice(3, lastVid.lastIndexOf(':')) : null;
  const waVariants = (waPick?.templates ?? [])
    .map((t, i) => ({ id: waVariantId(t), letter: `W${i + 1}`, template: t }))
    .filter((v) => !(cfg.requireDiff?.includes('variant') && v.template.name === lastWaName));

  const channelFacts = (channel: Channel): ChannelFacts => {
    const email = channel === 'email';
    const wa = channel === 'whatsapp';
    const cp = email ? cpEmail : cpPhone;
    const audience = email ? a.ctx?.audience.email ?? 'all' : a.ctx?.audience.sms ?? 'verified';
    const verified = email ? contact.emailVerified : contact.phoneVerified;
    let ruleFail: string | null = null;
    // The cms owner screens read the same switch (the owner API's `sendingChannels`).
    if (wa) {
      ruleFail = whatsappRuleFail({
        on: waOn,
        purpose: cfg.purpose,
        phoneCountry: phoneCountry(contact.phoneE164)?.country ?? null,
        limitedUntil: tsMs(cpPhone?.whatsappLimitedUntil),
        unreachableUntil: tsMs(cpPhone?.whatsappUnreachableUntil),
        verified: Boolean(contact.phoneVerified),
        optedIn: guestSaidYes(consent.whatsapp),
        now,
      });
    } else if (channel === 'sms') {
      const country = phoneCountry(contact.phoneE164)?.country ?? null;
      if (!country || !a.settings.sms.allowedCountries.includes(country)) ruleFail = 'country_not_allowed';
    } else if (email && cfg.purpose === 'marketing' && !unsubscribeReady) ruleFail = 'email_unsubscribe_not_configured';
    // Live: a channel whose provider isn't set up is skipped, so the ladder moves on (e.g. to email).
    if (!ruleFail && mode === 'live' && !channelAdapters[channel]?.ready()) ruleFail = 'channel_not_ready';
    return {
      channel,
      hasAddress: email ? Boolean(contact.email) : Boolean(contact.phoneE164),
      consent: consentState(consent[channel]),
      // WhatsApp: its own block, and for marketing an SMS STOP too (W3-D1).
      suppressed: wa ? whatsappBlocked(cpPhone, cfg.purpose) : cp?.suppression?.[channel]?.reason ?? null,
      // WhatsApp's own "verified number only" is a WhatsApp rule (`whatsapp_unverified`), not the owner's audience.
      audienceOk: wa ? true : audience === 'all' || Boolean(verified),
      // While WhatsApp is off — or another WhatsApp rule fails (unverified, no opt-in…) — that rule is the
      // reason, not the wording (checkChannel tests wording first).
      hasWording: wa ? !waOn || ruleFail !== null || waVariants.length > 0 : variants.some((v) => Boolean(variantContent(v, channel, lang))),
      ruleFail,
    };
  };

  // ── 3. The account and the venue (channel-independent) — rule 1 runs first, so a
  //       paused venue or a stale send stops even a guest with no usable channel ──
  const live = mode === 'live';
  const dayStart = atLocalTime(new Date(now), tz, '00:00', 0).getTime();
  const monthStart = now - 30 * DAY_MS;
  let lapsed: boolean | 'unknown' = false;
  let wallet: Awaited<ReturnType<typeof getWalletSnapshot>> | null = null;
  let venueToday = 0;
  let platformToday = 0;
  let serviceMonth = 0;
  if (live) {
    const [ent, w, vt, pt, sm] = await Promise.all([
      getEntitlements(inst.meta.tenantUserId).then((e) => e.suspended).catch(() => 'unknown' as const),
      cfg.purpose === 'marketing' ? getWalletSnapshot(inst.meta.tenantUserId).catch(() => null) : Promise.resolve(null),
      venueLiveSendsSince(inst.meta.venueId, dayStart),
      platformLiveSendsSince(now - DAY_MS),
      cfg.purpose === 'service' ? venueServiceSendsSince(inst.meta.venueId, monthStart) : Promise.resolve(0),
    ]);
    lapsed = ent;
    wallet = w;
    venueToday = vt;
    platformToday = pt;
    serviceMonth = sm;
  }
  const onState = await journeyOnState(a.ctx, inst.meta.installId, inst.meta.journeyKey);
  const system: GateInput['system'] = {
    paused: a.settings.paused,
    lapsed,
    tenantActive: tenantSnap.get('active') !== false,
    venueOn: onState.venueOn,
    journeyOn: onState.journeyOn,
    offSinceAt: onState.offSinceAt,
    freezeWindowMs: Number.isFinite(rules.freezeWindowMinutes) ? rules.freezeWindowMinutes * MINUTE_MS : undefined,
    staleAfterMs: a.settings.safety.staleAfterHours * HOUR_MS,
    venueSendsToday: venueToday,
    venueCeiling: a.settings.safety.maxSendsPerVenuePerDay,
    platformSendsToday: platformToday,
    platformCeiling: a.settings.safety.maxSendsPlatformPerDay,
    channelReady: true,
    // Rule 1: the stay isn't cancelled (a stay journey whose Stay is gone counts as cancelled).
    stayCancelled: Boolean(inst.meta.context.stayId) && (!a.stay || a.stay.status === 'cancelled'),
    // …and it is still this guest's (the owner can unlink a wrongly linked person, PR D).
    stayUnlinked: Boolean(inst.meta.context.stayId) && Boolean(a.stay) && a.stay?.contactId !== inst.meta.contactId,
  };

  const versions = { template: inst.meta.templateVersion, config: inst.meta.configVersion, playbook: inst.meta.playbookKey, engine: ENGINE_VERSION };
  const slotRecord = { picked: slot, rule: slotRule, plannedAt: intendedAt };
  const pre = checkSystem({ now, mode, purpose: cfg.purpose, channel: SYSTEM_PRECHECK_CHANNEL, intendedAt, system } as GateInput);
  if (pre.verdict !== 'allow') {
    const gate = systemGate(pre);
    const decision = buildDecision({ now, mode, poolKey: cfg.pool, purpose: cfg.purpose, gate, channelChecks: [], channel: { picked: null, rule: 'not reached' }, variant: { picked: null, method: 'none' }, slot: slotRecord, credits: null, versions });
    const replay = replaySnapshot({ stage: 'system', system });
    // PR F1: the slot's draws go with the record (its rule says `bandit:…`), as on every later stop.
    const preBandit: BanditBlock | null = banditOn && slotPart ? { v: 1, seg: segment, var: null, slot: slotPart } : null;
    if (pre.verdict === 'defer' && pre.until !== undefined) {
      const firstOfReason = inst.state.waiting?.lastDeferReason !== pre.reason;
      if (firstOfReason) void alertFor(pre.reason ?? null, a, tz);
      return {
        kind: 'later',
        at: pre.until,
        intendedAt,
        slot,
        reason: pre.reason ?? 'defer',
        creditsWaitStartedAt: inst.state.waiting?.creditsWaitStartedAt,
        // The system check stops before a channel is picked: a shortage from the last look stands
        // unless the wallet (read above) can pay that message now.
        ...(stillCreditsShort(inst.state.waiting, nodeId, wallet) ? { creditsShort: true, creditsShortFor: inst.state.waiting!.creditsShortFor } : {}),
        ...(inst.state.waiting?.nodeId === nodeId && inst.state.waiting?.dispatchAttempts !== undefined ? { dispatchAttempts: inst.state.waiting.dispatchAttempts } : {}),
        // PR F1: a held send keeps the bandit's picks.
        ...(slotPart ? { slotPick: slotPart } : {}),
        ...(banditOn && sameStepWait?.variantPick ? { variantPick: sameStepWait.variantPick } : {}),
        events: firstOfReason ? [{ tenantUserId: inst.meta.tenantUserId, venueId: inst.meta.venueId, contactId: inst.meta.contactId, instanceId: inst.id, journeyKey: inst.meta.journeyKey, mode, nodeId, sendKey, type: 'send.deferred', occurredAt: now, data: { decision, until: pre.until, replay, ...(preBandit ? { bandit: preBandit } : {}) } }] : [],
      };
    }
    return skipWith(decision, a, sendKey, undefined, pre.reason === 'switched_off', stayEnd(pre.reason), replay, preBandit);
  }

  // ── 4. Channel ──
  const ladder = a.definition.channelLadder;
  const allChannels = Array.from(new Set<Channel>([...ladder, 'email', 'sms', 'whatsapp']));
  const facts = allChannels.map((c) => channelFacts(c));
  const checks: ChannelCheck[] = facts.map((f) => checkChannel(cfg.purpose, f));
  // A channel skipped because HeidiFi's setup is missing (worker env): one alert a day, platform-wide.
  for (const c of checks) {
    if (!c.ok && (c.reason === 'channel_not_ready' || c.reason === 'email_unsubscribe_not_configured') && ladder.includes(c.channel)) void alertSkippedChannel(c.channel, c.reason, a);
  }
  const eligible = checks.filter((c) => c.ok).map((c) => c.channel);
  const pick = pickChannel({
    rule: cfg.channel,
    eligible,
    ladder,
    state: inst.state,
    preferredChannel: contact.engagement?.preferredChannel ?? null,
    consecutiveNoClickOnPreferred: contact.engagement?.consecutiveNoClickOnPreferred ?? 0,
    lastClickChannel: lastClickChannel(contact),
  });

  const baseDecision = {
    now,
    mode,
    poolKey: cfg.pool,
    purpose: cfg.purpose,
    channelChecks: checks,
    channel: { picked: pick.channel, rule: pick.rule },
    slot: slotRecord,
    versions,
  };

  if (!pick.channel) {
    // Say why in the owner's words when the only obstacle was their own audience choice.
    const noChannel = noChannelFor(checks, ladder);
    const decision = buildDecision({
      ...baseDecision,
      gate: null,
      variant: { picked: null, method: 'none' },
      credits: null,
      ...(noChannel ? { noChannel } : {}),
    });
    const replay = replaySnapshot({
      stage: 'channel',
      system,
      channel: {
        facts,
        rule: cfg.channel,
        ladder,
        ladderPos: inst.state.counters.ladderPos,
        lastTouchChannel: inst.state.lastTouch?.channel ?? null,
        preferredChannel: contact.engagement?.preferredChannel ?? null,
        consecutiveNoClickOnPreferred: contact.engagement?.consecutiveNoClickOnPreferred ?? 0,
        lastClickChannel: lastClickChannel(contact),
      },
    });
    return skipWith(decision, a, sendKey, undefined, false, null, replay, banditOn && slotPart ? { v: 1, seg: segment, var: null, slot: slotPart } : null);
  }
  const channel = pick.channel;

  // ── 5. Wording + render ──
  const isWa = channel === 'whatsapp';
  const options = isWa ? [] : variants.filter((v) => variantContent(v, channel, lang));
  const rotation = () => pickVariant(options.map((v) => ({ id: v.id, letter: v.letter })), inst.state.lastTouch?.variantId ?? null);
  let vpick: { variantId: string | null; method: string };
  let varPart: BanditBlock['var'] = null;
  // PR F1: sticky per send — a held send keeps the wording its first look picked (while it has
  // this channel, and while its text is the one that was drawn: an edited text is a new arm).
  const sticky = banditOn ? sameStepWait?.variantPick : undefined;
  if (isWa) {
    // PR W3: WhatsApp's templates rotate (W1, W2…); the bandit never draws them, so its learner only
    // ever compares SMS/email wordings. A held send keeps its template while it is still usable.
    vpick =
      sticky && waVariants.some((v) => v.id === sticky.vid)
        ? { variantId: sticky.vid, method: sticky.method }
        : pickVariant(waVariants.map((v) => ({ id: v.id, letter: v.letter })), inst.state.lastTouch?.variantId ?? null);
  } else if (sticky && options.some((v) => v.id === sticky.vid && (!sticky.part || sticky.part.pick === variantArmKey(v)))) {
    vpick = { variantId: sticky.vid, method: sticky.method };
    varPart = sticky.part ?? null;
  } else if (banditOn) {
    const sa = await armsFor();
    const wp = sa
      ? pickWording({
          candidates: options.map((v) => ({ id: v.id, letter: v.letter, armKey: variantArmKey(v) })),
          lastVariantId: inst.state.lastTouch?.variantId ?? null,
          requireDiffVariant: Boolean(cfg.requireDiff?.includes('variant')),
          segment,
          arms: armsIn(sa),
          seed: banditSeed(sendKey, 'var'),
        })
      : null;
    if (wp) {
      vpick = { variantId: wp.vid, method: wp.method };
      varPart = wp.part;
    } else {
      const r = rotation();
      // Unreadable arms with a real choice: say so (the rotation stood in).
      vpick = !sa && options.length > 1 ? { variantId: r.variantId, method: 'rotation:bandit_unavailable' } : r;
    }
  } else {
    vpick = rotation();
  }
  const waVariant = isWa ? waVariants.find((v) => v.id === vpick.variantId)! : null;
  const variant = waVariant ?? variants.find((v) => v.id === vpick.variantId)!;
  const banditBlock: BanditBlock | null = banditOn && (varPart || slotPart) ? fitBanditBlock({ v: 1, seg: segment, var: varPart, slot: slotPart }) : null;
  // While the bandit is on, every wording pick is kept by a wait (one without draws too: a
  // rotation stand-in or a forced pick), so a held send goes out with the wording it named.
  const picks = {
    ...(slotPart ? { slotPick: slotPart } : {}),
    ...(banditOn ? { variantPick: { vid: variant.id, method: vpick.method, part: varPart } } : {}),
  };
  const vc: { content: any; locale: Lang; fallback: boolean } = waVariant
    ? { content: waContentOf(waVariant.template, waImage), locale: waPick!.lang, fallback: waPick!.lang !== lang }
    : variantContent(variant as (typeof variants)[number], channel, lang)!;
  // Links: same-length stand-ins for pricing and the gate (real ones are minted only
  // once the gate says yes), readable ones for the stored preview.
  const gates = linkGates(guestInfo, lang, cfg.pool, typeof inst.state.vars.offerKey === 'string', a.pinned.slots.booking_url);
  const bookingUrl = validBookingUrl(gates.bookingRaw);
  const guestId = inst.meta.context.guestId ?? contact.guestIds?.[contact.guestIds.length - 1] ?? null;
  const priceLinks: Partial<Record<LinkKind, string>> = pricingLinks(['offer', 'rating', 'hub', 'booking']);
  const previewLinks: Partial<Record<LinkKind, string>> = { ...DRY_RUN_LINKS };
  // D-C21: the info page link only goes out when Guest info has something on it — and
  // Local tips only when there are tips — else the send is skipped as guest_info_missing.
  for (const links of [priceLinks, previewLinks]) {
    if (!bookingUrl) delete links.booking;
    if (!gates.offer) delete links.offer;
    if (!gates.hub) delete links.hub;
  }
  const unsubscribeUrl = channel === 'email' && cfg.purpose === 'marketing' && mode === 'live' ? unsubscribeUrlFor(guestId, inst.meta.venueId, sendKey) : '';
  if (unsubscribeUrl) priceLinks.unsubscribe = unsubscribeUrl;
  else if (channel === 'email' && cfg.purpose === 'marketing' && mode === 'test') priceLinks.unsubscribe = DRY_RUN_LINKS.unsubscribe;
  // The venue's currency: a price in the wording ("CHF {{slot.late_checkout_price}}") goes out in it.
  const currency = await venueCurrencyOf(a.ctx?.adaptive, a.ctx?.tenantUserId ?? inst.meta.tenantUserId);
  // PR A7: the Bring-a-friend code — a same-length stand-in until the gate says yes (then minted).
  const valuesWith = (links: Partial<Record<LinkKind, string>>, referralCode: string = REFERRAL_CODE_STANDIN) =>
    renderValues({
      lang: vc.locale,
      tz,
      contact,
      venueName: a.ctx?.venueName ?? '',
      vars: inst.state.vars,
      slots: a.pinned.slots,
      offers: a.pinned.offers,
      guestInfo,
      links,
      // Stay dates and nights, and the check-in/out times the stay was scheduled with (D-C20).
      stay: inst.meta.context.stayId && a.stay ? { checkInAt: a.stay.checkInAt, checkOutAt: a.stay.checkOutAt, nights: a.stay.nights, times: resolveStayTimes(guestInfo) } : null,
      referralCode,
      currency,
    });
  const values = valuesWith(priceLinks);
  const rendered = renderMessage(vc.content, channel, values);
  const preheader = channel === 'email' ? renderText(String((vc.content as { preheader?: string }).preheader ?? ''), values) : null;
  if (preheader?.unknown.length) rendered.missing.push(...preheader.unknown);
  const previewRendered = renderMessage(vc.content, channel, maskSecretValues(valuesWith(previewLinks)));
  const smsText = channel === 'sms' ? smsFinalText(rendered.text, vc.locale, String((vc.content as { text?: string }).text ?? '')) : undefined;

  // ── 6. Price + the full gate ──
  const creditConfig = await getCreditConfig();
  const price = cfg.purpose === 'marketing' ? creditsFor(creditConfig, channel, smsText) : 0;
  const providerCostMinor = providerCostFor(creditConfig, channel, smsText);
  const segments = smsText !== undefined ? smsSegmentCount(smsText) : null;
  // A wallet in the red is suspended: nothing is spendable.
  const spendable = wallet ? (wallet.suspended ? 0 : spendableForChannel(wallet.channelBalances, channel)) : null;
  const weekAgo = now - 7 * DAY_MS;
  const weekly = (np?.recentMarketingTouches ?? []).filter((t) => (tsMs(t.at) ?? 0) >= weekAgo).length;
  const tmplCaps = a.definition.caps;
  const maxTouches = Math.min(tmplCaps?.maxTouches ?? rules.caps.maxTouchesPerJourney, rules.caps.maxTouchesPerJourney);
  const stopAfterClicks = Math.min(tmplCaps?.stopAfterClicks ?? rules.caps.stopAfterClicks, rules.caps.stopAfterClicks);

  const gateInput: GateInput = {
    now,
    mode,
    purpose: cfg.purpose,
    channel,
    urgent: Boolean(cfg.urgent),
    enteredAt: inst.state.cursor.enteredAt,
    expireAfterMs: cfg.expireAfter ? durationMs(cfg.expireAfter) : null,
    intendedAt,
    jitterKey: sendKey,
    system: { ...system, channelReady: Boolean(channelAdapters[channel]?.ready()) },
    address: { blocked: null, lowRatingAt: tsMs(cv.lowRatingAt) },
    consent: { state: consentState(consent[channel]) },
    channelRules: {
      audienceOk: true,
      audienceFact:
        channel === 'sms'
          ? `${contact.phoneVerified ? 'verified' : 'unverified'} number (owner: ${a.ctx?.audience.sms === 'all' ? 'everyone' : 'verified only'})`
          : channel === 'whatsapp'
            ? `${contact.phoneVerified ? 'verified' : 'unverified'} number (WhatsApp: verified only)`
            : `email${contact.emailVerified ? ' (verified)' : ''}`,
      ruleFail: rendered.missing.length ? missingReason(rendered.missing) : null,
    },
    caps: { touches: inst.state.counters.touches, maxTouches, clicks: inst.state.counters.clicks, stopAfterClicks },
    diff: { lastTouch: inst.state.lastTouch, variantId: variant.id, slot },
    weekly: { count: weekly, limit: rules.caps.globalMarketingPer7Days },
    quiet: {
      venueTz: tz,
      phoneTz: inst.meta.context.phoneTz,
      deviceTz: inst.meta.context.deviceTz ?? null,
      window: rules.quietHours,
      utilityWindow: rules.utilityQuietHours,
      jitterMinutes: rules.deferJitterMinutes,
    },
    // PR F0: the newest other marketing message to this person, from any venue or owner.
    spacing: { lastAt: newestTouchAt(np?.recentMarketingTouches ?? [], sendKey), minGapMs: rules.marketingGapHours * HOUR_MS },
    fairUse: { count: serviceMonth, limit: rules.utilityFairUsePerVenuePerMonth },
    credits: { price, spendable: live ? spendable : null, waitStartedAt: inst.state.waiting?.creditsWaitStartedAt ?? null, queueHours: rules.creditQueueHours },
  };
  const gate = runGate(gateInput);
  const replay = replaySnapshot({ stage: 'gate', input: gateInput });
  const decisionFor = (g: GateResult) =>
    buildDecision({
      ...baseDecision,
      gate: g,
      variant: { picked: variant.id, method: `${vpick.method}${vc.fallback ? ':en_fallback' : ''}` },
      credits: cfg.purpose === 'marketing' ? { price, balance: spendable } : null,
    });
  const decision = decisionFor(gate);

  const common = { tenantUserId: inst.meta.tenantUserId, venueId: inst.meta.venueId, contactId: inst.meta.contactId, instanceId: inst.id, journeyKey: inst.meta.journeyKey, mode, nodeId, sendKey, channel, variantId: variant.id, slot };

  // ── 5. Outcome ──
  if (gate.verdict === 'defer' && gate.until !== null) return deferred(gate, decision, a, { intendedAt, slot, sendKey, common, tz, replay, bandit: banditBlock, picks });

  // PR A7: the regular's code, minted only now that the gate said yes — a test run gets a real one
  // too (nothing is sent, but the preview shows a code that works at the venue).
  const usesCode = [...rendered.fieldsUsed, ...parseMergeExpressions(String((vc.content as { preheader?: string }).preheader ?? '')).map((e) => canonicalField(e.name))].includes('referral.code');
  const referralCode =
    gate.verdict === 'allow' && usesCode
      ? await mintReferralCode({
          tenantUserId: inst.meta.tenantUserId,
          venueId: inst.meta.venueId,
          contactId: inst.meta.contactId,
          instanceId: inst.id,
          firstName: contact.firstName ?? null,
          mode,
          friendOffer: friendOfferOf(a.pinned.slots.friend_offer, a.pinned.offers),
          now,
        })
      : undefined;

  // The stored preview names the real code (a test run's and a live send's alike).
  const preview = referralCode ? renderMessage(vc.content, channel, maskSecretValues(valuesWith(previewLinks, referralCode))) : previewRendered;

  if (gate.verdict === 'allow' && mode === 'test') {
    return dryRun({ a, sendKey, channel, variantId: variant.id, lang: vc.locale, slot, cfg, rendered: preview, decision, replay, price, ladderPos: pick.ladderPos, contact, common, bandit: banditBlock, whatsapp: waVariant ? waRecordOf(waVariant.template) : null });
  }

  if (gate.verdict === 'allow') {
    return dispatchLive({
      a,
      sendKey,
      channel,
      cfg,
      decision,
      decisionFor,
      gateInput,
      replay,
      variantId: variant.id,
      locale: vc.locale,
      content: vc.content,
      slot,
      intendedAt,
      ladderPos: pick.ladderPos,
      contact,
      rendered,
      previewRendered: preview,
      valuesWith,
      referralCode,
      price,
      providerCostMinor,
      rateCardVersion: creditConfig.rateCardVersion,
      creditConfig,
      guestId,
      bookingUrl,
      unsubscribeUrl,
      common,
      tz,
      slotTz,
      bandit: banditBlock,
      picks,
      slotWindow: slotPart?.pick ? rules.slots[slotPart.pick as keyof typeof rules.slots] : undefined,
    });
  }

  if (gate.verdict === 'block') void alertFor(gate.reason, a, tz);
  return skipWith(decision, a, sendKey, common, gate.reason === 'switched_off', stayEnd(gate.reason), replay, banditBlock);
}

/** A credit shortage from the last look at this step that the wallet still can't cover (unknown → it stands). */
function stillCreditsShort(w: SendArgs['inst']['state']['waiting'], nodeId: string, wallet: { suspended?: boolean; channelBalances: Parameters<typeof spendableForChannel>[0] } | null): boolean {
  if (!w || w.nodeId !== nodeId || !w.creditsShort) return false;
  if (!wallet || wallet.suspended || !w.creditsShortFor) return true;
  return spendableForChannel(wallet.channelBalances, w.creditsShortFor.channel as Parameters<typeof spendableForChannel>[1]) < w.creditsShortFor.price;
}

/** The credit-shortage marks for a deferral (see `deferred`). */
function creditsShortAfter(gate: GateResult, decision: DecisionRecord, prev: SendArgs['inst']['state']['waiting'], nodeId: string): { creditsShort?: true; creditsShortFor?: { channel: string; price: number } } {
  // Not only a defer: a credit wait past its limit (a skip, when quiet hours won) can still be saved by a top-up.
  if (!gate.checks.some((c) => c.rule === 'credits' && c.verdict !== 'allow')) return {};
  if (typeof decision.credits?.balance !== 'number') {
    return prev?.nodeId === nodeId && prev.creditsShort ? { creditsShort: true, ...(prev.creditsShortFor ? { creditsShortFor: prev.creditsShortFor } : {}) } : {};
  }
  return {
    creditsShort: true,
    ...(decision.channel.picked && typeof decision.credits.price === 'number' ? { creditsShortFor: { channel: decision.channel.picked, price: decision.credits.price } } : {}),
  };
}

/** A held-back send: when to look again, and the "why" once per reason. */
function deferred(
  gate: GateResult,
  decision: DecisionRecord,
  a: SendArgs,
  x: {
    intendedAt: number;
    slot: string;
    sendKey: string;
    common: Record<string, unknown>;
    tz: string;
    replay: ReplaySnapshot | null;
    revAfter?: number | null;
    dispatchAttempts?: number;
    /** PR F1: the bandit's record, and the picks the wait keeps. */
    bandit?: BanditBlock | null;
    picks?: { slotPick?: BanditBlock['slot']; variantPick?: { vid: string; method: string; part: BanditBlock['var'] } };
  },
): SendOutcome {
  const { inst } = a;
  const keepsIntended = gate.reason === 'paused' || gate.reason === 'lapse_unknown';
  const firstOfReason = inst.state.waiting?.lastDeferReason !== gate.reason;
  // PR F0: a spacing hold moves when another message went meanwhile; record the new time,
  // or the owner's timeline would keep the first "held until".
  const spacingMoved = !firstOfReason && gate.reason === 'spacing' && inst.state.waiting?.untilAt !== gate.until;
  if (firstOfReason) {
    void alertFor(gate.reason, a, x.tz);
    // Waiting for credits: nudge the auto top-up once (plan §3.5 rule 10).
    if (gate.reason === 'credits') void onCreditsSpent(inst.meta.tenantUserId).catch(() => undefined);
  }
  return {
    kind: 'later',
    at: gate.until!,
    intendedAt: keepsIntended ? x.intendedAt : gate.until!,
    slot: x.slot,
    reason: gate.reason ?? 'defer',
    // The 72 h credit wait keeps counting through quiet hours and pauses.
    creditsWaitStartedAt: gate.reason === 'credits' ? inst.state.waiting?.creditsWaitStartedAt ?? a.now : inst.state.waiting?.creditsWaitStartedAt,
    // Every rule is checked, so a credit shortage is known even when quiet hours won — measured
    // against a balance that was read; a failed read keeps what the last look at this step knew.
    ...creditsShortAfter(gate, decision, inst.state.waiting, a.nodeId),
    ...(x.revAfter !== undefined ? { revAfter: x.revAfter } : {}),
    // "Try later" attempts survive a quiet-hours or credits hold of the same step.
    ...((x.dispatchAttempts ?? (inst.state.waiting?.nodeId === a.nodeId ? inst.state.waiting?.dispatchAttempts : undefined)) !== undefined
      ? { dispatchAttempts: x.dispatchAttempts ?? inst.state.waiting!.dispatchAttempts }
      : {}),
    ...(x.picks ?? {}),
    events:
      firstOfReason || spacingMoved
        ? [{ ...x.common, type: 'send.deferred', occurredAt: a.now, data: { decision, until: gate.until, replay: x.replay, ...(x.bandit ? { bandit: x.bandit } : {}) } } as EventInput]
        : [],
  };
}

const SETUP_BLOCKS = new Set(['channel_not_ready', 'rate_card_invalid', 'provider_unavailable', 'email_unsubscribe_not_configured', 'unsupported_format']);

/** Tells HeidiFi — once per venue, reason and day — when sends stop for a reason a person must fix. */
async function alertFor(reason: string | null, a: SendArgs, tz: string): Promise<void> {
  if (!reason || a.inst.meta.mode !== 'live') return;
  const day = dayKey(a.now, tz);
  const venue = a.ctx?.venueName || a.inst.meta.venueId;
  if (reason === 'venue_ceiling' || reason === 'platform_ceiling') {
    const venueWide = reason === 'venue_ceiling';
    await raiseAlert({
      kind: venueWide ? 'venue_ceiling' : 'platform_ceiling',
      dedupeKey: `${reason}:${venueWide ? a.inst.meta.venueId : 'all'}:${day}`,
      audience: 'heidifi',
      tenantUserId: a.inst.meta.tenantUserId,
      venueId: a.inst.meta.venueId,
      subject: venueWide ? `Adaptive: daily send limit reached at ${venue}` : 'Adaptive: platform daily send limit reached',
      text: venueWide
        ? `${venue} reached ${a.settings.safety.maxSendsPerVenuePerDay} messages today. Further sends wait until tomorrow.`
        : `The platform reached ${a.settings.safety.maxSendsPlatformPerDay} messages in 24 hours. Further sends wait.`,
    });
    return;
  }
  if (SETUP_BLOCKS.has(reason)) {
    await raiseAlert({
      kind: 'setup_block',
      dedupeKey: `setup:${reason}:${a.inst.meta.venueId}:${day}`,
      audience: 'heidifi',
      tenantUserId: a.inst.meta.tenantUserId,
      venueId: a.inst.meta.venueId,
      subject: `Adaptive: sends blocked at ${venue} (${reason})`,
      text: `A ${a.inst.meta.journeyKey} message at ${venue} was not sent: ${reason}. This needs a fix on HeidiFi's side.`,
    });
  }
}

/** A channel skipped for every guest because the worker lacks its settings (not a venue problem). */
async function alertSkippedChannel(channel: Channel, reason: string, a: SendArgs): Promise<void> {
  if (a.inst.meta.mode !== 'live') return;
  const what = reason === 'channel_not_ready' ? 'its provider credentials are missing on the adaptive-worker app' : 'UNSUBSCRIBE_SIGNING_SECRET / SERVER_PUBLIC_URL are missing on the adaptive-worker app';
  await raiseAlert({
    kind: 'setup_block',
    dedupeKey: `setup_skip:${reason}:${channel}:${dayKey(a.now, 'Europe/Zurich')}`,
    audience: 'heidifi',
    subject: `Adaptive: ${channel.toUpperCase()} is skipped for live guests (${reason})`,
    text: `${channel.toUpperCase()} messages are skipped at live venues because ${what}. Guests get the next channel on their journey's ladder where they have one.`,
  });
}

interface LiveArgs {
  a: SendArgs;
  sendKey: string;
  channel: Channel;
  cfg: SendConfig;
  decision: DecisionRecord;
  decisionFor: (g: GateResult) => DecisionRecord;
  gateInput: GateInput;
  /** The first look's replay snapshot (it goes with `decision`). */
  replay: ReplaySnapshot | null;
  variantId: string;
  locale: Lang;
  content: any;
  slot: string;
  intendedAt: number;
  ladderPos: number;
  contact: ContactDoc;
  rendered: { subject?: string; text: string; fieldsUsed: string[] };
  previewRendered: { subject?: string; text: string };
  valuesWith: (links: Partial<Record<LinkKind, string>>, referralCode?: string) => Record<string, string | undefined>;
  /** PR A7: the minted Bring-a-friend code, when the wording names it. */
  referralCode?: string;
  price: number;
  providerCostMinor: number;
  rateCardVersion: number;
  creditConfig: Awaited<ReturnType<typeof getCreditConfig>>;
  guestId: string | null;
  bookingUrl: string | null;
  unsubscribeUrl: string;
  common: Record<string, unknown>;
  tz: string;
  /** The zone the slot was picked in (the guest's device zone, else the venue's). */
  slotTz?: string;
  /** PR F1: the bandit's record (null when it's off or had nothing to pick), the picks a wait keeps, the picked slot's window. */
  bandit: BanditBlock | null;
  picks: { slotPick?: BanditBlock['slot']; variantPick?: { vid: string; method: string; part: BanditBlock['var'] } };
  slotWindow?: [string, string];
}

/** Live: mint the links, build the exact message, then the three phases (send/dispatch.ts). */
async function dispatchLive(d: LiveArgs): Promise<SendOutcome> {
  const { a, sendKey } = d;
  const { inst } = a;
  const marketing = d.cfg.purpose === 'marketing';
  const block = (reason: string): SendOutcome => {
    void alertFor(reason, a, d.tz);
    return skipWith({ ...d.decision, result: 'block', rule: 'system', reason }, a, sendKey, d.common, false, null, d.replay, d.bandit);
  };
  const channel = d.channel;
  const adapter = channelAdapters[channel];
  if (!adapter?.ready()) return block('channel_not_ready');
  if (marketing && (!Number.isInteger(d.price) || d.price < 1)) return block('rate_card_invalid');
  const attempts = inst.state.waiting?.nodeId === a.nodeId ? inst.state.waiting?.dispatchAttempts ?? 0 : 0;
  if (attempts >= MAX_DISPATCH_ATTEMPTS) return block('provider_unavailable');
  const address = channel === 'email' ? d.contact.email : d.contact.phoneE164; // SMS and WhatsApp: the phone
  if (!address) return skipWith({ ...d.decision, result: 'skip', reason: 'no_address' }, a, sendKey, d.common, false, null, d.replay, d.bandit);
  if (channel === 'email' && marketing && !d.unsubscribeUrl) return block('email_unsubscribe_not_configured');

  // Real links, only now that the gate said yes.
  const preheaderFields = parseMergeExpressions(String(d.content.preheader ?? '')).map((e) => canonicalField(e.name));
  const kinds = linkKindsUsed([...d.rendered.fieldsUsed, ...preheaderFields]);
  const minted = await mintLinks(kinds, {
    venueId: inst.meta.venueId,
    sendKey,
    instanceId: inst.id,
    contactId: inst.meta.contactId,
    variantId: d.variantId,
    channel,
    guestId: d.guestId ?? '',
    bookingUrl: d.bookingUrl,
  });
  const finalValues = d.valuesWith({ ...minted.urls, ...(d.unsubscribeUrl ? { unsubscribe: d.unsubscribeUrl } : {}) }, d.referralCode);
  const final = renderMessage(d.content, channel, finalValues);
  if (final.missing.length) return block(missingReason(final.missing));

  let message: Outbound;
  let smsBody: string | null = null;
  if (channel === 'sms') {
    smsBody = smsFinalText(final.text, d.locale, String(d.content.text ?? ''));
    message = { kind: 'sms', to: address, body: smsBody, sendKey };
  } else if (channel === 'whatsapp') {
    // PR W3: the template, its values, and its link button's variable = the short link's path.
    const c = d.content as WaTemplateContent;
    const buttonField = c.compiled.button?.field ?? null;
    const code = buttonField ? minted.byKind[buttonField.slice('link.'.length) as keyof typeof minted.byKind] : null;
    if (buttonField && !code) return block(missingReason([buttonField]));
    message = {
      kind: 'whatsapp',
      to: address,
      templateName: c.name,
      language: c.language,
      bodyParams: whatsappParams(c, finalValues),
      button: buttonField ? { index: c.buttonIndex, param: `s/${code}` } : null,
      headerImage: c.headerImage ?? null,
      previewText: final.text,
      sendKey,
    };
  } else {
    const [poweredBy, brand] = await Promise.all([
      getEntitlements(inst.meta.tenantUserId)
        .then((e) => !e.flags?.hidePoweredBy)
        .catch(() => true),
      loadDesignBrand(inst.meta.tenantUserId, { name: a.ctx?.venueName ?? '', address: a.ctx?.venueAddress, logoUrl: a.ctx?.venueLogoUrl }),
    ]);
    const offerKey = inst.state.vars.offerKey;
    const offer = typeof offerKey === 'string' ? a.pinned.offers.find((o) => o.offerKey === offerKey) : undefined;
    const composed = composeEmail({
      body: final.text,
      bodyFormat: d.content.bodyFormat ?? 'text',
      preheader: renderText(String(d.content.preheader ?? ''), finalValues).text,
      lang: d.locale,
      unsubscribeUrl: marketing ? d.unsubscribeUrl : null,
      poweredBy,
      design: {
        brand,
        content: d.content,
        values: finalValues,
        facts: { purpose: d.cfg.purpose, pool: d.cfg.pool, offer: offer ? { kind: offer.kind, value: offer.value, currency: offer.currency ?? finalValues[RENDER_CURRENCY] } : null },
      },
    });
    if ('error' in composed) return block('unsupported_format');
    message = { kind: 'email', to: address, subject: final.subject ?? '', html: composed.html, text: composed.text, sendKey, unsubscribeUrl: marketing ? d.unsubscribeUrl : null };
  }
  // Priced on the placeholders; the real links have the same length, so this is the same number.
  const price = marketing ? creditsFor(d.creditConfig, channel, smsBody ?? undefined) : 0;
  if (price !== d.price) console.warn('[ADAPTIVE] final SMS priced differently than the gate saw:', sendKey, d.price, price);
  const segments = smsBody !== null ? smsSegmentCount(smsBody) : null;
  const preview = (d.previewRendered.subject ? `${d.previewRendered.subject} — ` : '') + d.previewRendered.text;
  const pointId = channel === 'email' ? d.contact.emailPointId : d.contact.phonePointId;
  const doc: JourneySendDoc = {
    tenantUserId: inst.meta.tenantUserId,
    venueId: inst.meta.venueId,
    contactId: inst.meta.contactId,
    instanceId: inst.id,
    journeyKey: inst.meta.journeyKey,
    nodeId: a.nodeId,
    templateVersion: inst.meta.templateVersion,
    configVersion: inst.meta.configVersion,
    mode: 'live',
    purpose: d.cfg.purpose,
    channel,
    toPointId: pointId ?? null,
    toMasked: maskDestination(channel, address),
    variantId: d.variantId,
    locale: d.locale,
    slot: d.slot,
    status: 'dispatching',
    provider: adapter.provider,
    providerMessageId: null,
    errorCode: null,
    errorMessage: null,
    credits: marketing ? { amount: price, ledgerId: null, rateCardVersion: d.rateCardVersion } : null,
    providerCostMinor: d.providerCostMinor,
    smsSegments: segments,
    shortCodes: minted.codes,
    content: { ...(d.previewRendered.subject ? { subject: d.previewRendered.subject } : {}), preview: preview.slice(0, 280), bodyHash: sha256Hex(d.rendered.text).slice(0, 32) },
    engagement: { deliveredAt: null, openedAt: null, firstClickAt: null, clicks: 0, repliedAt: null },
    attribution: null,
    decision: d.decision,
    replay: d.replay,
    // PR F1: `in` = the send went inside the picked slot (only such sends train the slot).
    ...(d.bandit ? { bandit: d.bandit.slot ? { ...d.bandit, slot: { ...d.bandit.slot, in: sentInSlot(a.now, d.slotTz ?? d.tz, d.slotWindow) } } : d.bandit } : {}),
    dispatchLease: dispatchLease(a.workerId),
    createdAt: new Date(a.now),
    sentAt: null,
    updatedAt: new Date(a.now),
    expireAt: retentionFrom(a.now),
    schemaVersion: SCHEMA_VERSION,
    ladderPos: d.ladderPos,
    kind: 'journey',
    ...(channel === 'whatsapp' ? { whatsapp: waRecordOf(d.content as WaTemplateContent) } : {}),
  };
  const live: LiveSend = {
    inst,
    nodeId: a.nodeId,
    sendKey,
    now: a.now,
    workerId: a.workerId,
    channel,
    purpose: d.cfg.purpose,
    adapter,
    doc,
    message,
    gateInput: d.gateInput,
    pointId: pointId ?? null,
    intendedAt: d.intendedAt,
    slot: d.slot,
    variantId: d.variantId,
    ladderPos: d.ladderPos,
    common: d.common,
    pendingEvents: [...(a.pendingEvents ?? [])],
    picks: d.picks,
  };

  // ── Phase 1: re-check and claim ──
  if (__sendTestHooks.beforeClaim && process.env.FIRESTORE_EMULATOR_HOST) await __sendTestHooks.beforeClaim(sendKey);
  const claim = await claimSend(live);
  // The claim wrote this run's earlier events; the final commit must not write them again.
  if (claim.kind === 'ok') a.pendingEvents?.splice(0, live.pendingEvents.length);
  if (claim.kind === 'ok' && __sendTestHooks.afterClaim && process.env.FIRESTORE_EMULATOR_HOST) await __sendTestHooks.afterClaim(sendKey);
  if (claim.kind === 'conflict') return { kind: 'conflict' };
  if (claim.kind === 'gate') {
    // Something changed since the first look (paused, a STOP, the weekly limit…).
    const g = claim.gate;
    const decision = d.decisionFor(g);
    // The snapshot of what the re-check read, not the first look (else Replay would answer "allow").
    const replay = replaySnapshot({ stage: 'gate', input: claim.input });
    if (g.verdict === 'defer' && g.until !== null) return deferred(g, decision, a, { intendedAt: d.intendedAt, slot: d.slot, sendKey, common: d.common, tz: d.tz, replay, bandit: d.bandit, picks: d.picks });
    return skipWith(decision, a, sendKey, d.common, g.reason === 'switched_off', stayEnd(g.reason), replay, d.bandit);
  }

  // ── Phase 2 + 3: the provider, then the record ──
  const result = await callProvider(adapter, message);
  // PR image header: Meta couldn't load the venue's picture — its next messages go without one.
  if (message.kind === 'whatsapp' && message.headerImage && result.kind === 'rejected' && WA_MEDIA_ERROR_CODES.has(result.code)) {
    void markWhatsAppImageBroken(inst.meta.venueId, message.headerImage.link, result.message ?? 'WhatsApp couldn’t load the picture');
  }
  const recorded = await recordResult(live, result, attempts);
  if (recorded.kind === 'sent') {
    // PR F1: the learner closes this send once its 7 days are over, even if the venue goes quiet.
    if (d.bandit) void firestoreScheduler.schedule(learnCloseTask(inst.meta.venueId, inst.meta.tenantUserId, a.now)).catch(() => undefined);
    return {
      kind: 'done',
      outcome: 'sent',
      touch: { channel, variantId: d.variantId, slot: d.slot, sendKey, purpose: d.cfg.purpose, at: a.now },
      ladderPos: d.ladderPos,
      revAfter: claim.revAfter,
      suppress: false,
      events: [],
    };
  }
  if (recorded.kind === 'failed') return { kind: 'done', outcome: 'skipped', touch: null, revAfter: claim.revAfter, suppress: false, events: [] };
  return {
    kind: 'later',
    at: a.now + recorded.delayMs,
    intendedAt: d.intendedAt,
    slot: d.slot,
    reason: 'provider_retry',
    creditsWaitStartedAt: inst.state.waiting?.creditsWaitStartedAt,
    dispatchAttempts: attempts + 1,
    revAfter: claim.revAfter,
    ...d.picks,
    events: [],
  };
}

function skipOutcome(reason: string, at: number = Date.now()): SendOutcome {
  return { kind: 'done', outcome: 'skipped', touch: null, revAfter: null, suppress: false, events: [{ type: 'send.skipped', occurredAt: at, data: { reason } }] };
}

/** The gate's stay reasons end the journey (`cancelled`); anything else doesn't. */
function stayEnd(reason: string | null | undefined): 'stay_cancelled' | 'stay_unlinked' | null {
  return reason === 'stay_cancelled' || reason === 'stay_unlinked' ? reason : null;
}

/** The replay snapshot, or null: building it must never stop a send (core/runtime/replay.ts). */
function replaySnapshot(args: ReplayArgs): ReplaySnapshot | null {
  try {
    return buildReplaySnapshot(args);
  } catch (err) {
    console.warn('[ADAPTIVE] replay snapshot not built:', (err as Error)?.message ?? err);
    return null;
  }
}

function skipWith(
  decision: DecisionRecord,
  a: SendArgs,
  sendKey: string,
  common?: Record<string, unknown>,
  suppress = false,
  stayEndReason: 'stay_cancelled' | 'stay_unlinked' | null = null,
  replay: ReplaySnapshot | null = null,
  bandit: BanditBlock | null = null,
): SendOutcome {
  return {
    kind: 'done',
    outcome: 'skipped',
    touch: null,
    revAfter: null,
    suppress,
    stayCancelled: stayEndReason !== null,
    ...(stayEndReason ? { stayEndReason } : {}),
    events: [
      {
        ...(common ?? { tenantUserId: a.inst.meta.tenantUserId, venueId: a.inst.meta.venueId, contactId: a.inst.meta.contactId, instanceId: a.inst.id, journeyKey: a.inst.meta.journeyKey, mode: a.inst.meta.mode, nodeId: a.nodeId, sendKey }),
        type: decision.result === 'block' ? 'send.blocked' : 'send.skipped',
        occurredAt: a.now,
        data: { decision, replay, ...(bandit ? { bandit } : {}) },
      } as EventInput,
    ],
  };
}

/** Test run: one transaction writes the `dry_run` record and bumps the instance, then the journey carries on. */
async function dryRun(p: {
  a: SendArgs;
  sendKey: string;
  channel: Channel;
  variantId: string;
  lang: Lang;
  slot: string;
  cfg: SendConfig;
  rendered: { subject?: string; text: string };
  decision: DecisionRecord;
  replay: ReplaySnapshot | null;
  price: number;
  ladderPos: number;
  contact: ContactDoc;
  common: Record<string, unknown>;
  bandit: BanditBlock | null;
  /** PR W3: the WhatsApp template a test run would have sent. */
  whatsapp?: { templateId: string; name: string; language: string } | null;
}): Promise<SendOutcome> {
  const { a, sendKey } = p;
  const now = a.now;
  const address = p.channel === 'email' ? p.contact.email ?? '' : p.contact.phoneE164 ?? '';
  const preview = (p.rendered.subject ? `${p.rendered.subject} — ` : '') + p.rendered.text;
  const doc: JourneySendDoc = {
    tenantUserId: a.inst.meta.tenantUserId,
    venueId: a.inst.meta.venueId,
    contactId: a.inst.meta.contactId,
    instanceId: a.inst.id,
    journeyKey: a.inst.meta.journeyKey,
    nodeId: a.nodeId,
    templateVersion: a.inst.meta.templateVersion,
    configVersion: a.inst.meta.configVersion,
    mode: 'test',
    purpose: p.cfg.purpose,
    channel: p.channel,
    ladderPos: p.ladderPos,
    toPointId: p.channel === 'email' ? p.contact.emailPointId : p.contact.phonePointId,
    toMasked: address ? maskDestination(p.channel === 'email' ? 'email' : 'sms', address) : '',
    variantId: p.variantId,
    locale: p.lang,
    slot: p.slot,
    status: 'dry_run',
    provider: null,
    providerMessageId: null,
    errorCode: null,
    errorMessage: null,
    credits: p.cfg.purpose === 'marketing' ? { amount: p.price, ledgerId: null } : null,
    providerCostMinor: null,
    smsSegments: null,
    shortCodes: [],
    content: { ...(p.rendered.subject ? { subject: p.rendered.subject } : {}), preview: preview.slice(0, 280), bodyHash: sha256Hex(p.rendered.text).slice(0, 32) },
    engagement: { deliveredAt: null, openedAt: null, firstClickAt: null, clicks: 0, repliedAt: null },
    attribution: null,
    decision: p.decision,
    replay: p.replay,
    ...(p.bandit ? { bandit: p.bandit } : {}),
    dispatchLease: null,
    createdAt: new Date(now),
    sentAt: null,
    updatedAt: new Date(now),
    expireAt: retentionFrom(now),
    schemaVersion: SCHEMA_VERSION,
    ...(p.whatsapp ? { whatsapp: p.whatsapp } : {}),
  };

  const readRev = a.inst.state.rev;
  const ok = await db.runTransaction(async (tx) => {
    const ref = instanceRef(a.inst.id);
    const [snap, sendSnap] = await Promise.all([tx.get(ref), tx.get(db.collection(COL.journeySends).doc(sendKey))]);
    if (!snap.exists || Number(snap.get('rev')) !== readRev || snap.get('status') !== 'active') return false;
    if (sendSnap.exists) return false;
    tx.create(db.collection(COL.journeySends).doc(sendKey), doc);
    tx.update(ref, { rev: readRev + 1, updatedAt: new Date(now) });
    tx.set(eventRef(), eventDoc({ ...(p.common as any), type: 'send.dry_run', occurredAt: now, data: { decision: p.decision, replay: p.replay, ...(p.bandit ? { bandit: p.bandit } : {}) } }));
    return true;
  });
  if (!ok) return { kind: 'conflict' };
  return {
    kind: 'done',
    outcome: 'sent',
    touch: { channel: p.channel, variantId: p.variantId, slot: p.slot, sendKey, purpose: p.cfg.purpose, at: now },
    ladderPos: p.ladderPos,
    revAfter: readRev + 1,
    suppress: false,
    events: [],
  };
}

/** PR W3: a template's wording id — stable while the template is (its name and language never change). */
function waVariantId(t: Pick<StoredTemplate, 'name' | 'language'>): string {
  return `wa:${t.name}:${t.language}`;
}

/** PR W3: what the engine renders and sends for one approved template (+ the venue's picture for an image template). */
function waContentOf(t: StoredTemplate, image: { url: string } | null): WaTemplateContent {
  const index = t.meta?.buttons?.findIndex((b) => b.type === 'URL') ?? -1;
  return {
    kind: 'wa_template',
    templateId: t.id,
    name: t.name,
    language: t.language,
    source: { body: t.source!.body, footer: t.source!.footer ?? null },
    compiled: { params: t.compiled!.params, button: t.compiled!.button },
    buttonIndex: index >= 0 ? index : 0,
    headerImage: headerOf(t.compiled) && image ? { link: image.url } : null,
  };
}

/** PR W3: the template on the send record. */
function waRecordOf(t: Pick<StoredTemplate, 'name' | 'language'> & ({ id: string } | { templateId: string })): { templateId: string; name: string; language: string } {
  return { templateId: 'templateId' in t ? t.templateId : t.id, name: t.name, language: t.language };
}
