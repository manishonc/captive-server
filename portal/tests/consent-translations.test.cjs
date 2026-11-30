/**
 * Consent copy in German, Italian and French (task #204, 30 Nov 2026).
 *
 * Run: node tests/consent-translations.test.cjs   (from captive-server/portal)
 * Requires jsdom:  npm i --no-save jsdom
 *
 *   - every consent.* key of the English catalog exists in de / it / fr, the notice keeps its
 *     {0} (Terms) and {1} (Privacy Policy) link placeholders, and its link words equal the
 *     footer's doc.terms / doc.privacy;
 *   - a venue that still holds the English default word for word (the CMS saves the whole
 *     consent page) shows the default in the guest's language, and those words are what the
 *     ConsentRecords keep;
 *   - English guests get exactly the English default, and words a venue wrote itself are kept.
 */

const fs = require('fs');
const P = require('path');
const ejs = require(P.join(__dirname, '..', 'node_modules', 'ejs'));
const { JSDOM } = require('jsdom');

const PORTAL = P.join(__dirname, '..');
const TEMPLATES = P.join(PORTAL, 'public/templates');
const readJs = (f) => fs.readFileSync(P.join(PORTAL, 'public/js', f), 'utf8');

const KEYS = [
  'consent.heading', 'consent.subheading', 'consent.bodyParagraph.0', 'consent.bodyParagraph.1',
  'consent.acceptButtonText', 'consent.declineButtonText',
  'consent.notice.both', 'consent.notice.termsOnly', 'consent.notice.privacyOnly',
  'consent.notice.terms', 'consent.notice.privacy',
];

const EN_DEFAULT_PAGE = {
  heading: 'Stay in touch?',
  subheading: 'Get news and offers from this venue. Your WiFi works either way.',
  bodyParagraphs: [
    "I'd like to receive news and offers from this venue by email, SMS or WhatsApp, using the contact details I entered.",
    'I can stop at any time with the unsubscribe link in any email, or by replying STOP to an SMS or WhatsApp message.',
  ],
  acceptButtonText: 'Yes, keep me posted',
  declineButtonText: 'No thanks, just connect',
};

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
  verificationPage: { enabled: false },
  connectedPage: {
    title: 'Connected', subtitle: '', showTitle: true, showSubtitle: false, showLogo: true,
    buttonText: 'Go', buttonUrl: 'https://heidifi.ai/', showButton: true, autoSubmit: false,
    customFields: [], redirectEnabled: false, redirectUrl: '', redirectDelaySeconds: 3,
  },
  languages: { enabled: true, available: ['en', 'de', 'it', 'fr'], default: 'en', autoDetect: false },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed += 1; console.log('  ✓ ' + msg); }
  else { failed += 1; console.error('  ✗ ' + msg); }
}

function catalog() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  dom.window.eval(readJs('i18n.js'));
  return dom.window.HF_I18N;
}

/** Boots a template with i18n.js (as server.js injects it) and the portal scripts, in `lang`. */
async function boot(consentPage, lang) {
  const cfg = Object.assign(JSON.parse(JSON.stringify(CONFIG_FIXTURE)), { consentPage });
  const html = await ejs.renderFile(P.join(TEMPLATES, 'classic.html'), {
    portalConfig: cfg, portalConfigJson: JSON.stringify(cfg), previewMode: false,
  });
  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://p.heidifi.ai/?apmac=aa:bb:cc:dd:ee:ff&mac=11:22:33:44:55:66&lang=' + lang,
    beforeParse(w) {
      w.HTMLFormElement.prototype.submit = function () {};
      w.fetch = (url, init) => {
        calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : {} });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, content: 'Doc text' }) });
      };
    },
  });
  const w = dom.window;
  for (const f of ['i18n.js', 'config.js', 'country-selector.js', 'form-logic.js']) {
    try { w.eval(readJs(f)); }
    catch (e) { console.error('   script threw in ' + f + ': ' + e.message); }
  }
  const d = w.document;
  d.getElementById('firstName').value = 'Test';
  d.getElementById('lastName').value = 'Guest';
  d.getElementById('email').value = 'guest@example.com';
  w.goToConsent();
  await sleep(20);
  return { w, d, calls };
}

const bodyOf = (calls, path) => (calls.find((c) => c.url.indexOf(path) !== -1) || {}).body;
const shown = (d) => ({
  heading: squash(d.querySelector('.consent-heading') && d.querySelector('.consent-heading').textContent),
  paragraphs: Array.from(d.querySelectorAll('.consent-box p')).map((p) => squash(p.textContent)),
  accept: squash(d.getElementById('btnAccept').textContent),
  decline: squash(d.getElementById('btnDecline').textContent),
  notice: squash(d.getElementById('hfConsentNotice') && d.getElementById('hfConsentNotice').textContent),
});

