/**
 * Wi-Fi access and marketing are separate (task #204 item 4).
 *
 * Run: node tests/consent-notice.test.cjs        (from captive-server/portal)
 * Requires jsdom:  npm i --no-save jsdom
 *
 * The Terms and Privacy Policy are covered by a notice under the login button, shown whether or not
 * the venue uses the consent step. The consent step asks about marketing only. Each ConsentRecord
 * keeps only the words its own answer refers to:
 *   - privacyPolicyConsent / termsConsent: the notice sentence, given only when it was on screen and
 *     names that document (a document whose footer link the venue switched off is not in it);
 *   - marketingConsent: the consent-step words, and only when the guest saw the step.
 * `noticeShown` travels beside the records, like `consentAsked`.
 */

const fs = require('fs');
const P = require('path');
const ejs = require(P.join(__dirname, '..', 'node_modules', 'ejs'));
const { JSDOM } = require('jsdom');

const PORTAL = P.join(__dirname, '..');
const TEMPLATES = P.join(PORTAL, 'public/templates');

const NOTICE_BOTH = 'By continuing you accept the Terms of Service. The Privacy Policy explains how your details are used for WiFi access.';
const NOTICE_TERMS = 'By continuing you accept the Terms of Service.';
const NOTICE_PRIVACY = 'The Privacy Policy explains how your details are used for WiFi access.';
const DEFAULT_PARAGRAPHS = [
  "I'd like to receive news and offers from this venue by email, SMS or WhatsApp, using the contact details I entered.",
  'I can stop at any time with the unsubscribe link in any email, or by replying STOP to an SMS or WhatsApp message.',
];

const CONFIG_FIXTURE = {
  templateId: 'classic',
  title: 'Test WiFi', subtitle: 'Connect',
  primaryColor: '#1c2b4a', backgroundColor: '#ffffff',
  showLogo: true, logoUrl: '',
  showMarketingOptIn: true, showPrivacyPolicy: true, showTermsOfService: true,
  scopeKey: 'venue:test',
  loginPage: {
    fields: {
      firstName: { enabled: true, label: '', required: true },
      lastName: { enabled: true, label: '', required: true },
      email: { enabled: true, label: '', required: true },
      phone: { enabled: true, label: '', required: false },
    },
    buttonText: 'Continue', customFields: [],
  },
  consentPage: {
    heading: 'Stay in touch?', subheading: '', bodyParagraphs: ['Venue words one.', 'Venue words two.'],
    acceptButtonText: 'Yes', declineButtonText: 'No thanks',
  },
  verificationPage: { enabled: false },
  connectedPage: {
    title: 'Connected', subtitle: '', showTitle: true, showSubtitle: false, showLogo: true,
    buttonText: 'Go', buttonUrl: 'https://heidifi.ai/', showButton: true, autoSubmit: false,
    customFields: [], redirectEnabled: false, redirectUrl: '', redirectDelaySeconds: 3,
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed += 1; console.log('  ✓ ' + msg); }
  else { failed += 1; console.error('  ✗ ' + msg); }
}

/** Boots a template with the portal scripts, fills step 1 and taps the login button. */
async function boot(over = {}, { templateId = 'classic', query = '?apmac=aa:bb:cc:dd:ee:ff&mac=11:22:33:44:55:66', submit = true } = {}) {
  const cfg = Object.assign(JSON.parse(JSON.stringify(CONFIG_FIXTURE)), over, { templateId });
  const html = await ejs.renderFile(P.join(TEMPLATES, templateId + '.html'), {
    portalConfig: cfg, portalConfigJson: JSON.stringify(cfg), previewMode: false,
  });
  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://p.heidifi.ai/' + query,
    beforeParse(w) {
      w.HTMLFormElement.prototype.submit = function () {};
      w.fetch = (url, init) => {
        calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : {} });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, content: 'Doc text' }) });
      };
    },
  });
  const w = dom.window;
  for (const f of ['config.js', 'country-selector.js', 'form-logic.js']) {
    try { w.eval(fs.readFileSync(P.join(PORTAL, 'public/js', f), 'utf8')); }
    catch (e) { console.error('   script threw in ' + f + ': ' + e.message); }
  }
  const d = w.document;
  if (submit) {
    d.getElementById('firstName').value = 'Test';
    d.getElementById('lastName').value = 'Guest';
    d.getElementById('email').value = 'guest@example.com';
    w.goToConsent();
    await sleep(20);
  }
  return { w, d, calls };
}

