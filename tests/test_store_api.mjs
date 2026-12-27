/**
 * Store API tests. Zero dependencies:
 *
 *   node --test tests/test_store_api.mjs
 *
 * Each Pages Function is imported and called directly with a fake context.
 * Stripe and Resend are replaced by a recording fetch stub, so nothing here
 * touches the network or sends an email.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import * as products from '../functions/api/_products.js';
import * as checkout from '../functions/api/checkout.js';
import * as verifySession from '../functions/api/verify-session.js';
import * as download from '../functions/api/download.js';
import * as webhook from '../functions/api/stripe-webhook.js';
import * as resendDownload from '../functions/api/resend-download.js';
import * as freeDownload from '../functions/api/free-download.js';

const SITE = 'https://journals-studio.com';
const HUMAN_VOICE_PRICE = 'price_1SznC60dru4mSFEL0wG8wbYH';
const PROQ4_KEY = 'plugins/Pro-Q 4 Wrapper 4.6.0.zip';
const MC_MAC_KEY = 'plugins/Metric Control 1.0.0.pkg';
const MC_WIN_KEY = 'plugins/Metric Control for Live 1.0.0 (Windows).zip';

const baseEnv = () => ({
  STRIPE_SECRET_KEY: 'sk_test_123',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
  DOWNLOAD_SECRET: 'test-download-secret',
  RESEND_API_KEY: 're_test_123',
  SITE_URL: SITE,
});

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const realConsoleError = console.error;
let calls = [];
let routes = [];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** route(matcher, handler): first matching route answers. */
function route(match, handler) {
  routes.push({ match, handler });
}

function installFetch() {
  calls = [];
  routes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    const call = { url, method: init.method || 'GET', headers, body: init.body };
    calls.push(call);
    for (const r of routes) {
      if (typeof r.match === 'string' ? url.startsWith(r.match) : r.match.test(url)) {
        return r.handler(call);
      }
    }
    throw new Error('Unexpected fetch in test: ' + url);
  };
}

const stripeCalls = () => calls.filter((c) => c.url.startsWith('https://api.stripe.com/'));
const emailCalls = () => calls.filter((c) => c.url === 'https://api.resend.com/emails');
const emailBody = (call) => JSON.parse(call.body);

function stubResend() {
  route('https://api.resend.com/emails', () => jsonResponse({ id: 'email_123' }));
  route('https://api.resend.com/audiences/', () => jsonResponse({ id: 'contact_123' }));
}

