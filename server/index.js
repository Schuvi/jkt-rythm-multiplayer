import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { LoadGuard } from './load-guard.js';
import { RoomManager } from './rooms.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const UPSTREAM_ORIGIN = (process.env.UPSTREAM_ORIGIN || 'https://jeketi-rhythm.web.id').replace(/\/+$/, '');
// Offload heavy static assets (audio, images, charts, CSS, game JS) directly to upstream CDN
// so Render/hosting bandwidth is only used for HTML wrapper + WebSocket multiplayer (~95% savings).
const OFFLOAD_ASSETS = process.env.OFFLOAD_ASSETS !== 'false';
// Short-TTL in-memory cache for rewritten upstream wrapper entrypoints (/, /game.html, /updater.js, /version.js)
const WRAPPER_CACHE_TTL_MS = (() => {
  const raw = process.env.UPSTREAM_HTML_CACHE_MS;
  if (raw === undefined || raw === '') return 45_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 300_000) : 45_000;
})();
const WRAPPER_STALE_FALLBACK_MS = 10 * 60 * 1000;

// Lightweight in-memory cache for hot small static files (used when OFFLOAD_ASSETS=false)
const CACHE_MAX_ITEMS = 220;
const CACHE_MAX_BYTES = 512 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const assetCache = new Map();
const localAssetStore = new Map();
const wrapperUpstreamCache = new Map();
const wrapperInFlight = new Map();

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'strict-transport-security',
  'alt-svc',
  'nel',
  'report-to',
  'cf-ray',
  'cf-cache-status',
  'server',
  'server-timing',
]);

const LOCAL_FILES = new Map([
  ['/__mp/mp-client.js', { file: 'mp-client.js', type: 'application/javascript; charset=utf-8' }],
  ['/__mp/mp-ui.css', { file: 'mp-ui.css', type: 'text/css; charset=utf-8' }],
]);

// Paths that must remain served by our wrapper server (never redirected to upstream)
const WRAPPER_OWNED_PATHS = new Set([
  '/',
  '/index.html',
  '/game',
  '/game.html',
  '/updater.js',
  '/version.js',
  '/sw.js',
  '/manifest.webmanifest',
]);

function cacheGet(key) {
  const hit = assetCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    assetCache.delete(key);
    return null;
  }
  return hit;
}

function cacheSet(key, entry) {
  if (assetCache.size >= CACHE_MAX_ITEMS) {
    const oldestKey = assetCache.keys().next().value;
    if (oldestKey) assetCache.delete(oldestKey);
  }
  assetCache.set(key, { ...entry, expiresAt: Date.now() + CACHE_TTL_MS });
}

async function buildCompressedVariants(buf, opts = {}) {
  if (buf.length < 512) {
    return { raw: buf, br: null, gz: null };
  }
  const brQuality = opts.brQuality ?? 4;
  const gzLevel = opts.gzLevel ?? 6;
  const [br, gz] = await Promise.all([
    brotliCompressAsync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brQuality },
    }),
    gzipAsync(buf, { level: gzLevel }),
  ]);
  return {
    raw: buf,
    br: br.length < buf.length ? br : null,
    gz: gz.length < buf.length ? gz : null,
  };
}

