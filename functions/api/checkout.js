/**
 * Stripe Checkout API - Cloudflare Pages Function
 *
 * POST /api/checkout
 *   { items: [{ productId: 'proq4-bundle', quantity: 1 }] }
 *   { items: [{ priceId: 'price_...', quantity: 1 }] }      (legacy)
 *
 * Only products listed in _products.js can be bought, and the amount is
 * always decided here: a client can never post its own price.
 *
 * Environment Variables:
 * - STRIPE_SECRET_KEY            required
 * - SITE_URL                     optional, defaults to the request origin
 * - STRIPE_PRICE_PROQ4_BUNDLE    optional Stripe price id for the $5 bundle;
 *                                without it the session uses inline price_data
 */

import {
  getProduct,
  getPaidProductByPriceId,
  stripePriceIdFor,
  STORE_SOURCE,
  json,
  preflight,
} from './_products.js';

const MAX_LINE_ITEMS = 10;

export async function onRequestOptions() {
  return preflight();
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json().catch(() => null);
    const items = body && body.items;

    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LINE_ITEMS) {
      return json({ error: 'No items provided' }, 400);
    }

    // Only products we actually sell. Without this a client can post any price
    // id that exists in the Stripe account - including a $0 or test price -
    // and still be handed a download afterwards.
    const resolved = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') return json({ error: 'Unknown product.' }, 400);
      const product = item.productId != null
        ? getProduct(item.productId)
        : getPaidProductByPriceId(item.priceId, env);
      if (!product || product.kind !== 'paid') {
        return json({ error: 'Unknown product.' }, 400);
      }
      const max = product.maxQuantity || 1;
      const quantity = Math.min(Math.max(parseInt(item.quantity, 10) || 1, 1), max);
      const existing = resolved.find((r) => r.product === product);
      if (existing) existing.quantity = Math.min(existing.quantity + quantity, max);
      else resolved.push({ product, quantity });
    }

    if (!env.STRIPE_SECRET_KEY) {
      console.error('STRIPE_SECRET_KEY not configured');
      return json({ error: 'Checkout is not configured. Please email support@journals-studio.com' }, 500);
    }

    const siteUrl = (env.SITE_URL || new URL(request.url).origin).replace(/\/+$/, '');

    const params = new URLSearchParams();
    resolved.forEach(({ product, quantity }, index) => {
      const priceId = stripePriceIdFor(product, env);
      if (priceId) {
        params.append(`line_items[${index}][price]`, priceId);
      } else {
        params.append(`line_items[${index}][price_data][currency]`, product.currency);
        params.append(`line_items[${index}][price_data][unit_amount]`, String(product.unitAmount));
        params.append(`line_items[${index}][price_data][product_data][name]`, product.name);
        if (product.description) {
          params.append(`line_items[${index}][price_data][product_data][description]`, product.description);
        }
      }
      params.append(`line_items[${index}][quantity]`, String(quantity));
    });

    params.append('mode', 'payment');
    params.append('success_url', `${siteUrl}/success?session_id={CHECKOUT_SESSION_ID}`);
    params.append('cancel_url', `${siteUrl}${resolved[0].product.cancelPath || '/store'}`);
    params.append('allow_promotion_codes', 'true');
    params.append('customer_creation', 'always');

    // Metadata drives fulfilment in verify-session.js and stripe-webhook.js.
    // `items` (price ids) is kept so older readers still understand it.
    params.append('metadata[source]', STORE_SOURCE);
    params.append('metadata[product_ids]', resolved.map((r) => r.product.id).join(','));
    params.append(
      'metadata[items]',
      JSON.stringify(resolved.map((r) => stripePriceIdFor(r.product, env)).filter(Boolean))
    );

    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('Stripe checkout error:', response.status, errorData.error && errorData.error.message);
      return json({ error: 'Could not start checkout. Please try again.' }, 502);
    }

    const session = await response.json();
    return json({ url: session.url, sessionId: session.id });
  } catch (error) {
    console.error('Checkout error:', error);
    return json({ error: 'Failed to create checkout session' }, 500);
  }
}
