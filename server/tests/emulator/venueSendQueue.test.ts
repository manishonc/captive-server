/**
 * Venue automation sends are never lost (services/venueSendQueue.ts), on the emulator.
 *
 * Run: bash tests/emulator/run.sh   (from captive-server/server)
 *
 * Meta is faked by stubbing `fetch` for graph.facebook.com only (fake WhatsApp env set
 * before the module loads); everything else is the real queue, the real worker and Firestore.
 *  - A delayed WhatsApp message becomes a `venue_send` task, its Marketing doc says `queued`;
 *    nothing goes to Meta before it is due; the worker sends it when due, the doc gets the
 *    wamid + `sent`, the task is done and the guest's number is wiped from it.
 *  - Meta says "try later" (131016): the doc stays `queued` with the reason, the task retries
 *    with backoff and the next try sends it.
 *  - Meta refuses for good (131026): `failed` with the reason, no retry.
 *  - Due more than 24 h ago (the worker was down): `expired`, nothing sent.
 *  - A send with no delay goes straight to Meta; a "try later" there queues a retry in 30 s.
 *  - Every try fails: the last one writes `failed` "gave up after 8 tries".
 */

process.env.WHATSAPP_PHONE_NUMBER_ID = 'pn_test';
process.env.WHATSAPP_ACCESS_TOKEN = 'token_test';

type MetaAnswer = { ok: true } | { code: number; status?: number };
const metaAnswers: MetaAnswer[] = [];
const metaCalls: Array<{ to: string; template: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith('https://graph.facebook.com/')) return realFetch(input, init);
  const body = JSON.parse(String(init?.body ?? '{}'));
  metaCalls.push({ to: body.to, template: body.template?.name });
  const a = metaAnswers.shift() ?? { ok: true };
  if ('ok' in a) return new Response(JSON.stringify({ messages: [{ id: `wamid.test${metaCalls.length}` }] }), { status: 200 });
  return new Response(JSON.stringify({ error: { code: a.code, message: `meta ${a.code}` } }), { status: a.status ?? 400 });
}) as typeof fetch;

const HOUR = 60 * 60 * 1000;
const MARKETING = 'CaptivePortal_Marketing';

