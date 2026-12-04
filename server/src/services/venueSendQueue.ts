/**
 * Venue automation sends that are never lost (2026-12-03).
 *
 * The per-venue Wi-Fi event messages (`CaptivePortal_EntityMarketing`) used to
 * lose a message in two ways:
 *  - a delayed WhatsApp message waited in a `setTimeout` inside the API process,
 *    so a restart or deploy during the wait dropped it;
 *  - a provider error (Meta, Twilio, Brevo) was only logged, and it also stopped
 *    the guest's remaining messages in that loop.
 *
 * Now every send goes through `deliverVenueSend`:
 *  - a WhatsApp message with a delay becomes a task in the Adaptive work queue
 *    (`CaptivePortal_JourneyTasks`, kind `venue_send`), due when it should go out;
 *    the adaptive-worker sends it. SMS and email keep the provider's own scheduling
 *    (Twilio / Brevo hold the delay), as before;
 *  - a send that fails for a reason that may pass (network, rate limit, provider
 *    down) is queued for a retry with backoff (30 s … 1 h, 8 tries);
 *  - a send the provider refuses for good (bad number, STOP, template problem)
 *    is written to its Marketing doc as `failed` with the reason, not retried;
 *  - a queued send more than 24 h late is written as `expired`, never sent.
 *
 * The Marketing doc of a queued send says `queued` until it goes out, so the
 * owner's numbers and support can see it. Credits are admitted by the caller as
 * before and charged only once the provider accepts the message. The guest's
 * address sits in `payload.guest`, which the queue deletes when the task ends.
 */

import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../firebase';
import { firestoreScheduler } from '../adaptive/queue/firestoreQueue';
import { scheduleSms } from './twilio';
import { sendEmail } from './brevo';
import { sendWhatsAppTemplate, type WhatsAppTemplateComponent } from './whatsapp';
import { isTransientSendError } from './venueSendRules';
import {
  chargeVenueMarketingMessage,
  openVenueMarketingBudget,
  type VenueMarketingBudget,
} from './venueMarketingCredits';

const MARKETING = 'CaptivePortal_Marketing';

export const VENUE_SEND_TASK = 'venue_send' as const;
/** A queued send this late is not sent any more ("how was your visit?" days later reads wrong). */
export const VENUE_SEND_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const VENUE_SEND_MAX_ATTEMPTS = 8;
/** The first retry of a send that failed inline. */
const FIRST_RETRY_MS = 30_000;

export { isTransientSendError };

export type VenueSendChannel = 'sms' | 'email' | 'whatsapp';

export interface VenueSendJob {
  channel: VenueSendChannel;
  /** The pre-allocated `CaptivePortal_Marketing` doc id (also the credit debit's send id). */
  marketingDocId: string;
  venueId: string;
  tenantUserId: string;
  wifiGuestId: string;
  /** Phone (E.164) or email address. */
  to: string;
  /** When the guest should get it (epoch ms). */
  sendAtMs: number;
  /** Credits admitted for it; charged once the provider accepts. */
  cost: number;
  sms?: { content: string };
  email?: { subject: string; body: string; unsubscribeUrl?: string };
  whatsapp?: { templateName: string; languageCode: string; components?: WhatsAppTemplateComponent[] };
  /** Log prefix, e.g. `[WHATSAPP]` or `[SOCIAL_WIFI/WA]`. */
  logTag: string;
}

export type DeliverOutcome = 'sent' | 'queued' | 'failed' | 'skipped';

/** Provider id field on the Marketing doc, and the status a send gets once the provider has it. */
const ACCEPTED: Record<VenueSendChannel, { idField: string; status: string }> = {
  sms: { idField: 'messageSid', status: 'scheduled' },
  email: { idField: 'messageId', status: 'scheduled' },
  whatsapp: { idField: 'wamid', status: 'sent' },
};

function errorText(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown };
  const code = e?.code !== undefined && e?.code !== null ? `${String(e.code)}: ` : '';
  return `${code}${String(e?.message ?? err)}`.slice(0, 500);
}

// ── Sending ───────────────────────────────────────────────────────────────────

