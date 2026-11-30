/**
 * Routing events (04-engine-runtime §2.3) and the visit-end fallback.
 *
 * `wifi.connected` → who is this (contact + consent) → which visit → a new visit
 * wakes the guest's running journeys (a revisit can redeem the A1 offer) and
 * starts the journeys it triggers → at an Airbnb venue, the guest may be linked to
 * the booking they're staying in → the 3 h "visit ended" fallback is (re)armed.
 * `stay.changed` / `stay.cancelled` go to that stay's running journeys.
 * Every step is safe to repeat: re-running a task after a crash can't double
 * anything (deterministic ids, remembered connect ids, idempotent enrolment).
 */

import { db } from '../../firebase';
import { COL } from '../store/collections';
import type { ContactDoc, VisitDoc } from '../store/engineTypes';
import type { EngineEvent, RunMode } from '../core/runtime/types';
import { eventIdFor } from '../core/runtime/ids';
import { HOUR_MS, durationMs } from '../core/runtime/time';
import { normalizeE164, normalizeEmail } from '../../services/phone';
import { LANGS, type Lang } from '../core/constants';
import { resolveContact, venueScope } from '../identity/resolve';
import { recordConnect, revisitGapHours } from '../identity/visits';
import { contactPointId, identityReady } from '../identity/key';
import { firestoreScheduler } from '../queue/firestoreQueue';
import { accountLiveSince, venueModeFor, type EngineSettings } from '../store/engineSettings';
import { tsMs } from '../store/time';
import { appendEvent, loadEvent } from './events';
import { enabledJourneys, loadContact, loadVenueContext, type VenueContext } from './context';
import { enrolForEvent, startNextQueued, type VisitFacts } from './enrol';
import { deliverEvent } from './advance';
import { fromDoc } from './instanceStore';
import { dayKey, raiseAlert } from './alerts';
import { handleStayEvent, handleStayRelinked, handleStayUnlinked, linkStayOnConnect } from '../stays/link';
import { attributeReferral } from '../referrals/store';
import { parseDeviceTimeZone } from '../core/runtime/deviceTz';

export interface RouteEnv {
  now: number;
  settings: EngineSettings;
  workerId: string;
}

interface GuestPayload {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  phoneCountryCode?: string | null;
  phoneE164?: string | null;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  /** The splash's Birthday month answer of this connect (1–12). */
  birthdayMonth?: number | null;
  /** PR A7: the code a friend typed on the splash ("Code from a friend"), as typed. */
  friendCode?: string | null;
  /** The IANA zone the guest's phone reported on the splash (checked again here). */
  timezone?: string | null;
}

/** A whole month 1–12, else null. */
function monthOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 12 ? v : null;
}

export async function routeEvent(
  payload: { eventId: string; guest?: GuestPayload; requeue?: { journeyKey: string } },
  env: RouteEnv,
): Promise<void> {
  const event = await loadEvent(payload.eventId);
  if (!event) return;
  // PR A7: a start that waited for an open run of this journey (`reentry.queue`), now its turn.
  if (payload.requeue?.journeyKey) return startForContactEvent(event, env, payload.requeue.journeyKey);
  if (event.type === 'wifi.connected') return handleConnect(event, payload.guest ?? {}, env);
  // PR A7: a friend used a regular's code — starts (or queues) the regular's friend reward.
  if (event.type === 'referral.joined') return startForContactEvent(event, env);
  // A booking's dates changed or it was cancelled (stays/sync.ts): to that stay's journeys.
  if (event.type === 'stay.changed' || event.type === 'stay.cancelled') return handleStayEvent(event, env, mustDeliver);
  // The owner unlinked a person from a stay (PR D): their stay journeys end.
  if (event.type === 'stay.unlinked') return handleStayUnlinked(event, env, mustDeliver);
  if (event.type === 'stay.relinked') return handleStayRelinked(event, env, mustDeliver);
  // Events tied to one journey (message.*, ratings): the task retries if the journey is busy.
  if (event.instanceId) mustDeliver(await deliverEvent(event.instanceId, event, env));
}