function sendVariants(req, res, status, baseHeaders, variants) {
  const headers = { ...baseHeaders };
  const ae = String(req.headers['accept-encoding'] || '');
  let body = variants.raw;

  if (variants.br && ae.includes('br')) {
    body = variants.br;
    headers['content-encoding'] = 'br';
    headers['vary'] = 'Accept-Encoding';
  } else if (variants.gz && ae.includes('gzip')) {
    body = variants.gz;
    headers['content-encoding'] = 'gzip';
    headers['vary'] = 'Accept-Encoding';
  }

  headers['content-length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function loadLocalAsset(pathname) {
  const meta = LOCAL_FILES.get(pathname);
  if (!meta) return null;

  const existing = localAssetStore.get(pathname);
  if (existing && IS_PROD) return existing;

  const fullPath = path.join(PUBLIC_DIR, meta.file);
  const stat = await fs.stat(fullPath);
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
    return existing;
  }

  const raw = await fs.readFile(fullPath);
  const hash = createHash('sha1').update(raw).digest('base64url').slice(0, 12);
  const etag = `"${hash}"`;
  const variants = await buildCompressedVariants(raw, {
    brQuality: IS_PROD ? 11 : 4,
    gzLevel: IS_PROD ? 9 : 6,
  });
  const entry = {
    type: meta.type,
    hash,
    etag,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    variants,
  };
  localAssetStore.set(pathname, entry);
  return entry;
}

async function warmupLocalAssets() {
  await Promise.all([...LOCAL_FILES.keys()].map((p) => loadLocalAsset(p)));
}

function stripThirdPartyAnalytics(html) {
  return html
    .replace(/<script[^>]+static\.cloudflareinsights\.com[^>]*><\/script>/gi, '')
    .replace(/<script[^>]+cloud\.umami\.is[^>]*><\/script>/gi, '');
}

function rewriteIndexHtml(html) {
  let out = stripThirdPartyAnalytics(html);
  // Ensure nosw=1 is attached on both desktop redirect and mobile iframe so SW never hijacks the wrapper
  out = out.replace(
    "location.replace('game.html' + q + (q ? '&' : '?') + 'v=' + version + location.hash);",
    "location.replace('game.html' + q + (q ? '&' : '?') + 'v=' + version + '&nosw=1' + location.hash);"
  );
  out = out.replace(
    "f.src = 'game.html?v=' + Date.now() + location.search.replace('?','&') + location.hash;",
    "f.src = 'game.html?v=' + Date.now() + '&nosw=1' + location.search.replace('?','&') + location.hash;"
  );
  if (OFFLOAD_ASSETS) {
    out = out.replace(/href="(favicon[^"]*|icon-[^"]*|apple-touch-icon\.png)"/gi, `href="${UPSTREAM_ORIGIN}/$1"`);
  }
  return out;
}

