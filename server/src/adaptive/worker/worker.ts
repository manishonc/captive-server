/**
 * The adaptive worker (04-engine-runtime §1, §3): leases due tasks from the
 * Firestore queue and runs them. Stateless — kill it at any time and the
 * leases run out and another worker (or the restarted one) picks the tasks up.
 *
 *  - one query every 5 s for due tasks (every 60 s while every account is off);
 *  - up to 4 tasks at a time;
 *  - expired leases put back every 60 s;
 *  - heartbeat to `AdaptiveConfig/engine_status` + a file for Docker's healthcheck;
 *  - a watchdog exits if the loop stalls, so Docker restarts the container;
 *  - SIGTERM: stop taking tasks, finish the ones in hand (≤ 20 s), exit — an AI run in the lane
 *    is aborted and waited for, so it records what happened (PR F2a);
 *  - after a task for a venue, that venue's 15-minute rollup is armed (rollups/rollup.ts);
 *  - Airbnb stays: `stay_poll` reads an owner's calendar link over outbound https (this is
 *    the only process that does, stays/fetch.ts), `stay_trigger` starts a stay journey at its
 *    moment; at start and then hourly a watchdog restarts calendar chains that stopped.
 *  - scan journeys (PR S): `scan_venue` is a venue's daily scan at 03:00 venue time (it arms the
 *    next day's), `scan_trigger` starts one guest's Win-back / Birthday / Holidays / Slow-time
 *    journey; at start and then hourly a watchdog arms today's scan for every venue that is on.
 *  - AI agents (PR F2a): an `agent_run` task only starts in the AI lane (brain/lane.ts) — one
 *    run at a time, outside the claimed batch, so due sends never wait for a model. This is the
 *    only process that calls a model (through the cms relay).
 *  - erase step 3: `erase_history` deletes a removed guest's history once their venues' numbers
 *    have counted it (it waits and tries again until then), `erase_sweep` is the admin's
 *    "Erase leftover history" (erase/).
 *
 * Identity-key guard (the key is derived from GUEST_OTP_PEPPER, see identity/key.ts).
 * The first connect task whose key (the API's, carried on the task) equals this
 * worker's pins it in `engine_status.identity`. Then:
 *  - this worker's key differs from the pinned one → the pepper changed and every
 *    guest would become a stranger: stay idle (after a deliberate change, delete
 *    `identity` there to re-pin);
 *  - a connect task carries another key and none is pinned yet → it can't be told
 *    which app is wrong: hold that connect (retried every 10 min) and warn;
 *  - a connect task carries another key but this worker's is the pinned one → the
 *    API was misconfigured; the task's data is fine, so handle it and warn.
 */

import { hostname } from 'os';
import { randomBytes } from 'crypto';
import { writeFileSync } from 'fs';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../firebase';
import { COL, ENGINE_STATUS_DOC_ID } from '../store/collections';
import { anyAccountOn, anyBanditOn, banditModeFor, readEngineSettingsStrict, SAFE_SETTINGS, type EngineSettings } from '../store/engineSettings';
import { claimDue, completeTask, failTask, reclaimExpiredLeases, releaseTask, TASK_SCHEMA_VERSION, type ClaimedTask } from '../queue/firestoreQueue';
import { now, refreshClock } from '../engine/clock';
import { routeEvent, handleVisitEnd } from '../engine/route';
import { runTimer } from '../engine/advance';
import { handleSignal } from '../engine/signals';
import { channelAdapters } from '../engine/sendPath';
import { registerAdapters } from '../send/adapters';
import { chargeSend, ensureSentEvent } from '../send/dispatch';
import { identityReady, keyFingerprint } from '../identity/key';
import { ENGINE_RUNTIME_VERSION } from '../core/runtime/version';
import { checkIndexes, type IndexCheckResult } from './indexCheck';
import { ensureRollup, rollupVenue } from '../rollups/rollup';
import { applyConfigInFlight } from '../engine/applyInFlight';
import { tsMs } from '../store/time';
import { extendLease } from '../queue/firestoreQueue';
import { pollFeed, stayFeedWatchdog } from '../stays/sync';
import { handleStayTrigger, type StayTriggerPayload } from '../stays/moments';
import { learnVenue, rebuildPools } from '../bandit/learn';
import { learnTask, poolTask } from '../bandit/tasks';
import { firestoreScheduler } from '../queue/firestoreQueue';
import { runVenueSendTask } from '../../services/venueSendQueue';
import { AiLane } from '../brain/lane';
import { scanWatchdog, type ScanVenuePayload } from '../scans/schedule';
import { handleScanVenue } from '../scans/run';
import { handleScanTrigger, type ScanTriggerPayload } from '../scans/trigger';
import { closeAbandonedRuns, sweepPendingApplies } from '../brain/run';
import { ERASE_WAIT_MS, eraseHistory } from '../erase/history';
import { runEraseSweep } from '../erase/sweep';
import { runWeeklyEmail, weeklyEmailWatchdog, type WeeklyEmailPayload } from '../service/weeklyEmail';