/**
 * A guest's own event that starts journeys (PR A7: `referral.joined`), for every switched-on
 * journey it triggers or — a queued start — only the one named. The venue's mode when it happened
 * decides test / live, as for a visit; nothing while that was off.
 */
async function startForContactEvent(event: EngineEvent, env: RouteEnv, onlyJourney?: string): Promise<void> {
  if (!event.venueId || !event.contactId) return;
  const ctx = await loadVenueContext(event.venueId);
  const started = ctx ? await startContactJourneys(ctx, event, env, onlyJourney) : 0;
  // A queued start that can't begin now (switched off, no consent, the venue off…) gives its turn
  // to the next one waiting, so the rest of the queue never sticks without a run to end.
  if (onlyJourney && started === 0) await startNextQueued({ contactId: event.contactId, venueId: event.venueId, journeyKey: onlyJourney, tenantUserId: ctx?.tenantUserId ?? null, now: env.now });
}

async function startContactJourneys(ctx: VenueContext, event: EngineEvent, env: RouteEnv, onlyJourney?: string): Promise<number> {
  if (!ctx.marketing) return 0;
  const mode = venueModeFor(env.settings, ctx.adaptive, event.occurredAt);
  if (mode === 'off') return 0;
  const contact = await loadContact(event.contactId!);
  if (!contact || contact.status !== 'active') return 0;
  const created = await enrolForEvent({ ctx, who: { contactId: event.contactId!, networkId: contact.networkId, contact }, event, mode, visit: null, now: env.now, onlyJourney });
  return created.length;
}

/** A journey that stayed busy through the retries: fail the task so it is tried again, never drop the event. */
export function mustDeliver(r: { status: string }): void {
  if (r.status === 'retry') throw new Error('journey busy — the event will be delivered again');
}

function asLang(value: unknown): Lang | null {
  return typeof value === 'string' && (LANGS as readonly string[]).includes(value) ? (value as Lang) : null;
}

function digitsOf(value: string): string {
  return String(value ?? '').replace(/\D/g, '');
}

type OptOutFlag = 'smsOptOut' | 'whatsappOptOut';
const FLAGGED_TTL_MS = 5 * 60_000;
const FLAGGED_MAX = 5000;
const flaggedCache = new Map<OptOutFlag, { forms: string[][]; at: number }>();

/**
 * The digit forms of every guest doc an old STOP flagged, read once per 5 minutes.
 * STOPs are rare, so the set is small. Forms per doc: code + number as typed, the
 * same without a trunk 0, and the number alone — typed numbers can hold spaces,
 * a leading 0 or the country code twice, which no exact query can match.
 */
async function flaggedForms(flag: OptOutFlag): Promise<string[][]> {
  const hit = flaggedCache.get(flag);
  if (hit && Date.now() - hit.at < FLAGGED_TTL_MS) return hit.forms;
  const snap = await db.collection(COL.guests).where(flag, '==', true).select('phone', 'phoneCountryCode').limit(FLAGGED_MAX).get();
  if (snap.size >= FLAGGED_MAX) console.warn(`[ADAPTIVE] more than ${FLAGGED_MAX} guest docs carry ${flag} — only the first ${FLAGGED_MAX} are checked`);
  const forms = snap.docs.map((d) => {
    const cc = digitsOf(String(d.get('phoneCountryCode') ?? ''));
    const typed = digitsOf(String(d.get('phone') ?? ''));
    return Array.from(new Set([cc + typed, cc + typed.replace(/^0+/, ''), typed.replace(/^0+/, '')])).filter((f) => f.length >= 7);
  });
  flaggedCache.set(flag, { forms, at: Date.now() });
  return forms;
}

/**
 * Old STOP flags (services/optOut.ts) sit on the guest docs that existed when the
 * STOP arrived — `phoneE164` is only on docs written since July 2026. So: a fresh
 * query for flagged docs with this `phoneE164`, and the cached flagged set compared
 * by digits the way optOut.ts matched them (equal, or one ends with the other).
 * When unsure, stop: a false match only withholds SMS.
 */
