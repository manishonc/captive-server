/**
 * The work queue (04-engine-runtime §3): every future action is a task in
 * `CaptivePortal_JourneyTasks` with a due time, so a restart loses nothing.
 *
 *  - Task ids are hashes of a dedupe key: scheduling the same thing twice is a no-op.
 *  - A worker claims a due task in a transaction (queued → leased, 2-minute lease).
 *  - Done tasks keep `expireAt` (+7 days) for the TTL policy — no hot deletes.
 *  - Failures retry with backoff (30 s … 1 h); after `maxAttempts` → `dead` (admin
 *    view, kept 30 days).
 *  - A guest's raw contact details (`payload.guest`, connect tasks only) are removed
 *    as soon as the task is done or dead.
 *  - A lease that runs out (worker died) is put back in the queue.
 *
 * Behind the `Scheduler` interface, so Cloud Tasks can replace it later.
 */

import { FieldValue, Timestamp, type Transaction, type WriteBatch } from 'firebase-admin/firestore';
import { db } from '../../firebase';
import { COL } from '../store/collections';
import { shardOf, taskIdFor } from '../core/runtime/ids';
import { DAY_MS, HOUR_MS } from '../core/runtime/time';

export type TaskKind =
  | 'event_route'
  | 'node_run'
  | 'visit_end'
  | 'send_sweep'
  | 'signal'
  | 'rollup_venue'
  | 'apply_config_inflight'
  // Airbnb stays (PR C): a calendar feed's 4-hourly poll (or a Sync now), and a stay moment
  | 'stay_poll'
  | 'stay_trigger'
  // The bandit (PR F1): a venue's learner run, and the daily rebuild of the pooled priors
  | 'learn_arms'
  | 'learn_pool'
  // The AI foundation (PR F2a): one agent run (brain/lane.ts runs it outside the claimed batch)
  | 'agent_run'
  // Scan journeys (PR S): a venue's daily scan, and one guest's occasion found by it
  | 'scan_venue'
  | 'scan_trigger'
  // Erase step 3: a removed guest's history deleted, and the admin's sweep for leftovers
  | 'erase_history'
  | 'erase_sweep'
  // The weekly numbers email to an account's owner (Monday 08:00 in the account's zone)
  | 'weekly_email'
  // Venue automation sends (services/venueSendQueue.ts): a delayed WhatsApp message, or a retry
  | 'venue_send';

export const TASK_SCHEMA_VERSION = 1;
export const LEASE_MS = 2 * 60_000;
const DONE_TTL_MS = 7 * DAY_MS;
const DEAD_TTL_MS = 30 * DAY_MS;
const DEFAULT_MAX_ATTEMPTS = 8;

export interface TaskSpec {
  dedupeKey: string;
  kind: TaskKind;
  dueAt: number;
  payload: Record<string, unknown>;
  tenantUserId?: string | null;
  venueId?: string | null;
  maxAttempts?: number;
}

export interface ClaimedTask {
  id: string;
  kind: string;
  dueAt: number;
  attempts: number;
  maxAttempts: number;
  payload: Record<string, unknown>;
  tenantUserId: string | null;
  venueId: string | null;
}

export interface Scheduler {
  /** Same dedupe key twice = no-op. */
  schedule(task: TaskSpec): Promise<string>;
  /** Inside a transaction (all reads must already be done). */
  scheduleInTx(tx: Transaction, task: TaskSpec): string;
  cancel(taskId: string): Promise<void>;
}

const col = () => db.collection(COL.journeyTasks);

function taskDoc(task: TaskSpec, id: string) {
  return {
    kind: task.kind,
    shard: shardOf(id),
    status: 'queued',
    dueAt: new Date(task.dueAt),
    leaseOwner: null,
    leaseUntil: null,
    attempts: 0,
    maxAttempts: task.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    lastError: null,
    payload: { ...task.payload, schemaVersion: TASK_SCHEMA_VERSION },
    tenantUserId: task.tenantUserId ?? null,
    venueId: task.venueId ?? null,
    createdAt: new Date(),
    doneAt: null,
    expireAt: null,
  };
}

