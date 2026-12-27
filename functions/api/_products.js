/**
 * Shared store catalog + helpers - Cloudflare Pages Functions
 *
 * Single server-side source of truth for everything the store sells or gives
 * away. checkout.js, verify-session.js, stripe-webhook.js, resend-download.js,
 * free-download.js and download.js all import from here, so a product only
 * has to be described once and a file can only be downloaded if it is listed.
 *
 * This file exports no onRequest handlers, so Pages does not route it.
 *
 * Environment variables used by the helpers:
 * - DOWNLOAD_SECRET            signs download URLs. Fails closed when missing.
 * - STRIPE_PRICE_PROQ4_BUNDLE  optional Stripe price id for the $5 bundle.
 */

export const OWNER_EMAIL = 'journals.sound@gmail.com';
// Public support address shown to buyers and set as reply-to on their emails.
export const SUPPORT_EMAIL = 'support@journals-studio.com';
export const FROM_EMAIL = 'journals. <noreply@mail.journals-studio.com>';
export const DEFAULT_SITE_URL = 'https://journals-studio.com';
export const DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export const HUMAN_VOICE_PRICE_ID = 'price_1SznC60dru4mSFEL0wG8wbYH';

export const PRODUCTS = {
  'human-voice-vol-1': {
    id: 'human-voice-vol-1',
    kind: 'paid',
    type: 'samples',
    name: 'human voice (vol. 1)',
    stripePriceId: HUMAN_VOICE_PRICE_ID,
    fileKey: 'samples/human-voice-vol-1.zip',
    size: '451 KB',
    contentType: 'application/zip',
    maxQuantity: 10,
    cancelPath: '/store',
  },
  'proq4-bundle': {
    id: 'proq4-bundle',
    kind: 'paid',
    type: 'plugin',
    name: 'Pro-Q 4 Wrapper + Pro-EQ8 bundle',
    description: 'Two Max for Live devices for Ableton Live 12 Suite. Requires your own licensed FabFilter Pro-Q 4 (VST3).',
    // Used unless env.STRIPE_PRICE_PROQ4_BUNDLE points at a real Stripe price.
    unitAmount: 500,
    currency: 'usd',
    priceEnv: 'STRIPE_PRICE_PROQ4_BUNDLE',
    fileKey: 'plugins/Pro-Q 4 Wrapper 4.6.0.zip',
    size: '164 KB',
    contentType: 'application/zip',
    maxQuantity: 1,
    cancelPath: '/pro-q4',
  },
  'metric-control-macos': {
    id: 'metric-control-macos',
    kind: 'free',
    type: 'plugin',
    group: 'metric-control',
    platform: 'macos',
    name: 'Metric Control for macOS',
    platformLabel: 'macOS (VST3 / AU)',
    fileKey: 'plugins/Metric Control 1.0.0.pkg',
    size: '4.2 MB',
    contentType: 'application/octet-stream',
  },
  'metric-control-windows': {
    id: 'metric-control-windows',
    kind: 'free',
    type: 'plugin',
    group: 'metric-control',
    platform: 'windows',
    name: 'Metric Control for Live (Windows)',
    platformLabel: 'Windows (Ableton Live)',
    fileKey: 'plugins/Metric Control for Live 1.0.0 (Windows).zip',
    size: '120 KB',
    contentType: 'application/zip',
  },
};

/** Free products are requested by group name, e.g. { product: 'metric-control' }. */
export const FREE_PRODUCT_GROUPS = {
  'metric-control': {
    name: 'Metric Control',
    productIds: ['metric-control-macos', 'metric-control-windows'],
  },
};

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function getProduct(productId) {
  return typeof productId === 'string' && has(PRODUCTS, productId) ? PRODUCTS[productId] : null;
}

export function getFreeGroup(groupId) {
  return typeof groupId === 'string' && has(FREE_PRODUCT_GROUPS, groupId) ? FREE_PRODUCT_GROUPS[groupId] : null;
}