async function legacyPhoneStops(phoneE164: string): Promise<{ sms: boolean; whatsapp: boolean }> {
  const digits = digitsOf(phoneE164);
  const flagged = async (flag: OptOutFlag): Promise<boolean> => {
    const byE164 = await db.collection(COL.guests).where('phoneE164', '==', phoneE164).where(flag, '==', true).limit(1).get();
    if (!byE164.empty) return true;
    return (await flaggedForms(flag)).some((forms) => forms.some((f) => f === digits || digits.endsWith(f) || f.endsWith(digits)));
  };
  const [sms, whatsapp] = await Promise.all([flagged('smsOptOut'), flagged('whatsappOptOut')]);
  return { sms, whatsapp };
}

/** For tests. */
export function __clearLegacyCaches(): void {
  flaggedCache.clear();
}

/** The address as typed plus its common capitalisations (Firestore matches case-sensitively). */
function emailCasings(email: string, typed: string[]): string[] {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const capParts = (s: string) => s.split(/([._-])/).map(cap).join('');
  const locals = [local, cap(local), capParts(local), local.toUpperCase()];
  const domains = [domain, cap(domain), domain.toUpperCase()];
  const out = new Set<string>(typed);
  out.add(email);
  for (const l of locals) for (const d of domains) out.add(`${l}@${d}`);
  return Array.from(out).slice(0, 30);
}

/**
 * Old email unsubscribes (routes/unsubscribe.ts) flag the one guest doc the link
 * was for — there is one per email (as typed) and access point. The page promised
 * "no more marketing emails from this venue", so a flag on any of this address's
 * docs at one of this venue's access points counts. Docs keep the address as typed
 * and Firestore can't match case-insensitively, so the common capitalisations are
 * asked for; an unusual one (e.g. "aNNa@x.ch") can still be missed.
 */
async function legacyEmailUnsubscribed(typed: Array<string | null | undefined>, email: string, venueId: string): Promise<boolean> {
  const values = emailCasings(email, typed.map((t) => String(t ?? '').trim()).filter((v) => v.length > 0));
  const snap = await db.collection(COL.guests).where('email', 'in', values).where('unsubscribed', '==', true).limit(20).get();
  const apIds = Array.from(new Set(snap.docs.map((d) => d.get('captivePortalAccessPointId')).filter((id): id is string => typeof id === 'string' && id.length > 0)));
  if (!apIds.length) return false;
  const aps = await db.getAll(...apIds.map((id) => db.collection(COL.accessPoints).doc(id)));
  return aps.some((ap) => ap.get('venueId') === venueId);
}

/** Did this login happen before the account forgot the person (`forgottenAt` on their points)? */
async function loginBeforeForget(tenantUserId: string, email: string | null, phoneE164: string | null, occurredAt: number): Promise<boolean> {
  const ids = [email ? contactPointId('email', email) : null, phoneE164 ? contactPointId('phone', phoneE164) : null].filter((id): id is string => id !== null);
  const points = await db.getAll(...ids.map((id) => db.collection(COL.contactPoints).doc(id)));
  return points.some((p) => {
    const at = tsMs((p.get('forgottenAt') as Record<string, unknown> | undefined)?.[tenantUserId]);
    return at !== null && occurredAt <= at;
  });
}

