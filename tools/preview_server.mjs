#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.PREVIEW_ROOT || path.resolve(__dirname, '..'));
const PORT = parseInt(process.env.PORT || '4173', 10);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const REDIRECTS = {
  '/pro-eq8': '/pro-q4',
  '/proq4': '/pro-q4',
  '/metric': '/metric-control',
  '/mixing': '/mix',
  '/samples': '/store',
};

function resolveFile(urlPath) {
  let clean = decodeURIComponent(urlPath.split('?')[0]);
  if (clean.endsWith('/') && clean.length > 1) clean = clean.slice(0, -1);
  if (clean === '/') clean = '/index.html';

  const candidates = [
    path.join(ROOT, clean),
    path.join(ROOT, clean + '.html'),
    path.join(ROOT, clean, 'index.html'),
  ];

  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (!resolved.startsWith(ROOT)) continue;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) return resolved;
    } catch {}
  }
  return null;
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', 'http://' + HOST + ':' + PORT);
  const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

  if (REDIRECTS[pathname]) {
    res.writeHead(301, { Location: REDIRECTS[pathname] + urlObj.search });
    res.end();
    return;
  }

  const filePath = resolveFile(urlObj.pathname);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found: ' + pathname);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log('journals. preview server listening at http://' + HOST + ':' + PORT);
});
