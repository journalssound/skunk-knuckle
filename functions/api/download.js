/**
 * Download API - Cloudflare Pages Function
 *
 * GET /api/download?file=...&session=...&expires=...&sig=...
 *
 * Streams a store file from R2 when the link is one we signed, has not
 * expired, and names a file listed in _products.js.
 *
 * Environment Variables Required:
 * - DOWNLOAD_SECRET: Secret for verifying signed URLs (fails closed)
 * - SAMPLES_BUCKET: R2 bucket binding for file storage
 */

import {
  contentTypeForFileKey,
  isAllowedFileKey,
  verifyDownloadSignature,
  json,
} from './_products.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  try {
    const url = new URL(request.url);
    const file = url.searchParams.get('file');
    const sessionId = url.searchParams.get('session');
    const expires = url.searchParams.get('expires');
    const signature = url.searchParams.get('sig');

    if (!file || !sessionId || !expires || !signature || !/^\d{1,16}$/.test(expires)) {
      return json({ error: 'Invalid download link' }, 400);
    }

    // The key comes from the query string and goes to R2. Exact allowlist
    // match only, checked before anything else looks at it.
    if (!isAllowedFileKey(file)) {
      return json({ error: 'Invalid download link' }, 403);
    }

    // Signature before expiry, so only links we really issued learn that
    // they are expired.
    const isValid = await verifyDownloadSignature(file, sessionId, expires, signature, env);
    if (!isValid) {
      return json({ error: 'Invalid download link' }, 403);
    }

    if (Date.now() > Number(expires)) {
      return json(
        { error: 'Download link expired. Request a fresh link from the page you downloaded from.' },
        410
      );
    }

    if (!env.SAMPLES_BUCKET) {
      console.error('SAMPLES_BUCKET binding missing');
      return json({ error: 'Download system not configured', help: 'R2 bucket binding required' }, 500);
    }

    const object = await env.SAMPLES_BUCKET.get(file);
    if (!object) {
      console.error('Download object missing from R2:', file);
      return json({ error: 'File not found' }, 404);
    }

    const filename = file.split('/').pop();
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': contentTypeForFileKey(file),
      'Content-Disposition':
        `attachment; filename="${filename.replace(/["\\]/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (object.size != null) headers['Content-Length'] = String(object.size);

    return new Response(object.body, { status: 200, headers });
  } catch (error) {
    console.error('Download error:', error);
    return json({ error: 'Download failed. Please try again or contact support.' }, 500);
  }
}