/** Hands the message to its provider; returns the provider id, or null when the provider isn't set up. */
async function hand(job: VenueSendJob, nowMs: number): Promise<string | null> {
  const delayMinutes = Math.max(0, Math.round((job.sendAtMs - nowMs) / 60_000));
  if (job.channel === 'sms') return scheduleSms(job.to, job.sms?.content ?? '', delayMinutes);
  if (job.channel === 'email') {
    const m = job.email ?? { subject: '', body: '' };
    return sendEmail(job.to, m.subject, m.body, delayMinutes, m.unsubscribeUrl || undefined);
  }
  const w = job.whatsapp ?? { templateName: '', languageCode: '' };
  return sendWhatsAppTemplate(job.to, {
    templateName: w.templateName,
    languageCode: w.languageCode,
    components: w.components,
    delayMinutes,
  });
}

async function charge(job: VenueSendJob, budget: VenueMarketingBudget | null): Promise<void> {
  if (job.cost <= 0 || !job.tenantUserId) return;
  const b = budget ?? (await openVenueMarketingBudget(job.tenantUserId).catch(() => null));
  if (!b) return;
  await chargeVenueMarketingMessage(b, {
    sendId: job.marketingDocId,
    channel: job.channel,
    cost: job.cost,
    smsContent: job.channel === 'sms' ? job.sms?.content : undefined,
  });
}

function markDoc(marketingDocId: string, data: Record<string, unknown>): Promise<unknown> {
  return db
    .collection(MARKETING)
    .doc(marketingDocId)
    .set({ ...data, statusUpdatedAt: FieldValue.serverTimestamp() }, { merge: true })
    .catch((err) => console.error('[VENUE SEND] Marketing doc write failed:', marketingDocId, err?.message || err));
}

/** Plain JSON for the task payload (Firestore refuses `undefined`). */
function payloadOf(job: VenueSendJob): Record<string, unknown> {
  const { to, ...rest } = job;
  return { ...JSON.parse(JSON.stringify(rest)), guest: { to } };
}

async function queue(job: VenueSendJob, dueAtMs: number, record: Record<string, unknown> | null, lastError: string | null): Promise<void> {
  await firestoreScheduler.schedule({
    dedupeKey: `${VENUE_SEND_TASK}:${job.marketingDocId}`,
    kind: VENUE_SEND_TASK,
    dueAt: dueAtMs,
    payload: payloadOf(job),
    tenantUserId: job.tenantUserId || null,
    venueId: job.venueId,
    maxAttempts: VENUE_SEND_MAX_ATTEMPTS,
  });
  await markDoc(job.marketingDocId, {
    ...(record ?? {}),
    deliveryStatus: 'queued',
    queuedUntil: new Date(dueAtMs).toISOString(),
    ...(lastError ? { deliveryError: lastError } : {}),
  });
}

/**
 * Send one venue automation message now (or queue it), from the API.
 *
 * `record` is the Marketing doc as the caller wants it stored (analytics fields);
 * the provider id, status and times are added here. Never throws: a failure is
 * queued for a retry or written as `failed`.
 */
