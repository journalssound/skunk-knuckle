/**
 * Stripe Webhook - Cloudflare Pages Function
 *
 * POST /api/stripe-webhook
 *
 * Delivers the download email even if the buyer closes the tab before the
 * success page loads. Point a Stripe webhook endpoint at this URL for
 * `checkout.session.completed` (and `checkout.session.async_payment_succeeded`).
 *
 * The Stripe-Signature header (`t=...,v1=...`) is verified with Web Crypto
 * HMAC-SHA256 over `${t}.${rawBody}`. No secret, bad signature or a timestamp
 * older than five minutes all refuse the event.
 *
 * Environment Variables:
 * - STRIPE_WEBHOOK_SECRET  required (whsec_...)
 * - DOWNLOAD_SECRET        required
 * - RESEND_API_KEY         required to actually send
 * - CLIENTS_DB (D1)        optional; paid buyers are saved to plugin_emails
 * - RESEND_AUDIENCE_ID     optional; paid buyers are added to that Resend Audience
 * - SITE_URL               optional
 */

import {
  DEFAULT_SITE_URL,
  STORE_SOURCE,
  buildDownloadsForSession,
  hmacSha256Hex,
  orderIdFor,
  recordPaidBuyer,
  sendDownloadEmail,
  timingSafeEqual,
  json,
} from './_products.js';

const TOLERANCE_SECONDS = 5 * 60;
const FULFIL_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);

export async function verifyStripeSignature(rawBody, header, secret, nowMs = Date.now()) {
  if (!secret || typeof header !== 'string') return false;

  let timestamp = null;
  const candidates = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') candidates.push(value);
  }

  if (!timestamp || !/^\d+$/.test(timestamp) || candidates.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  let match = false;
  for (const candidate of candidates) {
    if (timingSafeEqual(expected, candidate)) match = true;
  }
  return match;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.STRIPE_WEBHOOK_SECRET) {
    console.error('STRIPE_WEBHOOK_SECRET not configured');
    return json({ error: 'Webhook not configured' }, 500);
  }

  const rawBody = await request.text();
  const verified = await verifyStripeSignature(
    rawBody,
    request.headers.get('Stripe-Signature'),
    env.STRIPE_WEBHOOK_SECRET
  );
  if (!verified) {
    return json({ error: 'Invalid signature' }, 400);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (e) {
    return json({ error: 'Invalid payload' }, 400);
  }

  const session = event && event.data && event.data.object;
  if (!FULFIL_EVENTS.has(event.type) || !session || !session.id) {
    return json({ received: true, handled: false });
  }
  if (session.payment_status !== 'paid') {
    return json({ received: true, handled: false, reason: 'unpaid' });
  }
  // Other things in this Stripe account use Checkout too. Only store orders
  // are ours to fulfil.
  if (!session.metadata || session.metadata.source !== STORE_SOURCE) {
    return json({ received: true, handled: false, reason: 'not a store order' });
  }

  try {
    const downloads = await buildDownloadsForSession(session, env);
    const to = (session.customer_details && session.customer_details.email) || session.customer_email;

    if (!downloads.length || !to) {
      console.error('Webhook: paid store session with nothing to deliver', session.id);
      return json({ received: true, handled: false, reason: 'nothing to deliver' });
    }
    await recordPaidBuyer(env, {
      email: to,
      products: downloads.map((d) => d.id),
      orderId: orderIdFor(session.id),
    });

    if (!env.RESEND_API_KEY) {
      console.error('Webhook: RESEND_API_KEY not configured, email not sent for', session.id);
      return json({ received: true, handled: false, reason: 'email not configured' });
    }

    await sendDownloadEmail({
      resendApiKey: env.RESEND_API_KEY,
      to,
      orderId: orderIdFor(session.id),
      downloads,
      siteUrl: env.SITE_URL || DEFAULT_SITE_URL,
      isPlugin: downloads.some((d) => d.type === 'plugin'),
      idempotencyKey: 'order-' + session.id,
    });

    return json({ received: true, handled: true });
  } catch (error) {
    // Non-2xx makes Stripe retry, which is what we want for a failed send.
    console.error('Webhook fulfilment error:', error);
    return json({ error: 'Fulfilment failed' }, 500);
  }
}
