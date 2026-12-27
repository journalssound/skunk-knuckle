/**
 * Resend Download API - Cloudflare Pages Function
 *
 * POST /api/resend-download   { email }
 *
 * "Lost your link?" Looks up paid store checkout sessions for that email in
 * Stripe and emails fresh 24-hour links to it. The response is the same
 * whether or not a purchase exists, so this cannot be used to find out who
 * has bought something, and links only ever go to the purchase email.
 *
 * Environment Variables:
 * - STRIPE_SECRET_KEY, DOWNLOAD_SECRET, RESEND_API_KEY   required to send
 * - SITE_URL                                             optional
 */

import {
  DEFAULT_SITE_URL,
  STORE_SOURCE,
  buildDownloadsForSession,
  isValidEmail,
  orderIdFor,
  sendDownloadEmail,
  stripeGet,
  json,
  preflight,
} from './_products.js';

const GENERIC_MESSAGE = 'If that email has a purchase, a fresh download link is on its way.';
// One resend per order per window; repeats inside it are dropped by Resend.
const RESEND_WINDOW_MS = 10 * 60 * 1000;

export async function onRequestOptions() {
  return preflight();
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const body = await request.json().catch(() => ({}));
  const raw = typeof (body && body.email) === 'string' ? body.email.trim().slice(0, 254) : '';
  if (!raw || !isValidEmail(raw)) {
    return json({ error: 'Please provide a valid email address.' }, 400);
  }

  const work = resendForEmail(raw, env).catch((err) => {
    console.error('Resend download error:', err);
  });

  // Answer without waiting where the runtime allows, so response time says
  // nothing about whether a purchase was found.
  if (typeof context.waitUntil === 'function') context.waitUntil(work);
  else await work;

  return json({ ok: true, message: GENERIC_MESSAGE });
}

async function findPaidSessions(email, env) {
  // Stripe matches this filter exactly, so try the address as typed too.
  const variants = [...new Set([email, email.toLowerCase()])];
  const sessions = new Map();
  for (const variant of variants) {
    const query = new URLSearchParams({ 'customer_details[email]': variant, status: 'complete', limit: '100' });
    const list = await stripeGet(env.STRIPE_SECRET_KEY, 'checkout/sessions?' + query.toString());
    for (const session of (list && list.data) || []) {
      const sessionEmail = (session.customer_details && session.customer_details.email) || session.customer_email || '';
      if (
        session.payment_status === 'paid' &&
        session.metadata && session.metadata.source === STORE_SOURCE &&
        sessionEmail.toLowerCase() === email.toLowerCase()
      ) {
        sessions.set(session.id, session);
      }
    }
  }
  return [...sessions.values()].sort((a, b) => (b.created || 0) - (a.created || 0));
}

async function resendForEmail(email, env) {
  if (!env.STRIPE_SECRET_KEY || !env.RESEND_API_KEY) {
    console.error('Resend download: STRIPE_SECRET_KEY / RESEND_API_KEY not configured');
    return;
  }

  const sessions = await findPaidSessions(email, env);
  if (!sessions.length) return;

  // One link per product, signed against the most recent order that has it.
  const downloads = [];
  for (const session of sessions) {
    for (const download of await buildDownloadsForSession(session, env)) {
      if (!downloads.some((d) => d.id === download.id)) downloads.push(download);
    }
  }
  if (!downloads.length) return;

  const latest = sessions[0];
  await sendDownloadEmail({
    resendApiKey: env.RESEND_API_KEY,
    // The address Stripe has on the order, not the one typed into the form.
    to: (latest.customer_details && latest.customer_details.email) || latest.customer_email,
    orderId: orderIdFor(latest.id),
    downloads,
    siteUrl: env.SITE_URL || DEFAULT_SITE_URL,
    isPlugin: downloads.some((d) => d.type === 'plugin'),
    idempotencyKey: 'resend-' + latest.id + '-' + Math.floor(Date.now() / RESEND_WINDOW_MS),
  });
}