(async () => {
  const I = catalog();
  I.setLang('en');
  const EN = {};
  KEYS.forEach((k) => { EN[k] = I.t(k); });

  console.log('\nThe catalog has the consent copy in every language');
  for (const lang of ['de', 'it', 'fr']) {
    I.setLang(lang);
    const missing = KEYS.filter((k) => { const v = I.t(k); return !v || v === k || v === EN[k]; });
    ok(!missing.length, lang + ': all ' + KEYS.length + ' consent keys translated' + (missing.length ? ' (missing: ' + missing.join(', ') + ')' : ''));
    const both = I.t('consent.notice.both');
    const termsOnly = I.t('consent.notice.termsOnly');
    const privacyOnly = I.t('consent.notice.privacyOnly');
    ok(both.includes('{0}') && both.includes('{1}'), lang + ': the notice keeps both link placeholders');
    ok(termsOnly.includes('{0}') && !termsOnly.includes('{1}'), lang + ': the Terms-only notice keeps {0} only');
    ok(privacyOnly.includes('{1}') && !privacyOnly.includes('{0}'), lang + ': the Privacy-only notice keeps {1} only');
    ok(I.t('consent.notice.terms') === I.t('doc.terms') && I.t('consent.notice.privacy') === I.t('doc.privacy'),
      lang + ': the link words match the footer links');
  }

  for (const lang of ['de', 'it', 'fr']) {
    I.setLang(lang);
    const want = {
      heading: I.t('consent.heading'),
      paragraphs: [I.t('consent.bodyParagraph.0'), I.t('consent.bodyParagraph.1')],
      accept: I.t('consent.acceptButtonText'),
      decline: I.t('consent.declineButtonText'),
      notice: I.t('consent.notice.both').replace('{0}', I.t('consent.notice.terms')).replace('{1}', I.t('consent.notice.privacy')),
    };

    console.log('\n' + lang + ' guest, venue still on the English default (saved word for word)');
    {
      const { d, calls } = await boot(JSON.parse(JSON.stringify(EN_DEFAULT_PAGE)), lang);
      const s = shown(d);
      ok(s.heading === want.heading, 'heading in ' + lang + ': ' + s.heading);
      ok(s.paragraphs.join('|') === want.paragraphs.join('|'), 'consent words in ' + lang);
      ok(s.accept === want.accept && s.decline === want.decline, 'buttons in ' + lang + ': ' + s.accept + ' / ' + s.decline);
      ok(s.notice === want.notice, 'notice in ' + lang + ': ' + s.notice);
      d.getElementById('btnAccept').click();
      await sleep(40);
      const b = bodyOf(calls, '/api/create-user');
      ok(b && b.marketingConsent.text === want.paragraphs.join('\n\n'), 'the marketing record keeps the ' + lang + ' words the guest saw');
      ok(b && b.termsConsent.text === want.notice && b.privacyPolicyConsent.text === want.notice, 'the Terms and Privacy records keep the ' + lang + ' notice');
    }

    console.log('\n' + lang + ' guest, venue wrote its own consent words');
    {
      const own = Object.assign(JSON.parse(JSON.stringify(EN_DEFAULT_PAGE)), { bodyParagraphs: ['Venue words one.', 'Venue words two.'] });
      const { d, calls } = await boot(own, lang);
      const s = shown(d);
      ok(s.paragraphs.join('|') === 'Venue words one.|Venue words two.', 'the venue words stay as written');
      d.getElementById('btnAccept').click();
      await sleep(40);
      const b = bodyOf(calls, '/api/create-user');
      ok(b && b.marketingConsent.text === 'Venue words one.\n\nVenue words two.', 'the marketing record keeps the venue words');
    }
  }

  console.log('\nEnglish guest, venue on the English default');
  {
    const { d } = await boot(JSON.parse(JSON.stringify(EN_DEFAULT_PAGE)), 'en');
    const s = shown(d);
    ok(s.heading === EN_DEFAULT_PAGE.heading, 'English heading unchanged');
    ok(s.paragraphs.join('|') === EN_DEFAULT_PAGE.bodyParagraphs.join('|'), 'English consent words unchanged');
    ok(s.accept === EN_DEFAULT_PAGE.acceptButtonText && s.decline === EN_DEFAULT_PAGE.declineButtonText, 'English buttons unchanged');
    ok(s.notice === 'By continuing you accept the Terms of Service. The Privacy Policy explains how your details are used for WiFi access.', 'English notice unchanged');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
