/**
 * The campaign Country filter (#443) in the send engine, on the emulator.
 *
 * Run: bash tests/emulator/run.sh   (from captive-server/server)
 *
 * The plan's five guests at one venue: Swiss, an Indian who typed +91 under a
 * +41 picker, German, American, and one with an email but no phone.
 *  - Broadcasts (materializeAudience, which sends and prices them): no filter
 *    reaches all five; "everyone except Switzerland" the Indian, German and
 *    American guests; "only India" the Indian guest. The guest with no phone is
 *    left out whenever a filter is on.
 *  - Automations (fireAutomationsForGuest, which never goes through
 *    materializeAudience): an "everyone except Switzerland" welcome email fires
 *    for the Indian guest and not for the Swiss guest or the guest with no phone.
 */

const TENANT = 'tenant_country';
const VENUE = 'venue_country';
const AP = 'ap_country';
const USERS = 'CaptivePortal_Users';
const CAMPAIGNS = 'CaptivePortal_Campaigns';
const SENDS = 'CaptivePortal_CampaignSends';

const GUESTS: Record<string, { email: string; phone: string; phoneCountryCode: string }> = {
  swiss: { email: 'swiss@example.com', phone: '079 123 45 67', phoneCountryCode: '+41' },
  indian: { email: 'indian@example.com', phone: '+91 98765 43210', phoneCountryCode: '+41' },
  german: { email: 'german@example.com', phone: '0151 23456789', phoneCountryCode: '+49' },
  american: { email: 'american@example.com', phone: '202 555 0123', phoneCountryCode: '+1' },
  emailOnly: { email: 'nophone@example.com', phone: '', phoneCountryCode: '+41' },
};

async function main() {
  const h = await import('./helpers');
  const { materializeAudience, fireAutomationsForGuest } = await import('../../src/services/campaigns');
  const { db, test, assertEqual, resetEmulator, done } = h;

  const seed = async () => {
    await resetEmulator();
    await db.collection('CaptivePortal_Venues').doc(VENUE).set({ tenantUserId: TENANT, venue_name: 'Country Test' });
    await db.collection('CaptivePortal_AccessPoints').doc(AP).set({ tenantUserId: TENANT, venueId: VENUE, name: 'AP' });
    await Promise.all(
      Object.entries(GUESTS).map(([id, g]) =>
        db.collection(USERS).doc(id).set({
          ...g,
          firstName: id,
          captivePortalAccessPointId: AP,
          marketingOptIn: true,
          status: 'active',
          createdAt: new Date('2026-12-01T10:00:00Z').toISOString(),
        }),
      ),
    );
  };

  const audienceOf = async (segment: Record<string, unknown>) => {
    const members = await materializeAudience({
      id: 'broadcast_country',
      tenantUserId: TENANT,
      type: 'broadcast',
      status: 'draft',
      channels: ['email', 'sms'],
      segment,
    } as any);
    return members.map((m) => m.guestId).sort();
  };

  console.log('\nBroadcasts: materializeAudience');

  await test('no country filter reaches all five guests', async () => {
    await seed();
    assertEqual(await audienceOf({ venueIds: [VENUE] }), ['american', 'emailOnly', 'german', 'indian', 'swiss'], 'audience');
  });

  await test('"everyone except Switzerland" → Indian, German, American', async () => {
    assertEqual(
      await audienceOf({ venueIds: [VENUE], country: { mode: 'exclude', callingCodes: ['41'] } }),
      ['american', 'german', 'indian'],
      'audience',
    );
  });

  await test('"only India" → the guest who typed +91 under a +41 picker', async () => {
    assertEqual(await audienceOf({ venueIds: [VENUE], country: { mode: 'include', callingCodes: ['91'] } }), ['indian'], 'audience');
  });

  await test('an empty country filter is no filter', async () => {
    assertEqual((await audienceOf({ venueIds: [VENUE], country: { mode: 'include', callingCodes: [] } })).length, 5, 'audience size');
  });

  console.log('\nAutomations: fireAutomationsForGuest');

  await test('an "everyone except Switzerland" welcome fires only for guests we know are not Swiss', async () => {
    await seed();
    await db.collection(CAMPAIGNS).doc('auto_country').set({
      tenantUserId: TENANT,
      name: 'Welcome, not Swiss',
      type: 'automation',
      status: 'active',
      channels: ['email'],
      trigger: { kind: 'wifiEvent', wifiEvent: 'onConnect' },
      segment: { venueIds: [VENUE], country: { mode: 'exclude', callingCodes: ['41'] } },
      messages: [{ id: 'm1', channel: 'email', delayMinutes: 0, subject: 'Welcome', body: '<p>Hi</p><a href="{{unsubscribeUrl}}">Unsubscribe</a>' }],
    });

    for (const id of ['swiss', 'indian', 'emailOnly']) {
      const g = GUESTS[id];
      await fireAutomationsForGuest(AP, id, { firstName: id, email: g.email, phone: g.phone, phoneCountryCode: g.phoneCountryCode }, 'onConnect');
    }

    const sends = await db.collection(SENDS).where('campaignId', '==', 'auto_country').get();
    assertEqual(sends.docs.map((d) => d.data().wifiGuestId).sort(), ['indian'], 'guests the automation fired for');
    // The filter picks the guest; the channel still uses what they have.
    assertEqual(sends.docs[0]?.data().to, GUESTS.indian.email, 'sent to the guest\'s email');
  });

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