const bodyOf = (calls, path) => (calls.find((c) => c.url.indexOf(path) !== -1) || {}).body;

(async () => {
  console.log('\nThe notice under the login button');
  {
    const { d } = await boot({}, { submit: false });
    const n = d.getElementById('hfConsentNotice');
    ok(!!n, 'the notice is on the login form');
    ok(n && n.previousElementSibling && n.previousElementSibling.id === 'btnNext', 'it sits right under the login button');
    ok(n && squash(n.textContent) === NOTICE_BOTH, 'it names the Terms and the Privacy Policy');
    const links = n ? Array.from(n.querySelectorAll('a')).map((a) => a.getAttribute('data-doc')) : [];
    ok(links.join(',') === 'terms,privacy', 'both documents are links');
  }

  console.log('\nTapping a document in the notice opens it');
  {
    const { d, calls } = await boot({}, { submit: false });
    d.querySelector('#hfConsentNotice a[data-doc="terms"]').click();
    await sleep(20);
    ok(d.getElementById('ppModal').classList.contains('open'), 'the document window opens');
    ok(calls.some((c) => c.url.indexOf('/api/terms') !== -1), 'the Terms are fetched');
  }

  console.log('\nRe-applying the config (live preview) keeps one notice');
  {
    const { w, d } = await boot({}, { submit: false });
    w.applyPortalConfig(w.CONFIG);
    w.applyPortalConfig(w.CONFIG);
    ok(d.querySelectorAll('#hfConsentNotice').length === 1, 'exactly one notice');
  }

  console.log('\nYes on the consent step');
  {
    const { d, calls } = await boot();
    d.getElementById('btnAccept').click();
    await sleep(40);
    const b = bodyOf(calls, '/api/create-user');
    ok(b && b.noticeShown === true, 'noticeShown is true');
    ok(b && b.termsConsent.given === true && b.termsConsent.text === NOTICE_BOTH, 'Terms: given, with the notice as text');
    ok(b && b.privacyPolicyConsent.given === true && b.privacyPolicyConsent.text === NOTICE_BOTH, 'Privacy Policy: given, with the notice as text');
    ok(b && b.marketingConsent.given === true, 'marketing: yes');
    ok(b && b.marketingConsent.text === 'Venue words one.\n\nVenue words two.', 'marketing text is the consent-step words only');
    ok(b && b.consentAsked === true, 'consentAsked is true');
  }

  console.log('\nNo on the consent step still connects');
  {
    const { d, calls } = await boot();
    d.getElementById('btnDecline').click();
    await sleep(40);
    const b = bodyOf(calls, '/api/create-user');
    ok(!!b, 'the guest is connected (create-user sent)');
    ok(b && b.marketingConsent.given === false && b.marketingConsent.text === 'Venue words one.\n\nVenue words two.', 'marketing: no, with the words the guest declined');
    ok(b && b.termsConsent.given === true && b.privacyPolicyConsent.given === true, 'Terms and Privacy Policy do not depend on the marketing answer');
  }

  console.log('\nThe venue hides the consent step');
  {
    const { d, calls } = await boot({ showMarketingOptIn: false });
    const b = bodyOf(calls, '/api/create-user');
    ok(d.getElementById('step2').classList.contains('hidden'), 'the consent step was never shown');
    ok(b && b.noticeShown === true && b.termsConsent.given === true && b.termsConsent.text === NOTICE_BOTH, 'Terms: given through the notice');
    ok(b && b.marketingConsent.given === false, 'marketing: no');
    ok(b && !('text' in b.marketingConsent), 'marketing has no text: the guest saw no question');
    ok(b && b.consentAsked === false, 'consentAsked is false');
  }

  console.log('\nThe venue switched the Terms link off');
  {
    const { d, calls } = await boot({ showTermsOfService: false });
    ok(squash(d.getElementById('hfConsentNotice').textContent) === NOTICE_PRIVACY, 'the notice names only the Privacy Policy');
    d.getElementById('btnAccept').click();
    await sleep(40);
    const b = bodyOf(calls, '/api/create-user');
    ok(b && b.termsConsent.given === false && !('text' in b.termsConsent), 'Terms: not given, no text');
    ok(b && b.privacyPolicyConsent.given === true && b.privacyPolicyConsent.text === NOTICE_PRIVACY, 'Privacy Policy: given, with that sentence');
  }

  console.log('\nThe venue switched the Privacy Policy link off');
  {
    const { d, calls } = await boot({ showPrivacyPolicy: false });
    ok(squash(d.getElementById('hfConsentNotice').textContent) === NOTICE_TERMS, 'the notice names only the Terms');
    d.getElementById('btnAccept').click();
    await sleep(40);
    const b = bodyOf(calls, '/api/create-user');
    ok(b && b.privacyPolicyConsent.given === false, 'Privacy Policy: not given');
    ok(b && b.termsConsent.given === true && b.termsConsent.text === NOTICE_TERMS, 'Terms: given, with that sentence');
  }

  console.log('\nBoth document links off');
  {
    const { d, calls } = await boot({ showPrivacyPolicy: false, showTermsOfService: false });
    ok(!d.getElementById('hfConsentNotice'), 'no notice');
    d.getElementById('btnAccept').click();
    await sleep(40);
    const b = bodyOf(calls, '/api/create-user');
    ok(b && b.noticeShown === false, 'noticeShown is false');
    ok(b && b.termsConsent.given === false && b.privacyPolicyConsent.given === false, 'neither document is recorded as given');
    ok(b && b.marketingConsent.given === true, 'the marketing yes still counts');
  }

  console.log('\nUniFi: /unifi-authorize carries the same');
  {
    const { d, calls } = await boot({}, { query: '?ap=aa:bb:cc:dd:ee:ff&id=11:22:33:44:55:66' });
    d.getElementById('btnAccept').click();
    await sleep(60);
    const auth = bodyOf(calls, '/api/unifi-authorize');
    ok(auth && auth.noticeShown === true && auth.termsConsent.text === NOTICE_BOTH, 'unifi-authorize: noticeShown and the notice text');
  }

  console.log('\nEvery template: notice under the button, new default consent copy baked in');
  {
    const ids = fs.readdirSync(TEMPLATES).filter((f) => f.endsWith('.html')).map((f) => f.replace(/\.html$/, ''));
    const misplaced = [];
    const uncoloured = [];
    const staleCopy = [];
    for (const id of ids) {
      const { w, d } = await boot({}, { templateId: id, submit: false });
      const n = d.getElementById('hfConsentNotice');
      if (!n || !n.previousElementSibling || n.previousElementSibling.id !== 'btnNext') misplaced.push(id);
      // The page's own text colour is often the browser's black, unreadable on dark
      // templates: the notice must take the template's heading colour instead.
      const headingColor = w.getComputedStyle(d.querySelector('.section-heading')).color;
      if (!n || !n.style.color || n.style.color !== headingColor) uncoloured.push(id + ' (' + (n && n.style.color) + ' vs ' + headingColor + ')');
      // The markup as shipped, before any script rewrites it.
      const raw = new JSDOM(fs.readFileSync(P.join(TEMPLATES, id + '.html'), 'utf8')).window.document;
      const paras = Array.from(raw.querySelectorAll('.consent-box p')).map((p) => squash(p.textContent));
      if (paras.join('|') !== DEFAULT_PARAGRAPHS.join('|')
          || squash(raw.querySelector('.consent-heading').textContent) !== 'Stay in touch?'
          || squash(raw.getElementById('btnAccept').textContent) !== 'Yes, keep me posted'
          || squash(raw.getElementById('btnDecline').textContent) !== 'No thanks, just connect') staleCopy.push(id);
    }
    ok(ids.length === 33, 'all 33 templates checked (got ' + ids.length + ')');
    ok(!misplaced.length, 'notice right under the login button in every template' + (misplaced.length ? ': ' + misplaced.join(', ') : ''));
    ok(!staleCopy.length, 'every template bakes the new default consent copy' + (staleCopy.length ? ': ' + staleCopy.join(', ') : ''));
    ok(!uncoloured.length, 'the notice takes the template heading colour' + (uncoloured.length ? ': ' + uncoloured.join(', ') : ''));
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