function rewriteGameHtml(html, cssHash = '', jsHash = '') {
  let out = stripThirdPartyAnalytics(html);
  // Neutralize service worker registration block cleanly
  out = out.replace(
    /navigator\.serviceWorker\.register\([^)]*\)/g,
    'Promise.resolve()'
  );

  if (OFFLOAD_ASSETS) {
    // Load stylesheets directly from upstream CDN (CSS relative url(images/...) also resolves to upstream!)
    out = out.replace(
      "document.write('<link rel=\"stylesheet\" href=\"' + n + '.css?v=' + v + '\">');",
      `document.write('<link rel="stylesheet" href="${UPSTREAM_ORIGIN}/' + n + '.css?v=' + v + '">');`
    );
    // Load all game scripts directly from upstream EXCEPT updater.js (which has our inRoom reload guard)
    out = out.replace(
      "document.write('<script src=\"' + n + '.js?v=' + v + '\"><\\/script>');",
      `document.write('<script src="' + (n === 'updater' ? '' : '${UPSTREAM_ORIGIN}/') + n + '.js?v=' + v + '"><\\/script>');`
    );
    // Rewrite static image & icon tags directly to upstream CDN so browser skips Render completely
    out = out.replace(/src="images\//g, `src="${UPSTREAM_ORIGIN}/images/`);
    out = out.replace(/href="(favicon[^"]*|icon-[^"]*|apple-touch-icon\.png)"/gi, `href="${UPSTREAM_ORIGIN}/$1"`);
  }

  const mpConfig = JSON.stringify({
    upstreamOrigin: UPSTREAM_ORIGIN,
    offloadAssets: OFFLOAD_ASSETS,
  });
  const cssUrl = cssHash ? `/__mp/mp-ui.css?v=${cssHash}` : '/__mp/mp-ui.css';
  const jsUrl = jsHash ? `/__mp/mp-client.js?v=${jsHash}` : '/__mp/mp-client.js';
  const headInject = `\n  <link rel="stylesheet" href="${cssUrl}">\n</head>`;
  const bodyInject =
    `\n  <script>window.__MP_CONFIG=${mpConfig};</script>` +
    `\n  <script src="${jsUrl}"></script>\n</body>`;

  if (out.includes('</head>')) {
    out = out.replace('</head>', headInject);
  } else {
    out = `<link rel="stylesheet" href="${cssUrl}">` + out;
  }
  if (out.includes('</body>')) {
    out = out.replace('</body>', bodyInject);
  } else {
    out = out + bodyInject;
  }
  return out;
}

function rewriteUpdaterJs(js) {
  return js.replace(
    'function safeToReload() {',
    'function safeToReload() { if (window.__MP && window.__MP.inRoom && window.__MP.inRoom()) return false;'
  );
}

function isCacheableStaticPath(pathname) {
  if (pathname === '/' || pathname === '/game' || pathname === '/game.html' || pathname === '/version.js') {
    return false;
  }
  return /\.(js|css|json|svg)$/i.test(pathname);
}

function isMediaOrImagePath(pathname) {
  return /\.(ogg|m4a|mp3|wav|aac|webp|png|jpg|jpeg|gif|ico|woff2?|otf|ttf)$/i.test(pathname);
}

function shouldOffloadRedirect(pathname) {
  if (!OFFLOAD_ASSETS) return false;
  if (WRAPPER_OWNED_PATHS.has(pathname)) return false;
  if (pathname.startsWith('/__mp/') || pathname.startsWith('/api/') || pathname.startsWith('/cdn-cgi/')) {
    return false;
  }
  return (
    pathname.startsWith('/images/') ||
    pathname.startsWith('/music/') ||
    pathname.startsWith('/charts/') ||
    pathname.startsWith('/fonts/') ||
    isMediaOrImagePath(pathname) ||
    /\.(css|js)$/i.test(pathname)
  );
}

function isHtmlPath(pathname) {
  return pathname === '/' || pathname === '/index.html' || pathname === '/game' || pathname === '/game.html';
}

function getWrapperCacheSpec(pathname) {
  if (pathname === '/' || pathname === '/index.html') {
    return { key: 'index', upstreamPath: '/', kind: 'index' };
  }
  if (pathname === '/game' || pathname === '/game.html') {
    return { key: 'game', upstreamPath: '/game.html', kind: 'game' };
  }
  if (pathname === '/updater.js') {
    return { key: 'updater', upstreamPath: '/updater.js', kind: 'updater' };
  }
  if (pathname === '/version.js') {
    return { key: 'version', upstreamPath: '/version.js', kind: 'version' };
  }
  return null;
}

async function getOrFetchWrapperUpstream(spec) {
  let cssHash = '';
  let jsHash = '';
  let assetStamp = '';
  if (spec.kind === 'game') {
    const [cssAsset, jsAsset] = await Promise.all([
      loadLocalAsset('/__mp/mp-ui.css'),
      loadLocalAsset('/__mp/mp-client.js'),
    ]);
    cssHash = cssAsset.hash;
    jsHash = jsAsset.hash;
    assetStamp = `${cssHash}:${jsHash}`;
  }

  const now = Date.now();
  const cached = wrapperUpstreamCache.get(spec.key);
  const cacheMatchesStamp = !assetStamp || (cached && cached.assetStamp === assetStamp);
  if (cached && WRAPPER_CACHE_TTL_MS > 0 && now < cached.expiresAt && cacheMatchesStamp) {
    return cached;
  }

  const inflightKey = assetStamp ? `${spec.key}:${assetStamp}` : spec.key;
  const existingPromise = wrapperInFlight.get(inflightKey);
  if (existingPromise) {
    return existingPromise;
  }

  const fetchPromise = (async () => {
    try {
      const upstreamRes = await fetch(UPSTREAM_ORIGIN + spec.upstreamPath, {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0',
          'accept': spec.kind === 'index' || spec.kind === 'game' ? 'text/html,*/*;q=0.8' : '*/*',
          'accept-language': 'en-US,en;q=0.9',
          'referer': UPSTREAM_ORIGIN + '/',
        },
        redirect: 'follow',
      });

      // If upstream temporarily returns 5xx and we have a recent stale entry, keep serving stale
      if (
        upstreamRes.status >= 500 &&
        cached &&
        cacheMatchesStamp &&
        Date.now() - cached.fetchedAt <= WRAPPER_STALE_FALLBACK_MS
      ) {
        return cached;
      }

      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const outHeaders = {};
      for (const [k, v] of upstreamRes.headers.entries()) {
        const low = k.toLowerCase();
        if (HOP_BY_HOP.has(low)) continue;
        outHeaders[low] = v;
      }

      let buf;
      if (spec.kind === 'index' && contentType.includes('text/html')) {
        const text = rewriteIndexHtml(await upstreamRes.text());
        buf = Buffer.from(text, 'utf8');
        outHeaders['content-type'] = 'text/html; charset=utf-8';
      } else if (spec.kind === 'game' && contentType.includes('text/html')) {
        const text = rewriteGameHtml(await upstreamRes.text(), cssHash, jsHash);
        buf = Buffer.from(text, 'utf8');
        outHeaders['content-type'] = 'text/html; charset=utf-8';
      } else if (spec.kind === 'updater' && upstreamRes.status === 200) {
        const text = rewriteUpdaterJs(await upstreamRes.text());
        buf = Buffer.from(text, 'utf8');
        outHeaders['content-type'] = 'application/javascript; charset=utf-8';
      } else {
        buf = Buffer.from(await upstreamRes.arrayBuffer());
      }

      let etag = null;
      if (spec.kind !== 'version' && upstreamRes.status === 200) {
        etag = '"' + createHash('sha1').update(buf).digest('base64url').slice(0, 12) + '"';
        outHeaders['cache-control'] = 'no-cache';
        outHeaders['etag'] = etag;
      } else {
        outHeaders['cache-control'] = 'no-store';
        delete outHeaders['etag'];
      }

      const variants = await buildCompressedVariants(buf, { brQuality: 5, gzLevel: 6 });
      const fetchedAt = Date.now();
      const entry = {
        status: upstreamRes.status,
        headers: outHeaders,
        etag,
        variants,
        assetStamp,
        fetchedAt,
        expiresAt: fetchedAt + WRAPPER_CACHE_TTL_MS,
      };

      if (upstreamRes.status === 200 && WRAPPER_CACHE_TTL_MS > 0) {
        wrapperUpstreamCache.set(spec.key, entry);
      }
      return entry;
    } catch (err) {
      if (cached && cacheMatchesStamp && Date.now() - cached.fetchedAt <= WRAPPER_STALE_FALLBACK_MS) {
        return cached;
      }
      throw err;
    }
  })().finally(() => {
    wrapperInFlight.delete(inflightKey);
  });

  wrapperInFlight.set(inflightKey, fetchPromise);
  return fetchPromise;
}

const loadGuard = new LoadGuard();
const roomManager = new RoomManager(loadGuard);
const startedAt = Date.now();

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // 1. Health & diagnostic endpoint (includes real-time server capacity & load metrics)
    if (pathname === '/__mp/health') {
      const snap = loadGuard.getSnapshot(roomManager.getActivePlayerCount(), roomManager.rooms.size);
      const body = Buffer.from(JSON.stringify({
        ok: true,
        offloadAssets: OFFLOAD_ASSETS,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        sockets: wss.clients.size,
        ...snap,
      }), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': body.length,
      });
      res.end(body);
      return;
    }

    // 2. Wrapper client assets (pre-loaded & pre-compressed in memory + immutable versioned caching)
    if (LOCAL_FILES.has(pathname)) {
      const asset = await loadLocalAsset(pathname);
      const isVersioned = urlObj.searchParams.get('v') === asset.hash;
      const cacheControl = isVersioned
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';

      if (req.headers['if-none-match'] === asset.etag) {
        res.writeHead(304, {
          'ETag': asset.etag,
          'Cache-Control': cacheControl,
        });
        res.end();
        return;
      }
      sendVariants(req, res, 200, {
        'content-type': asset.type,
        'cache-control': cacheControl,
        'etag': asset.etag,
      }, asset.variants);
      return;
    }

    // 3. Trusted clock endpoint (used by clock.js and avoids upstream hop)
    if (pathname === '/api/time') {
      const body = JSON.stringify({ t: Date.now() });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (pathname === '/cdn-cgi/trace') {
      const body = `ts=${(Date.now() / 1000).toFixed(3)}\n`;
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (pathname.startsWith('/cdn-cgi/rum')) {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // 4. Self-unregistering stub Service Worker so stale SW never intercepts wrapped HTML
    if (pathname === '/sw.js') {
      const swStub =
        "self.addEventListener('install', () => self.skipWaiting());\n" +
        "self.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));\n";
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(swStub),
      });
      res.end(swStub);
      return;
    }

    // Only GET/HEAD proxied to static upstream
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    // 5. Direct Asset Offload: redirect heavy static assets to upstream CDN (~150B vs MBs!)
    if (shouldOffloadRedirect(pathname)) {
      res.writeHead(302, {
        'Location': UPSTREAM_ORIGIN + pathname + urlObj.search,
        'Cache-Control': 'public, max-age=86400',
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    // 6. Short-TTL pre-compressed cache for rewritten wrapper entrypoints (/, /game.html, /updater.js, /version.js)
    const wrapperSpec = getWrapperCacheSpec(pathname);
    if (wrapperSpec) {
      const entry = await getOrFetchWrapperUpstream(wrapperSpec);
      if (entry.etag && req.headers['if-none-match'] === entry.etag) {
        res.writeHead(304, {
          'ETag': entry.etag,
          'Cache-Control': 'no-cache',
        });
        res.end();
        return;
      }
      sendVariants(req, res, entry.status, entry.headers, entry.variants);
      return;
    }

    const cacheKey = pathname + urlObj.search;
    const hasRange = !!req.headers.range;
    if (!hasRange && req.method === 'GET' && isCacheableStaticPath(pathname)) {
      const cached = cacheGet(cacheKey);
      if (cached) {
        sendVariants(req, res, cached.status, cached.headers, cached.variants);
        return;
      }
    }

    const upstreamUrl = UPSTREAM_ORIGIN + pathname + urlObj.search;
    const forwardHeaders = {
      'user-agent': req.headers['user-agent'] || 'Mozilla/5.0',
      'accept': req.headers['accept'] || '*/*',
      'accept-language': req.headers['accept-language'] || 'en-US,en;q=0.9',
      'referer': UPSTREAM_ORIGIN + '/',
    };
    if (req.headers.range) forwardHeaders.range = req.headers.range;
    if (req.headers['if-none-match'] && !isHtmlPath(pathname) && pathname !== '/updater.js') {
      forwardHeaders['if-none-match'] = req.headers['if-none-match'];
    }
    if (req.headers['if-modified-since'] && !isHtmlPath(pathname) && pathname !== '/updater.js') {
      forwardHeaders['if-modified-since'] = req.headers['if-modified-since'];
    }

    const upstreamRes = await fetch(upstreamUrl, {
      method: req.method,
      headers: forwardHeaders,
      redirect: 'follow',
    });

    const outHeaders = {};
    for (const [k, v] of upstreamRes.headers.entries()) {
      const low = k.toLowerCase();
      if (HOP_BY_HOP.has(low)) continue;
      outHeaders[low] = v;
    }

    // Encourage browser caching for immutable media/images/audio when OFFLOAD_ASSETS=false
    if (upstreamRes.status === 200 && isMediaOrImagePath(pathname)) {
      outHeaders['cache-control'] = 'public, max-age=86400';
      if (!outHeaders['accept-ranges']) outHeaders['accept-ranges'] = 'bytes';
    }

    // Cache small JS/CSS/chart text files in memory (pre-compressed off the event loop)
    if (!hasRange && req.method === 'GET' && upstreamRes.status === 200 && isCacheableStaticPath(pathname)) {
      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      const variants = await buildCompressedVariants(buf, { brQuality: 4, gzLevel: 6 });
      if (buf.length <= CACHE_MAX_BYTES) {
        cacheSet(cacheKey, { status: upstreamRes.status, headers: outHeaders, variants });
      }
      sendVariants(req, res, upstreamRes.status, outHeaders, variants);
      return;
    }

    // Preserve content-length for uncompressed binary/range responses
    const rawCL = upstreamRes.headers.get('content-length');
    const rawCE = upstreamRes.headers.get('content-encoding');
    if (rawCL && !rawCE) {
      outHeaders['content-length'] = rawCL;
    }

    res.writeHead(upstreamRes.status, outHeaders);
    if (req.method === 'HEAD' || !upstreamRes.body || upstreamRes.status === 204 || upstreamRes.status === 304) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.error('[proxy error]', req.url, err && err.message ? err.message : err);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Upstream fetch failed');
  }
});

// WebSocket server on /__mp/ws
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

server.on('upgrade', (req, socket, head) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname !== '/__mp/ws') {
      socket.destroy();
      return;
    }
    if (!loadGuard.checkSocketUpgrade(wss.clients.size)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } catch {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  roomManager.attachSocket(ws);
});

// Heartbeat to detect dropped mobile connections cleanly
const hbInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 25_000);
if (hbInterval.unref) hbInterval.unref();

function getLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push({ name, address: info.address });
      }
    }
  }
  return out;
}

await warmupLocalAssets();

server.listen(PORT, HOST, () => {
  const jsAsset = localAssetStore.get('/__mp/mp-client.js');
  const cssAsset = localAssetStore.get('/__mp/mp-ui.css');
  console.log(`\n  JEKETI RHYTHM Multiplayer Wrapper ready!`);
  console.log(`  Bind:     http://${HOST}:${PORT}/`);
  console.log(`  Local:    http://localhost:${PORT}/`);
  const lans = getLanAddresses();
  if (lans.length) {
    for (const lan of lans) {
      console.log(`  Network:  http://${lan.address}:${PORT}/  (${lan.name})`);
    }
  }
  console.log(`  Limits:   maxPlayers=${loadGuard.maxPlayers}, maxRooms=${loadGuard.maxRooms}, maxMem=${loadGuard.maxMemoryMb}MB`);
  console.log(`  Upstream: ${UPSTREAM_ORIGIN} (offloadAssets=${OFFLOAD_ASSETS}, htmlCacheMs=${WRAPPER_CACHE_TTL_MS})`);
  if (jsAsset && cssAsset) {
    const jsBr = jsAsset.variants.br ? jsAsset.variants.br.length : jsAsset.variants.raw.length;
    const cssBr = cssAsset.variants.br ? cssAsset.variants.br.length : cssAsset.variants.raw.length;
    console.log(`  Assets:   mp-client.js=${(jsBr / 1024).toFixed(1)}KB br (v=${jsAsset.hash}), mp-ui.css=${(cssBr / 1024).toFixed(1)}KB br (v=${cssAsset.hash})\n`);
  } else {
    console.log('');
  }
});

function shutdown() {
  clearInterval(hbInterval);
  roomManager.destroy();
  loadGuard.destroy();
  wss.close();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
