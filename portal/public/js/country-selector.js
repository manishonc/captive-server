// ── 2. Country selector ────────────────────────────────────────────────────
// Every country libphonenumber knows, opening on the venue's own country
// (phoneCountry from /splash-config; CH when it is missing). On venue Wi-Fi every
// guest shares the venue's internet address, so the venue is the best guess the
// page has before the guest types. A tourist's number is caught by the check on
// Continue (form-logic.js, POST /api/phone-check).
//
// The placeholder is the selected country's example number. Every design used to
// open on 🇬🇧 +44 with the UK sample "7911 123456", and guests typed the sample
// in (#434).
//
// The table below is generated: change scripts/build-countries.js, not the rows.
// BEGIN GENERATED COUNTRY TABLE (scripts/build-countries.js, libphonenumber-js 1.13.18)
// [ISO code, dial code, English name, example mobile number, extra search words]
var COUNTRY_TABLE = [
  ["AF","93","Afghanistan","70 123 4567"],
  ["AX","358","Åland Islands","41 2345678"],
  ["AL","355","Albania","67 212 3456"],
  ["DZ","213","Algeria","551 23 45 67"],
  ["AS","1","American Samoa","684 733 1234"],
  ["AD","376","Andorra","312 345"],
  ["AO","244","Angola","923 123 456"],
  ["AI","1","Anguilla","264 235 1234"],
  ["AG","1","Antigua & Barbuda","268 464 1234"],
  ["AR","54","Argentina","9 11 2345 6789"],
  ["AM","374","Armenia","77 123456"],
  ["AW","297","Aruba","560 1234"],
  ["AC","247","Ascension Island","40123"],
  ["AU","61","Australia","412 345 678"],
  ["AT","43","Austria","664 123456"],
  ["AZ","994","Azerbaijan","40 123 45 67"],
  ["BS","1","Bahamas","242 359 1234"],
  ["BH","973","Bahrain","3600 1234"],
  ["BD","880","Bangladesh","1812 345678"],
  ["BB","1","Barbados","246 250 1234"],
  ["BY","375","Belarus","29 491 19 11"],
  ["BE","32","Belgium","450 00 12 34"],
  ["BZ","501","Belize","622 1234"],
  ["BJ","229","Benin","01 95 12 34 56"],
  ["BM","1","Bermuda","441 370 1234"],
  ["BT","975","Bhutan","17 12 34 56"],
  ["BO","591","Bolivia","71234567"],
  ["BA","387","Bosnia & Herzegovina","61 123 456"],
  ["BW","267","Botswana","71 123 456"],
  ["BR","55","Brazil","11 96123 4567"],
  ["IO","246","British Indian Ocean Territory","380 1234"],
  ["VG","1","British Virgin Islands","284 300 1234"],
  ["BN","673","Brunei","712 3456"],
  ["BG","359","Bulgaria","43 012 345"],
  ["BF","226","Burkina Faso","70 12 34 56"],
  ["BI","257","Burundi","79 56 12 34"],
  ["KH","855","Cambodia","91 234 567"],
  ["CM","237","Cameroon","6 71 23 45 67"],
  ["CA","1","Canada","506 234 5678"],
  ["CV","238","Cape Verde","991 12 34"],
  ["BQ","599","Caribbean Netherlands","318 1234"],
  ["KY","1","Cayman Islands","345 323 1234"],
  ["CF","236","Central African Republic","70 01 23 45"],
  ["TD","235","Chad","63 01 23 45"],
  ["CL","56","Chile","2 2123 4567"],
  ["CN","86","China","131 2345 6789"],
  ["CX","61","Christmas Island","412 345 678"],
  ["CC","61","Cocos (Keeling) Islands","412 345 678"],
  ["CO","57","Colombia","321 1234567"],
  ["KM","269","Comoros","321 23 45"],
  ["CG","242","Congo - Brazzaville","06 123 4567"],
  ["CD","243","Congo - Kinshasa","991 234 567","DRC"],
  ["CK","682","Cook Islands","71 234"],
  ["CR","506","Costa Rica","8312 3456"],
  ["CI","225","Côte d’Ivoire","01 23 45 6789","Ivory Coast"],
  ["HR","385","Croatia","92 123 4567"],
  ["CU","53","Cuba","5 1234567"],
  ["CW","599","Curaçao","9 518 1234"],
  ["CY","357","Cyprus","96 123456"],
  ["CZ","420","Czechia","601 123 456","Czech Republic"],
  ["DK","45","Denmark","34 41 23 45"],
  ["DJ","253","Djibouti","77 83 10 01"],
  ["DM","1","Dominica","767 225 1234"],
  ["DO","1","Dominican Republic","809 234 5678"],
  ["EC","593","Ecuador","99 123 4567"],
  ["EG","20","Egypt","10 01234567"],
  ["SV","503","El Salvador","7012 3456"],
  ["GQ","240","Equatorial Guinea","222 123 456"],
  ["ER","291","Eritrea","7 123 456"],
  ["EE","372","Estonia","5123 4567"],
  ["SZ","268","Eswatini","7612 3456","Swaziland"],
  ["ET","251","Ethiopia","91 123 4567"],
  ["FK","500","Falkland Islands","51234"],
  ["FO","298","Faroe Islands","21 12 34"],
  ["FJ","679","Fiji","701 2345"],
  ["FI","358","Finland","41 2345678"],
  ["FR","33","France","6 12 34 56 78"],
  ["GF","594","French Guiana","694 20 12 34"],
  ["PF","689","French Polynesia","87 12 34 56"],
  ["GA","241","Gabon","06 03 12 34"],
  ["GM","220","Gambia","301 2345"],
  ["GE","995","Georgia","555 12 34 56"],
  ["DE","49","Germany","1512 3456789"],
  ["GH","233","Ghana","23 123 4567"],
  ["GI","350","Gibraltar","57123456"],
  ["GR","30","Greece","691 234 5678"],
  ["GL","299","Greenland","22 12 34"],
  ["GD","1","Grenada","473 403 1234"],
  ["GP","590","Guadeloupe","690 00 12 34"],
  ["GU","1","Guam","671 300 1234"],
  ["GT","502","Guatemala","5123 4567"],
  ["GG","44","Guernsey","7781 123456"],
  ["GN","224","Guinea","601 12 34 56"],
  ["GW","245","Guinea-Bissau","955 012 345"],
  ["GY","592","Guyana","609 1234"],
  ["HT","509","Haiti","34 10 1234"],
  ["HN","504","Honduras","9123 4567"],
  ["HK","852","Hong Kong","5123 4567"],
  ["HU","36","Hungary","20 123 4567"],
  ["IS","354","Iceland","611 1234"],
  ["IN","91","India","81234 56789"],
  ["ID","62","Indonesia","812 345 678"],
  ["IR","98","Iran","912 345 6789"],
  ["IQ","964","Iraq","791 234 5678"],
  ["IE","353","Ireland","85 012 3456"],
  ["IM","44","Isle of Man","7924 123456"],
  ["IL","972","Israel","50 234 5678"],
  ["IT","39","Italy","312 345 6789"],
  ["JM","1","Jamaica","876 210 1234"],
  ["JP","81","Japan","90 1234 5678"],
  ["JE","44","Jersey","7797 712345"],
  ["JO","962","Jordan","7 9012 3456"],
  ["KZ","7","Kazakhstan","771 000 9998"],
  ["KE","254","Kenya","712 123456"],
  ["KI","686","Kiribati","72001234"],
  ["XK","383","Kosovo","43 201 234"],
  ["KW","965","Kuwait","500 12345"],
  ["KG","996","Kyrgyzstan","700 123 456"],
  ["LA","856","Laos","20 23 123 456"],
  ["LV","371","Latvia","21 234 567"],
  ["LB","961","Lebanon","71 123 456"],
  ["LS","266","Lesotho","5012 3456"],
  ["LR","231","Liberia","77 012 3456"],
  ["LY","218","Libya","91 2345678"],
  ["LI","423","Liechtenstein","660 234 567"],
  ["LT","370","Lithuania","612 34567"],
  ["LU","352","Luxembourg","628 123 456"],
  ["MO","853","Macao","6612 3456"],
  ["MG","261","Madagascar","32 12 345 67"],
  ["MW","265","Malawi","991 23 45 67"],
  ["MY","60","Malaysia","12 345 6789"],
  ["MV","960","Maldives","771 2345"],
  ["ML","223","Mali","65 01 23 45"],
  ["MT","356","Malta","9696 1234"],
  ["MH","692","Marshall Islands","235 1234"],
  ["MQ","596","Martinique","696 20 12 34"],
  ["MR","222","Mauritania","22 12 34 56"],
  ["MU","230","Mauritius","5251 2345"],
  ["YT","262","Mayotte","639 01 23 45"],
  ["MX","52","Mexico","222 123 4567"],
  ["FM","691","Micronesia","350 1234"],
  ["MD","373","Moldova","621 12 345"],
  ["MC","377","Monaco","6 12 34 56 78"],
  ["MN","976","Mongolia","8812 3456"],
  ["ME","382","Montenegro","60 123 456"],
  ["MS","1","Montserrat","664 492 3456"],
  ["MA","212","Morocco","6 50 12 34 56"],
  ["MZ","258","Mozambique","82 123 4567"],
  ["MM","95","Myanmar (Burma)","9 212 3456"],
  ["NA","264","Namibia","81 123 4567"],
  ["NR","674","Nauru","555 1234"],
  ["NP","977","Nepal","984 1234567"],
  ["NL","31","Netherlands","6 12345678","Holland"],
  ["NC","687","New Caledonia","75 12 34"],
  ["NZ","64","New Zealand","21 123 4567"],
  ["NI","505","Nicaragua","8123 4567"],
  ["NE","227","Niger","93 12 34 56"],
  ["NG","234","Nigeria","802 123 4567"],
  ["NU","683","Niue","888 4012"],
  ["NF","672","Norfolk Island","3 81234"],
  ["KP","850","North Korea","192 123 4567"],
  ["MK","389","North Macedonia","72 345 678","Macedonia"],
  ["MP","1","Northern Mariana Islands","670 234 5678"],
  ["NO","47","Norway","406 12 345"],
  ["OM","968","Oman","9212 3456"],
  ["PK","92","Pakistan","301 2345678"],
  ["PW","680","Palau","620 1234"],
  ["PS","970","Palestine","599 123 456"],
  ["PA","507","Panama","6123 4567"],
  ["PG","675","Papua New Guinea","7012 3456"],
  ["PY","595","Paraguay","961 456789"],
  ["PE","51","Peru","912 345 678"],
  ["PH","63","Philippines","905 123 4567"],
  ["PL","48","Poland","512 345 678"],
  ["PT","351","Portugal","912 345 678"],
  ["PR","1","Puerto Rico","787 234 5678"],
  ["QA","974","Qatar","3312 3456"],
  ["RE","262","Réunion","692 12 34 56"],
  ["RO","40","Romania","712 034 567"],
  ["RU","7","Russia","912 345 67 89"],
  ["RW","250","Rwanda","720 123 456"],
  ["WS","685","Samoa","72 12345"],
  ["SM","378","San Marino","66 66 12 12"],
  ["ST","239","São Tomé & Príncipe","981 2345"],
  ["SA","966","Saudi Arabia","51 234 5678"],
  ["SN","221","Senegal","70 123 45 67"],
  ["RS","381","Serbia","60 1234567"],
  ["SC","248","Seychelles","2 510 123"],
  ["SL","232","Sierra Leone","25 123456"],
  ["SG","65","Singapore","8123 4567"],
  ["SX","1","Sint Maarten","721 520 5678"],
  ["SK","421","Slovakia","912 123 456"],
  ["SI","386","Slovenia","31 234 567"],
  ["SB","677","Solomon Islands","74 21234"],
  ["SO","252","Somalia","7 1123456"],
  ["ZA","27","South Africa","71 123 4567"],
  ["KR","82","South Korea","10 2000 0000","Korea"],
  ["SS","211","South Sudan","977 123 456"],
  ["ES","34","Spain","612 34 56 78"],
  ["LK","94","Sri Lanka","71 234 5678"],
  ["BL","590","St. Barthélemy","690 00 12 34"],
  ["SH","290","St. Helena","51234"],
  ["KN","1","St. Kitts & Nevis","869 765 2917"],
  ["LC","1","St. Lucia","758 284 5678"],
  ["MF","590","St. Martin","690 00 12 34"],
  ["PM","508","St. Pierre & Miquelon","55 12 34"],
  ["VC","1","St. Vincent & Grenadines","784 430 1234"],
  ["SD","249","Sudan","91 123 1234"],
  ["SR","597","Suriname","741 2345"],
  ["SJ","47","Svalbard & Jan Mayen","412 34 567"],
  ["SE","46","Sweden","70 123 45 67"],
  ["CH","41","Switzerland","78 123 45 67"],
  ["SY","963","Syria","944 567 890"],
  ["TW","886","Taiwan","912 345 678"],
  ["TJ","992","Tajikistan","91 712 3456"],
  ["TZ","255","Tanzania","621 234 567"],
  ["TH","66","Thailand","81 234 5678"],
  ["TL","670","Timor-Leste","7721 2345"],
  ["TG","228","Togo","90 11 23 45"],
  ["TK","690","Tokelau","7290"],
  ["TO","676","Tonga","771 5123"],
  ["TT","1","Trinidad & Tobago","868 291 1234"],
  ["TA","290","Tristan da Cunha","8999"],
  ["TN","216","Tunisia","20 123 456"],
  ["TR","90","Türkiye","501 234 56 78","Turkey"],
  ["TM","993","Turkmenistan","66 123456"],
  ["TC","1","Turks & Caicos Islands","649 231 1234"],
  ["TV","688","Tuvalu","90 1234"],
  ["VI","1","U.S. Virgin Islands","340 642 1234"],
  ["UG","256","Uganda","712 345678"],
  ["UA","380","Ukraine","50 123 4567"],
  ["AE","971","United Arab Emirates","50 123 4567","UAE Emirates Dubai"],
  ["GB","44","United Kingdom","7400 123456","UK Britain England Scotland Wales"],
  ["US","1","United States","201 555 0123","USA America"],
  ["UY","598","Uruguay","94 231 234"],
  ["UZ","998","Uzbekistan","91 234 56 78"],
  ["VU","678","Vanuatu","591 2345"],
  ["VA","39","Vatican City","312 345 6789","Holy See"],
  ["VE","58","Venezuela","412 1234567"],
  ["VN","84","Vietnam","912 345 678"],
  ["WF","681","Wallis & Futuna","82 12 34"],
  ["EH","212","Western Sahara","6 50 12 34 56"],
  ["YE","967","Yemen","712 345 678"],
  ["ZM","260","Zambia","95 5123456"],
  ["ZW","263","Zimbabwe","71 234 5678"],
];
// Main country of each dial code that several countries share.
var SHARED_DIAL_MAIN = {"1":"US","7":"RU","39":"IT","44":"GB","47":"NO","61":"AU","212":"MA","262":"RE","290":"SH","358":"FI","590":"GP","599":"CW"};
// END GENERATED COUNTRY TABLE

