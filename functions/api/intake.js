/**
 * Intake Form API - Cloudflare Pages Function
 *
 * Validates an intake, emails it via Resend, and sends the Lead (and, when
 * the artist included a track link, SubmitApplication) to the Meta
 * Conversions API.
 *
 * The Conversions API call and the email both run in waitUntil. A Resend
 * failure is logged with the submission so it can be recovered, and the
 * visitor still gets a success response. The Lead is sent before the email
 * is attempted, so an email failure cannot drop it.
 *
 * Environment:
 * - RESEND_API_KEY (required for the notification email)
 * - META_ACCESS_TOKEN (required for Conversions API; absence is logged)
 * - META_TEST_EVENT_CODE (optional; Preview Test Events)
 *
 * Keep LEAD_VALUE / LEAD_CURRENCY / CONTENT_NAME in sync with journals.js.
 */

const PIXEL_ID = '2076925979518264';
// Current Graph API release as of 4 Nov 2026. v18.0, which this used to call,
// has been retired for years.
const GRAPH_VERSION = 'v27.0';
const LEAD_VALUE = 40;
const LEAD_CURRENCY = 'USD';
const CONTENT_NAME = 'Mix & Master Intake';

const TOUCH_KEYS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'fbclid', 'ad_id', 'adset_id', 'landing_path', 'referrer', 'landed_at',
];

const SERVICE_LABELS = {
  'stem-master': 'Stem Master',
  'mix-and-master': 'Mix + Master',
  'coproduction': 'Coproduction (quote)',
};

const SOURCE_LABELS = {
  'instagram-ad': 'Instagram/Facebook ad',
  'instagram-organic': 'Instagram (organic)',
  'referral': 'Referral - friend or artist',
  'worked-before': 'Returning client',
  'search': 'Google / search',
  'other': 'Other',
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
  });
}

// SHA-256 hex of Meta's normalized (trimmed, lowercase) value.
async function hashForMeta(value) {
  if (value == null) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Same rules as journalsNormalizeName in journals.js.
function normalizeName(value) {
  let s = String(value || '').trim().toLowerCase();
  s = s.replace(/[^\p{L}\s]/gu, '');
  return s.replace(/\s+/g, ' ').trim();
}

function splitName(name) {
  const norm = normalizeName(name);
  if (!norm) return { fn: '', ln: '' };
  const parts = norm.split(' ');
  return { fn: parts[0], ln: parts.slice(1).join(' ') };
}

// Digits only, country code included. 10-digit numbers are treated as US
// and prefixed with 1. Leading zeros and a 00 international prefix are
// removed. Too-short values are dropped so a bad hash cannot hurt match
// quality. Keep this in sync with journalsNormalizePhone in journals.js.
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  digits = digits.replace(/^0+/, '');
  if (digits.length === 10) digits = '1' + digits;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return '';
}

function scrubSecrets(text) {
  return String(text || '')
    .replace(/access_token["']?\s*[:=]\s*["']?[^"'&\s}]+/gi, 'access_token=[redacted]')
    .replace(/META_ACCESS_TOKEN\s*[=:]\s*\S+/gi, 'META_ACCESS_TOKEN=[redacted]')
    .replace(/test_event_code["']?\s*[:=]\s*["']?[^"'&\s}]+/gi, 'test_event_code=[redacted]');
}

function cleanEventId(value) {
  const s = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(s)) return '';
  return s;
}

function cleanClickCookie(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 1200 || /[\s]/.test(s)) return '';
  if (!s.startsWith('fb.')) return '';
  return s;
}

// fbclid is case-sensitive. Do not lowercase it or rebuild a cookie that
// already has the right shape.
function buildFbc(fbclid, landedAt) {
  const id = String(fbclid || '').trim();
  if (!id || id.length > 1024 || /\s/.test(id)) return '';
  const parsed = Date.parse(landedAt || '');
  const creation = Number.isFinite(parsed) ? parsed : Date.now();
  return `fb.1.${creation}.${id}`;
}

