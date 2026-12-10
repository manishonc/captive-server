/**
 * The splash phone box: venue country default, every country, the example
 * placeholder, the live flag switch and the number check on Continue (#434).
 *
 * Run: node tests/phone-box.test.cjs        (from captive-server/portal)
 * Requires jsdom:  npm i --no-save jsdom
 *
 * /api/phone-check is answered by the real phone-check.js, so these flows run
 * the same verdicts a guest gets.
 */

const fs = require('fs');
const P = require('path');
const ejs = require(P.join(__dirname, '..', 'node_modules', 'ejs'));
const { JSDOM } = require('jsdom');
const { checkPhone } = require('../phone-check');

const PORTAL = P.join(__dirname, '..');
const TEMPLATES = fs.readdirSync(P.join(PORTAL, 'public/templates')).filter((f) => f.endsWith('.html'));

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
    heading: 'Privacy', subheading: '', bodyParagraphs: ['We care.'],
    acceptButtonText: 'Accept', declineButtonText: 'No thanks',
  },
  verificationPage: { enabled: false },
  connectedPage: {
    title: 'Connected', subtitle: '', showTitle: true, showSubtitle: false, showLogo: true,
    buttonText: 'Go', buttonUrl: 'https://heidifi.ai/', showButton: true, autoSubmit: false,
    customFields: [], redirectEnabled: false, redirectUrl: '', redirectDelaySeconds: 3,
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed += 1; console.log('  ✓ ' + msg); }
  else { failed += 1; console.error('  ✗ ' + msg); }
}

/**
 * Boots a template with i18n.js, config.js, country-selector.js and form-logic.js.
 * `check` replaces the /api/phone-check answer: 'down' rejects, 'hang' never
 * answers, a function gets the request body.
 */
async function boot({ template = 'classic', config = {}, langs = ['en'], check = null } = {}) {
  const cfg = Object.assign(JSON.parse(JSON.stringify(CONFIG_FIXTURE)), config, { templateId: template });
  const html = await ejs.renderFile(P.join(PORTAL, 'public/templates', template + '.html'), {
    portalConfig: cfg, portalConfigJson: JSON.stringify(cfg), previewMode: false,
  });
  const calls = [];
  const errors = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://p.heidifi.ai/?apmac=aa:bb:cc:dd:ee:ff&mac=11:22:33:44:55:66',
    beforeParse(w) {
      w.HTMLFormElement.prototype.submit = function () {};
      Object.defineProperty(w.navigator, 'languages', { get: () => langs });
      Object.defineProperty(w.navigator, 'language', { get: () => langs[0] });
      w.fetch = (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : {};
        calls.push({ url: String(url), body });
        if (String(url).indexOf('/api/phone-check') !== -1) {
          if (check === 'down') return Promise.reject(new TypeError('Failed to fetch'));
          if (check === 'hang') return new Promise(() => {});
          const verdict = typeof check === 'function' ? check(body) : checkPhone(body);
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(verdict) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
      };
    },
  });
  const w = dom.window;
  for (const f of ['i18n.js', 'config.js', 'country-selector.js', 'form-logic.js']) {
    try { w.eval(fs.readFileSync(P.join(PORTAL, 'public/js', f), 'utf8')); }
    catch (e) { errors.push(f + ': ' + e.message); }
  }
  const d = w.document;
  const $ = (id) => d.getElementById(id);
  return {
    w, d, $, calls, errors,
    checks: () => calls.filter((c) => c.url.indexOf('/api/phone-check') !== -1),
    fill(phone) {
      $('firstName').value = 'Test';
      $('lastName').value = 'Guest';
      $('email').value = 'guest@example.com';
      $('phone').value = phone;
    },
    type(value) {
      $('phone').value = value;
      $('phone').dispatchEvent(new w.Event('input', { bubbles: true }));
    },
    onConsent: () => !$('step2').classList.contains('hidden') && $('step1').classList.contains('hidden'),
    error: () => ($('step1Error').style.display === 'block' ? $('step1Error').textContent : ''),
    suggestButton: () => d.querySelector('#step1Error .hf-phone-suggest'),
    flag: () => $('selectedFlag').textContent + ' ' + $('selectedCode').textContent,
  };
}