async function handleConnect(event: EngineEvent, guest: GuestPayload, env: RouteEnv): Promise<void> {
  const venueId = event.venueId;
  const guestId = String(event.data.guestId ?? '');
  if (!venueId || !guestId) return;
  if (!identityReady()) throw new Error('identity key missing (GUEST_OTP_PEPPER)');

  const ctx = await loadVenueContext(venueId);
  if (!ctx || (!ctx.marketing && !ctx.utility)) return;
  // Launch off — or the venue still waits for the owner's Start sending (PR D): nothing new
  // starts, and nothing is recorded (judged at the time of the connect: nobody from before
  // the click is backfilled).
  const mode = venueModeFor(env.settings, ctx.adaptive, event.occurredAt);
  if (mode === 'off') return;

  const guestSnap = await db.collection(COL.guests).doc(guestId).get();
  const g = (guestSnap.data() ?? {}) as Record<string, any>;
  const email = normalizeEmail(guest.email ?? g.email ?? '');
  const phoneE164 = guest.phoneE164 ?? g.phoneE164 ?? normalizeE164(guest.phoneCountryCode ?? g.phoneCountryCode ?? '', guest.phone ?? g.phone ?? '');
  if (!email && !phoneE164) return; // nothing to reach this guest on
  // Remove guest (erase step 2): a login from before the owner forgot this person is dropped, so
  // a late retry can't bring them back. A login after it is a new guest.
  if (await loginBeforeForget(ctx.tenantUserId, email, phoneE164, event.occurredAt)) return;

  const [stops, emailUnsubscribed] = await Promise.all([
    phoneE164 ? legacyPhoneStops(phoneE164) : { sms: false, whatsapp: false },
    email ? legacyEmailUnsubscribed([guest.email, g.email], email, venueId) : false,
  ]);
  const freshMonth = monthOf(guest.birthdayMonth);
  const savedMonth = monthOf(g.birthdayMonth);
  const resolved = await resolveContact({
    tenantUserId: ctx.tenantUserId,
    venueId,
    guestId,
    email,
    phoneE164,
    firstName: guest.firstName ?? g.firstName ?? null,
    lastName: guest.lastName ?? g.lastName ?? null,
    lang: asLang(event.data.lang) ?? asLang(g.language),
    consentGiven: event.data.consentGiven === true,
    // An explicit "I don't want to stay in touch" (not a hidden consent step): takes back a yes given here.
    consentDeclined: event.data.consentAsked === true && event.data.consentGiven !== true,
    // The words the guest said yes or no to, as hashed on the guest record (task #204 item 5).
    consentTextHash: typeof event.data.consentTextHash === 'string' ? event.data.consentTextHash : null,
    emailVerified: Boolean(guest.emailVerified || g.emailVerified),
    // Only this request's own check: the guest doc's flag isn't tied to a number,
    // and a reconnect can change the number under it. A contact keeps a flag it
    // earned earlier for the same number (resolve.ts).
    phoneVerified: Boolean(guest.phoneVerified),
    // This connect's answer replaces the profile's month; one saved on the guest doc earlier
    // (e.g. before the venue turned Adaptive on) only fills a profile that has none.
    birthdayMonth: freshMonth !== null
      ? { month: freshMonth, fresh: true }
      : savedMonth !== null ? { month: savedMonth, fresh: false } : null,
    deviceTimezone: parseDeviceTimeZone(guest.timezone),
    legacy: {
      smsStop: stops.sms || g.smsOptOut === true,
      whatsappStop: stops.whatsapp || g.whatsappOptOut === true,
      emailUnsubscribed: g.unsubscribed === true || emailUnsubscribed,
    },
    occurredAt: event.occurredAt,
    sourceEventId: event.id,
  });

  const visit = await recordConnect({
    tenantUserId: ctx.tenantUserId,
    venueId,
    contactId: resolved.contactId,
    guestId,
    apId: (event.data.apId as string) ?? null,
    connectEventId: event.id,
    occurredAt: event.occurredAt,
    gapHours: await revisitGapHours(),
    mode,
  });

  const loaded = await loadContact(resolved.contactId);
  if (!loaded) return;
  // A login after the owner's "Cancel journeys" lifts it (a connect from before it doesn't).
  const contact = await liftJourneysCancelled(resolved.contactId, loaded, event.occurredAt);

  // Sign-up breaker: an unusual burst of NEW people at one access point starts no
  // journeys for the rest of that hour (their contact and visit are still kept).
  const apId = typeof event.data.apId === 'string' ? event.data.apId : null;
  // "New" = first seen by this connect (also on a retried task, where `created` is false).
  const isNew = resolved.created || tsMs(contact.firstSeenAt) === event.occurredAt;
  const tripped = isNew && apId ? await signupBreakerTripped(ctx, apId, resolved.contactId, event.occurredAt, env) : false;

  // A connect handled long after it happened (the worker was stopped) still updates
  // the guest's record, but starts nothing — no welcome hours after the visit.
  const fresh = env.now - event.occurredAt <= env.settings.safety.staleAfterHours * HOUR_MS;

  if (visit.isNew) {
    const started: EngineEvent = {
      id: eventIdFor('engine', `visit:${visit.visitId}:started`),
      type: 'visit.started',
      occurredAt: event.occurredAt,
      venueId,
      contactId: resolved.contactId,
      // `reachable` (the owner dashboard's capture rate): after this login the guest can get offers
      // from this venue — a yes on file for it on at least one channel.
      data: { visitId: visit.visitId, visitNumber: visit.visitNumber, isFirstVisit: visit.isFirstVisit, isRevisit: visit.isRevisit, guestId, reachable: Object.values(contact.marketingConsent?.[venueScope(venueId)] ?? {}).some((c) => c?.state === 'granted') },
    };
    await appendEvent(
      { type: started.type, occurredAt: started.occurredAt, tenantUserId: ctx.tenantUserId, venueId, contactId: resolved.contactId, guestId, data: started.data },
      started.id,
    );
    if (visit.isRevisit) await wakeRunningJourneys(ctx, resolved.contactId, started, env);
    const visitFacts: VisitFacts = { visitId: visit.visitId, visitNumber: visit.visitNumber, isFirstVisit: visit.isFirstVisit, isRevisit: visit.isRevisit };
    if (tripped) console.warn('[ADAPTIVE] sign-up breaker tripped — no journeys started:', apId);
    else if (fresh) await enrolForEvent({ ctx, who: { contactId: resolved.contactId, networkId: resolved.networkId, contact }, event: started, mode, visit: visitFacts, now: env.now });
    else console.warn('[ADAPTIVE] connect handled late — no journeys started:', event.id);
    // PR A7: a friend's code typed on the splash counts once the friend is known — a first visit
    // here, someone else's code, the first 3 friends (referrals/store.ts). Not for a tripped breaker.
    if (guest.friendCode && !tripped) {
      await attributeReferral({
        raw: guest.friendCode,
        tenantUserId: ctx.tenantUserId,
        venueId,
        friendContactId: resolved.contactId,
        friendGuestId: guestId,
        isFirstVisit: visit.isFirstVisit,
        visitId: visit.visitId,
        at: event.occurredAt,
        mode,
      });
    }
    // Why nothing started, for the guest's timeline and "explain this guest" (PR D). Not counted in the numbers.
    if (tripped || !fresh) {
      await appendEvent(
        {
          type: 'journey.not_started',
          occurredAt: event.occurredAt,
          tenantUserId: ctx.tenantUserId,
          venueId,
          contactId: resolved.contactId,
          guestId,
          mode,
          data: { reason: tripped ? 'signup_breaker' : 'late_connect', visitId: visit.visitId },
        },
        eventIdFor('engine', `visit:${visit.visitId}:not_started`),
      );
    }
  }

  // Airbnb stays: every fresh connect (not only a new visit) can link the guest to the
  // booking they're staying in (stays/link.ts) — never a tripped or late one.
  if (!tripped && fresh) await linkStayOnConnect({ ctx, contactId: resolved.contactId, guestId, at: event.occurredAt, mode, now: env.now });

  await armVisitEnd(ctx, resolved.contactId, visit.visitId, visit.lastSeenAt);
}