function isAlreadyExists(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  return e?.code === 6 || e?.code === 'already-exists' || /ALREADY_EXISTS/i.test(String(e?.message));
}

function toMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Number(value) || 0;
}

export const firestoreScheduler: Scheduler = {
  async schedule(task) {
    const id = taskIdFor(task.dedupeKey);
    try {
      await col().doc(id).create(taskDoc(task, id));
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
    return id;
  },
  scheduleInTx(tx, task) {
    const id = taskIdFor(task.dedupeKey);
    // Dedupe keys carry the instance rev, so inside a commit this id is new; a
    // retried transaction writes the same doc again, which is harmless.
    tx.set(col().doc(id), taskDoc(task, id));
    return id;
  },
  async cancel(taskId) {
    await col()
      .doc(taskId)
      .update({ status: 'cancelled', doneAt: new Date(), expireAt: new Date(Date.now() + DONE_TTL_MS) })
      .catch(() => undefined);
  },
};

/**
 * In a write batch, beside the writes it belongs to: created with them or not at all (erase step 3:
 * the contact's delete and its history erase). Overwrites a task with the same id, so give it a
 * dedupe key no earlier task can have.
 */
export function scheduleInBatch(batch: WriteBatch, task: TaskSpec): string {
  const id = taskIdFor(task.dedupeKey);
  batch.set(col().doc(id), taskDoc(task, id));
  return id;
}

/** Claims up to `limit` due tasks for this worker. `engineNow` may be the sandbox clock. */
export async function claimDue(workerId: string, engineNow: number, limit: number): Promise<ClaimedTask[]> {
  const snap = await col()
    .where('status', '==', 'queued')
    .where('dueAt', '<=', new Date(engineNow))
    .orderBy('dueAt')
    .limit(limit)
    .get();
  const claimed: ClaimedTask[] = [];
  for (const doc of snap.docs) {
    const task = await db
      .runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        if (!fresh.exists || fresh.get('status') !== 'queued') return null;
        const attempts = Number(fresh.get('attempts') || 0) + 1;
        tx.update(doc.ref, { status: 'leased', leaseOwner: workerId, leaseUntil: new Date(Date.now() + LEASE_MS), attempts });
        return {
          id: doc.id,
          kind: String(fresh.get('kind')),
          dueAt: toMs(fresh.get('dueAt')),
          attempts,
          maxAttempts: Number(fresh.get('maxAttempts') || DEFAULT_MAX_ATTEMPTS),
          payload: (fresh.get('payload') || {}) as Record<string, unknown>,
          tenantUserId: (fresh.get('tenantUserId') as string) ?? null,
          venueId: (fresh.get('venueId') as string) ?? null,
        } satisfies ClaimedTask;
      })
      .catch((err) => {
        console.warn('[ADAPTIVE] claim failed:', doc.id, err?.message || err);
        return null;
      });
    if (task) claimed.push(task);
  }
  return claimed;
}

/** Marks a task done — only if this worker still holds its lease. */
export async function completeTask(taskId: string, workerId: string): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = col().doc(taskId);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get('status') !== 'leased' || snap.get('leaseOwner') !== workerId) return;
    const now = Date.now();
    tx.update(ref, { status: 'done', doneAt: new Date(now), expireAt: new Date(now + DONE_TTL_MS), leaseUntil: null, 'payload.guest': FieldValue.delete() });
  });
}

function deadUpdate(lastError: string) {
  const now = Date.now();
  return { status: 'dead', lastError, leaseUntil: null, doneAt: new Date(now), expireAt: new Date(now + DEAD_TTL_MS), 'payload.guest': FieldValue.delete() };
}