async function main() {
  const h = await import('./helpers');
  const { deliverVenueSend, VENUE_SEND_MAX_ATTEMPTS } = await import('../../src/services/venueSendQueue');
  const { COL, db, now, setClock, runDue, test, assert, assertEqual, resetEmulator, done } = h;

  let n = 0;
  const job = (over: Record<string, unknown> = {}) => {
    n += 1;
    return {
      channel: 'whatsapp' as const,
      marketingDocId: `mk_test_${n}`,
      venueId: 'venue_a',
      tenantUserId: 'tenant_a',
      wifiGuestId: `g${n}`,
      to: '+41790000000',
      sendAtMs: now(),
      cost: 0,
      whatsapp: { templateName: 'review_ask', languageCode: 'en' },
      logTag: '[TEST/WA]',
      ...over,
    };
  };
  const send = (j: ReturnType<typeof job>) => deliverVenueSend(j, { budget: null, record: { venueId: j.venueId, eventType: 'onDisconnect' }, nowMs: now() });
  const mdoc = async (id: string) => (await db.collection(MARKETING).doc(id).get()).data() ?? {};
  const task = async (id: string) => (await db.collection(COL.journeyTasks).doc(`venue_send:${id}`).get()).data();
  const taskOf = async (id: string) => {
    const direct = await task(id);
    if (direct) return direct;
    const q = await db.collection(COL.journeyTasks).where('payload.marketingDocId', '==', id).limit(1).get();
    return q.docs[0]?.data();
  };
  const fresh = async () => {
    await resetEmulator();
    await setClock(Date.UTC(2026, 11, 3, 10, 0));
    metaAnswers.length = 0;
    metaCalls.length = 0;
  };

  console.log('\nvenueSendQueue — delayed WhatsApp waits in the queue, not in memory');

  await test('a delayed message is queued, then the worker sends it when due', async () => {
    await fresh();
    const j = job({ sendAtMs: now() + 2 * HOUR });
    assertEqual(await send(j), 'queued', 'outcome');
    assertEqual(metaCalls.length, 0, 'nothing to Meta yet');
    let d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'queued', 'doc status');
    assertEqual(d.venueId, 'venue_a', 'caller record kept');
    const t = await taskOf(j.marketingDocId);
    assert(t, 'task exists');
    assertEqual(t!.kind, 'venue_send', 'task kind');
    assertEqual(t!.payload.guest.to, '+41790000000', 'number in payload.guest');
    assert(!('to' in t!.payload), 'number not at the top of the payload');

    await runDue();
    assertEqual(metaCalls.length, 0, 'not sent before it is due');

    await setClock(now() + 2 * HOUR + 1_000);
    await runDue();
    assertEqual(metaCalls.length, 1, 'sent once');
    assertEqual(metaCalls[0].to, '+41790000000', 'to the guest');
    d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'sent', 'doc sent');
    assert(String(d.wamid).startsWith('wamid.test'), 'wamid stored');
    const after = await taskOf(j.marketingDocId);
    assertEqual(after!.status, 'done', 'task done');
    assert(!after!.payload.guest, 'number wiped from the task');

    await runDue();
    assertEqual(metaCalls.length, 1, 'not sent twice');
  });

  await test('Meta "try later" → stays queued with the reason, the retry sends it', async () => {
    await fresh();
    const j = job({ sendAtMs: now() + HOUR });
    await send(j);
    metaAnswers.push({ code: 131016, status: 503 });
    await setClock(now() + HOUR + 1_000);
    await runDue();
    let d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'queued', 'still queued');
    assert(String(d.deliveryError).includes('131016'), `reason kept: ${d.deliveryError}`);
    const t = await taskOf(j.marketingDocId);
    assertEqual(t!.status, 'queued', 'task back in the queue');
    assert(t!.payload.guest?.to, 'number still there for the retry');

    await setClock(now() + 60_000);
    await runDue();
    d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'sent', 'sent on the retry');
    assert(!('deliveryError' in d), 'old reason cleared');
    assertEqual(metaCalls.length, 2, 'two tries');
  });

  await test('Meta refuses for good → failed with the reason, no retry', async () => {
    await fresh();
    const j = job({ sendAtMs: now() + HOUR });
    await send(j);
    metaAnswers.push({ code: 131026 });
    await setClock(now() + HOUR + 1_000);
    await runDue();
    const d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'failed', 'failed');
    assert(String(d.deliveryError).includes('131026'), 'reason');
    const t = await taskOf(j.marketingDocId);
    assertEqual(t!.status, 'done', 'task finished, not retried');
    await setClock(now() + 2 * HOUR);
    await runDue();
    assertEqual(metaCalls.length, 1, 'one try only');
  });

  await test('more than 24 h late → expired, nothing sent', async () => {
    await fresh();
    const j = job({ sendAtMs: now() + HOUR });
    await send(j);
    await setClock(now() + 26 * HOUR);
    await runDue();
    const d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'expired', 'expired');
    assertEqual(metaCalls.length, 0, 'nothing sent');
  });

  console.log('\nvenueSendQueue — sends without a delay');

  await test('no delay → straight to Meta', async () => {
    await fresh();
    const j = job();
    assertEqual(await send(j), 'sent', 'outcome');
    assertEqual(metaCalls.length, 1, 'one call');
    const d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'sent', 'doc sent');
    assert(!(await taskOf(j.marketingDocId)), 'no task');
  });

  await test('no delay, network error → retry queued in 30 s, then sent', async () => {
    await fresh();
    const j = job();
    metaAnswers.push({ code: 2, status: 500 });
    assertEqual(await send(j), 'queued', 'outcome');
    assertEqual((await mdoc(j.marketingDocId)).deliveryStatus, 'queued', 'doc queued');
    await setClock(now() + 31_000);
    await runDue();
    assertEqual((await mdoc(j.marketingDocId)).deliveryStatus, 'sent', 'sent on the retry');
  });

  await test('no delay, refused → failed at once, no task', async () => {
    await fresh();
    const j = job();
    metaAnswers.push({ code: 132001 });
    assertEqual(await send(j), 'failed', 'outcome');
    const d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'failed', 'doc failed');
    assert(!(await taskOf(j.marketingDocId)), 'no task');
  });

  await test(`every try fails → "gave up after ${VENUE_SEND_MAX_ATTEMPTS} tries"`, async () => {
    await fresh();
    const j = job({ sendAtMs: now() + 60_000 });
    await send(j);
    for (let i = 0; i < VENUE_SEND_MAX_ATTEMPTS + 2; i += 1) metaAnswers.push({ code: 131000, status: 500 });
    for (let i = 0; i < VENUE_SEND_MAX_ATTEMPTS; i += 1) {
      await setClock(now() + 2 * HOUR); // past any backoff (8 × 2 h stays under the 24 h expiry)
      await runDue();
      if ((await mdoc(j.marketingDocId)).deliveryStatus === 'failed') break;
    }
    const d = await mdoc(j.marketingDocId);
    assertEqual(d.deliveryStatus, 'failed', `status ${d.deliveryStatus} (${d.deliveryError})`);
    assert(String(d.deliveryError).startsWith(`gave up after ${VENUE_SEND_MAX_ATTEMPTS} tries`), `reason ${d.deliveryError}`);
    assertEqual(metaCalls.length, VENUE_SEND_MAX_ATTEMPTS, 'one Meta call per try');
  });

  done();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
