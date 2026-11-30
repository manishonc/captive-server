/**
 * Proof of consent (task #204 item 5) through the REAL login routes, on the emulator.
 *
 * Run: bash tests/emulator/run.sh   (from captive-server/server; runs every emulator test)
 *
 *  1. A new guest's Privacy record names the venue's own document: id, version, scope, hash of its text.
 *  2. Without a venue document it names the platform default.
 *  3. A German guest gets the German translation (its hash); no Italian one → the main text.
 *  4. Nothing published → `document: null`, and the guest still gets online.
 *  5. A returning guest's "No thanks" replaces their yes (record and marketingOptIn); each visit keeps its own proof.
 *  6. A returning guest at a venue that hides the step keeps their yes.
 *  7. /unifi/authorize stores the same proof as /create-user.
 *  8. Adaptive's consent ledger row carries the hash of the words on the guest record.
 *  9. The unsubscribe link stamps withdrawnAt / withdrawnVia on marketingConsent.
 * 10. A made-up `document` (or hash, or time) from the client is not stored.
 */

import express from 'express';
import type { AddressInfo } from 'net';
import {
  assert,
  assertEqual,
  COL,
  contactIdFor,
  db,
  docsWhere,
  done,
  nextTuesday1240,
  resetEmulator,
  runDue,
  seedCatalogue,
  setClock,
  setLaunch,
  setupVenue,
  test,
  type AnyDoc,
  type VenueFixture,
} from './helpers';
import captiveRoutes from '../../src/routes/captive';
import unsubscribeRoutes from '../../src/routes/unsubscribe';
import { makeUnsubscribeToken } from '../../src/services/unsubscribe';
import { sha256Hex } from '../../src/services/consentProof';

const DOCS = 'CaptivePortal_Documents';
const SESSIONS = 'CaptivePortal_Sessions';
const TENANT = 'tenant_proof';
const VENUE = 'venue_proof'; // has its own Privacy Policy
const VENUE2 = 'venue_proof2'; // has nothing of its own
const AP = { id: 'ap_proof', mac: 'aa:aa:aa:aa:50:01', venueId: VENUE };
const AP2 = { id: 'ap_proof2', mac: 'aa:aa:aa:aa:50:02', venueId: VENUE2 };
const AP_UNIFI = { id: 'ap_proof_unifi', mac: 'aa:aa:aa:aa:50:03', venueId: VENUE };

const VENUE_PRIVACY = {
  type: 'privacy_policy', scope: 'entity', entityType: 'venue', entityId: VENUE, status: 'published',
  title: 'Privacy at the venue', latestContent: 'Venue privacy text, version 3', currentVersion: 3,
  translations: { de: { title: 'Datenschutz', content: 'Datenschutz der Venue, Version 3' } },
};
const PLATFORM_PRIVACY = {
  type: 'privacy_policy', scope: 'global', status: 'published',
  title: 'HeidiFi Privacy Policy', latestContent: 'Platform privacy text, version 5', currentVersion: 5,
};
const PLATFORM_TERMS = {
  type: 'terms_conditions', scope: 'global', status: 'published',
  title: 'HeidiFi Terms', latestContent: 'Platform terms text, version 2', currentVersion: 2,
  translations: { de: { title: 'AGB', content: 'Plattform-AGB, Version 2' } },
};

// The words the item 4 portal puts in the records (config.js consentNotice, CONSENT_PAGE_DEFAULTS).
const NOTICE = 'By continuing you accept the Terms of Service. The Privacy Policy explains how your details are used for WiFi access.';
const STEP = "I'd like to receive news and offers from this venue by email, SMS or WhatsApp, using the contact details I entered.\n\nI can stop at any time with the unsubscribe link in any email, or by replying STOP to an SMS or WhatsApp message.";

interface Visit {
  email: string;
  apmac: string;
  marketing: boolean;
  /** The consent step was on screen (false: the venue hides it). */
  consentAsked?: boolean;
  language?: string;
  extra?: Record<string, unknown>;
}