/** Retry with backoff, or `dead` after the last attempt. */
export async function failTask(taskId: string, workerId: string, error: string, engineNow: number): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = col().doc(taskId);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get('status') !== 'leased' || snap.get('leaseOwner') !== workerId) return;
    const attempts = Number(snap.get('attempts') || 1);
    const max = Number(snap.get('maxAttempts') || DEFAULT_MAX_ATTEMPTS);
    const lastError = error.slice(0, 500);
    if (attempts >= max) {
      tx.update(ref, deadUpdate(lastError));
      return;
    }
    const backoff = Math.min(HOUR_MS, 30_000 * 2 ** (attempts - 1));
    tx.update(ref, { status: 'queued', lastError, leaseOwner: null, leaseUntil: null, dueAt: new Date(engineNow + backoff) });
  });
}

/**
 * Puts a task back without counting an attempt — for a task kind this worker
 * doesn't know yet (a newer API wrote it during a deploy).
 */
export async function releaseTask(taskId: string, workerId: string, retryInMs: number, engineNow: number): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = col().doc(taskId);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get('leaseOwner') !== workerId) return;
    tx.update(ref, {
      status: 'queued',
      leaseOwner: null,
      leaseUntil: null,
      attempts: Math.max(0, Number(snap.get('attempts') || 1) - 1),
      dueAt: new Date(engineNow + retryInMs),
    });
  });
}

/** Leases that ran out (the worker died): back to the queue, or dead after the last attempt. */
export async function reclaimExpiredLeases(limit = 50): Promise<number> {
  const snap = await col().where('status', '==', 'leased').where('leaseUntil', '<=', new Date()).limit(limit).get();
  let n = 0;
  for (const doc of snap.docs) {
    await db
      .runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        if (fresh.get('status') !== 'leased' || toMs(fresh.get('leaseUntil')) > Date.now()) return;
        const attempts = Number(fresh.get('attempts') || 1);
        const max = Number(fresh.get('maxAttempts') || DEFAULT_MAX_ATTEMPTS);
        if (attempts >= max) {
          tx.update(doc.ref, deadUpdate('lease expired on the last attempt'));
        } else {
          tx.update(doc.ref, { status: 'queued', leaseOwner: null, leaseUntil: null });
        }
        n += 1;
      })
      .catch(() => undefined);
  }
  return n;
}

/** Keeps a long task's lease alive. */
export async function extendLease(taskId: string, workerId: string): Promise<void> {
  await col()
    .doc(taskId)
    .update({ leaseUntil: new Date(Date.now() + LEASE_MS) })
    .catch(() => undefined);
  void workerId;
}

/**
 * PR F2a: renews a lease only while this worker still holds it (the AI lane): `lost` when the task
 * was reclaimed, finished or taken by someone else — then the caller stops its work; `error` when
 * Firestore couldn't be asked (the caller decides by how long ago it last held it).
 */
export async function renewLease(taskId: string, workerId: string): Promise<'held' | 'lost' | 'error'> {
  return db
    .runTransaction(async (tx) => {
      const ref = col().doc(taskId);
      const snap = await tx.get(ref);
      if (!snap.exists || snap.get('status') !== 'leased' || snap.get('leaseOwner') !== workerId) return 'lost' as const;
      tx.update(ref, { leaseUntil: new Date(Date.now() + LEASE_MS) });
      return 'held' as const;
    })
    .catch(() => 'error' as const);
}

/** PR W2a: a task still on its way (queued, or held by a worker). Done, dead and cancelled tasks are not. */
export const LIVE_TASK_STATES: ReadonlySet<string> = new Set(['queued', 'leased']);

/** PR W2a: each task's status, read by id (a missing task is left out). */
export async function taskStatuses(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const snaps = await db.getAll(...unique.map((id) => col().doc(id)));
  return new Map(snaps.filter((s) => s.exists).map((s) => [s.id, String(s.get('status') ?? '')]));
}

/** PR W2a: one task's status inside a transaction (null: no such task). */
export async function taskStatusInTx(tx: Transaction, id: string): Promise<string | null> {
  const snap = await tx.get(col().doc(id));
  return snap.exists ? String(snap.get('status') ?? '') : null;
}