function isAlreadyExists(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  return e?.code === 6 || /ALREADY_EXISTS/i.test(String(e?.message));
}

/**
 * The owner's "Cancel journeys" holds the guest until their next Wi-Fi login: this login lifts it
 * when it happened after the cancel (a connect queued from before the cancel doesn't).
 */
async function liftJourneysCancelled(contactId: string, contact: ContactDoc, connectedAt: number): Promise<ContactDoc> {
  const held = tsMs(contact.journeysCancelled?.at);
  if (held === null || connectedAt <= held) return contact;
  const ref = db.collection(COL.contacts).doc(contactId);
  // Only the hold this login came after: a cancel made meanwhile stands.
  const lifted = await db.runTransaction(async (tx) => {
    const fresh = tsMs((await tx.get(ref)).get('journeysCancelled.at'));
    if (fresh !== null && connectedAt <= fresh) return false;
    if (fresh !== null) tx.update(ref, { journeysCancelled: null });
    return true;
  });
  return lifted ? { ...contact, journeysCancelled: null } : contact;
}

/**
 * Sign-up breaker: an access point has `maxNewContactsPerApPerHour` places an hour
 * (docs `signups/0`, `signups/1`, …), each created once by the new person whose
 * task claims it first — never more, however many tasks run at once or in what
 * order. (Not by arrival: a later guest's journeys may have started before an
 * earlier guest's task runs.) No shared counter to fight over in a burst: a task
 * that loses a place tries the next, and once all are taken the rest only read.
 * A retried task finds the place it holds. True when this person got no place
 * (and HeidiFi is alerted, once a day per AP).
 */