var DEFAULT_PHONE_COUNTRY = 'CH';

var COUNTRIES = COUNTRY_TABLE.map(function (r) {
  return { code: r[0], dial: '+' + r[1], name: r[2], example: r[3] || '', also: r[4] || '' };
});
var COUNTRY_BY_CODE = {};
var COUNTRY_BY_DIAL = {}; // dial digits → main country for that code
COUNTRIES.forEach(function (c) {
  COUNTRY_BY_CODE[c.code] = c;
  var digits = c.dial.slice(1);
  if (!COUNTRY_BY_DIAL[digits]) COUNTRY_BY_DIAL[digits] = SHARED_DIAL_MAIN[digits] || c.code;
});

var _phoneCountry = null; // ISO code of the flag the box shows

function toFlag(code) {
  return code.toUpperCase().replace(/./g, function(c) {
    return String.fromCodePoint(0x1F1E6 - 65 + c.charCodeAt(0));
  });
}

function escapeCountryText(s) {
  return String(s).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

function venuePhoneCountry() {
  var cfg = (typeof RAW_CONFIG !== 'undefined' && RAW_CONFIG) || window.PORTAL_CONFIG || {};
  var code = String(cfg.phoneCountry || '').toUpperCase();
  return COUNTRY_BY_CODE[code] ? code : DEFAULT_PHONE_COUNTRY;
}

function phoneCountry() {
  return _phoneCountry || venuePhoneCountry();
}

// Flag, dial code, the hidden field the Aruba form posts, and the example number.
function setPhoneCountry(code) {
  var c = COUNTRY_BY_CODE[String(code || '').toUpperCase()];
  if (!c) return false;
  _phoneCountry = c.code;
  var flag = document.getElementById('selectedFlag');
  var dial = document.getElementById('selectedCode');
  var hidden = document.getElementById('f_phoneCountryCode');
  var btn = document.getElementById('countryBtn');
  if (flag) flag.textContent = toFlag(c.code);
  if (dial) dial.textContent = c.dial;
  if (hidden) hidden.value = c.dial;
  if (btn) btn.setAttribute('data-country', c.code);
  refreshPhonePlaceholder();
  return true;
}

// The venue's own placeholder (Login page settings) wins: config.js marks it on
// every paint. Otherwise the box shows the selected country's example.
function refreshPhonePlaceholder() {
  var input = document.getElementById('phone');
  if (!input || input.dataset.customPlaceholder === '1') return;
  var c = COUNTRY_BY_CODE[phoneCountry()];
  if (c && c.example) input.setAttribute('placeholder', c.example);
}

// Search matches the English name, extra words, ISO code, dial code, and the
// name in the guest's language where the browser knows it ("Schweiz", "Inde").
var _localNames = { lang: null, names: null };
function localCountryName(code) {
  var lang = (typeof ACTIVE_LANG !== 'undefined' && ACTIVE_LANG) || 'en';
  if (lang === 'en') return '';
  if (_localNames.lang !== lang) {
    _localNames = { lang: lang, names: null };
    try { _localNames.names = new Intl.DisplayNames([lang], { type: 'region' }); } catch (e) {}
  }
  try { return (_localNames.names && _localNames.names.of(code)) || ''; } catch (e) { return ''; }
}

function foldText(s) {
  var lower = String(s || '').toLowerCase();
  return lower.normalize ? lower.normalize('NFD').replace(/[̀-ͯ]/g, '') : lower;
}

function countryMatches(c, q) {
  if (!q) return true;
  if (c.dial.indexOf(q) !== -1 || c.dial.slice(1).indexOf(q) === 0) return true;
  if (c.code.toLowerCase() === q) return true;
  var words = c.name + ' ' + c.also + ' ' + localCountryName(c.code);
  return foldText(words).indexOf(foldText(q)) !== -1;
}

function renderCountries(q) {
  var list = document.getElementById('countryList');
  if (!list) return;
  var ql = String(q || '').trim().toLowerCase();
  var venue = COUNTRY_BY_CODE[venuePhoneCountry()];
  // The venue's country first, then A to Z.
  var ordered = venue
    ? [venue].concat(COUNTRIES.filter(function (c) { return c.code !== venue.code; }))
    : COUNTRIES;
  var selected = phoneCountry();
  var html = '';
  ordered.forEach(function (c) {
    if (!countryMatches(c, ql)) return;
    html += '<div class="country-option" role="option" data-code="' + c.code + '"' +
      ' aria-selected="' + (c.code === selected ? 'true' : 'false') + '">' +
      '<span class="opt-flag">' + toFlag(c.code) + '</span>' +
      '<span class="opt-name">' + escapeCountryText(c.name) + '</span>' +
      '<span class="opt-code">' + c.dial + '</span></div>';
  });
  list.innerHTML = html ||
    '<div style="padding:12px 14px;color:#bbb;font-size:13px">'
      + (window.HF_I18N ? window.HF_I18N.t('country.noResults') : 'No results')
      + '</div>';
}

function selectCountry(code) {
  setPhoneCountry(code);
  closeDropdown();
  // A country picked after the number check complained answers that complaint.
  if (typeof clearPhoneCheckError === 'function') clearPhoneCheckError();
  var phone = document.getElementById('phone');
  if (phone) phone.focus();
}

// "+91…" or "0091…" typed into the box moves the flag. A code several countries
// share (+1, +44, +7) stays on the current or venue country when it has that
// code, else goes to the code's main country; the check on Continue then names
// the exact one. Calling codes are prefix-free, so the first match is the only one.
function countryFromTyped(value) {
  var v = String(value || '').replace(/[\s().\- ]/g, '');
  var digits;
  if (v.charAt(0) === '+') digits = v.slice(1);
  else if (v.slice(0, 2) === '00') digits = v.slice(2);
  else return null;
  digits = digits.replace(/\D/g, '');
  for (var len = 1; len <= 3 && len <= digits.length; len++) {
    var dial = digits.slice(0, len);
    var main = COUNTRY_BY_DIAL[dial];
    if (!main) continue;
    var current = COUNTRY_BY_CODE[phoneCountry()];
    if (current && current.dial === '+' + dial) return current.code;
    var venue = COUNTRY_BY_CODE[venuePhoneCountry()];
    if (venue && venue.dial === '+' + dial) return venue.code;
    return main;
  }
  return null;
}

function openDropdown() {
  var dropdown = document.getElementById('countryDropdown');
  var btn = document.getElementById('countryBtn');

  // Reset any previously applied flip position
  dropdown.style.top = '';
  dropdown.style.bottom = '';

  dropdown.classList.add('open');
  btn.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  document.getElementById('countrySearch').value = '';
  renderCountries('');

  // Smart flip: open upward if not enough space below the button
  var rect = btn.getBoundingClientRect();
  var spaceBelow = window.innerHeight - rect.bottom;
  if (spaceBelow < 280 && rect.top > 180) {
    dropdown.style.top = 'auto';
    dropdown.style.bottom = 'calc(100% + 4px)';
  }

  setTimeout(function() { document.getElementById('countrySearch').focus(); }, 50);
}

function closeDropdown() {
  document.getElementById('countryDropdown').classList.remove('open');
  document.getElementById('countryBtn').classList.remove('open');
  document.getElementById('countryBtn').setAttribute('aria-expanded', 'false');
}

document.getElementById('countryBtn').addEventListener('click', function(e) {
  e.stopPropagation();
  document.getElementById('countryDropdown').classList.contains('open')
    ? closeDropdown() : openDropdown();
});
document.getElementById('countrySearch').addEventListener('input', function() {
  renderCountries(this.value);
});
document.getElementById('countryList').addEventListener('click', function (e) {
  var opt = e.target && e.target.closest ? e.target.closest('.country-option') : null;
  if (opt && opt.getAttribute('data-code')) selectCountry(opt.getAttribute('data-code'));
});
document.getElementById('phone').addEventListener('input', function () {
  var code = countryFromTyped(this.value);
  if (code && code !== phoneCountry()) setPhoneCountry(code);
});
document.addEventListener('click', function(e) {
  if (!document.getElementById('phoneWrapper').contains(e.target)) closeDropdown();
});
setPhoneCountry(venuePhoneCountry());
renderCountries('');