/** The Stripe price id a paid product is sold under, if it has one. */
export function stripePriceIdFor(product, env) {
  if (!product || product.kind !== 'paid') return null;
  if (product.stripePriceId) return product.stripePriceId;
  const override = product.priceEnv && env ? env[product.priceEnv] : null;
  return typeof override === 'string' && override.startsWith('price_') ? override : null;
}

export function getPaidProductByPriceId(priceId, env) {
  if (typeof priceId !== 'string' || !priceId) return null;
  for (const product of Object.values(PRODUCTS)) {
    if (product.kind === 'paid' && stripePriceIdFor(product, env) === priceId) return product;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const FILES_BY_KEY = new Map(Object.values(PRODUCTS).map((p) => [p.fileKey, p]));

/**
 * Exact-match allowlist. download.js reads from R2 using a key taken from the
 * query string, so anything not listed in PRODUCTS (traversal, another
 * object in the bucket, a near-miss) is refused before R2 is touched.
 */
export function isAllowedFileKey(fileKey) {
  return typeof fileKey === 'string' && FILES_BY_KEY.has(fileKey);
}

export function getProductByFileKey(fileKey) {
  return isAllowedFileKey(fileKey) ? FILES_BY_KEY.get(fileKey) : null;
}

export function contentTypeForFileKey(fileKey) {
  const product = getProductByFileKey(fileKey);
  if (product && product.contentType) return product.contentType;
  return /\.zip$/i.test(String(fileKey)) ? 'application/zip' : 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

async function hmacSha256(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256Hex(secret, data) {
  return toHex(await hmacSha256(secret, data));
}

export async function sha256Hex(data) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(data))));
}

/** Compares two strings without bailing at the first differing character. */
export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

function downloadSecret(env) {
  const secret = env && env.DOWNLOAD_SECRET;
  if (!secret) {
    // Fail closed. A default here would make every signed URL forgeable by
    // anyone who can read this repo.
    throw new Error('DOWNLOAD_SECRET is not configured');
  }
  return secret;
}

async function downloadSignature(fileKey, sessionId, expires, env) {
  return toBase64Url(await hmacSha256(downloadSecret(env), `${fileKey}:${sessionId}:${expires}`));
}

/**
 * Returns a relative `/api/download?...` URL that download.js will honour
 * until `ttlMs` from now. `sessionId` is the Stripe session id for purchases
 * or a `free-...` reference for free downloads.
 */
export async function signDownloadUrl(fileKey, sessionId, env, ttlMs = DOWNLOAD_TTL_MS) {
  if (!isAllowedFileKey(fileKey)) {
    throw new Error('Refusing to sign an unknown file');
  }
  const expires = String(Date.now() + ttlMs);
  const sig = await downloadSignature(fileKey, sessionId, expires, env);
  const params = new URLSearchParams({ file: fileKey, session: String(sessionId), expires, sig });
  return '/api/download?' + params.toString();
}