async function signupBreakerTripped(ctx: VenueContext, apId: string, contactId: string, at: number, env: RouteEnv): Promise<boolean> {
  const hour = new Date(at).toISOString().slice(0, 13).replace(/\D/g, '');
  const places = db.collection(COL.breakers).doc(`${apId}_${hour}`).collection('signups');
  const limit = env.settings.safety.maxNewContactsPerApPerHour;
  const [held, taken] = await Promise.all([places.where('contactId', '==', contactId).limit(1).get(), places.count().get()]);
  if (!held.empty) return false;
  // Places are claimed in order, so the first `taken` are gone; a race loses one and tries the next.
  for (let n = taken.data().count; n < limit; n += 1) {
    const place = places.doc(String(n));
    try {
      await place.create({ contactId, at: new Date(at), apId, venueId: ctx.venueId, expireAt: new Date(at + 2 * 24 * HOUR_MS) });
      return false;
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      if ((await place.get()).get('contactId') === contactId) return false; // the same task running twice
    }
  }
  await raiseAlert({
    kind: 'signup_breaker',
    dedupeKey: `signup:${apId}:${dayKey(at, ctx.tz)}`,
    audience: 'heidifi',
    tenantUserId: ctx.tenantUserId,
    venueId: ctx.venueId,
    subject: `Adaptive: sign-up burst at ${ctx.venueName || ctx.venueId}`,
    text: `More than ${limit} new guests signed up in one hour at access point ${apId} (${ctx.venueName || ctx.venueId}). New guests there start no journeys for the rest of the hour. Check for fake sign-ups.`,
  });
  return true;
}

/**
 * A new visit wakes the guest's running journeys at this venue. If A1's offer is
 * still valid, the revisit also counts as `offer.redeemed` (no codes yet).
 */
async function wakeRunningJourneys(ctx: VenueContext, contactId: string, started: EngineEvent, env: RouteEnv): Promise<void> {
  const snap = await db.collection(COL.journeyInstances).where('contactId', '==', contactId).where('status', '==', 'active').get();
  for (const doc of snap.docs) {
    const inst = fromDoc(doc.id, doc.data() as Record<string, unknown>);
    if (inst.meta.venueId !== ctx.venueId) continue;
    mustDeliver(await deliverEvent(inst.id, started, env));
    const expires = Number(inst.state.vars?.offerExpiresAt);
    if (Number.isFinite(expires) && expires > started.occurredAt && !inst.state.goal) {
      const redeemed: EngineEvent = {
        id: eventIdFor('engine', `redeem:${inst.id}:${started.data.visitId}`),
        type: 'offer.redeemed',
        occurredAt: started.occurredAt,
        venueId: ctx.venueId,
        contactId,
        instanceId: inst.id,
        data: { offerKey: inst.state.vars.offerKey ?? null, redeemedVia: 'revisit_auto', visitId: started.data.visitId },
      };
      await appendEvent(
        { type: redeemed.type, occurredAt: redeemed.occurredAt, tenantUserId: ctx.tenantUserId, venueId: ctx.venueId, contactId, instanceId: inst.id, journeyKey: inst.meta.journeyKey, data: redeemed.data },
        redeemed.id,
      );
      mustDeliver(await deliverEvent(inst.id, redeemed, env));
    }
  }
}

