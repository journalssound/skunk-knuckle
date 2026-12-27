/**
 * Verify Session API - Cloudflare Pages Function
 *
 * GET /api/verify-session?session_id=cs_...
 *
 * Confirms a Stripe checkout session is paid, returns 24-hour signed download
 * links for what it bought, and sends the backup email. The Stripe webhook
 * sends the same email with the same Idempotency-Key, so the buyer gets one
 * copy whichever of the two runs first (or if this page is reloaded).
 *
 * Environment Variables:
 * - STRIPE_SECRET_KEY   required
 * - DOWNLOAD_SECRET     required, signs download URLs
 * - RESEND_API_KEY      optional, backup email is skipped without it
 * - SITE_URL            optional
 */

import {
  DEFAULT_SITE_URL,
  SESSION_ID_PATTERN,
  buildDownloadsForSession,
  orderIdFor,
  sendDownloadEmail,
  stripeGet,
  json,
  preflight,
} from './_products.js';

export async function onRequestOptions() {
  return preflight();
}

export async function onRequestGet(context) {
  const { request, env } = context;

  try {
    const sessionId = new URL(request.url).searchParams.get('session_id');

    if (!sessionId) {
      return json({ error: 'Missing session_id' }, 400);
    }
    // The id is placed in a Stripe API path, so it has to look like one.
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return json({ error: 'Invalid session_id' }, 400);
    }

    let session;
    try {
      session = await stripeGet(
        env.STRIPE_SECRET_KEY,
        'checkout/sessions/' + encodeURIComponent(sessionId)
      );
    } catch (err) {
      if (err.status === 404) return json({ error: 'Session not found' }, 404);
      throw err;
    }

    if (!session || !session.id) {
      return json({ error: 'Session not found' }, 404);
    }

    // Strict: 'unpaid' and 'no_payment_required' both stop here.
    if (session.payment_status !== 'paid') {
      return json({ error: 'Payment not completed' }, 400);
    }

    const siteUrl = env.SITE_URL || DEFAULT_SITE_URL;
    const downloads = await buildDownloadsForSession(session, env);
    const hasPlugins = downloads.some((d) => d.type === 'plugin');

    const customerEmail = (session.customer_details && session.customer_details.email) || session.customer_email || null;
    const orderId = orderIdFor(session.id);

    // Backup email. A failure here must not cost the buyer their on-page link.
    if (customerEmail && env.RESEND_API_KEY && downloads.length) {
      try {
        await sendDownloadEmail({
          resendApiKey: env.RESEND_API_KEY,
          to: customerEmail,
          orderId,
          downloads,
          siteUrl,
          isPlugin: hasPlugins,
          idempotencyKey: 'order-' + session.id,
        });
      } catch (emailError) {
        console.error('Failed to send download email:', emailError);
      }
    }

    return json({
      success: true,
      orderId,
      email: customerEmail,
      total: session.amount_total,
      currency: session.currency,
      downloads,
      hasPlugins,
    });
  } catch (error) {
    console.error('Verify session error:', error);
    return json({ error: 'Verification failed' }, 500);
  }
}
