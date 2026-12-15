/**
 * Shared by /, /mix and /intake. No build step: this file is served as-is.
 *
 * Attribution is first-touch and last-touch, kept in localStorage for 30 days.
 * sessionStorage alone was dropped by the Instagram in-app browser, so a lead
 * who landed from an ad often arrived at the form with nothing to send.
 *
 * fbclid is case-sensitive. Never lowercase it.
 *
 * LEAD_VALUE, LEAD_CURRENCY and the content name must match functions/api/intake.js.
 */
(function () {
  var TTL = 30 * 24 * 60 * 60 * 1000;
  var KEY = 'journals_attr';
  var PARAM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'ad_id', 'adset_id'];

  window.JOURNALS_PIXEL_ID = '2076925979518264';
  window.JOURNALS_LEAD_VALUE = 40;
  window.JOURNALS_LEAD_CURRENCY = 'USD';
  window.JOURNALS_CONTENT_NAME = 'Mix & Master Intake';

  // MATT: set this to true only after you approve the "what happens next" offer.
  // It promises free notes within 24 hours and a $200 mix + master. Off until then.
  window.JOURNALS_SHOW_WHAT_HAPPENS_NEXT = false;

  function clip(value, max) {
    return String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
  }

  function fresh(touch) {
    if (!touch || !touch.landed_at) return false;
    var t = Date.parse(touch.landed_at);
    if (!isFinite(t)) return false;
    return (Date.now() - t) < TTL;
  }

  function readStore() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return migrateSession();
      var data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return null;
      if (!fresh(data.first)) data.first = null;
      if (!fresh(data.last)) data.last = null;
      if (!data.first && !data.last) {
        localStorage.removeItem(KEY);
        return null;
      }
      return data;
    } catch (e) {
      return null;
    }
  }

  function writeStore(data) {
    try { localStorage.setItem(KEY, JSON.stringify(data)); }
    catch (e) { /* private mode / storage full — attribution is optional */ }
  }

  // Older pages stored a flat object in sessionStorage under the same key.
  function migrateSession() {
    try {
      var raw = sessionStorage.getItem(KEY);
      if (!raw) return null;
      var old = JSON.parse(raw);
      if (!old || typeof old !== 'object' || old.first || old.last) return null;
      var touch = {};
      PARAM_KEYS.concat(['referrer', 'landed_at']).forEach(function (k) {
        if (!old[k]) return;
        var max = k === 'fbclid' ? 1024 : 300;
        var value = clip(old[k], max);
        if (value) touch[k] = value;
      });
      if (!touch.landed_at) touch.landed_at = new Date().toISOString();
      if (!fresh(touch)) return null;
      var data = { first: touch, last: touch };
      writeStore(data);
      return data;
    } catch (e) {
      return null;
    }
  }

  function capture() {
    var found = {};
    try {
      var q = new URLSearchParams(window.location.search);
      PARAM_KEYS.forEach(function (k) {
        var v = q.get(k);
        if (!v) return;
        var max = k === 'fbclid' ? 1024 : 300;
        var value = clip(v, max);
        if (value) found[k] = value;
      });
    } catch (e) {
      return;
    }
    if (!Object.keys(found).length) {
      readStore();
      return;
    }
    found.landing_path = clip(window.location.pathname + window.location.search, 800);
    found.landed_at = new Date().toISOString();
    if (document.referrer) found.referrer = clip(document.referrer, 300);

    var store = readStore() || {};
    if (!fresh(store.first)) store.first = found;
    store.last = found;
    writeStore(store);
  }

  window.journalsAttribution = function () {
    var store = readStore() || {};
    var out = {};
    if (store.first) out.first = store.first;
    if (store.last) out.last = store.last;
    return out;
  };

  // Lowercase, punctuation removed, letters (including accents) kept.
  // Keep in sync with normalizeName in functions/api/intake.js.
  window.journalsNormalizeName = function (value) {
    var s = String(value || '').trim().toLowerCase();
    try {
      s = s.replace(/[^\p{L}\s]/gu, '');
    } catch (e) {
      s = s.replace(/[^a-z\s]/g, '');
    }
    return s.replace(/\s+/g, ' ').trim();
  };

  window.journalsNameParts = function (name) {
    var norm = window.journalsNormalizeName(name);
    if (!norm) return { fn: '', ln: '' };
    var parts = norm.split(' ');
    return { fn: parts[0], ln: parts.slice(1).join(' ') };
  };

  // Keep in sync with normalizePhone in functions/api/intake.js.
  window.journalsNormalizePhone = function (value) {
    var digits = String(value || '').replace(/\D/g, '');
    if (digits.indexOf('00') === 0) digits = digits.slice(2);
    digits = digits.replace(/^0+/, '');
    if (digits.length === 10) digits = '1' + digits;
    if (digits.length >= 11 && digits.length <= 15) return digits;
    return '';
  };

  window.journalsEventId = function () {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'lead_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  };

  window.journalsCookie = function (name) {
    var match = document.cookie.match('(^|; )' + name + '=([^;]*)');
    return match ? decodeURIComponent(match[2]) : '';
  };

  window.journalsPageUrl = function () {
    return window.location.origin + window.location.pathname + window.location.search;
  };

  // Advanced matching, then the Lead, using the same event id the server got.
  // Call this and wait a beat before navigating away.
  window.journalsTrackLead = function (fields) {
    if (typeof fbq !== 'function') return;
    var parts = window.journalsNameParts(fields.name || '');
    var email = String(fields.email || '').trim().toLowerCase();
    var phone = window.journalsNormalizePhone(fields.phone || '');
    var match = {};
    if (email) {
      match.em = email;
      match.external_id = email;
    }
    if (parts.fn) match.fn = parts.fn;
    if (parts.ln) match.ln = parts.ln;
    if (phone) match.ph = phone;
    fbq('init', window.JOURNALS_PIXEL_ID, match);
    fbq('track', 'Lead', {
      content_name: window.JOURNALS_CONTENT_NAME,
      content_category: fields.service || 'mix-master',
      value: window.JOURNALS_LEAD_VALUE,
      currency: window.JOURNALS_LEAD_CURRENCY
    }, { eventID: fields.eventId });
  };

  window.journalsThanksUrl = function (hasLink) {
    return hasLink ? '/intake/thanks' : '/intake/thanks?upload=1';
  };

  capture();
})();