/** Arms (or re-arms after a later connect) the "visit ended" fallback for journeys that start on it. */
async function armVisitEnd(ctx: VenueContext, contactId: string, visitId: string, lastSeenAt: number): Promise<void> {
  let fallbackMs: number | null = null;
  for (const j of await enabledJourneys(ctx)) {
    if (j.definition.entry.trigger.type !== 'visit.ended') continue;
    const f = (j.definition.entry.trigger.config ?? {}).fallbackAfterConnect;
    const ms = typeof f === 'string' ? durationMs(f) : durationMs('3h');
    fallbackMs = fallbackMs === null ? ms : Math.min(fallbackMs, ms);
  }
  if (fallbackMs === null) return;
  await firestoreScheduler.schedule({
    dedupeKey: `visit_end:${visitId}:${lastSeenAt}`,
    kind: 'visit_end',
    dueAt: lastSeenAt + fallbackMs,
    payload: { venueId: ctx.venueId, contactId, visitId, lastSeenAt, dueAt: lastSeenAt + fallbackMs },
    tenantUserId: ctx.tenantUserId,
    venueId: ctx.venueId,
  });
}

/**
 * The fallback fires: if no later connect moved the visit on, tell journeys the
 * visit ended (A2 starts). The visit itself stays open until the revisit gap
 * passes, so a guest back 4 h later is still on the same visit.
 */
export async function handleVisitEnd(
  payload: { venueId: string; contactId: string; visitId: string; lastSeenAt: number; dueAt?: number },
  env: RouteEnv,
): Promise<void> {
  const vSnap = await db.collection(COL.visits).doc(payload.visitId).get();
  const visit = vSnap.data() as VisitDoc | undefined;
  if (!visit || tsMs(visit.lastSeenAt) !== payload.lastSeenAt) return;
  // Handled long after it was due (the worker was stopped): too late for a review ask.
  if (payload.dueAt !== undefined && env.now - payload.dueAt > env.settings.safety.staleAfterHours * HOUR_MS) {
    console.warn('[ADAPTIVE] visit-end fallback handled late — no journeys started:', payload.visitId);
    return;
  }

  const ctx = await loadVenueContext(payload.venueId);
  if (!ctx) return;
  // Judged at the visit's start (PR D): a visit from before the owner's Start sending never
  // starts a journey after it (and no visit exists at a venue while it waits)…
  const startedAt = tsMs(visit.startedAt) ?? payload.lastSeenAt;
  let mode: RunMode | 'off' = venueModeFor(env.settings, ctx.adaptive, startedAt);
  if (mode === 'off') return;
  // …and a visit that started in a test run stays one: its end never starts a live, charged
  // journey after the account went live (a guest keeps the mode they started with).
  if (mode === 'live') {
    if (visit.startMode === 'test') mode = 'test';
    else if (!visit.startMode) {
      // Visits stored before PR D: started before the account went live → a test run.
      const ls = accountLiveSince(env.settings, ctx.tenantUserId);
      if (ls !== null && startedAt < ls) mode = 'test';
    }
  }
  const contact = await loadContact(payload.contactId);
  if (!contact) return;

  const ended: EngineEvent = {
    id: eventIdFor('engine', `visit:${payload.visitId}:ended:${payload.lastSeenAt}`),
    type: 'visit.ended',
    occurredAt: env.now,
    venueId: payload.venueId,
    contactId: payload.contactId,
    data: { visitId: payload.visitId, endSource: 'timeout', dwellMinutes: null, visitNumber: visit.visitNumber },
  };
  await appendEvent(
    { type: ended.type, occurredAt: ended.occurredAt, tenantUserId: ctx.tenantUserId, venueId: payload.venueId, contactId: payload.contactId, data: ended.data },
    ended.id,
  );
  await enrolForEvent({
    ctx,
    who: { contactId: payload.contactId, networkId: contact.networkId, contact },
    event: ended,
    mode,
    visit: { visitId: payload.visitId, visitNumber: visit.visitNumber, isFirstVisit: visit.isFirstVisit, isRevisit: visit.isRevisit },
    now: env.now,
  });
}