/** The body form-logic.js submitConsent + completeSubmission send to /create-user (item 4 portal). */
function portalBody(v: Visit): Record<string, unknown> {
  const now = new Date().toISOString();
  const consentAsked = v.consentAsked ?? true;
  return {
    firstName: 'Anna',
    lastName: 'Proof',
    email: v.email,
    phone: '',
    phoneCountryCode: '',
    mac: 'cc:cc:cc:cc:00:01',
    apmac: v.apmac,
    ip: '10.0.0.5',
    url: '',
    post: '',
    privacyPolicyConsent: { given: true, timestamp: now, version: '1.0', text: NOTICE },
    termsConsent: { given: true, timestamp: now, version: '1.0', text: NOTICE },
    marketingConsent: consentAsked
      ? { given: v.marketing, timestamp: now, version: '1.0', text: STEP }
      : { given: false, timestamp: now, version: '1.0' },
    consentAsked,
    noticeShown: true,
    ...(v.language ? { language: v.language } : {}),
    ...(v.extra ?? {}),
  };
}

interface Server {
  base: string;
  close(): Promise<void>;
}

async function listen(app: express.Express): Promise<Server> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** The real routers, mounted like server.ts does. */
function apiApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/', captiveRoutes);
  app.use('/u', unsubscribeRoutes);
  return app;
}

/** A UniFi controller that logs in anyone and authorizes every guest. */
const authorized: Record<string, unknown>[] = [];
function fakeController(): express.Express {
  const app = express();
  app.use(express.json());
  app.post('/api/login', (_req, res) => {
    res.setHeader('Set-Cookie', 'unifises=test-session; Path=/');
    res.json({ meta: { rc: 'ok' }, data: [] });
  });
  app.post('/api/s/default/cmd/stamgr', (req, res) => {
    authorized.push(req.body);
    res.json({ meta: { rc: 'ok' }, data: [] });
  });
  return app;
}