export async function deliverVenueSend(
  job: VenueSendJob,
  opts: { budget: VenueMarketingBudget | null; record: Record<string, unknown>; nowMs?: number },
): Promise<DeliverOutcome> {
  const nowMs = opts.nowMs ?? Date.now();
  const base = {
    ...opts.record,
    sendAt: new Date(job.sendAtMs).toISOString(),
    scheduledAt: FieldValue.serverTimestamp(),
  };

  // Meta has no scheduling: a delayed WhatsApp message waits in the queue, not in memory.
  if (job.channel === 'whatsapp' && job.sendAtMs > nowMs + 1_000) {
    try {
      await queue(job, job.sendAtMs, base, null);
      console.log('%s Queued msg for wifi guest %s until %s', job.logTag, job.wifiGuestId, new Date(job.sendAtMs).toISOString());
      return 'queued';
    } catch (err) {
      // The queue itself is unreachable: better early than never.
      console.error('%s Queueing failed, sending now instead:', job.logTag, (err as Error)?.message || err);
    }
  }

  try {
    const id = await hand(job, nowMs);
    if (!id) return 'skipped'; // provider not configured (local/dev): as before, nothing recorded
    await charge(job, opts.budget);
    const accepted = ACCEPTED[job.channel];
    await markDoc(job.marketingDocId, { ...base, [accepted.idField]: id, deliveryStatus: accepted.status });
    console.log('%s Handed msg for wifi guest %s to the provider, id=%s', job.logTag, job.wifiGuestId, id);
    return 'sent';
  } catch (err) {
    const why = errorText(err);
    if (!isTransientSendError(err)) {
      console.warn('%s Provider refused msg for wifi guest %s: %s', job.logTag, job.wifiGuestId, why);
      await markDoc(job.marketingDocId, { ...base, deliveryStatus: 'failed', deliveryError: why });
      return 'failed';
    }
    try {
      await queue(job, nowMs + FIRST_RETRY_MS, base, why);
      console.warn('%s Send failed, retry queued for wifi guest %s: %s', job.logTag, job.wifiGuestId, why);
      return 'queued';
    } catch (qErr) {
      console.error('%s Send failed and the retry could not be queued:', job.logTag, why, (qErr as Error)?.message || qErr);
      await markDoc(job.marketingDocId, { ...base, deliveryStatus: 'failed', deliveryError: why });
      return 'failed';
    }
  }
}

/**
 * The worker's side: one `venue_send` task. Throws for a failure worth another
 * try (the queue retries with backoff); returns once the message went out, was
 * refused for good, expired, or was already sent by an earlier attempt.
 */
export async function runVenueSendTask(
  payload: Record<string, unknown>,
  ctx: { nowMs: number; attempts: number; maxAttempts: number },
): Promise<'sent' | 'already_sent' | 'failed' | 'expired' | 'skipped'> {
  const guest = (payload.guest ?? {}) as { to?: unknown };
  const job = { ...(payload as unknown as VenueSendJob), to: String(guest.to ?? '') };
  const accepted = ACCEPTED[job.channel];
  if (!accepted || !job.marketingDocId) return 'skipped';

  const doc = await db.collection(MARKETING).doc(job.marketingDocId).get();
  if (doc.exists && doc.get(accepted.idField)) return 'already_sent'; // an earlier attempt got through

  if (!job.to) {
    await markDoc(job.marketingDocId, { deliveryStatus: 'failed', deliveryError: 'no address on the queued send' });
    return 'failed';
  }
  if (ctx.nowMs > job.sendAtMs + VENUE_SEND_EXPIRE_MS) {
    await markDoc(job.marketingDocId, { deliveryStatus: 'expired', deliveryError: 'not sent: more than 24 h late' });
    console.warn('%s Queued msg for wifi guest %s expired (more than 24 h late)', job.logTag, job.wifiGuestId);
    return 'expired';
  }

  let id: string | null;
  try {
    id = await hand(job, ctx.nowMs);
  } catch (err) {
    const why = errorText(err);
    const last = ctx.attempts >= ctx.maxAttempts;
    if (!isTransientSendError(err) || last) {
      await markDoc(job.marketingDocId, { deliveryStatus: 'failed', deliveryError: last && isTransientSendError(err) ? `gave up after ${ctx.attempts} tries: ${why}` : why });
      console.warn('%s Queued msg for wifi guest %s failed: %s', job.logTag, job.wifiGuestId, why);
      return 'failed';
    }
    await markDoc(job.marketingDocId, { deliveryStatus: 'queued', deliveryError: why });
    throw new Error(`venue send ${job.marketingDocId}: ${why}`);
  }
  if (!id) {
    await markDoc(job.marketingDocId, { deliveryStatus: 'failed', deliveryError: `${job.channel} provider not configured on the worker` });
    return 'skipped';
  }
  await charge(job, null);
  await markDoc(job.marketingDocId, { [accepted.idField]: id, deliveryStatus: accepted.status, deliveryError: FieldValue.delete(), sentAt: new Date(ctx.nowMs).toISOString() });
  console.log('%s Queued msg for wifi guest %s sent, id=%s', job.logTag, job.wifiGuestId, id);
  return 'sent';
}