function resolveFbc(cookieFbc, touches) {
  const cookie = cleanClickCookie(cookieFbc);
  if (cookie) return cookie;
  const touch = [touches.last, touches.first].find((t) => t && t.fbclid);
  if (!touch) return '';
  return buildFbc(touch.fbclid, touch.landed_at);
}

function cleanPageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    url.hash = '';
    return url.toString().slice(0, 1000);
  } catch {
    return '';
  }
}

function clip(value, max) {
  return String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function sanitizeTouch(touch) {
  const out = {};
  if (!touch || typeof touch !== 'object') return out;
  for (const key of TOUCH_KEYS) {
    if (!touch[key]) continue;
    const max = key === 'fbclid' ? 1024 : key === 'landing_path' ? 800 : 300;
    const value = clip(touch[key], max);
    if (value) out[key] = value;
  }
  return out;
}

function readTouches(attribution) {
  if (!attribution || typeof attribution !== 'object') {
    return { first: {}, last: {} };
  }
  if (attribution.first || attribution.last) {
    return {
      first: sanitizeTouch(attribution.first),
      last: sanitizeTouch(attribution.last),
    };
  }
  // Pages cached before first/last landed still send a flat object.
  const flat = sanitizeTouch(attribution);
  return { first: flat, last: { ...flat } };
}

function touchesMatch(a, b) {
  return TOUCH_KEYS.every((key) => (a[key] || '') === (b[key] || ''));
}

function formatTouch(touch) {
  const lines = TOUCH_KEYS.filter((key) => touch[key]).map((key) => `  ${key}: ${touch[key]}`);
  return lines.length ? lines.join('\n') : '  (none)';
}

function schedule(context, promise) {
  const task = promise.catch((err) => {
    console.error('Intake background error:', err && err.message ? scrubSecrets(err.message) : err);
  });
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(task);
    return null;
  }
  return task;
}

async function buildUserData({ email, phone, name, request, fbp, fbc }) {
  const hashedEmail = await hashForMeta(email);
  const parts = splitName(name);
  const hashedFn = parts.fn ? await hashForMeta(parts.fn) : null;
  const hashedLn = parts.ln ? await hashForMeta(parts.ln) : null;
  const phoneDigits = normalizePhone(phone);
  const hashedPhone = phoneDigits ? await hashForMeta(phoneDigits) : null;

  const user = {};
  if (hashedEmail) {
    user.em = [hashedEmail];
    // Stable first-party id. There is no account system, so the normalized
    // email is the identifier. The pixel hashes the same plaintext.
    user.external_id = [hashedEmail];
  }
  if (hashedPhone) user.ph = [hashedPhone];
  if (hashedFn) user.fn = [hashedFn];
  if (hashedLn) user.ln = [hashedLn];

  const ip = request.headers.get('cf-connecting-ip');
  const ua = request.headers.get('user-agent');
  if (ip) user.client_ip_address = ip;
  if (ua) user.client_user_agent = ua.slice(0, 512);
  if (fbp) user.fbp = fbp;
  if (fbc) user.fbc = fbc;
  return user;
}