let api: Server;
let controller: Server;

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(api.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

async function get(path: string): Promise<any> {
  return (await fetch(api.base + path)).json();
}

async function login(v: Visit): Promise<string> {
  const res = await post('/create-user', portalBody(v));
  assertEqual(res.status, 200, `/create-user status (${JSON.stringify(res.body)})`);
  assert(res.body.success === true && typeof res.body.id === 'string', 'guest id returned');
  return res.body.id;
}

async function guest(id: string): Promise<AnyDoc> {
  return { ...((await db.collection(COL.guests).doc(id).get()).data() as AnyDoc), id };
}

/** Fire-and-forget writes (reconnect update, session log) land shortly after the response. */
async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function guestAfterVisit(id: string, connectionCount: number): Promise<AnyDoc> {
  return waitFor(`connection ${connectionCount}`, async () => {
    const g = await guest(id);
    return g.connectionCount === connectionCount ? g : null;
  });
}

async function sessionsOf(id: string, count: number): Promise<AnyDoc[]> {
  return waitFor(`${count} sessions`, async () => {
    const rows = await docsWhere(SESSIONS, 'wifiGuestId', id);
    return rows.length >= count ? rows.sort((a, b) => a.createdAt.toMillis() - b.createdAt.toMillis()) : null;
  });
}

const ids: Record<'venuePrivacy' | 'platformPrivacy' | 'platformTerms', string> = { venuePrivacy: '', platformPrivacy: '', platformTerms: '' };

async function freshData(opts: { documents?: boolean } = {}): Promise<void> {
  await resetEmulator();
  await db.collection(COL.accessPoints).doc(AP.id).set({ mac: AP.mac, venueId: AP.venueId, tenantUserId: TENANT, vendor: 'aruba' });
  await db.collection(COL.accessPoints).doc(AP2.id).set({ mac: AP2.mac, venueId: AP2.venueId, tenantUserId: TENANT, vendor: 'aruba' });
  await db.collection(COL.accessPoints).doc(AP_UNIFI.id).set({
    mac: AP_UNIFI.mac, venueId: AP_UNIFI.venueId, tenantUserId: TENANT, vendor: 'unifi', sessionTimeout: 3600,
    unifiConfig: { controllerType: 'classic', controllerUrl: controller.base, site: 'default', username: 'u', password: 'p' },
  });
  if (opts.documents === false) return;
  ids.venuePrivacy = (await db.collection(DOCS).add(VENUE_PRIVACY)).id;
  ids.platformPrivacy = (await db.collection(DOCS).add(PLATFORM_PRIVACY)).id;
  ids.platformTerms = (await db.collection(DOCS).add(PLATFORM_TERMS)).id;
}

function recentIso(value: unknown, label: string): void {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  assert(Number.isFinite(t) && Math.abs(Date.now() - t) < 60_000, `${label} is the server's time just now (got ${String(value)})`);
}

async function main() {
  console.log('\nProof of consent on the guest record (emulator)');
  api = await listen(apiApp());
  controller = await listen(fakeController());

  await test('1. a new guest: the Privacy record names the venue\'s own document (id, version, hash)', async () => {
    await freshData();
    const id = await login({ email: 'anna@proof.test', apmac: AP.mac, marketing: true });
    const p = (await guest(id)).privacyPolicyConsent;
    assertEqual(p.document, { id: ids.venuePrivacy, version: 3, scope: 'venue', sha256: sha256Hex(VENUE_PRIVACY.latestContent) }, 'privacy document');
    assertEqual([p.given, p.version, p.asked, p.text, p.screenSha256], [true, '2', true, NOTICE, sha256Hex(NOTICE)], 'privacy record');
    recentIso(p.recordedAt, 'recordedAt');
    // The guest's own GET of the policy returns the text that hash names, and no new fields.
    const served = await get(`/privacy-policy?apmac=${encodeURIComponent(AP.mac)}`);
    assertEqual(Object.keys(served).sort(), ['content', 'success', 'title'], 'GET /privacy-policy body unchanged');
    assertEqual(sha256Hex(served.content), p.document.sha256, 'hash = what the guest could open');
  });

  await test('2. no venue document: the record names the platform default', async () => {
    const id = await login({ email: 'ben@proof.test', apmac: AP.mac, marketing: false });
    assertEqual((await guest(id)).termsConsent.document, { id: ids.platformTerms, version: 2, scope: 'platform_default', sha256: sha256Hex(PLATFORM_TERMS.latestContent) }, 'terms at venue 1');
    const id2 = await login({ email: 'ben@proof.test', apmac: AP2.mac, marketing: false });
    assertEqual((await guest(id2)).privacyPolicyConsent.document?.scope, 'platform_default', 'privacy at venue 2');
    assertEqual((await guest(id2)).privacyPolicyConsent.document?.id, ids.platformPrivacy, 'privacy id at venue 2');
  });

  await test('3. a German guest gets the German translation; no Italian one → the main text', async () => {
    const de = await guest(await login({ email: 'clara@proof.test', apmac: AP.mac, marketing: true, language: 'de' }));
    assertEqual(de.privacyPolicyConsent.document, { id: ids.venuePrivacy, version: 3, scope: 'venue', language: 'de', sha256: sha256Hex('Datenschutz der Venue, Version 3') }, 'German privacy');
    assertEqual([de.termsConsent.document.language, de.termsConsent.document.sha256], ['de', sha256Hex('Plattform-AGB, Version 2')], 'German terms');
    assertEqual(de.marketingConsent.screenLanguage, 'de', 'screen language');
    const served = await get(`/privacy-policy?apmac=${encodeURIComponent(AP.mac)}&lang=de`);
    assertEqual([served.language, sha256Hex(served.content)], ['de', de.privacyPolicyConsent.document.sha256], 'GET in German = the hash');

    const it = await guest(await login({ email: 'dario@proof.test', apmac: AP.mac, marketing: true, language: 'it' }));
    assertEqual(it.privacyPolicyConsent.document, { id: ids.venuePrivacy, version: 3, scope: 'venue', sha256: sha256Hex(VENUE_PRIVACY.latestContent) }, 'Italian guest: main text');
    assertEqual(it.privacyPolicyConsent.screenLanguage, 'it', 'screen language');
  });

  await test('4. nothing published: document null, and the guest still gets online', async () => {
    await freshData({ documents: false });
    const id = await login({ email: 'eva@proof.test', apmac: AP.mac, marketing: true });
    const g = await guest(id);
    assertEqual([g.privacyPolicyConsent.given, g.privacyPolicyConsent.document, g.termsConsent.document], [true, null, null], 'no documents');
    assertEqual(g.marketingOptIn, true, 'marketing yes still stored');
  });

  await test('5. a returning guest\'s "No thanks" replaces their yes; each visit keeps its own proof', async () => {
    await freshData();
    const id = await login({ email: 'finn@proof.test', apmac: AP.mac, marketing: true });
    const first = await guest(id);
    assertEqual([first.marketingConsent.given, first.marketingOptIn], [true, true], 'first visit yes');
    await new Promise((r) => setTimeout(r, 20));

    assertEqual(await login({ email: 'finn@proof.test', apmac: AP.mac, marketing: false }), id, 'same guest');
    const g = await guestAfterVisit(id, 2);
    assertEqual([g.marketingConsent.given, g.marketingConsent.asked, g.marketingOptIn], [false, true, false], 'the no replaces the yes');
    assert(g.marketingConsent.recordedAt > first.marketingConsent.recordedAt, 'marketing record is the second visit\'s');
    assert(g.privacyPolicyConsent.recordedAt > first.privacyPolicyConsent.recordedAt, 'privacy accepted again on the second visit');

    const visits = await sessionsOf(id, 2);
    assertEqual(visits.map((s) => s.consent?.marketingConsent?.given), [true, false], 'each visit keeps its own answer');
    assertEqual(visits[1].consent.privacyPolicyConsent.document, g.privacyPolicyConsent.document, 'visit proof names the document');
    assertEqual(visits[1].consent.marketingConsent.screenSha256, sha256Hex(STEP), 'visit proof keeps the hash');
  });

  await test('6. a returning guest at a venue that hides the step keeps their yes', async () => {
    const id = await login({ email: 'gina@proof.test', apmac: AP.mac, marketing: true });
    const first = await guest(id);
    await new Promise((r) => setTimeout(r, 20));
    await login({ email: 'gina@proof.test', apmac: AP.mac, marketing: false, consentAsked: false });
    const g = await guestAfterVisit(id, 2);
    assertEqual([g.marketingConsent.given, g.marketingOptIn, g.marketingConsent.recordedAt], [true, true, first.marketingConsent.recordedAt], 'yes kept');
    assert(g.termsConsent.recordedAt > first.termsConsent.recordedAt, 'terms accepted again');
    const visits = await sessionsOf(id, 2);
    assertEqual([visits[1].consent.marketingConsent.given, visits[1].consent.marketingConsent.asked], [false, false], 'the visit shows the step was hidden');
  });

  await test('7. /unifi/authorize stores the same proof as /create-user', async () => {
    const viaCreate = await guest(await login({ email: 'hans@proof.test', apmac: AP_UNIFI.mac, marketing: true }));
    const body = portalBody({ email: 'ines@proof.test', apmac: AP_UNIFI.mac, marketing: true });
    const res = await post('/unifi/authorize', { ...body, clientMac: 'cc:cc:cc:cc:00:02', apMac: AP_UNIFI.mac });
    assertEqual(res.status, 200, `/unifi/authorize status (${JSON.stringify(res.body)})`);
    assert(authorized.some((a) => a.cmd === 'authorize-guest'), 'the controller was asked to let the guest online');
    const viaUnifi = await guest(res.body.id);
    for (const k of ['privacyPolicyConsent', 'termsConsent', 'marketingConsent'] as const) {
      assertEqual(Object.keys(viaUnifi[k]).sort(), Object.keys(viaCreate[k]).sort(), `${k} fields`);
      assertEqual(viaUnifi[k].document ?? null, viaCreate[k].document ?? null, `${k} document`);
      assertEqual(viaUnifi[k].screenSha256 ?? null, viaCreate[k].screenSha256 ?? null, `${k} hash`);
    }
    // The portal's real UniFi order: /create-user, then /unifi/authorize for the same guest.
    const res2 = await post('/unifi/authorize', { ...portalBody({ email: 'hans@proof.test', apmac: AP_UNIFI.mac, marketing: true }), clientMac: 'cc:cc:cc:cc:00:01', apMac: AP_UNIFI.mac });
    assertEqual(res2.body.id, viaCreate.id, 'same guest');
    const after = await guestAfterVisit(viaCreate.id, 2);
    assertEqual([after.marketingConsent.version, after.privacyPolicyConsent.document?.id], ['2', ids.venuePrivacy], 'still the full proof');
  });

  await test('8. Adaptive: the consent ledger row carries the hash of the words on the guest record', async () => {
    await resetEmulator();
    await seedCatalogue();
    const V: VenueFixture = { tenant: 'tenant_proof_ad', venueId: 'venue_proof_ad', apId: 'ap_proof_ad', apMac: 'aa:aa:aa:aa:50:0a' };
    await setupVenue(V);
    await setLaunch({ [V.tenant]: 'test' });
    await setClock(nextTuesday1240());
    const id = await login({ email: 'jana@proof.test', apmac: V.apMac, marketing: true });
    const hash = (await guest(id)).marketingConsent.screenSha256;
    assertEqual(hash, sha256Hex(STEP), 'hash on the guest record');
    const event = await waitFor('the connect event', async () => (await docsWhere(COL.journeyEvents, 'guestId', id)).find((e) => e.type === 'wifi.connected'));
    assertEqual(event.data.consentTextHash, hash, 'event carries the hash');
    await runDue();
    const contactId = await contactIdFor(V.tenant, id);
    const rows = await docsWhere(COL.consentEvents, 'contactId', contactId);
    assert(rows.length > 0 && rows.some((r) => r.action === 'grant'), `a grant on the ledger (${JSON.stringify(rows.map((r) => r.action))})`);
    assertEqual([...new Set(rows.map((r) => r.sourceRef?.consentTextHash))], [hash], 'every ledger row points at those words');
  });

  await test('9. the unsubscribe link stamps withdrawnAt and withdrawnVia', async () => {
    await freshData();
    const id = await login({ email: 'karl@proof.test', apmac: AP.mac, marketing: true });
    const before = (await guest(id)).marketingConsent;
    const res = await fetch(`${api.base}/u/${makeUnsubscribeToken({ g: id })}`, { method: 'POST' });
    assertEqual(res.status, 200, 'unsubscribe page');
    const g = await guest(id);
    assertEqual([g.unsubscribed, g.marketingOptIn, g.marketingConsent.given, g.marketingConsent.withdrawnVia], [true, false, false, 'unsubscribe_link'], 'withdrawn');
    recentIso(g.marketingConsent.withdrawnAt, 'withdrawnAt');
    assertEqual([g.marketingConsent.text, g.marketingConsent.screenSha256, g.marketingConsent.recordedAt], [before.text, before.screenSha256, before.recordedAt], 'the original yes is still on the record');
  });

  await test('10. a made-up document, hash or time from the client is not stored', async () => {
    const body = portalBody({ email: 'lena@proof.test', apmac: AP.mac, marketing: true });
    body.privacyPolicyConsent = {
      ...(body.privacyPolicyConsent as Record<string, unknown>),
      version: '9',
      document: { id: 'fake', version: 99, scope: 'venue', sha256: '00' },
      screenSha256: 'bad',
      recordedAt: '2000-01-01T00:00:00.000Z',
      extra: 'x',
    };
    const res = await post('/create-user', body);
    assertEqual(res.status, 200, 'status');
    const p = (await guest(res.body.id)).privacyPolicyConsent;
    assertEqual([p.document.id, p.version, p.screenSha256, 'extra' in p], [ids.venuePrivacy, '2', sha256Hex(NOTICE), false], 'rebuilt by the server');
    recentIso(p.recordedAt, 'recordedAt');
  });

  await api.close();
  await controller.close();
  done();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