export async function verifyDownloadSignature(fileKey, sessionId, expires, providedSig, env) {
  const expected = await downloadSignature(fileKey, sessionId, expires, env);
  return timingSafeEqual(expected, String(providedSig || ''));
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export const STORE_SOURCE = 'journals-store';

export function orderIdFor(sessionId) {
  return String(sessionId).slice(-8).toUpperCase();
}

/** Paid products a Stripe checkout session bought, read from its metadata. */
export function productsForSession(session, env) {
  const metadata = (session && session.metadata) || {};
  const found = [];
  const add = (product) => {
    if (product && product.kind === 'paid' && !found.includes(product)) found.push(product);
  };

  if (typeof metadata.product_ids === 'string') {
    metadata.product_ids.split(',').forEach((id) => add(getProduct(id.trim())));
  }

  // Sessions created before product ids existed only carry price ids.
  if (typeof metadata.items === 'string') {
    let priceIds = [];
    try {
      priceIds = JSON.parse(metadata.items);
    } catch (e) {
      priceIds = [];
    }
    if (Array.isArray(priceIds)) priceIds.forEach((priceId) => add(getPaidProductByPriceId(priceId, env)));
  }

  // A paid store session whose metadata maps to nothing is an old human voice
  // order. Sessions from anywhere else in the Stripe account get nothing.
  if (!found.length && metadata.source === STORE_SOURCE && session.amount_total > 0) {
    add(PRODUCTS['human-voice-vol-1']);
  }

  return found;
}

/** Signed 24-hour downloads for everything a paid session bought. */
export async function buildDownloadsForSession(session, env) {
  const downloads = [];
  for (const product of productsForSession(session, env)) {
    downloads.push({
      id: product.id,
      name: product.name,
      size: product.size,
      type: product.type,
      url: await signDownloadUrl(product.fileKey, session.id, env),
    });
  }
  return downloads;
}

export function isValidEmail(email) {
  if (typeof email !== 'string' || email.length > 254) return false;
  // RFC 5322 simplified, plus the same light injection guard as waitlist.js.
  if (!/^[^\s@<>"`\\,;:()[\]]+@[^\s@<>"'`\\,;:()[\]]+\.[^\s@<>"'`\\,;:()[\]]{2,}$/.test(email)) return false;
  return ![/<script/i, /javascript:/i].some((p) => p.test(email));
}

// ---------------------------------------------------------------------------
// Email (Resend)
// ---------------------------------------------------------------------------

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function absoluteUrl(siteUrl, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return String(siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, '') + path;
}

/**
 * POSTs one message to Resend. With an idempotency key, Resend answers a
 * repeat of the same key with the original result, or with 409 when the body
 * differs (ours always does: every send carries freshly signed links). Both
 * mean "this was already sent", which is what the key is for.
 */
async function resendSend({ resendApiKey, payload, idempotencyKey }) {
  if (!resendApiKey) throw new Error('RESEND_API_KEY is not configured');
  const headers = {
    Authorization: 'Bearer ' + resendApiKey,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 256);

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (response.status === 409 && idempotencyKey) {
    return { deduped: true };
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || 'Resend API error (' + response.status + ')');
  }
  return response.json().catch(() => ({}));
}

const EMAIL_BG =
  'linear-gradient(180deg, #4A90E2 0%, #6CAFE3 25%, #89C4E8 40%, #FF9F5C 75%, #FF7A42 90%, #E67E22 100%)';

function emailShell({ tagline, bodyRows, footerHtml }) {
  return (
    '<!DOCTYPE html>' +
    '<html>' +
    '<body style="margin: 0; padding: 0; background-color: #1a1a2e; font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" style="background: #4A90E2; background: ' + EMAIL_BG + '; padding: 40px 20px;">' +
        '<tr>' +
          '<td align="center">' +
            '<table width="100%" cellpadding="0" cellspacing="0" style="max-width: 500px; background: rgba(0,0,0,0.6); border-radius: 16px; border: 1px solid rgba(255,255,255,0.1); overflow: hidden;">' +
              '<tr>' +
                '<td style="padding: 32px 32px 16px; text-align: center;">' +
                  '<div style="font-size: 28px; font-weight: 700; color: #ffffff; letter-spacing: -0.5px;">journals.</div>' +
                  '<div style="font-size: 13px; color: rgba(255,255,255,0.5); margin-top: 4px;">' + tagline + '</div>' +
                '</td>' +
              '</tr>' +
              bodyRows +
              '<tr>' +
                '<td style="padding: 24px 32px; border-top: 1px solid rgba(255,255,255,0.08); text-align: center;">' +
                  '<div style="font-size: 12px; color: rgba(255,255,255,0.45); line-height: 1.6;">' + footerHtml + '</div>' +
                '</td>' +
              '</tr>' +
            '</table>' +
          '</td>' +
        '</tr>' +
      '</table>' +
    '</body>' +
    '</html>'
  );
}

function downloadRowsHtml(downloads, siteUrl, buttonLabel) {
  return downloads
    .map((d) => {
      const href = escapeHtml(absoluteUrl(siteUrl, d.url));
      return (
        '<tr>' +
          '<td style="padding: 16px 0; border-bottom: 1px solid rgba(255,255,255,0.1);">' +
            '<div style="font-size: 16px; font-weight: 600; color: #ffffff; margin-bottom: 4px;">' + escapeHtml(d.name) + '</div>' +
            '<div style="font-size: 13px; color: rgba(255,255,255,0.5); margin-bottom: 12px;">' + escapeHtml(d.meta || d.size || '') + '</div>' +
            '<a href="' + href + '" style="display: inline-block; padding: 10px 24px; background: #ffffff; border-radius: 100px; color: #E0651C; text-decoration: none; font-size: 14px; font-weight: 600;">' + buttonLabel + '</a>' +
          '</td>' +
        '</tr>'
      );
    })
    .join('');
}

function stepsHtml(title, steps) {
  return (
    '<tr>' +
      '<td style="padding: 0 32px 28px;">' +
        '<div style="background: rgba(255,255,255,0.08); border-radius: 10px; padding: 18px 20px;">' +
          '<div style="font-size: 13px; font-weight: 600; color: #ffffff; margin-bottom: 10px;">' + title + '</div>' +
          steps
            .map(
              (s, i) =>
                '<div style="font-size: 13px; color: rgba(255,255,255,0.78); line-height: 1.6; margin-top: 6px;">' +
                '<span style="color: #FFB380; font-weight: 600;">' + (i + 1) + '.</span> ' + s +
                '</div>'
            )
            .join('') +
        '</div>' +
      '</td>' +
    '</tr>'
  );
}

/**
 * Receipt + download buttons for a paid order. `idempotencyKey` should be
 * `order-<stripe session id>` so the success page and the Stripe webhook can
 * both call this and the buyer still gets one email.
 */
export async function sendDownloadEmail({ resendApiKey, to, orderId, downloads, siteUrl, isPlugin, idempotencyKey }) {
  const installHtml = isPlugin
    ? stepsHtml('install in ableton live', [
        'unzip, then drag <strong style="color:#fff;">Pro-Q 4 Wrapper.amxd</strong> and <strong style="color:#fff;">Pro-EQ8.amxd</strong> into your user library in live\'s browser.',
        'drop either device on a track. it loads your own licensed FabFilter Pro-Q 4 (VST3), so make sure that is installed and enabled in live.',
      ])
    : '';

  const html = emailShell({
    tagline: 'your download is ready',
    bodyRows:
      '<tr>' +
        '<td style="padding: 0 32px 24px;">' +
          '<div style="background: rgba(255,255,255,0.08); border-radius: 10px; padding: 16px; text-align: center;">' +
            '<div style="font-size: 12px; color: rgba(255,255,255,0.4); text-transform: uppercase; letter-spacing: 1px;">order</div>' +
            '<div style="font-size: 18px; font-weight: 600; color: #ffffff; margin-top: 4px;">#' + escapeHtml(orderId) + '</div>' +
          '</div>' +
        '</td>' +
      '</tr>' +
      '<tr>' +
        '<td style="padding: 0 32px 28px;">' +
          '<table width="100%" cellpadding="0" cellspacing="0">' + downloadRowsHtml(downloads, siteUrl, 'download') + '</table>' +
        '</td>' +
      '</tr>' +
      installHtml,
    footerHtml:
      'download links expire in 24 hours. need a fresh one? use &ldquo;resend download&rdquo; at ' +
      escapeHtml(absoluteUrl(siteUrl, '/pro-q4').replace(/^https?:\/\//, '')) + '.<br>' +
      'need help? reach out at ' + SUPPORT_EMAIL,
  });

  const text =
    'journals. order #' + orderId + '\n\n' +
    downloads.map((d) => d.name + ' (' + (d.size || '') + ')\n' + absoluteUrl(siteUrl, d.url)).join('\n\n') +
    '\n\nlinks expire in 24 hours. need help? ' + SUPPORT_EMAIL;

  return resendSend({
    resendApiKey,
    idempotencyKey,
    payload: {
      from: FROM_EMAIL,
      to: [to],
      reply_to: SUPPORT_EMAIL,
      subject: 'your downloads are ready — order #' + orderId,
      html,
      text,
    },
  });
}

/**
 * Free download delivery, written in Title Case / sentence case on purpose:
 * Metric Control is the one product that never takes the lowercase house style.
 *
 * Sends the requester their links, then tells the owner about the signup and
 * (when `audienceId` is given) adds the address to that Resend Audience. The
 * requester's email is the only step whose failure is reported as a failure.
 */
export async function sendFreeDownloadEmail({
  resendApiKey,
  to,
  productName,
  downloads,
  siteUrl,
  platformLabel,
  audienceId,
  idempotencyKey,
}) {
  const safeName = escapeHtml(productName);
  const html = emailShell({
    tagline: 'Your free download is ready',
    bodyRows:
      '<tr>' +
        '<td style="padding: 0 32px 8px;">' +
          '<div style="font-size: 22px; font-weight: 600; color: #ffffff; text-align: center;">' + safeName + '</div>' +
          '<div style="font-size: 14px; color: rgba(255,255,255,0.7); text-align: center; line-height: 1.6; margin-top: 8px;">' +
            'Thanks for grabbing ' + safeName + '. Your download links are below.' +
          '</div>' +
        '</td>' +
      '</tr>' +
      '<tr>' +
        '<td style="padding: 0 32px 28px;">' +
          '<table width="100%" cellpadding="0" cellspacing="0">' + downloadRowsHtml(downloads, siteUrl, 'Download') + '</table>' +
        '</td>' +
      '</tr>' +
      stepsHtml('2-Minute Setup', [
        'Install ' + safeName + ' and load it in your session.',
        'Click <strong style="color:#fff;">Setup</strong> to show the QR code.',
        'Scan it with your phone on the same Wi-Fi, then choose <strong style="color:#fff;">Add to Home Screen</strong>.',
      ]),
    footerHtml:
      'Download links expire in 24 hours. Request a fresh one any time at ' +
      escapeHtml(absoluteUrl(siteUrl, '/metric-control').replace(/^https?:\/\//, '')) + '.<br>' +
      'Requires your own licensed ADPTR Metric AB. ' + safeName + ' is not affiliated with, endorsed by, or sponsored by ADPTR Audio, Plugin Alliance, or Ableton.<br>' +
      'Need help? Reach out at ' + SUPPORT_EMAIL,
  });

  const text =
    productName + ' — your free download\n\n' +
    downloads.map((d) => d.name + ' (' + (d.meta || d.size || '') + ')\n' + absoluteUrl(siteUrl, d.url)).join('\n\n') +
    '\n\n2-Minute Setup\n1. Install ' + productName + ' and load it in your session.\n2. Click Setup to show the QR code.\n3. Scan it with your phone on the same Wi-Fi, then Add to Home Screen.' +
    '\n\nLinks expire in 24 hours. Need help? ' + SUPPORT_EMAIL;

  const result = { emailSent: false, ownerNotified: false, audienceAdded: false };

  await resendSend({
    resendApiKey,
    idempotencyKey,
    payload: {
      from: FROM_EMAIL,
      to: [to],
      reply_to: SUPPORT_EMAIL,
      subject: 'Your ' + productName + ' download',
      html,
      text,
    },
  });
  result.emailSent = true;

  try {
    await resendSend({
      resendApiKey,
      idempotencyKey: idempotencyKey ? idempotencyKey + '-owner' : undefined,
      payload: {
        from: FROM_EMAIL,
        to: [OWNER_EMAIL],
        reply_to: to,
        subject: 'New ' + productName + ' download: ' + String(to).replace(/[\r\n]+/g, ' '),
        text:
          'New free download signup\n\n' +
          'Email: ' + to + '\n' +
          'Product: ' + productName + '\n' +
          'Platform: ' + (platformLabel || 'not specified') + '\n' +
          'Submitted: ' + new Date().toISOString(),
      },
    });
    result.ownerNotified = true;
  } catch (err) {
    console.error('Free download owner notification failed:', err);
  }

  if (audienceId) {
    result.audienceAdded = await addAudienceContact({ resendApiKey, audienceId, email: to });
  }

  return result;
}

/**
 * Adds one address to a Resend Audience. Shared by free downloads and paid
 * orders. Never throws: a failed add is logged and reported as false.
 */
export async function addAudienceContact({ resendApiKey, audienceId, email }) {
  try {
    const response = await fetch(
      'https://api.resend.com/audiences/' + encodeURIComponent(audienceId) + '/contacts',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + resendApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, unsubscribed: false }),
      }
    );
    if (!response.ok) console.error('Resend audience add failed:', response.status);
    return response.ok;
  } catch (err) {
    console.error('Resend audience add failed:', err);
    return false;
  }
}

/**
 * Records a paid store buyer in CLIENTS_DB (table plugin_emails, one row per
 * email + product) and, when RESEND_AUDIENCE_ID is set, adds the address to
 * that Resend Audience. Best-effort: never throws, so a storage or audience
 * failure cannot stop the download email or make Stripe retry a sent order.
 */
export async function recordPaidBuyer(env, { email, products, orderId }) {
  const address = String(email || '').trim().toLowerCase().slice(0, 254);
  if (!address) return;

  if (env.CLIENTS_DB && typeof env.CLIENTS_DB.prepare === 'function') {
    try {
      await env.CLIENTS_DB.prepare(
        'CREATE TABLE IF NOT EXISTS plugin_emails (' +
          'email TEXT NOT NULL, product TEXT NOT NULL, source TEXT NOT NULL, ' +
          'order_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ' +
          'PRIMARY KEY (email, product))'
      ).run();
      const now = new Date().toISOString();
      for (const product of products) {
        await env.CLIENTS_DB.prepare(
          'INSERT INTO plugin_emails (email, product, source, order_id, created_at, updated_at) ' +
            'VALUES (?1, ?2, ?3, ?4, ?5, ?5) ' +
            'ON CONFLICT (email, product) DO UPDATE SET order_id = excluded.order_id, updated_at = excluded.updated_at'
        ).bind(address, product, 'paid', orderId || null, now).run();
      }
    } catch (err) {
      console.error('Paid buyer D1 store failed:', err);
    }
  }

  if (env.RESEND_AUDIENCE_ID && env.RESEND_API_KEY) {
    await addAudienceContact({ resendApiKey: env.RESEND_API_KEY, audienceId: env.RESEND_AUDIENCE_ID, email: address });
  }
}

// ---------------------------------------------------------------------------
// Stripe + HTTP
// ---------------------------------------------------------------------------

export const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{1,250}$/;

export async function stripeGet(secretKey, path) {
  if (!secretKey) throw new Error('STRIPE_SECRET_KEY is not configured');
  const response = await fetch('https://api.stripe.com/v1/' + path, {
    headers: { Authorization: 'Bearer ' + secretKey },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const err = new Error((error.error && error.error.message) || 'Stripe API error');
    err.status = response.status;
    throw err;
  }
  return response.json();
}

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

export function preflight() {
  return new Response(null, { status: 204, headers: corsHeaders });
}
