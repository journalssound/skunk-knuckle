/**
 * Free Download API - Cloudflare Pages Function
 *
 * POST /api/free-download
 *   { email, product: 'metric-control', platform?: 'macos' | 'windows' | 'both' }
 *
 * Email-gated free downloads. Returns 24-hour signed links straight away so
 * the page can show the download button, emails the same links as a backup,
 * tells journals.sound@gmail.com about the signup, and records it wherever a
 * store is bound.
 *
 * Environment Variables:
 * - DOWNLOAD_SECRET      required, signs download URLs
 * - RESEND_API_KEY       optional; without it the links are still returned
 * - RESEND_AUDIENCE_ID   optional; adds the address to that Resend Audience
 * - CLIENTS_DB (D1) / WAITLIST_KV (KV)   optional signup storage
 * - SITE_URL             optional
 */

import {
  DEFAULT_SITE_URL,
  getFreeGroup,
  getProduct,
  isValidEmail,
  sendFreeDownloadEmail,
  sha256Hex,
  signDownloadUrl,
  json,
  preflight,
} from './_products.js';

const PLATFORMS = new Set(['macos', 'windows', 'both']);
const DAY_MS = 24 * 60 * 60 * 1000;

export async function onRequestOptions() {
  return preflight();
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = (await request.json().catch(() => null)) || {};

    if (!body.email || typeof body.email !== 'string') {
      return json({ error: 'Email is required.' }, 400);
    }
    const email = body.email.trim().toLowerCase().slice(0, 254);
    if (!isValidEmail(email)) {
      return json({ error: 'Please provide a valid email address.' }, 400);
    }

    // Only groups made entirely of free products can be requested here.
    const groupId = typeof body.product === 'string' ? body.product.trim() : '';
    const group = getFreeGroup(groupId);
    const products = group ? group.productIds.map(getProduct) : [];
    if (!group || !products.length || products.some((p) => !p || p.kind !== 'free')) {
      return json({ error: 'Unknown product.' }, 400);
    }

    const platform = PLATFORMS.has(body.platform) ? body.platform : 'both';

    const reference = 'free-' + crypto.randomUUID();
    const downloads = [];
    for (const product of products) {
      downloads.push({
        id: product.id,
        name: product.name,
        platform: product.platform,
        platformLabel: product.platformLabel,
        size: product.size,
        meta: product.platformLabel + ' · ' + product.size,
        primary: platform === 'both' || platform === product.platform,
        url: await signDownloadUrl(product.fileKey, reference, env),
      });
    }
    // Chosen platform first, for the page and the email alike.
    downloads.sort((a, b) => Number(b.primary) - Number(a.primary));

    const chosen = downloads.filter((d) => d.primary);
    const platformLabel = chosen.length === 1 ? chosen[0].platformLabel : 'macOS + Windows';

    await storeSignup(env, { email, product: groupId, platform });

    let emailSent = false;
    if (env.RESEND_API_KEY) {
      try {
        // One delivery per address per day. The form sends mail to whatever
        // address is typed in, so without this it could be used to flood
        // someone else's inbox.
        const day = Math.floor(Date.now() / DAY_MS);
        const result = await sendFreeDownloadEmail({
          resendApiKey: env.RESEND_API_KEY,
          to: email,
          productName: group.name,
          downloads,
          siteUrl: env.SITE_URL || DEFAULT_SITE_URL,
          platformLabel,
          audienceId: env.RESEND_AUDIENCE_ID,
          idempotencyKey: `free-${groupId}-${(await sha256Hex(email)).slice(0, 32)}-${day}`,
        });
        emailSent = result.emailSent;
      } catch (err) {
        console.error('Free download email failed:', err);
      }
    } else {
      console.error('FREE_DOWNLOAD_SIGNUP (RESEND_API_KEY missing, not emailed):', email, groupId, platform);
    }

    return json({ success: true, email, product: groupId, productName: group.name, downloads, emailSent });
  } catch (err) {
    console.error('Free download error:', err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}

/** Best-effort. A missing or failing binding never blocks the download. */
async function storeSignup(env, { email, product, platform }) {
  const createdAt = new Date().toISOString();

  if (env.CLIENTS_DB && typeof env.CLIENTS_DB.prepare === 'function') {
    try {
      await env.CLIENTS_DB.prepare(
        'CREATE TABLE IF NOT EXISTS free_download_signups (' +
          'email TEXT NOT NULL, product TEXT NOT NULL, platform TEXT, ' +
          'created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ' +
          'PRIMARY KEY (email, product))'
      ).run();
      await env.CLIENTS_DB.prepare(
        'INSERT INTO free_download_signups (email, product, platform, created_at, updated_at) ' +
          'VALUES (?1, ?2, ?3, ?4, ?4) ' +
          'ON CONFLICT (email, product) DO UPDATE SET platform = excluded.platform, updated_at = excluded.updated_at'
      ).bind(email, product, platform, createdAt).run();
    } catch (err) {
      console.error('Free download D1 store failed:', err);
    }
  }

  if (env.WAITLIST_KV && typeof env.WAITLIST_KV.put === 'function') {
    try {
      await env.WAITLIST_KV.put(
        `free-download:${product}:${email}`,
        JSON.stringify({ email, product, platform, createdAt })
      );
    } catch (err) {
      console.error('Free download KV store failed:', err);
    }
  }
}