function compact(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

async function sendMetaCapi(env, events) {
  const token = env && env.META_ACCESS_TOKEN;
  if (!token) {
    console.error('Meta CAPI: META_ACCESS_TOKEN is missing; Lead not sent');
    return 'Meta CAPI: not configured';
  }

  const testCode = String((env && env.META_TEST_EVENT_CODE) || '').trim();
  const payload = { data: events, access_token: token };
  if (testCode) payload.test_event_code = testCode;

  // Token goes in the JSON body, never the query string, so it cannot land
  // in a request log or a Referer header.
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PIXEL_ID}/events`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    const safe = scrubSecrets(text).slice(0, 500);
    let parsed = {};
    try { parsed = JSON.parse(text); } catch { /* non-json error body */ }

    if (!res.ok || parsed.error) {
      console.error(`Meta CAPI: failed (${res.status}) ${safe}`);
      return `Meta CAPI: failed (${res.status})`;
    }

    const names = events.map((event) => event.event_name).join(',');
    console.log(
      `Meta CAPI: sent events=${names} events_received=${parsed.events_received ?? 'unknown'} fbtrace_id=${parsed.fbtrace_id || 'none'} test_event_code=${testCode ? 'yes' : 'no'}`
    );
    return 'Meta CAPI: sent';
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const status = timedOut ? 'timeout' : 'network';
    const message = err && err.message ? scrubSecrets(err.message) : '';
    console.error(`Meta CAPI: failed (${status}) ${message}`);
    return `Meta CAPI: failed (${status})`;
  }
}

async function sendIntakeEmail(env, { subject, text, replyTo }) {
  const apiKey = env && env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('INTAKE_EMAIL_FAILED RESEND_API_KEY is missing. Submission follows.');
    console.error(text);
    return;
  }

  const payload = {
    from: 'journals. intake <onboarding@resend.dev>',
    to: ['journals.sound@gmail.com'],
    reply_to: replyTo,
    subject,
    text,
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        console.log('Intake email sent');
        return;
      }
      const errText = await res.text();
      console.error(`Resend API error (attempt ${attempt}):`, res.status, scrubSecrets(errText).slice(0, 500));
    } catch (err) {
      console.error(`Resend API error (attempt ${attempt}):`, err && err.message ? err.message : err);
    }
  }

  console.error('INTAKE_EMAIL_FAILED after 2 attempts. Submission follows.');
  console.error(text);
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json();
    const {
      name, email, phone, service, link, notes, source,
      eventId, fbp, fbc, attribution, eventSourceUrl,
    } = body;

    if (!name || !email || !service) {
      return json(
        { error: 'Missing required fields: name, email and service are required.' },
        400
      );
    }

    const sanitized = {
      name: String(name).trim().slice(0, 200),
      email: String(email).trim().toLowerCase().slice(0, 254),
      phone: String(phone || '').trim().slice(0, 30),
      service: String(service).trim().slice(0, 50),
      link: String(link || '').trim().slice(0, 2000),
      notes: String(notes || '').trim().slice(0, 5000),
      source: String(source || '').trim().slice(0, 60),
    };

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(sanitized.email)) {
      return json({ error: 'Invalid email address format.' }, 400);
    }

    const suspiciousEmailPatterns = [
      /\.con$/i,
      /\.cmo$/i,
      /\.ocm$/i,
      /@gmial\./i,
      /@gamil\./i,
      /@gmai\./i,
    ];
    if (suspiciousEmailPatterns.some((pattern) => pattern.test(sanitized.email))) {
      return json({ error: 'Please double-check your email address for typos.' }, 400);
    }

    let parsedUrl = null;
    if (sanitized.link) {
      try {
        let urlToValidate = sanitized.link;
        if (!/^https?:\/\//i.test(urlToValidate)) urlToValidate = 'https://' + urlToValidate;
        parsedUrl = new URL(urlToValidate);
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid protocol');
      } catch {
        return json({ error: 'Please provide a valid URL for your streaming link.' }, 400);
      }

      const blockedPatterns = [
        /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/i,
        /\.(exe|bat|cmd|sh|ps1|msi|dll|scr)$/i,
        /<script|javascript:|data:/i,
      ];
      const urlString = parsedUrl.href;
      if (blockedPatterns.some((pattern) => pattern.test(parsedUrl.hostname) || pattern.test(urlString))) {
        return json({
          error: 'This URL type is not allowed. Please provide a link to Spotify, SoundCloud, Google Drive, Dropbox, etc.',
        }, 400);
      }
    }

    const allowedServices = ['stem-master', 'mix-and-master', 'coproduction'];
    if (!allowedServices.includes(sanitized.service)) {
      return json({ error: 'Invalid service selection.' }, 400);
    }

    const touches = readTouches(attribution);
    const leadEventId = cleanEventId(eventId);
    if (!leadEventId) {
      console.error('Meta CAPI: client event_id missing or rejected; Lead will not deduplicate with the browser event');
    }

    const pageUrl = cleanPageUrl(eventSourceUrl) || cleanPageUrl(request.headers.get('referer'));
    const serviceDisplay = SERVICE_LABELS[sanitized.service] || sanitized.service;
    const sourceDisplay = SOURCE_LABELS[sanitized.source] || sanitized.source || '(not provided)';
    const adSummary = touches.last.utm_content
      || touches.first.utm_content
      || (touches.last.utm_source || touches.first.utm_source
        ? '(' + (touches.last.utm_source || touches.first.utm_source) + ', ad not identified)'
        : 'not from a tracked ad link');

    const sameTouch = touchesMatch(touches.first, touches.last);
    const lastBlock = sameTouch && Object.keys(touches.first).length
      ? '  (same as first touch)'
      : formatTouch(touches.last);

    const emailBase = `
New Intake Form Submission
═══════════════════════════════════════

Name: ${sanitized.name}
Email: ${sanitized.email}
Phone: ${sanitized.phone || '(not provided)'}
Service: ${serviceDisplay}
Heard about us via: ${sourceDisplay}
Ad that sent them: ${adSummary}
Streaming Link: ${parsedUrl ? parsedUrl.href : '(none provided)'}

Notes:
${sanitized.notes || '(none)'}

───────────────────────────────────────
First touch
${formatTouch(touches.first)}

Last touch
${lastBlock}

%%JOURNALS_CAPI_STATUS%%
═══════════════════════════════════════
Submitted: ${new Date().toISOString()}
    `.trim();

    const subject = `🎧 New Intake: ${sanitized.name.replace(/[\r\n]+/g, ' ')} — ${serviceDisplay}`;
    const cookieFbp = cleanClickCookie(fbp);
    const resolvedFbc = resolveFbc(fbc, touches);

    const leftover = schedule(context, (async () => {
      let capiLine = 'Meta CAPI: failed (network)';
      try {
        const userData = await buildUserData({
          email: sanitized.email,
          phone: sanitized.phone,
          name: sanitized.name,
          request,
          fbp: cookieFbp,
          fbc: resolvedFbc,
        });
        const eventTime = Math.floor(Date.now() / 1000);
        const leadCustom = compact({
          content_name: CONTENT_NAME,
          content_category: sanitized.service,
          value: LEAD_VALUE,
          currency: LEAD_CURRENCY,
          lead_source: sanitized.source || undefined,
          ad_content: touches.last.utm_content || touches.first.utm_content || undefined,
          ad_campaign: touches.last.utm_campaign || touches.first.utm_campaign || undefined,
        });
        const leadEvent = {
          event_name: 'Lead',
          event_time: eventTime,
          action_source: 'website',
          user_data: userData,
          custom_data: leadCustom,
        };
        if (leadEventId) leadEvent.event_id = leadEventId;
        if (pageUrl) leadEvent.event_source_url = pageUrl;

        const events = [leadEvent];
        // Qualified-lead signal. Server only; the browser pixel does not fire
        // this, so it gets its own event_id and must not reuse the Lead id.
        if (parsedUrl) {
          events.push({
            event_name: 'SubmitApplication',
            event_time: eventTime,
            event_id: crypto.randomUUID(),
            action_source: 'website',
            user_data: userData,
            custom_data: {
              content_name: CONTENT_NAME,
              content_category: sanitized.service,
            },
            ...(pageUrl ? { event_source_url: pageUrl } : {}),
          });
        }
        capiLine = await sendMetaCapi(env, events);
      } catch (err) {
        console.error('Meta CAPI: failed (network)', err && err.message ? scrubSecrets(err.message) : err);
        capiLine = 'Meta CAPI: failed (network)';
      }

      const text = emailBase.replace('%%JOURNALS_CAPI_STATUS%%', capiLine);
      await sendIntakeEmail(env, {
        subject,
        text,
        replyTo: sanitized.email,
      });
    })());

    if (leftover) await leftover;

    return json({ success: true, message: 'Intake received successfully!' }, 200);
  } catch (err) {
    console.error('Intake error:', err && err.message ? err.message : err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(),
  });
}