const POLL_MS = 5_000;
const IDLE_POLL_MS = 60_000;
const HEARTBEAT_MS = 60_000;
const CONCURRENCY = 4;
const BATCH = 10;
const STALL_MS = 5 * 60_000;
const HEARTBEAT_FILE = '/tmp/adaptive-heartbeat';
const WORKER_ENTRY_TTL_MS = 24 * 60 * 60_000;
const STAY_WATCHDOG_MS = 60 * 60_000;
const POOL_ARM_MS = 60 * 60_000;
/** PR F2a: how often abandoned AI runs are looked for. */
const ABANDONED_RUNS_MS = 10 * 60_000;

type WorkerState = 'starting' | 'running' | 'idle_identity' | 'idle_indexes' | 'stopping';

export class AdaptiveWorker {
  readonly id = `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;

  constructor() {
    // Brevo / Twilio / Meta WhatsApp (or the local sandbox) — only the worker sends.
    registerAdapters(channelAdapters);
  }
  private running = false;
  private inflight = 0;
  private lastLoopAt = Date.now();
  private lastBeatAt = 0;
  private lastReclaimAt = 0;
  private lastStayWatchdogAt = 0;
  private lastScanWatchdogAt = 0;
  /** The weekly numbers email: each live account's next Monday task, armed hourly. */
  private lastWeeklyEmailWatchdogAt = 0;
  private lastPoolArmAt = 0;
  private lastAbandonedRunsAt = 0;
  private settings: EngineSettings = SAFE_SETTINGS;
  private settingsAt = 0;
  private state: WorkerState = 'starting';
  private indexes: IndexCheckResult | null = null;
  /** Why this worker won't run tasks (identity guard), shown on the admin status. */
  private identityProblem: string | null = null;
  /** The last connect task that carried another identity key than this worker's. */
  private keyWarning: { message: string; at: Date } | null = null;
  private pinned: { fingerprint: string | null; at: number } | null = null;
  private tasksRun = 0;
  private errors = 0;
  private readonly startedAt = Date.now();
  /** PR F2a: AI agent runs, one at a time, outside the claimed batch. */
  private readonly aiLane = new AiLane(this.id);

  async start(): Promise<void> {
    this.running = true;
    this.installSignals();
    this.startWatchdog();
    await this.pruneOldWorkers().catch(() => undefined);

    while (this.running) {
      this.lastLoopAt = Date.now();
      try {
        await this.tick();
      } catch (err) {
        this.errors += 1;
        console.error('[ADAPTIVE WORKER] loop error:', (err as Error)?.message || err);
        await sleep(POLL_MS);
      }
    }
  }

  private async tick(): Promise<void> {
    await this.heartbeat();

    if (!identityReady()) {
      this.state = 'idle_identity';
      this.identityProblem = 'GUEST_OTP_PEPPER is not set';
      await sleep(IDLE_POLL_MS);
      return;
    }
    const problem = await this.identityCheck();
    if (problem) {
      if (this.identityProblem !== problem) console.error(`[ADAPTIVE WORKER] identity key problem — staying idle: ${problem}`);
      this.state = 'idle_identity';
      this.identityProblem = problem;
      await sleep(IDLE_POLL_MS);
      return;
    }
    this.identityProblem = null;
    if (!this.indexes?.ok) {
      this.indexes = await checkIndexes();
      if (!this.indexes.ok) {
        this.state = 'idle_indexes';
        console.error('[ADAPTIVE WORKER] missing Firestore indexes — staying idle:', this.indexes.missing.map((m) => m.name).join(', '));
        await sleep(IDLE_POLL_MS);
        return;
      }
    }
    this.state = 'running';

    await refreshClock();
    if (Date.now() - this.settingsAt > 10_000) {
      try {
        this.settings = await readEngineSettingsStrict();
        this.settingsAt = Date.now();
      } catch (err) {
        // Keep the last good copy and take no tasks until a read works: a task run
        // as "everything off" would be marked done without its work being done.
        console.error('[ADAPTIVE WORKER] engine settings read failed — no tasks this round:', (err as Error)?.message || err);
        await sleep(POLL_MS);
        return;
      }
    }
    if (Date.now() - this.lastReclaimAt > 60_000) {
      this.lastReclaimAt = Date.now();
      await reclaimExpiredLeases().catch((err) => console.warn('[ADAPTIVE WORKER] reclaim failed:', err?.message || err));
    }
    // Calendar chains that stopped (a feed saved while the account was off, a chain whose
    // task died) restart once the account isn't off. Nothing to read while every account is.
    if (Date.now() - this.lastStayWatchdogAt > STAY_WATCHDOG_MS) {
      this.lastStayWatchdogAt = Date.now();
      if (anyAccountOn(this.settings)) {
        await stayFeedWatchdog({ now: now(), settings: this.settings }).catch((err) => console.warn('[ADAPTIVE WORKER] stay feed watchdog failed:', err?.message || err));
      }
    }

    // PR S: every venue that is on has today's scan armed (a venue just turned on, a chain that
    // stopped while it was paused or its task died). Nothing to arm while every account is off.
    if (Date.now() - this.lastScanWatchdogAt > STAY_WATCHDOG_MS) {
      this.lastScanWatchdogAt = Date.now();
      if (anyAccountOn(this.settings)) {
        await scanWatchdog({ now: now(), settings: this.settings }).catch((err) => console.warn('[ADAPTIVE WORKER] scan watchdog failed:', err?.message || err));
      }
    }

    // The weekly numbers email (2026-11-04): every live account with a venue that is on has its
    // next Monday's task armed. Nothing to arm while every account is off.
    if (Date.now() - this.lastWeeklyEmailWatchdogAt > STAY_WATCHDOG_MS) {
      this.lastWeeklyEmailWatchdogAt = Date.now();
      if (anyAccountOn(this.settings)) {
        await weeklyEmailWatchdog({ now: now(), settings: this.settings }).catch((err) => console.warn('[ADAPTIVE WORKER] weekly email watchdog failed:', err?.message || err));
      }
    }

    // PR F1: while the bandit is on anywhere, the pooled numbers are rebuilt once a day (one task
    // per day, deduped), so a deleted account's share drops out even where no learner runs.
    if (Date.now() - this.lastPoolArmAt > POOL_ARM_MS) {
      this.lastPoolArmAt = Date.now();
      if (anyBanditOn(this.settings)) {
        await firestoreScheduler.schedule(poolTask(now())).catch((err) => console.warn('[ADAPTIVE WORKER] arming the pool rebuild failed:', err?.message || err));
      }
    }

    // PR F2a: AI runs no attempt will close (the worker died on its task's last attempt) are
    // closed and counted at their worst case, every 10 minutes.
    if (Date.now() - this.lastAbandonedRunsAt > ABANDONED_RUNS_MS) {
      this.lastAbandonedRunsAt = Date.now();
      await closeAbandonedRuns(Date.now(), this.settings).catch((err) => console.warn('[ADAPTIVE WORKER] closing abandoned AI runs failed:', err?.message || err));
      // PR W2: answers that passed but weren't applied (their task died) are applied from the run.
      await sweepPendingApplies(Date.now()).catch((err) => console.warn('[ADAPTIVE WORKER] applying pending AI answers failed:', err?.message || err));
    }

    const tasks = await claimDue(this.id, now(), BATCH);
    if (!tasks.length) {
      await sleep(anyAccountOn(this.settings) ? POLL_MS : IDLE_POLL_MS);
      return;
    }
    await runLimited(tasks, CONCURRENCY, (t) => this.runTask(t));
  }

  /**
   * Runs everything that is due right now, then returns how many tasks ran —
   * for tests and the local sandbox (no sleeping, no index check).
   */
  async runDue(maxRounds = 200): Promise<number> {
    let total = 0;
    for (let round = 0; round < maxRounds; round += 1) {
      await refreshClock(true);
      this.settings = await readEngineSettingsStrict();
      this.settingsAt = Date.now();
      const tasks = await claimDue(this.id, now(), 50);
      if (!tasks.length) break;
      await runLimited(tasks, CONCURRENCY, (t) => this.runTask(t));
      // PR F2a: an agent run started in this round finishes before the next (tests, the sandbox).
      await this.aiLane.whenIdle();
      total += tasks.length;
    }
    return total;
  }

  private async runTask(task: ClaimedTask): Promise<void> {
    this.inflight += 1;
    const env = { now: now(), settings: this.settings, workerId: this.id };
    try {
      const version = Number(task.payload.schemaVersion ?? 1);
      if (version > TASK_SCHEMA_VERSION) {
        await releaseTask(task.id, this.id, 10 * 60_000, env.now); // written by a newer build: leave it
        return;
      }
      switch (task.kind) {
        case 'event_route': {
          const apiKey = typeof task.payload.keyFingerprint === 'string' ? task.payload.keyFingerprint : null;
          const own = keyFingerprint();
          if (apiKey && apiKey !== own) {
            const pinned = await this.pinnedFingerprint();
            if (pinned !== own) {
              this.warnKey(`a connect task carried identity key ${apiKey}, this worker has ${own}${pinned ? `, the pinned one is ${pinned}` : ' and none is pinned yet'} — check GUEST_OTP_PEPPER on both apps`);
              await releaseTask(task.id, this.id, 10 * 60_000, env.now);
              return;
            }
            this.warnKey(`a connect task carried identity key ${apiKey}, not the pinned ${own} — check GUEST_OTP_PEPPER on the server app`);
          }
          await routeEvent(task.payload as any, env);
          if (apiKey && apiKey === own) await this.pinKey(own).catch((err) => console.warn('[ADAPTIVE WORKER] pinning the identity key failed:', err?.message || err));
          break;
        }
        case 'node_run': {
          const r = await runTimer(task.payload as any, { ...env, taskDueAt: task.dueAt });
          if (r.status === 'retry') {
            await releaseTask(task.id, this.id, Math.max(5_000, r.atMs - env.now), env.now);
            return;
          }
          break;
        }
        case 'visit_end':
          await handleVisitEnd(task.payload as any, env);
          break;
        case 'signal':
          await handleSignal(task.payload as any, env);
          break;
        case 'send_sweep':
          // A send the provider accepted but the debit failed: charge it (idempotent).
          if (task.payload.action === 'charge' && typeof task.payload.sendKey === 'string') {
            await chargeSend(task.payload.sendKey);
            await ensureSentEvent(task.payload.sendKey); // a send whose recording failed still counts in the daily numbers
          }
          break;
        case 'rollup_venue': {
          // The venue's daily numbers (rollups/rollup.ts); a big backlog continues shortly.
          const r = typeof task.payload.venueId === 'string' ? await rollupVenue(task.payload.venueId) : { more: false };
          // PR F1: while the bandit is on for the account, its learner runs once an hour too.
          if (typeof task.payload.venueId === 'string' && banditModeFor(env.settings, task.tenantUserId) === 'on') {
            await firestoreScheduler.schedule(learnTask(task.payload.venueId, task.tenantUserId, env.now)).catch((err) => console.warn('[ADAPTIVE WORKER] arming the bandit learner failed:', err?.message || err));
          }
          if (r.more) {
            await releaseTask(task.id, this.id, 5_000, env.now);
            return;
          }
          break;
        }
        case 'learn_arms': {
          // The bandit's learner for one venue (bandit/learn.ts); a backlog continues shortly.
          if (typeof task.payload.venueId !== 'string') break;
          const r = await learnVenue(task.payload.venueId, { engineNow: env.now, tenantUserId: task.tenantUserId, closeUntil: task.dueAt, onProgress: () => extendLease(task.id, this.id) });
          // The run's work is committed: a failed arming mustn't fail it (the loop arms the pool hourly too).
          await firestoreScheduler.schedule(poolTask(env.now)).catch((err) => console.warn('[ADAPTIVE WORKER] arming the pool rebuild failed:', err?.message || err));
          if (r.more) {
            await releaseTask(task.id, this.id, 5_000, env.now);
            return;
          }
          break;
        }
        case 'learn_pool':
          await rebuildPools({ onProgress: () => extendLease(task.id, this.id) });
          break;
        case 'apply_config_inflight':
          // An owner's "apply to guests already in these journeys" save.
          await applyConfigInFlight(task.payload as any);
          break;
        case 'stay_poll': {
          // A calendar feed's poll: its own 4-hourly chain, or a Sync now / a save (`manual`, never re-arms).
          const manual = task.payload.manual === true;
          const feedId = typeof task.payload.feedId === 'string' ? task.payload.feedId : '';
          if (!feedId) break;
          const r = await pollFeed(feedId, env, { kind: manual ? 'manual' : 'chain', owner: task.id, onProgress: () => extendLease(task.id, this.id) });
          if (manual && r.outcome === 'busy') {
            // Another poll holds the feed (maybe of the link this save replaced): read it again shortly.
            await releaseTask(task.id, this.id, 60_000, env.now);
            return;
          }
          break;
        }
        case 'stay_trigger':
          // A linked guest's stay moment: re-checked now, then the journey starts (or not).
          await handleStayTrigger(task.payload as unknown as StayTriggerPayload, env);
          break;
        case 'scan_venue': {
          // PR S: a venue's daily scan — finds today's Win-back / Birthday / Holidays / Slow-time guests.
          const r = await handleScanVenue(task.payload as unknown as ScanVenuePayload, env, { onProgress: () => extendLease(task.id, this.id) });
          const found = Object.entries(r.journeys).map(([k, v]) => `${k} ${v.found}${v.note ? ` (${v.note})` : ''}`);
          if (found.length) console.log(`[ADAPTIVE WORKER] scan ${task.venueId}: ${found.join(', ')}`);
          break;
        }
        case 'scan_trigger':
          // PR S: one guest's occasion — re-checked now, then the journey starts (or not).
          await handleScanTrigger(task.payload as unknown as ScanTriggerPayload, env);
          break;
        case 'agent_run':
          // PR F2a: started in the AI lane, which marks the task done (or failed) itself — this
          // batch, due sends above all, never waits for a model.
          await this.aiLane.take(task, env);
          return;
        case 'erase_history': {
          // Erase step 3: a removed guest's history, once their venues' numbers have it all.
          const contactId = typeof task.payload.contactId === 'string' ? task.payload.contactId : '';
          if (!contactId || !task.tenantUserId) break;
          const r = await eraseHistory(task.tenantUserId, contactId, { onProgress: () => extendLease(task.id, this.id) });
          if (r.outcome === 'waiting' || r.outcome === 'more') {
            await releaseTask(task.id, this.id, r.outcome === 'waiting' ? ERASE_WAIT_MS : 5_000, env.now);
            return;
          }
          const erased = Object.entries(r.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
          console.log(`[ADAPTIVE WORKER] erase ${contactId}: ${r.outcome === 'kept' ? 'the contact exists — nothing erased' : erased.join(', ') || 'nothing left'}`);
          break;
        }
        case 'erase_sweep': {
          // Erase step 3: the admin's "Erase leftover history" — queues the erases it finds.
          const runId = typeof task.payload.runId === 'string' ? task.payload.runId : '';
          const r = runId ? await runEraseSweep(runId, { now: env.now, onProgress: () => extendLease(task.id, this.id) }) : null;
          if (r) console.log(`[ADAPTIVE WORKER] erase sweep ${runId}: ${r.scanned} read, ${r.found} of ${r.contacts} contacts gone, ${r.queued} erases queued`);
          break;
        }
        case 'weekly_email': {
          // The owner's weekly numbers email: sent at most once per Monday; a provider "try later"
          // fails the task so the queue tries again with its backoff.
          const r = await runWeeklyEmail(task.payload as unknown as WeeklyEmailPayload, env);
          if (r.status === 'retry') throw new Error(`weekly email: try later (${r.reason})`);
          console.log(`[ADAPTIVE WORKER] weekly email ${task.tenantUserId}: ${r.status}${'reason' in r && r.reason ? ` (${r.reason})` : ''}`);
          break;
        }
        case 'venue_send': {
          // A venue automation message (the old per-venue Wi-Fi event sends): a delayed WhatsApp
          // message, or a retry after a provider error. Throws only for a failure worth retrying.
          const r = await runVenueSendTask(task.payload, { nowMs: env.now, attempts: task.attempts, maxAttempts: task.maxAttempts });
          if (r !== 'sent' && r !== 'already_sent') console.warn(`[ADAPTIVE WORKER] venue send ${task.id}: ${r}`);
          break;
        }
        default:
          await releaseTask(task.id, this.id, 10 * 60_000, env.now); // a kind this build doesn't know yet
          return;
      }
      await completeTask(task.id, this.id);
      this.tasksRun += 1;
    } catch (err) {
      this.errors += 1;
      const message = (err as Error)?.stack || String(err);
      console.error(`[ADAPTIVE WORKER] task ${task.kind} ${task.id} failed:`, (err as Error)?.message || err);
      await failTask(task.id, this.id, message, env.now).catch(() => undefined);
    } finally {
      // Whatever this task wrote for the venue is counted by its next rollup.
      if (task.kind !== 'rollup_venue' && task.kind !== 'learn_arms' && task.kind !== 'learn_pool' && task.kind !== 'agent_run' && task.kind !== 'venue_send') await ensureRollup(task.venueId, task.tenantUserId).catch((err) => console.warn('[ADAPTIVE WORKER] arming the rollup failed:', err?.message || err));
      this.inflight -= 1;
    }
  }

  private async heartbeat(): Promise<void> {
    try {
      writeFileSync(HEARTBEAT_FILE, String(Date.now()));
    } catch {
      // not fatal (read-only /tmp in some sandboxes)
    }
    if (Date.now() - this.lastBeatAt < HEARTBEAT_MS) return;
    this.lastBeatAt = Date.now();
    await db
      .collection(COL.config)
      .doc(ENGINE_STATUS_DOC_ID)
      .set(
        {
          workers: {
            [this.id]: {
              lastBeatAt: new Date(),
              startedAt: new Date(this.startedAt),
              version: ENGINE_RUNTIME_VERSION,
              keyFingerprint: keyFingerprint(),
              state: this.state,
              identityProblem: this.identityProblem,
              keyWarning: this.keyWarning,
              tasksRun: this.tasksRun,
              errors: this.errors,
              // PR F2a: the AI lane — busy, last run, and whether the relay env is set (booleans only).
              ai: this.aiLane.status(),
              // PR W3: which channels have their provider keys here (booleans only; the WhatsApp switch needs it).
              channels: {
                email: Boolean(channelAdapters.email?.ready()),
                sms: Boolean(channelAdapters.sms?.ready()),
                whatsapp: Boolean(channelAdapters.whatsapp?.ready()),
              },
            },
          },
          indexCheck: this.indexes ? { ok: this.indexes.ok, missing: this.indexes.missing, at: new Date() } : null,
          updatedAt: new Date(),
        },
        { merge: true },
      )
      .catch((err) => console.warn('[ADAPTIVE WORKER] heartbeat failed:', err?.message || err));
  }

  /** The pinned identity-key fingerprint (read at most once a minute). */
  private async pinnedFingerprint(): Promise<string | null> {
    if (!this.pinned || Date.now() - this.pinned.at > HEARTBEAT_MS) {
      const snap = await db.collection(COL.config).doc(ENGINE_STATUS_DOC_ID).get();
      const fp = snap.get('identity.keyFingerprint');
      this.pinned = { fingerprint: typeof fp === 'string' ? fp : null, at: Date.now() };
    }
    return this.pinned.fingerprint;
  }

  /** Null when this worker's identity key may be used; otherwise why not. */
  private async identityCheck(): Promise<string | null> {
    const pinned = await this.pinnedFingerprint();
    const own = keyFingerprint();
    if (pinned && pinned !== own) {
      return `this worker's identity key (${own}) differs from the pinned one (${pinned}) — GUEST_OTP_PEPPER changed`;
    }
    return null;
  }

  private warnKey(message: string): void {
    if (this.keyWarning?.message !== message) console.error(`[ADAPTIVE WORKER] ${message}`);
    this.keyWarning = { message, at: new Date() };
  }

  /** Pins the key the first time the API and this worker agree on it. */
  private async pinKey(fingerprint: string): Promise<void> {
    // Confirmed within the last minute: nothing to do (the pin may have been cleared since — then re-pin).
    if (this.pinned?.fingerprint === fingerprint && Date.now() - this.pinned.at < HEARTBEAT_MS) return;
    const ref = db.collection(COL.config).doc(ENGINE_STATUS_DOC_ID);
    const stored = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.get('identity.keyFingerprint');
      if (typeof existing === 'string') return existing;
      tx.set(ref, { identity: { keyFingerprint: fingerprint, pinnedAt: new Date() } }, { merge: true });
      return fingerprint;
    });
    this.pinned = { fingerprint: stored, at: Date.now() };
  }

  private async pruneOldWorkers(): Promise<void> {
    const snap = await db.collection(COL.config).doc(ENGINE_STATUS_DOC_ID).get();
    const workers = (snap.get('workers') ?? {}) as Record<string, { lastBeatAt?: unknown }>;
    const stale = Object.entries(workers).filter(([, w]) => Date.now() - (tsMs(w?.lastBeatAt) ?? 0) > WORKER_ENTRY_TTL_MS);
    if (!stale.length) return;
    const update: Record<string, unknown> = {};
    for (const [id] of stale) update[`workers.${id}`] = FieldValue.delete();
    await snap.ref.update(update);
  }

  private startWatchdog(): void {
    const timer = setInterval(() => {
      if (this.running && Date.now() - this.lastLoopAt > STALL_MS) {
        console.error('[ADAPTIVE WORKER] loop stalled for 5 minutes — exiting so Docker restarts the worker');
        process.exit(1);
      }
    }, 60_000);
    timer.unref();
  }

  private installSignals(): void {
    const stop = async (signal: string) => {
      if (!this.running) return;
      console.log(`[ADAPTIVE WORKER] ${signal}: finishing tasks in hand`);
      this.running = false;
      this.state = 'stopping';
      // PR F2a: stop a model call now, so its run is recorded (a next attempt then skips it).
      this.aiLane.abortForShutdown();
      const deadline = Date.now() + 20_000;
      while ((this.inflight > 0 || this.aiLane.busy) && Date.now() < deadline) await sleep(250);
      process.exit(0);
    };
    process.on('SIGTERM', () => void stop('SIGTERM'));
    process.on('SIGINT', () => void stop('SIGINT'));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i];
      i += 1;
      await fn(item);
    }
  });
  await Promise.all(lanes);
}