(async () => {
  console.log('\nOpens on the venue\'s country');
  {
    const p = await boot();
    ok(!p.errors.length, 'scripts run without errors' + (p.errors.length ? ': ' + p.errors.join('; ') : ''));
    ok(p.flag() === '🇨🇭 +41', 'no phoneCountry in the config: 🇨🇭 +41 (got ' + p.flag() + ')');
    ok(p.$('f_phoneCountryCode').value === '+41', 'the Aruba hidden field says +41');
    ok(p.$('phone').getAttribute('placeholder') === '78 123 45 67', 'placeholder is the Swiss example');
  }
  {
    const p = await boot({ config: { phoneCountry: 'DE' } });
    ok(p.flag() === '🇩🇪 +49', 'phoneCountry DE: 🇩🇪 +49');
    ok(p.$('f_phoneCountryCode').value === '+49', 'hidden field follows');
    ok(p.$('phone').getAttribute('placeholder') === '1512 3456789', 'placeholder is the German example');
    p.$('countryBtn').click();
    const first = p.d.querySelector('#countryList .country-option');
    ok(first && first.getAttribute('data-code') === 'DE', 'the venue\'s country is first in the list');
    ok(p.d.querySelectorAll('#countryList .country-option').length === 245, 'all 245 countries are listed');
  }
  {
    const p = await boot({ config: { phoneCountry: 'zz' } });
    ok(p.flag() === '🇨🇭 +41', 'an unknown phoneCountry falls back to Switzerland');
  }

  console.log('\nEvery design');
  {
    let bad = [];
    for (const file of TEMPLATES) {
      const p = await boot({ template: file.replace(/\.html$/, ''), config: { phoneCountry: 'AT' } });
      if (p.errors.length || p.flag() !== '🇦🇹 +43' || p.$('f_phoneCountryCode').value !== '+43'
        || p.$('phone').getAttribute('placeholder') !== '664 123456') bad.push(file);
    }
    ok(!bad.length, TEMPLATES.length + ' templates open on the venue country with its example' + (bad.length ? ' (failed: ' + bad.join(', ') + ')' : ''));
  }

  console.log('\nThe example follows the flag, the venue\'s own placeholder wins');
  {
    const p = await boot();
    p.$('countryBtn').click();
    p.d.querySelector('#countryList .country-option[data-code="IN"]').click();
    ok(p.flag() === '🇮🇳 +91', 'picking India from the list switches the flag');
    ok(p.$('phone').getAttribute('placeholder') === '81234 56789', 'and the example');
    ok(p.$('f_phoneCountryCode').value === '+91', 'and the hidden field');
  }
  {
    const fields = JSON.parse(JSON.stringify(CONFIG_FIXTURE.loginPage.fields));
    fields.phone.placeholder = 'Your mobile';
    const p = await boot({ config: { loginPage: { fields, buttonText: 'Continue', customFields: [] } } });
    ok(p.$('phone').getAttribute('placeholder') === 'Your mobile', 'venue placeholder shown');
    p.w.setPhoneCountry('IN');
    ok(p.$('phone').getAttribute('placeholder') === 'Your mobile', 'and kept when the flag changes');
    p.w.setLanguage('de', { persist: false });
    ok(p.$('phone').getAttribute('placeholder') === 'Your mobile', 'and after a language switch');
  }
  {
    const p = await boot();
    p.w.setLanguage('fr', { persist: false });
    ok(p.$('phone').getAttribute('placeholder') === '78 123 45 67', 'a language switch keeps the country example');
  }

  console.log('\nTyping a country code moves the flag');
  {
    const p = await boot();
    p.type('+9');
    ok(p.flag() === '🇨🇭 +41', '"+9" is not a code yet: no change');
    p.type('+91');
    ok(p.flag() === '🇮🇳 +91', '"+91" → India');
    p.type('0044 7');
    ok(p.flag() === '🇬🇧 +44', '"0044" → UK');
    p.type('+1 4');
    ok(p.flag() === '🇺🇸 +1', '"+1" → the main +1 country');
    p.type('079 555');
    ok(p.flag() === '🇺🇸 +1', 'a national number moves nothing');
  }

  console.log('\nContinue: a number that fits');
  {
    const p = await boot();
    p.fill('079 555 12 34');
    await p.w.goToConsent();
    ok(p.onConsent(), 'goes on to the consent step');
    ok(p.checks().length === 1, 'one check');
    const body = p.checks()[0].body;
    ok(body.country === 'CH' && body.phone === '079 555 12 34', 'the check gets the flag and the number as typed');
    ok(Array.isArray(body.langs), 'and the browser languages');
    ok(p.$('phone').value === '79 555 12 34', 'the box holds the national number');
  }
  {
    const p = await boot();
    p.fill('');
    p.type('+91 98765 43210');
    p.w.goToConsent();
    await sleep(20);
    ok(p.onConsent(), '"+91 98765 43210" goes on');
    ok(p.flag() === '🇮🇳 +91', 'under 🇮🇳 +91');
    ok(p.$('phone').value === '98765 43210', 'with the national number in the box');
    p.$('btnAccept').click();
    await sleep(40);
    const created = (p.calls.find((c) => c.url.indexOf('/api/create-user') !== -1) || {}).body || {};
    ok(created.phone === '98765 43210' && created.phoneCountryCode === '+91', 'create-user gets 98765 43210 on +91');
  }

  console.log('\nContinue: a tourist\'s number under the venue flag');
  {
    const p = await boot({ langs: ['en-IN', 'en'] });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(!p.onConsent(), 'stays on step 1');
    ok(/doesn't look like a 🇨🇭 \+41 mobile number/.test(p.error()), 'says why: ' + p.error());
    ok(/tap the button again/.test(p.error()), 'says how to keep it anyway');
    const btn = p.suggestButton();
    ok(btn && btn.textContent === 'Use 🇮🇳 +91', 'offers "Use 🇮🇳 +91"');
    btn.click();
    await sleep(20);
    ok(p.flag() === '🇮🇳 +91', 'one tap switches the flag');
    ok(p.onConsent(), 'and goes on');
    ok(p.error() === '', 'the error is gone');
    ok(p.checks().length === 2, 'the new pick was checked again');
  }

  console.log('\nContinue: no likely country, and the guest stands by the number');
  {
    const p = await boot({ langs: ['en-US'] });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(!p.onConsent() && p.error(), 'error shown');
    ok(!p.suggestButton(), 'no suggestion when five countries fit');
    await p.w.goToConsent();
    ok(p.onConsent(), 'second Continue with the same number goes on');
    ok(p.checks().length === 1, 'without asking the server again');
  }
  {
    const p = await boot({ langs: ['en-US'] });
    p.fill('98765 43210');
    await p.w.goToConsent();
    p.$('phone').value = '98765 43211';
    await p.w.goToConsent();
    ok(!p.onConsent() && p.checks().length === 2, 'a changed number is checked again');
  }
  {
    const p = await boot({ langs: ['en-US'] });
    p.fill('98765 43210');
    await p.w.goToConsent();
    p.$('countryBtn').click();
    p.d.querySelector('#countryList .country-option[data-code="IN"]').click();
    ok(p.error() === '', 'picking a country from the list clears the error');
    await p.w.goToConsent();
    ok(p.onConsent(), 'and the number goes on under 🇮🇳 +91');
  }

  console.log('\nThe example number never passes');
  {
    const p = await boot();
    p.fill('78 123 45 67');
    await p.w.goToConsent();
    ok(/example number/.test(p.error()), 'the example in the box is refused: ' + p.error());
    ok(p.checks().length === 0, 'without asking the server');
    await p.w.goToConsent();
    ok(!p.onConsent(), 'a second Continue does not let it through');
  }
  {
    const p = await boot();
    p.fill('079 123 45 67');
    await p.w.goToConsent();
    ok(/example number/.test(p.error()) && !p.suggestButton(), 'the old Swiss placeholder is refused by the server');
    await p.w.goToConsent();
    ok(!p.onConsent(), 'every time');
  }
  {
    const fields = JSON.parse(JSON.stringify(CONFIG_FIXTURE.loginPage.fields));
    fields.phone.placeholder = '079 000 00 00';
    const p = await boot({ config: { loginPage: { fields, buttonText: 'Continue', customFields: [] } } });
    p.fill('079 000 00 00');
    await p.w.goToConsent();
    ok(/example number/.test(p.error()), 'a venue\'s own sample number is refused too');
  }

  console.log('\nThe check never costs anyone their Wi-Fi');
  {
    const p = await boot({ check: 'down' });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(p.onConsent(), 'server unreachable: goes on');
  }
  {
    const p = await boot({ check: 'hang' });
    p.w.eval('PHONE_CHECK_TIMEOUT_MS = 50');
    p.fill('98765 43210');
    const t0 = Date.now();
    await p.w.goToConsent();
    ok(p.onConsent(), 'no answer: goes on after the timeout (' + (Date.now() - t0) + ' ms)');
    ok(p.$('btnNext').disabled === false, 'Continue is enabled again');
  }
  {
    const p = await boot({ check: () => ({ success: true }) });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(p.onConsent(), 'an answer without a verdict: goes on');
  }
  {
    const p = await boot({ check: () => ({ valid: true, unchecked: true }) });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(p.onConsent() && p.$('phone').value === '98765 43210', 'over the rate cap ("unchecked"): goes on, number untouched');
  }

  console.log('\nNo number, no check');
  {
    const p = await boot();
    p.fill('');
    p.w.goToConsent();
    ok(p.onConsent(), 'an empty optional phone goes on in the same tick');
    ok(p.checks().length === 0, 'without a check');
  }
  {
    const fields = JSON.parse(JSON.stringify(CONFIG_FIXTURE.loginPage.fields));
    fields.phone.enabled = false;
    const p = await boot({ config: { loginPage: { fields, buttonText: 'Continue', customFields: [] } } });
    p.fill('98765 43210');
    await p.w.goToConsent();
    ok(p.onConsent() && p.checks().length === 0, 'a hidden phone field is never checked');
  }

  console.log('\nDouble tap while the check is out');
  {
    let release;
    const p = await boot({ check: (body) => new Promise((r) => { release = () => r(checkPhone(body)); }) });
    // The mock resolves with a promise; json() unwraps it.
    p.fill('079 555 12 34');
    const first = p.w.goToConsent();
    p.w.goToConsent();
    ok(p.$('btnNext').disabled === true, 'Continue is disabled while checking');
    release();
    await first;
    ok(p.checks().length === 1, 'one check for two taps');
    ok(p.onConsent(), 'goes on once');
  }

  console.log('\nIn the guest\'s language');
  {
    const p = await boot({ config: { languages: { enabled: true, available: ['en', 'de'], default: 'de' } }, langs: ['de-DE'] });
    p.w.setLanguage('de', { persist: false });
    p.fill('0176 12345678');
    await p.w.goToConsent();
    ok(/Mobilnummer für 🇨🇭 \+41/.test(p.error()), 'German error: ' + p.error());
    ok(p.suggestButton() && p.suggestButton().textContent === '🇩🇪 +49 verwenden', 'German button: "🇩🇪 +49 verwenden"');
    p.w.renderCountries('schweiz');
    const opts = p.d.querySelectorAll('#countryList .country-option');
    ok(opts.length === 1 && opts[0].getAttribute('data-code') === 'CH', 'search "schweiz" finds Switzerland');
  }
  {
    const p = await boot();
    const find = (q) => { p.w.renderCountries(q); return Array.from(p.d.querySelectorAll('#countryList .country-option')).map((o) => o.getAttribute('data-code')); };
    ok(find('uae').includes('AE'), 'search "uae" finds the Emirates');
    ok(find('+41').includes('CH'), 'search "+41" finds Switzerland');
    ok(find('cote').includes('CI'), 'search "cote" finds Côte d’Ivoire');
    ok(find('turkey').includes('TR'), 'search "turkey" finds Türkiye');
    find('bosnia');
    ok(p.d.querySelector('#countryList .country-option[data-code="BA"] .opt-name').textContent === 'Bosnia & Herzegovina', 'names with "&" render as text');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