beforeEach(() => {
  installFetch();
  console.error = () => {}; // handlers log expected failures; keep output readable
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const post = (path, body, headers = {}) =>
  new Request(SITE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const get = (pathAndQuery) => new Request(SITE + pathAndQuery);

function fakeBucket(objects) {
  const requested = [];
  return {
    requested,
    async get(key) {
      requested.push(key);
      if (!(key in objects)) return null;
      const bytes = new TextEncoder().encode(objects[key]);
      return { body: new Blob([bytes]).stream(), size: bytes.length };
    },
  };
}

function paidSession(overrides = {}) {
  return {
    id: 'cs_test_a1b2c3d4e5f6g7h8',
    object: 'checkout.session',
    payment_status: 'paid',
    status: 'complete',
    amount_total: 500,
    currency: 'usd',
    created: 1_780_000_000,
    customer_details: { email: 'buyer@example.com' },
    metadata: { source: 'journals-store', product_ids: 'proq4-bundle', items: '[]' },
    ...overrides,
  };
}

function stripeSignatureHeader(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  // Independent of the code under test: node:crypto rather than Web Crypto.
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/** Signs exactly the way the production signer documents: file:session:expires. */
function signedDownloadPath(fileKey, { session = 'cs_test_x', expires = Date.now() + 60_000, secret = 'test-download-secret' } = {}) {
  const sig = createHmac('sha256', secret).update(`${fileKey}:${session}:${expires}`).digest('base64url');
  const q = new URLSearchParams({ file: fileKey, session, expires: String(expires), sig });
  return '/api/download?' + q.toString();
}

// ---------------------------------------------------------------------------
// _products.js
// ---------------------------------------------------------------------------

describe('_products.js catalog', () => {
  test('lists the four products with the right kinds and files', () => {
    const p = products.PRODUCTS;
    assert.deepEqual(Object.keys(p).sort(), [
      'human-voice-vol-1', 'metric-control-macos', 'metric-control-windows', 'proq4-bundle',
    ]);
    assert.equal(p['human-voice-vol-1'].kind, 'paid');
    assert.equal(p['human-voice-vol-1'].stripePriceId, HUMAN_VOICE_PRICE);
    assert.equal(p['human-voice-vol-1'].fileKey, 'samples/human-voice-vol-1.zip');
    assert.equal(p['human-voice-vol-1'].size, '451 KB');

    assert.equal(p['proq4-bundle'].kind, 'paid');
    assert.equal(p['proq4-bundle'].unitAmount, 500);
    assert.equal(p['proq4-bundle'].currency, 'usd');
    assert.equal(p['proq4-bundle'].fileKey, PROQ4_KEY);
    assert.equal(p['proq4-bundle'].size, '164 KB');
    assert.equal(p['proq4-bundle'].type, 'plugin');

    assert.equal(p['metric-control-macos'].kind, 'free');
    assert.equal(p['metric-control-macos'].fileKey, MC_MAC_KEY);
    assert.equal(p['metric-control-macos'].platformLabel, 'macOS (VST3 / AU)');
    assert.equal(p['metric-control-macos'].contentType, 'application/octet-stream');

    assert.equal(p['metric-control-windows'].kind, 'free');
    assert.equal(p['metric-control-windows'].fileKey, MC_WIN_KEY);
    assert.equal(p['metric-control-windows'].platformLabel, 'Windows (Ableton Live)');
    assert.equal(p['metric-control-windows'].contentType, 'application/zip');
  });

  test('isAllowedFileKey only accepts exact catalog keys', () => {
    for (const key of ['samples/human-voice-vol-1.zip', PROQ4_KEY, MC_MAC_KEY, MC_WIN_KEY]) {
      assert.equal(products.isAllowedFileKey(key), true, key);
    }
    for (const key of [
      '', null, undefined, 42, 'plugins/', 'plugins/other.zip', '../' + PROQ4_KEY,
      'plugins/../samples/human-voice-vol-1.zip', '/' + PROQ4_KEY, PROQ4_KEY + '/', PROQ4_KEY.toLowerCase(),
      'samples/human-voice-vol-1.zip\u0000.txt', '__proto__', 'constructor',
    ]) {
      assert.equal(products.isAllowedFileKey(key), false, String(key));
    }
  });

  test('getProduct ignores inherited object keys', () => {
    assert.equal(products.getProduct('__proto__'), null);
    assert.equal(products.getProduct('constructor'), null);
    assert.equal(products.getProduct('toString'), null);
    assert.equal(products.getFreeGroup('__proto__'), null);
  });

  test('signDownloadUrl round-trips through verifyDownloadSignature and matches a reference HMAC', async () => {
    const env = baseEnv();
    const url = new URL(SITE + (await products.signDownloadUrl(PROQ4_KEY, 'cs_test_1', env)));
    const q = url.searchParams;
    assert.equal(url.pathname, '/api/download');
    assert.equal(q.get('file'), PROQ4_KEY);

    const ttl = Number(q.get('expires')) - Date.now();
    assert.ok(ttl > 23.9 * 3600e3 && ttl <= 24 * 3600e3, '24-hour expiry');

    const reference = createHmac('sha256', env.DOWNLOAD_SECRET)
      .update(`${PROQ4_KEY}:cs_test_1:${q.get('expires')}`).digest('base64url');
    assert.equal(q.get('sig'), reference);

    assert.equal(await products.verifyDownloadSignature(PROQ4_KEY, 'cs_test_1', q.get('expires'), q.get('sig'), env), true);
    assert.equal(await products.verifyDownloadSignature(MC_MAC_KEY, 'cs_test_1', q.get('expires'), q.get('sig'), env), false);
    assert.equal(await products.verifyDownloadSignature(PROQ4_KEY, 'cs_test_2', q.get('expires'), q.get('sig'), env), false);
    assert.equal(await products.verifyDownloadSignature(PROQ4_KEY, 'cs_test_1', q.get('expires'), '', env), false);
  });

  test('signing fails closed without DOWNLOAD_SECRET and refuses unknown files', async () => {
    await assert.rejects(products.signDownloadUrl(PROQ4_KEY, 'cs_test_1', {}), /DOWNLOAD_SECRET/);
    await assert.rejects(products.signDownloadUrl('plugins/secret.zip', 'cs_test_1', baseEnv()), /unknown file/);
  });

  test('timingSafeEqual', () => {
    assert.equal(products.timingSafeEqual('abc', 'abc'), true);
    assert.equal(products.timingSafeEqual('abc', 'abd'), false);
    assert.equal(products.timingSafeEqual('abc', 'abcd'), false);
    assert.equal(products.timingSafeEqual('', ''), true);
    assert.equal(products.timingSafeEqual('abc', undefined), false);
  });
});

// ---------------------------------------------------------------------------
// checkout.js
// ---------------------------------------------------------------------------

describe('POST /api/checkout', () => {
  const stubStripeCreate = () =>
    route('https://api.stripe.com/v1/checkout/sessions', () =>
      jsonResponse({ id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' }));

  test('proq4-bundle uses server-side $5.00 USD price_data and cancels back to /pro-q4', async () => {
    stubStripeCreate();
    const res = await checkout.onRequestPost({
      request: post('/api/checkout', { items: [{ productId: 'proq4-bundle', quantity: 1 }] }),
      env: baseEnv(),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { url: 'https://checkout.stripe.com/c/pay/cs_test_new', sessionId: 'cs_test_new' });

    assert.equal(stripeCalls().length, 1);
    const call = stripeCalls()[0];
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.authorization, 'Bearer sk_test_123');
    const p = new URLSearchParams(call.body);
    assert.equal(p.get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(p.get('line_items[0][price_data][unit_amount]'), '500');
    assert.equal(p.get('line_items[0][price_data][product_data][name]'), 'Pro-Q 4 Wrapper + Pro-EQ8 bundle');
    assert.equal(p.get('line_items[0][quantity]'), '1');
    assert.equal(p.has('line_items[0][price]'), false);
    assert.equal(p.get('mode'), 'payment');
    assert.equal(p.get('cancel_url'), SITE + '/pro-q4');
    assert.equal(p.get('success_url'), SITE + '/success?session_id={CHECKOUT_SESSION_ID}');
    assert.equal(p.get('metadata[source]'), 'journals-store');
    assert.equal(p.get('metadata[product_ids]'), 'proq4-bundle');
  });

  test('client-supplied amounts and quantities above the cap are ignored', async () => {
    stubStripeCreate();
    await checkout.onRequestPost({
      request: post('/api/checkout', {
        items: [{ productId: 'proq4-bundle', quantity: 99, unit_amount: 1, price: 0, price_data: { unit_amount: 1 } }],
      }),
      env: baseEnv(),
    });
    const p = new URLSearchParams(stripeCalls()[0].body);
    assert.equal(p.get('line_items[0][price_data][unit_amount]'), '500');
    assert.equal(p.get('line_items[0][quantity]'), '1');
  });

  test('STRIPE_PRICE_PROQ4_BUNDLE overrides price_data', async () => {
    stubStripeCreate();
    const res = await checkout.onRequestPost({
      request: post('/api/checkout', { items: [{ productId: 'proq4-bundle', quantity: 1 }] }),
      env: { ...baseEnv(), STRIPE_PRICE_PROQ4_BUNDLE: 'price_proq4_live' },
    });
    assert.equal(res.status, 200);
    const p = new URLSearchParams(stripeCalls()[0].body);
    assert.equal(p.get('line_items[0][price]'), 'price_proq4_live');
    assert.equal(p.has('line_items[0][price_data][unit_amount]'), false);
    assert.equal(p.get('metadata[product_ids]'), 'proq4-bundle');
    assert.equal(p.get('cancel_url'), SITE + '/pro-q4');
  });

  test('legacy priceId for human voice still works and cancels back to /store', async () => {
    stubStripeCreate();
    const res = await checkout.onRequestPost({
      request: post('/api/checkout', { items: [{ priceId: HUMAN_VOICE_PRICE, quantity: 1 }] }),
      env: baseEnv(),
    });
    assert.equal(res.status, 200);
    const p = new URLSearchParams(stripeCalls()[0].body);
    assert.equal(p.get('line_items[0][price]'), HUMAN_VOICE_PRICE);
    assert.equal(p.get('cancel_url'), SITE + '/store');
    assert.equal(p.get('metadata[product_ids]'), 'human-voice-vol-1');
    assert.deepEqual(JSON.parse(p.get('metadata[items]')), [HUMAN_VOICE_PRICE]);
  });

  test('unknown products, unknown prices and free products are rejected before Stripe is called', async () => {
    const bad = [
      { items: [{ productId: 'not-a-product', quantity: 1 }] },
      { items: [{ priceId: 'price_someone_elses', quantity: 1 }] },
      { items: [{ productId: 'metric-control-macos', quantity: 1 }] },
      { items: [{ productId: '__proto__', quantity: 1 }] },
      { items: [{ productId: 'proq4-bundle' }, { productId: 'nope' }] },
      { items: [{}] },
      { items: [null] },
      { items: [] },
      {},
    ];
    for (const body of bad) {
      const res = await checkout.onRequestPost({ request: post('/api/checkout', body), env: baseEnv() });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.ok((await res.json()).error);
    }
    const res = await checkout.onRequestPost({ request: post('/api/checkout', 'not json'), env: baseEnv() });
    assert.equal(res.status, 400);
    assert.equal(stripeCalls().length, 0);
  });

  test('a Stripe failure is reported without leaking its message', async () => {
    route('https://api.stripe.com/v1/checkout/sessions', () =>
      jsonResponse({ error: { message: 'Invalid API Key provided: sk_test_***123' } }, 401));
    const res = await checkout.onRequestPost({
      request: post('/api/checkout', { items: [{ productId: 'proq4-bundle' }] }),
      env: baseEnv(),
    });
    assert.equal(res.status, 502);
    assert.doesNotMatch((await res.json()).error, /API Key/);
  });
});

// ---------------------------------------------------------------------------
// verify-session.js
// ---------------------------------------------------------------------------

describe('GET /api/verify-session', () => {
  const stubSession = (session) =>
    route('https://api.stripe.com/v1/checkout/sessions/', () => jsonResponse(session));

  test('paid proq4 session returns signed 24h downloads and sends an idempotent email', async () => {
    const session = paidSession();
    stubSession(session);
    stubResend();
    const env = baseEnv();

    const res = await verifySession.onRequestGet({ request: get('/api/verify-session?session_id=' + session.id), env });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.deepEqual(Object.keys(data).sort(), ['currency', 'downloads', 'email', 'hasPlugins', 'orderId', 'success', 'total']);
    assert.equal(data.success, true);
    assert.equal(data.orderId, 'E5F6G7H8');
    assert.equal(data.email, 'buyer@example.com');
    assert.equal(data.total, 500);
    assert.equal(data.currency, 'usd');
    assert.equal(data.hasPlugins, true);
    assert.equal(data.downloads.length, 1);
    assert.equal(data.downloads[0].size, '164 KB');

    const q = new URL(SITE + data.downloads[0].url).searchParams;
    assert.equal(q.get('file'), PROQ4_KEY);
    assert.equal(q.get('session'), session.id);
    const ttl = Number(q.get('expires')) - Date.now();
    assert.ok(ttl > 23.9 * 3600e3 && ttl <= 24 * 3600e3);

    // The link the API hands out is one download.js actually accepts.
    const dl = await download.onRequestGet({
      request: get(data.downloads[0].url),
      env: { ...env, SAMPLES_BUCKET: fakeBucket({ [PROQ4_KEY]: 'zip-bytes' }) },
    });
    assert.equal(dl.status, 200);

    assert.equal(stripeCalls()[0].url, 'https://api.stripe.com/v1/checkout/sessions/' + session.id);
    assert.equal(emailCalls().length, 1);
    const email = emailCalls()[0];
    assert.equal(email.headers['idempotency-key'], 'order-' + session.id);
    assert.equal(email.headers.authorization, 'Bearer re_test_123');
    const body = emailBody(email);
    assert.deepEqual(body.to, ['buyer@example.com']);
    assert.match(body.subject, /E5F6G7H8/);
    assert.ok(body.html.includes(SITE + '/api/download?'), 'absolute download link in email');
    assert.ok(body.html.includes('Pro-Q 4 Wrapper.amxd'), 'plugin install steps in email');
    assert.ok(body.html.includes('Pro-EQ8.amxd'));
  });

  test('unpaid and no_payment_required sessions get no downloads and no email', async () => {
    for (const status of ['unpaid', 'no_payment_required']) {
      installFetch();
      stubSession(paidSession({ payment_status: status }));
      stubResend();
      const res = await verifySession.onRequestGet({
        request: get('/api/verify-session?session_id=cs_test_a1b2c3d4e5f6g7h8'),
        env: baseEnv(),
      });
      assert.equal(res.status, 400, status);
      const data = await res.json();
      assert.equal(data.downloads, undefined);
      assert.equal(emailCalls().length, 0);
    }
  });

  test('legacy human voice metadata resolves to the sample pack with hasPlugins false', async () => {
    stubSession(paidSession({
      amount_total: 1000,
      metadata: { source: 'journals-store', items: JSON.stringify([HUMAN_VOICE_PRICE]) },
    }));
    stubResend();
    const res = await verifySession.onRequestGet({
      request: get('/api/verify-session?session_id=cs_test_a1b2c3d4e5f6g7h8'),
      env: baseEnv(),
    });
    const data = await res.json();
    assert.equal(data.hasPlugins, false);
    assert.equal(data.downloads.length, 1);
    assert.equal(new URL(SITE + data.downloads[0].url).searchParams.get('file'), 'samples/human-voice-vol-1.zip');
    assert.equal(emailBody(emailCalls()[0]).html.includes('Pro-EQ8.amxd'), false);
  });

  test('a paid session from elsewhere in the Stripe account unlocks nothing', async () => {
    stubSession(paidSession({ amount_total: 20000, metadata: {} }));
    stubResend();
    const res = await verifySession.onRequestGet({
      request: get('/api/verify-session?session_id=cs_test_a1b2c3d4e5f6g7h8'),
      env: baseEnv(),
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).downloads, []);
    assert.equal(emailCalls().length, 0);
  });

  test('missing or malformed session ids never reach Stripe', async () => {
    for (const q of ['', '?session_id=', '?session_id=../customers', '?session_id=cs_test_1%2F..%2F..%2Fcustomers', '?session_id=abc']) {
      const res = await verifySession.onRequestGet({ request: get('/api/verify-session' + q), env: baseEnv() });
      assert.equal(res.status, 400, q);
    }
    assert.equal(stripeCalls().length, 0);
  });

  test('unknown session is a 404', async () => {
    route('https://api.stripe.com/v1/checkout/sessions/', () =>
      jsonResponse({ error: { message: 'No such checkout.session' } }, 404));
    const res = await verifySession.onRequestGet({
      request: get('/api/verify-session?session_id=cs_test_missing'),
      env: baseEnv(),
    });
    assert.equal(res.status, 404);
  });

  test('email failure, a duplicate (409) or a missing Resend key never blocks the downloads', async () => {
    for (const setup of [
      (env) => route('https://api.resend.com/emails', () => jsonResponse({ message: 'boom' }, 500)),
      (env) => route('https://api.resend.com/emails', () => jsonResponse({ name: 'invalid_idempotent_request' }, 409)),
      (env) => { delete env.RESEND_API_KEY; },
    ]) {
      installFetch();
      stubSession(paidSession());
      const env = baseEnv();
      setup(env);
      const res = await verifySession.onRequestGet({
        request: get('/api/verify-session?session_id=cs_test_a1b2c3d4e5f6g7h8'),
        env,
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).downloads.length, 1);
    }
  });
});

// ---------------------------------------------------------------------------
// download.js
// ---------------------------------------------------------------------------

describe('GET /api/download', () => {
  const bucket = () => fakeBucket({ [PROQ4_KEY]: 'PK-zip-bytes', [MC_MAC_KEY]: 'xar!-pkg-bytes', [MC_WIN_KEY]: 'PK-win' });

  test('valid signed .zip streams with zip headers', async () => {
    const b = bucket();
    const res = await download.onRequestGet({
      request: get(signedDownloadPath(PROQ4_KEY)),
      env: { ...baseEnv(), SAMPLES_BUCKET: b },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/zip');
    assert.ok(res.headers.get('Content-Disposition').startsWith('attachment; filename="Pro-Q 4 Wrapper 4.6.0.zip"'));
    assert.equal(res.headers.get('Content-Length'), String('PK-zip-bytes'.length));
    assert.equal(await res.text(), 'PK-zip-bytes');
    assert.deepEqual(b.requested, [PROQ4_KEY]);
  });

  test('valid signed .pkg streams as application/octet-stream', async () => {
    const res = await download.onRequestGet({
      request: get(signedDownloadPath(MC_MAC_KEY, { session: 'free-123' })),
      env: { ...baseEnv(), SAMPLES_BUCKET: bucket() },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/octet-stream');
    assert.ok(res.headers.get('Content-Disposition').startsWith('attachment; filename="Metric Control 1.0.0.pkg"'));
    assert.equal(await res.text(), 'xar!-pkg-bytes');
  });

  test('Windows zip keeps its full filename', async () => {
    const res = await download.onRequestGet({
      request: get(signedDownloadPath(MC_WIN_KEY, { session: 'free-123' })),
      env: { ...baseEnv(), SAMPLES_BUCKET: bucket() },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/zip');
    assert.ok(res.headers.get('Content-Disposition')
      .startsWith('attachment; filename="Metric Control for Live 1.0.0 (Windows).zip"'));
  });

  test('tampered signature, file, session or expiry is 403 and never reads R2', async () => {
    const good = new URL(SITE + signedDownloadPath(PROQ4_KEY));
    const tamper = (fn) => { const u = new URL(good); fn(u.searchParams); return u.pathname + u.search; };
    const cases = [
      tamper((q) => q.set('sig', q.get('sig').slice(0, -2) + (q.get('sig').endsWith('AA') ? 'BB' : 'AA'))),
      tamper((q) => q.set('sig', 'x')),
      tamper((q) => q.set('file', MC_MAC_KEY)), // signature for one file cannot fetch another
      tamper((q) => q.set('session', 'cs_test_other')),
      tamper((q) => q.set('expires', String(Number(q.get('expires')) + 86_400_000))),
      signedDownloadPath(PROQ4_KEY, { secret: 'wrong-secret' }),
    ];
    for (const path of cases) {
      const b = bucket();
      const res = await download.onRequestGet({ request: get(path), env: { ...baseEnv(), SAMPLES_BUCKET: b } });
      assert.equal(res.status, 403, path);
      assert.deepEqual(b.requested, []);
    }
  });

  test('expired link with a valid signature is 410', async () => {
    const b = bucket();
    const res = await download.onRequestGet({
      request: get(signedDownloadPath(PROQ4_KEY, { expires: Date.now() - 1000 })),
      env: { ...baseEnv(), SAMPLES_BUCKET: b },
    });
    assert.equal(res.status, 410);
    assert.deepEqual(b.requested, []);
  });

  test('path traversal and unlisted files are refused even when correctly signed', async () => {
    const keys = [
      '../secrets.txt',
      'plugins/../samples/human-voice-vol-1.zip',
      'plugins/../../etc/passwd',
      'samples/other-pack.zip',
      'plugins/Pro-Q 4 Wrapper 4.6.0.zip/../../private.zip',
      '/plugins/Pro-Q 4 Wrapper 4.6.0.zip',
    ];
    for (const key of keys) {
      const b = fakeBucket({ [key]: 'should never be served' });
      const res = await download.onRequestGet({
        request: get(signedDownloadPath(key)), // attacker somehow has a valid signature
        env: { ...baseEnv(), SAMPLES_BUCKET: b },
      });
      assert.equal(res.status, 403, key);
      assert.deepEqual(b.requested, [], key);
    }
  });

  test('missing or malformed parameters are 400', async () => {
    const good = new URL(SITE + signedDownloadPath(PROQ4_KEY));
    for (const param of ['file', 'session', 'expires', 'sig']) {
      const u = new URL(good);
      u.searchParams.delete(param);
      const res = await download.onRequestGet({ request: get(u.pathname + u.search), env: { ...baseEnv(), SAMPLES_BUCKET: bucket() } });
      assert.equal(res.status, 400, param);
    }
    const u = new URL(good);
    u.searchParams.set('expires', 'Infinity');
    const res = await download.onRequestGet({ request: get(u.pathname + u.search), env: { ...baseEnv(), SAMPLES_BUCKET: bucket() } });
    assert.equal(res.status, 400);
  });

  test('fails closed without DOWNLOAD_SECRET; 404 when the object is not in R2', async () => {
    const env = { ...baseEnv(), SAMPLES_BUCKET: bucket() };
    delete env.DOWNLOAD_SECRET;
    const closed = await download.onRequestGet({ request: get(signedDownloadPath(PROQ4_KEY)), env });
    assert.equal(closed.status, 500);
    assert.deepEqual(env.SAMPLES_BUCKET.requested, []);

    const missing = await download.onRequestGet({
      request: get(signedDownloadPath(PROQ4_KEY)),
      env: { ...baseEnv(), SAMPLES_BUCKET: fakeBucket({}) },
    });
    assert.equal(missing.status, 404);
  });
});

// ---------------------------------------------------------------------------
// stripe-webhook.js
// ---------------------------------------------------------------------------

describe('POST /api/stripe-webhook', () => {
  const eventFor = (session, type = 'checkout.session.completed') =>
    JSON.stringify({ id: 'evt_test_1', type, data: { object: session } });

  const send = (payload, header, env = baseEnv()) =>
    webhook.onRequestPost({
      request: post('/api/stripe-webhook', payload, header == null ? {} : { 'Stripe-Signature': header }),
      env,
    });

  test('valid signature on a paid checkout sends the download email once-keyed by session', async () => {
    stubResend();
    const session = paidSession();
    const payload = eventFor(session);
    const res = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret'));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, handled: true });

    assert.equal(emailCalls().length, 1);
    const email = emailCalls()[0];
    assert.equal(email.headers['idempotency-key'], 'order-' + session.id);
    const body = emailBody(email);
    assert.deepEqual(body.to, ['buyer@example.com']);

    // The emailed link is real: pull it out and download with it.
    const href = body.html.match(/href="([^"]*\/api\/download\?[^"]*)"/)[1].replace(/&amp;/g, '&');
    const url = new URL(href);
    assert.equal(url.origin, SITE);
    assert.equal(url.searchParams.get('file'), PROQ4_KEY);
    const dl = await download.onRequestGet({
      request: get(url.pathname + url.search),
      env: { ...baseEnv(), SAMPLES_BUCKET: fakeBucket({ [PROQ4_KEY]: 'zip' }) },
    });
    assert.equal(dl.status, 200);
  });

  test('accepts a header carrying several v1 signatures (secret rotation)', async () => {
    stubResend();
    const payload = eventFor(paidSession());
    const good = stripeSignatureHeader(payload, 'whsec_test_secret');
    const t = good.match(/t=(\d+)/)[1];
    const res = await send(payload, `t=${t},v1=${'0'.repeat(64)},${good.split(',')[1]},v0=ignored`);
    assert.equal(res.status, 200);
    assert.equal(emailCalls().length, 1);
  });

  test('invalid signatures are 400 and send nothing', async () => {
    stubResend();
    const payload = eventFor(paidSession());
    const good = stripeSignatureHeader(payload, 'whsec_test_secret');
    const t = Math.floor(Date.now() / 1000);
    const headers = [
      null,
      '',
      'garbage',
      `t=${t}`,
      `t=${t},v1=`,
      `t=${t},v1=${'a'.repeat(64)}`,
      stripeSignatureHeader(payload, 'whsec_wrong_secret'),
      good.replace(/v1=/, 'v0='),
      good.replace(/t=\d+/, 't=' + (t - 1)), // timestamp is part of what is signed
    ];
    for (const header of headers) {
      const res = await send(payload, header);
      assert.equal(res.status, 400, String(header));
    }
    // Right signature, different body.
    const res = await send(eventFor(paidSession({ customer_details: { email: 'attacker@example.com' } })), good);
    assert.equal(res.status, 400);
    assert.equal(emailCalls().length, 0);
  });

  test('stale timestamp (older than five minutes) is 400 even with a correct HMAC', async () => {
    stubResend();
    const payload = eventFor(paidSession());
    const now = Math.floor(Date.now() / 1000);

    const stale = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret', now - 301));
    assert.equal(stale.status, 400);
    const future = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret', now + 600));
    assert.equal(future.status, 400);
    assert.equal(emailCalls().length, 0);

    const fresh = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret', now - 200));
    assert.equal(fresh.status, 200);
    assert.equal(emailCalls().length, 1);
  });

  test('fails closed when STRIPE_WEBHOOK_SECRET is not set', async () => {
    stubResend();
    const payload = eventFor(paidSession());
    const env = baseEnv();
    delete env.STRIPE_WEBHOOK_SECRET;
    for (const header of [stripeSignatureHeader(payload, ''), stripeSignatureHeader(payload, 'undefined')]) {
      const res = await send(payload, header, env);
      assert.ok(res.status >= 400);
    }
    assert.equal(emailCalls().length, 0);
  });

  test('unpaid sessions, other event types and non-store sessions are acknowledged but ignored', async () => {
    stubResend();
    const ignored = [
      eventFor(paidSession({ payment_status: 'unpaid' })),
      eventFor(paidSession({ payment_status: 'no_payment_required' })),
      eventFor(paidSession(), 'checkout.session.expired'),
      eventFor(paidSession(), 'payment_intent.succeeded'),
      eventFor(paidSession({ metadata: {} })),
      eventFor(paidSession({ metadata: { source: 'some-other-app', product_ids: 'proq4-bundle' } })),
    ];
    for (const payload of ignored) {
      const res = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret'));
      assert.equal(res.status, 200, payload);
      assert.equal((await res.json()).handled, false);
    }
    assert.equal(emailCalls().length, 0);
  });

  test('delayed payment success event is fulfilled', async () => {
    stubResend();
    const payload = eventFor(paidSession(), 'checkout.session.async_payment_succeeded');
    const res = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret'));
    assert.equal(res.status, 200);
    assert.equal(emailCalls().length, 1);
  });

  test('a failed send returns 500 so Stripe retries; a duplicate (409) counts as delivered', async () => {
    const payload = eventFor(paidSession());
    route('https://api.resend.com/emails', () => jsonResponse({ message: 'down' }, 503));
    const failed = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret'));
    assert.equal(failed.status, 500);

    installFetch();
    route('https://api.resend.com/emails', () => jsonResponse({ name: 'invalid_idempotent_request' }, 409));
    const dup = await send(payload, stripeSignatureHeader(payload, 'whsec_test_secret'));
    assert.equal(dup.status, 200);
  });
});

// ---------------------------------------------------------------------------
// resend-download.js
// ---------------------------------------------------------------------------

describe('POST /api/resend-download', () => {
  const stubList = (sessions) =>
    route('https://api.stripe.com/v1/checkout/sessions?', () => jsonResponse({ object: 'list', data: sessions }));

  const call = (body, env = baseEnv(), extra = {}) =>
    resendDownload.onRequestPost({ request: post('/api/resend-download', body), env, ...extra });

  test('invalid or missing email is 400 and looks nothing up', async () => {
    for (const body of [{}, { email: '' }, { email: 'nope' }, { email: 'a@b' }, { email: 'a b@c.com' },
      { email: '<script>alert(1)</script>@x.com' }, { email: ['a@b.com'] }, { email: 'a@b.com\r\nBcc: x@y.com' }]) {
      const res = await call(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    const res = await call('not json');
    assert.equal(res.status, 400);
    assert.equal(calls.length, 0);
  });

  test('a matching paid order gets a fresh 24h link by email', async () => {
    const session = paidSession();
    stubList([session]);
    stubResend();
    const res = await call({ email: 'buyer@example.com' });
    assert.equal(res.status, 200);

    const listUrl = new URL(stripeCalls()[0].url);
    assert.equal(listUrl.searchParams.get('customer_details[email]'), 'buyer@example.com');
    assert.equal(listUrl.searchParams.get('status'), 'complete');

    assert.equal(emailCalls().length, 1);
    const body = emailBody(emailCalls()[0]);
    assert.deepEqual(body.to, ['buyer@example.com']);
    assert.ok(emailCalls()[0].headers['idempotency-key'].startsWith('resend-' + session.id + '-'));
    const href = body.html.match(/href="([^"]*\/api\/download\?[^"]*)"/)[1].replace(/&amp;/g, '&');
    const q = new URL(href).searchParams;
    assert.equal(q.get('file'), PROQ4_KEY);
    const ttl = Number(q.get('expires')) - Date.now();
    assert.ok(ttl > 23.9 * 3600e3 && ttl <= 24 * 3600e3);
  });

  test('response is identical whether or not a purchase exists (no enumeration)', async () => {
    stubList([paidSession()]);
    stubResend();
    const found = await call({ email: 'buyer@example.com' });

    installFetch();
    stubList([]);
    stubResend();
    const notFound = await call({ email: 'stranger@example.com' });
    assert.equal(emailCalls().length, 0);

    installFetch();
    route('https://api.stripe.com/v1/checkout/sessions?', () => jsonResponse({ error: { message: 'down' } }, 500));
    const stripeDown = await call({ email: 'buyer@example.com' });

    const noKeys = await call({ email: 'buyer@example.com' }, { DOWNLOAD_SECRET: 'x' });

    const bodies = [];
    for (const res of [found, notFound, stripeDown, noKeys]) {
      assert.equal(res.status, 200);
      bodies.push(await res.text());
    }
    assert.equal(new Set(bodies).size, 1, 'all four responses are byte-identical');
    assert.equal(JSON.parse(bodies[0]).ok, true);
  });

  test('unpaid, non-store and other-customer sessions never produce an email', async () => {
    stubList([
      paidSession({ id: 'cs_test_unpaid', payment_status: 'unpaid' }),
      paidSession({ id: 'cs_test_mix', metadata: {} }),
      paidSession({ id: 'cs_test_other', customer_details: { email: 'someone-else@example.com' } }),
    ]);
    stubResend();
    const res = await call({ email: 'buyer@example.com' });
    assert.equal(res.status, 200);
    assert.equal(emailCalls().length, 0);
  });

  test('several orders collapse into one email with one link per product, newest order first', async () => {
    stubList([
      paidSession({ id: 'cs_test_old_proq4', created: 100 }),
      paidSession({ id: 'cs_test_new_proq4', created: 300 }),
      paidSession({ id: 'cs_test_voice', created: 200, metadata: { source: 'journals-store', product_ids: 'human-voice-vol-1' } }),
    ]);
    stubResend();
    await call({ email: 'Buyer@Example.com' });
    assert.equal(emailCalls().length, 1);
    const html = emailBody(emailCalls()[0]).html;
    const links = [...html.matchAll(/href="([^"]*\/api\/download\?[^"]*)"/g)]
      .map((m) => new URL(m[1].replace(/&amp;/g, '&')).searchParams);
    assert.deepEqual(links.map((q) => q.get('file')).sort(), [PROQ4_KEY, 'samples/human-voice-vol-1.zip'].sort());
    assert.equal(links.find((q) => q.get('file') === PROQ4_KEY).get('session'), 'cs_test_new_proq4');
  });

  test('with waitUntil the response does not wait for the lookup', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    route('https://api.stripe.com/v1/checkout/sessions?', async () => { await gate; return jsonResponse({ data: [paidSession()] }); });
    stubResend();
    const pending = [];
    const res = await call({ email: 'buyer@example.com' }, baseEnv(), { waitUntil: (p) => pending.push(p) });
    assert.equal(res.status, 200);
    assert.equal(emailCalls().length, 0, 'answered before Stripe replied');
    release();
    await Promise.all(pending);
    assert.equal(emailCalls().length, 1);
  });
});

// ---------------------------------------------------------------------------
// free-download.js
// ---------------------------------------------------------------------------

describe('POST /api/free-download', () => {
  const call = (body, env = baseEnv()) =>
    freeDownload.onRequestPost({ request: post('/api/free-download', body), env });

  test('valid email returns signed macOS + Windows links, emails them and notifies the owner', async () => {
    stubResend();
    const env = baseEnv();
    const res = await call({ email: '  Producer@Example.com ', product: 'metric-control', platform: 'macos' }, env);
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.success, true);
    assert.equal(data.email, 'producer@example.com');
    assert.equal(data.emailSent, true);
    assert.equal(data.downloads.length, 2);

    const [mac, win] = data.downloads;
    assert.equal(mac.platform, 'macos');
    assert.equal(mac.platformLabel, 'macOS (VST3 / AU)');
    assert.equal(mac.primary, true);
    assert.equal(win.platform, 'windows');
    assert.equal(win.platformLabel, 'Windows (Ableton Live)');
    assert.equal(win.primary, false);
    assert.equal(new URL(SITE + mac.url).searchParams.get('file'), MC_MAC_KEY);
    assert.equal(new URL(SITE + win.url).searchParams.get('file'), MC_WIN_KEY);

    for (const d of data.downloads) {
      const q = new URL(SITE + d.url).searchParams;
      const ttl = Number(q.get('expires')) - Date.now();
      assert.ok(ttl > 23.9 * 3600e3 && ttl <= 24 * 3600e3, '24-hour link');
      assert.ok(q.get('session').startsWith('free-'));
    }

    // Both returned links really download, with the right content types.
    const bucket = fakeBucket({ [MC_MAC_KEY]: 'pkg', [MC_WIN_KEY]: 'zip' });
    const macRes = await download.onRequestGet({ request: get(mac.url), env: { ...env, SAMPLES_BUCKET: bucket } });
    const winRes = await download.onRequestGet({ request: get(win.url), env: { ...env, SAMPLES_BUCKET: bucket } });
    assert.equal(macRes.status, 200);
    assert.equal(macRes.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(winRes.status, 200);
    assert.equal(winRes.headers.get('Content-Type'), 'application/zip');

    // Requester email + owner notification.
    assert.equal(emailCalls().length, 2);
    const [toUser, toOwner] = emailCalls().map(emailBody);
    assert.deepEqual(toUser.to, ['producer@example.com']);
    assert.equal(toUser.subject, 'Your Metric Control download');
    assert.ok(toUser.html.includes('Metric Control'));
    assert.equal(/metric control/.test(toUser.html), false, 'never lowercased');
    assert.ok(toUser.html.includes('2-Minute Setup'));
    const hrefs = [...toUser.html.matchAll(/href="([^"]*\/api\/download\?[^"]*)"/g)]
      .map((m) => new URL(m[1].replace(/&amp;/g, '&')).searchParams.get('file'));
    assert.deepEqual(hrefs, [MC_MAC_KEY, MC_WIN_KEY]);
    assert.ok(emailCalls()[0].headers['idempotency-key'].startsWith('free-metric-control-'));
    assert.equal(emailCalls()[0].headers['idempotency-key'].includes('producer'), false, 'no raw email in the key');

    assert.deepEqual(toOwner.to, ['journals.sound@gmail.com']);
    assert.equal(toOwner.reply_to, 'producer@example.com');
    assert.match(toOwner.subject, /Metric Control/);
    assert.ok(toOwner.text.includes('producer@example.com'));
    assert.ok(toOwner.text.includes('macOS (VST3 / AU)'));

    // No audience configured, no audience call.
    assert.equal(calls.filter((c) => c.url.includes('/audiences/')).length, 0);
  });

  test('platform selection decides which download is primary and listed first', async () => {
    stubResend();
    const win = await (await call({ email: 'a@example.com', product: 'metric-control', platform: 'windows' })).json();
    assert.deepEqual(win.downloads.map((d) => [d.platform, d.primary]), [['windows', true], ['macos', false]]);

    for (const platform of ['both', undefined, 'linux']) {
      const both = await (await call({ email: 'a@example.com', product: 'metric-control', platform })).json();
      assert.deepEqual(both.downloads.map((d) => [d.platform, d.primary]), [['macos', true], ['windows', true]]);
    }
  });

  test('adds the contact to RESEND_AUDIENCE_ID when configured', async () => {
    stubResend();
    await call({ email: 'a@example.com', product: 'metric-control' }, { ...baseEnv(), RESEND_AUDIENCE_ID: 'aud_123' });
    const audience = calls.filter((c) => c.url === 'https://api.resend.com/audiences/aud_123/contacts');
    assert.equal(audience.length, 1);
    assert.deepEqual(JSON.parse(audience[0].body), { email: 'a@example.com', unsubscribed: false });
  });

  test('invalid emails are rejected with 400 and nothing is sent', async () => {
    stubResend();
    const bad = ['', 'nope', 'a@b', '@example.com', 'a@.com', 'a b@example.com', 'a@exa mple.com',
      '<script>alert(1)</script>@example.com', 'javascript:alert(1)@example.com', '"><img src=x>@example.com',
      'a@example.com\nBcc: victim@example.com', 'a@example.com, b@example.com', 'x'.repeat(250) + '@example.com'];
    for (const email of bad) {
      const res = await call({ email, product: 'metric-control' });
      assert.equal(res.status, 400, JSON.stringify(email));
      assert.ok((await res.json()).error);
    }
    for (const body of [{}, { product: 'metric-control' }, { email: 42, product: 'metric-control' }, 'not json']) {
      const res = await call(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(calls.length, 0);
  });

  test('paid, unknown and missing products are rejected with 400', async () => {
    stubResend();
    for (const product of ['proq4-bundle', 'human-voice-vol-1', 'metric-control-macos', 'nope', '', undefined, '__proto__', 'constructor']) {
      const res = await call({ email: 'a@example.com', product });
      assert.equal(res.status, 400, String(product));
      const data = await res.json();
      assert.equal(data.downloads, undefined);
    }
    assert.equal(calls.length, 0);
  });

  test('still returns instant links when email is down, deduped or not configured', async () => {
    route('https://api.resend.com/emails', () => jsonResponse({ message: 'down' }, 500));
    const down = await (await call({ email: 'a@example.com', product: 'metric-control' })).json();
    assert.equal(down.success, true);
    assert.equal(down.emailSent, false);
    assert.equal(down.downloads.length, 2);

    installFetch();
    route('https://api.resend.com/emails', () => jsonResponse({ name: 'invalid_idempotent_request' }, 409));
    const dup = await (await call({ email: 'a@example.com', product: 'metric-control' })).json();
    assert.equal(dup.emailSent, true, 'already emailed today');

    installFetch();
    const env = baseEnv();
    delete env.RESEND_API_KEY;
    const none = await (await call({ email: 'a@example.com', product: 'metric-control' }, env)).json();
    assert.equal(none.success, true);
    assert.equal(none.emailSent, false);
    assert.equal(calls.length, 0);
  });

  test('owner notification failure does not mark the requester email as failed', async () => {
    let n = 0;
    route('https://api.resend.com/emails', () => (++n === 1 ? jsonResponse({ id: 'e1' }) : jsonResponse({ message: 'x' }, 500)));
    const data = await (await call({ email: 'a@example.com', product: 'metric-control' })).json();
    assert.equal(data.emailSent, true);
  });

  test('stores the signup in D1 and KV when bound, and survives a broken binding', async () => {
    stubResend();
    const statements = [];
    const db = {
      prepare(sql) {
        const stmt = { sql, args: [], bind(...args) { stmt.args = args; return stmt; }, async run() { statements.push(stmt); } };
        return stmt;
      },
    };
    const kvPuts = [];
    const kv = { async put(key, value) { kvPuts.push([key, JSON.parse(value)]); } };
    const res = await call(
      { email: 'a@example.com', product: 'metric-control', platform: 'windows' },
      { ...baseEnv(), CLIENTS_DB: db, WAITLIST_KV: kv }
    );
    assert.equal(res.status, 200);
    const insert = statements.find((s) => /^INSERT INTO free_download_signups/.test(s.sql));
    assert.deepEqual(insert.args.slice(0, 3), ['a@example.com', 'metric-control', 'windows']);
    assert.equal(kvPuts[0][0], 'free-download:metric-control:a@example.com');
    assert.equal(kvPuts[0][1].platform, 'windows');

    const broken = { prepare() { throw new Error('D1 down'); } };
    const brokenKv = { async put() { throw new Error('KV down'); } };
    const res2 = await call({ email: 'a@example.com', product: 'metric-control' }, { ...baseEnv(), CLIENTS_DB: broken, WAITLIST_KV: brokenKv });
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).downloads.length, 2);
  });

  test('fails closed (500, no links) without DOWNLOAD_SECRET', async () => {
    stubResend();
    const env = baseEnv();
    delete env.DOWNLOAD_SECRET;
    const res = await call({ email: 'a@example.com', product: 'metric-control' }, env);
    assert.equal(res.status, 500);
    assert.equal((await res.json()).downloads, undefined);
    assert.equal(emailCalls().length, 0);
  });
});
