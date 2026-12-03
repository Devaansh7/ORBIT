// Orbit — signaling server + static file host.
//
// Video never passes through this server: cameras and viewers connect
// peer-to-peer over WebRTC. The server only (1) serves the web pages and
// (2) relays the small handshake messages needed to set up each connection,
// after checking that the viewer knows the camera's access key.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const dns = require('dns').promises;
const net = require('net');
const { WebSocketServer } = require('ws');

// Optional settings file next to server.js: lines like  WINDY_API_KEY=abc123
// (real environment variables win). Handy when running on your own laptop.
try {
  for (const line of fs.readFileSync(path.join(__dirname, 'orbit-settings.txt'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// STUN lets peers discover their public address. For viewers on strict
// networks (some mobile carriers, corporate Wi-Fi) you also need a TURN relay;
// set TURN_URL / TURN_USERNAME / TURN_CREDENTIAL to use one.
const ICE_SERVERS = [{ urls: process.env.STUN_URL || 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) {
  ICE_SERVERS.push({
    urls: process.env.TURN_URL,
    username: process.env.TURN_USERNAME || '',
    credential: process.env.TURN_CREDENTIAL || '',
  });
}

// ---------------------------------------------------------------------------
// Public site, owner has full access. The map, public cameras and satellites are open
// to everyone. Broadcasting a camera ("Be a camera") needs a signed-in owner.
// ORBIT_MEMBERS = "name:code,name:code" lists who has full access (you, plus anyone you
// choose); each has their own code, so one can be removed without affecting the others.
// ORBIT_SECRET = long random string so sign-ins survive restarts.
// If ORBIT_MEMBERS is empty, everything is open to everyone (handy for local testing).
// ---------------------------------------------------------------------------
const MEMBERS = new Map(
  String(process.env.ORBIT_MEMBERS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.lastIndexOf(':');
      return [pair.slice(i + 1).trim(), pair.slice(0, i).trim() || 'member'];
    })
    .filter(([code]) => code.length >= 6),
);
const PRIVATE = MEMBERS.size > 0;
const SESSION_SECRET = process.env.ORBIT_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_DAYS = 30;
if (PRIVATE && !process.env.ORBIT_SECRET) console.warn('ORBIT_SECRET not set: everyone will need to sign in again after each restart.');

const sign = (data) => crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
const codeId = (code) => crypto.createHash('sha256').update(code).digest('base64url').slice(0, 16);

function makeSession(code) {
  const payload = `${codeId(code)}.${Date.now() + SESSION_DAYS * 86400000}`;
  return `${payload}.${sign(payload)}`;
}
// A session is valid only while its code is still in ORBIT_MEMBERS, so removing a code revokes access.
function sessionMember(req) {
  if (!PRIVATE) return 'public';
  // "__Host-" cookies (used over https) can't be set by other subdomains or insecure pages.
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)(?:__Host-)?orbit_session=([^;]+)/);
  if (!m) return null;
  const [id, exp, sig] = m[1].split('.');
  if (!id || !exp || !sig) return null;
  const expected = sign(`${id}.${exp}`);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (Number(exp) < Date.now()) return null;
  for (const [code, name] of MEMBERS) if (codeId(code) === id) return name;
  return null;
}
function findMember(code) {
  const given = hashKey(code);
  for (const [c, name] of MEMBERS) if (crypto.timingSafeEqual(hashKey(c), given)) return { code: c, name };
  return null;
}
// Pages only full-access members can open.
const OWNER_ONLY_PAGES = new Set(['/camera', '/camera.html', '/camera.js']);

// ---------------------------------------------------------------------------
// Security helpers
// ---------------------------------------------------------------------------
// Client address for rate limits. A visitor can put anything in X-Forwarded-For, so it is only
// used when TRUST_PROXY=1 (set on Render / Cloud Run, whose proxy appends the real address last).
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

// Same-origin check for state-changing requests and WebSockets (blocks other websites).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients and same-origin navigations may omit it
  try { return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
}

// Requests from this same computer (running Orbit on your laptop) are never rate-limited.
const isLoopback = (ip) => /^(127\.|::1$|::ffff:127\.)/.test(String(ip));
// Simple per-key token bucket: allow `rate` events per `perMs`.
function makeLimiter(rate, perMs) {
  const buckets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > perMs * 2) buckets.delete(k); }, perMs * 2).unref();
  return (key) => {
    if (isLoopback(key)) return true;
    const now = Date.now();
    const b = buckets.get(key) || { n: rate, t: now };
    b.n = Math.min(rate, b.n + ((now - b.t) / perMs) * rate);
    b.t = now;
    if (b.n < 1) { buckets.set(key, b); return false; }
    b.n -= 1;
    buckets.set(key, b);
    return true;
  };
}
const imageLimiter = makeLimiter(600, 60000); // camera picture lookups per IP per minute
const apiLimiter = makeLimiter(240, 60000);    // other API calls per IP per minute

const CSP = [
  "default-src 'self'",
  "script-src 'self'", // all code is served by Orbit itself (libraries live in public/vendor)
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src FRAME_SRC",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');
// Map pages may only embed Windy and the known streaming providers; the Public cams page lets
// you add any https player you choose, so it allows any https frame.
const FRAME_ALLOW = ['https://webcams.windy.com', ...['webtv.feratel.com', 'ipcamlive.com', 'www.ipcamlive.com', 'pv.viewsurf.com',
  'open.ivideon.com', 'www.youtube.com', 'www.youtube-nocookie.com', 'www.vision-environnement.com', 'www.skaping.com', 'g0.ipcamlive.com'].map((h) => `https://${h}`)].join(' ');
function securityHeaders(req, res, pathname = '/') {
  const publicPage = pathname === '/public' || pathname === '/public.html';
  res.setHeader('Content-Security-Policy', CSP.replace('FRAME_SRC', publicPage ? 'https:' : FRAME_ALLOW));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin'); // no referrer to other sites; lets our own forms prove they're ours
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self), payment=(), usb=()');
  if (String(req.headers['x-forwarded-proto'] || '').includes('https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

// ---------------------------------------------------------------------------
// SSRF guard: before the server fetches a URL that came from outside data, make sure it's https
// and that the host doesn't resolve to a private, loopback or link-local address (this machine,
// its network, or a cloud metadata service). Redirects are followed by hand and re-checked.
// ---------------------------------------------------------------------------
// Private, loopback, link-local, carrier-grade NAT, multicast and reserved ranges, plus IPv6 forms
// that can wrap an IPv4 address (IPv4-mapped, NAT64, 6to4) — attackers use those to sneak past checks.
const BLOCKED_NETS = new net.BlockList();
for (const [addr, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  BLOCKED_NETS.addSubnet(addr, bits, 'ipv4');
}
for (const [addr, bits] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['100::', 64], ['2001:db8::', 32]]) {
  BLOCKED_NETS.addSubnet(addr, bits, 'ipv6');
}
function isPrivateIp(ip) {
  const v = String(ip).replace(/^\[|\]$/g, '');
  const type = net.isIP(v);
  if (!type) return false;
  return BLOCKED_NETS.check(v, type === 4 ? 'ipv4' : 'ipv6');
}
async function assertPublicUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:') throw new Error('only https allowed');
  if (u.username || u.password) throw new Error('credentials in URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw new Error('internal host');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('private address');
  return u;
}
// The agent proxy used in development resolves names itself; skip the DNS step only when a proxy is configured.
const VIA_PROXY = !!(process.env.HTTPS_PROXY || process.env.https_proxy) && process.env.NODE_USE_ENV_PROXY === '1';
async function safeFetch(raw, opts = {}, hops = 3) {
  let url = raw;
  for (let i = 0; i <= hops; i++) {
    if (VIA_PROXY) {
      const u = new URL(url);
      if (u.protocol !== 'https:' || isPrivateIp(u.hostname) || /^(localhost|.*\.(localhost|internal|local))$/.test(u.hostname)) throw new Error('blocked URL');
    } else {
      await assertPublicUrl(url);
    }
    const res = await fetch(url, { ...opts, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel().catch(() => {});
      url = new URL(res.headers.get('location'), url).href;
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

// Live streams may only be embedded from these known webcam streaming services.
const EMBED_PROVIDERS = ['webtv.feratel.com', 'ipcamlive.com', 'www.ipcamlive.com', 'pv.viewsurf.com', 'open.ivideon.com',
  'www.youtube.com', 'www.youtube-nocookie.com', 'www.vision-environnement.com', 'www.skaping.com', 'g0.ipcamlive.com'];
const embedAllowed = (url) => { try { return EMBED_PROVIDERS.includes(new URL(url).hostname); } catch { return false; } };

// ---------------------------------------------------------------------------
// Picture relay: the browser asks Orbit for camera pictures, and Orbit fetches them. This works
// even where the browser can't reach camera sites directly (web filters, sites that refuse being
// shown elsewhere). Only hosts that appear in Orbit's own camera list are allowed, every fetch goes
// through the SSRF guard, and only images up to 8 MB are passed on.
// ---------------------------------------------------------------------------
let knownImageHosts = new Set();
const imageRelayLimiter = makeLimiter(900, 60000); // per address per minute (a busy map + wall + previews)
async function relayImage(target, res) {
  const up = await safeFetch(target, { signal: AbortSignal.timeout(12000), headers: { Accept: 'image/*' } });
  const type = up.headers.get('content-type') || '';
  // Some servers label pictures as generic binary data; accept those if the bytes are a JPEG/PNG/GIF/WebP.
  const looksBinary = /octet-stream/i.test(type) || !type;
  if (!up.ok || !(/^image\/(jpe?g|png|gif|webp)/i.test(type) || looksBinary)) {
    await up.body?.cancel().catch(() => {});
    res.writeHead(502, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  const buf = Buffer.from(await up.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) { res.writeHead(502); return res.end(); }
  const sniff = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png'
    : buf.subarray(0, 3).toString() === 'GIF' ? 'image/gif' : buf.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
  if (!sniff) { res.writeHead(502); return res.end(); } // not actually a picture
  res.writeHead(200, { 'Content-Type': sniff, 'Cache-Control': 'public, max-age=20', 'Content-Length': buf.length });
  res.end(buf);
}

// Ids of Windy cameras we actually serve, so picture lookups can't be used to burn the Windy quota.
let knownWindyIds = new Set();

const gzipCache = new Map();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
};

// ---------------------------------------------------------------------------
// Public cameras for the map.
// Caltrans (California DOT) publishes its ~3,400 highway CCTV cameras as open
// data with locations, live snapshots and HLS video. We fetch all 12 districts,
// keep only the fields the map needs, and cache the result.
// ---------------------------------------------------------------------------

const CALTRANS_DISTRICTS = Array.from({ length: 12 }, (_, i) => i + 1);
const PUBLIC_CAMS_TTL_MS = 15 * 60 * 1000;
let lastHealthRun = 0;
let publicCamsCache = { at: 0, gz: null, json: null, pending: null };

async function fetchCaltransDistrict(d) {
  const pad = String(d).padStart(2, '0');
  const res = await fetch(`https://cwwp2.dot.ca.gov/data/d${d}/cctv/cctvStatusD${pad}.json`, {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`District ${d}: HTTP ${res.status}`);
  const body = await res.json();
  const out = [];
  for (const item of body.data || []) {
    const c = item.cctv;
    if (!c) continue;
    const inactive = c.inService !== 'true';
    const lat = Number(c.location?.latitude);
    const lng = Number(c.location?.longitude);
    const image = c.imageData?.static?.currentImageURL;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !lat || !lng || !image) continue;
    const place = c.location.nearbyPlace ? ` · ${c.location.nearbyPlace}` : '';
    out.push({
      id: `ca-${d}-${c.index}`,
      name: `${c.location.locationName || 'Traffic camera'}${place}`,
      lat: Math.round(lat * 1e5) / 1e5,
      lng: Math.round(lng * 1e5) / 1e5,
      image,
      refresh: 30,
      stream: c.imageData.streamingVideoURL || undefined,
      source: 'Caltrans',
      inactive: inactive || undefined,
      country: 'United States',
    });
  }
  return out;
}

// --- Other countries: official open-data traffic / weather cameras (no API keys needed).

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
const round5 = (v) => Math.round(v * 1e5) / 1e5;
async function getJson(url, headers = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000), headers: { Accept: 'application/json', ...headers } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// London — Transport for London JamCams (snapshot + short video clip).
async function fetchLondon() {
  const list = await getJson('https://api.tfl.gov.uk/Place/Type/JamCam');
  return list.flatMap((c) => {
    const p = Object.fromEntries((c.additionalProperties || []).map((x) => [x.key, x.value]));
    if (!p.imageUrl || !Number.isFinite(num(c.lat))) return [];
    const inactive = p.available !== 'true';
    return [{
      id: `uk-${c.id}`, name: `${c.commonName}${p.view ? ` (looking ${p.view})` : ''} · London`,
      lat: round5(c.lat), lng: round5(c.lon), image: p.imageUrl, stream: p.videoUrl || undefined,
      refresh: 60, source: 'Transport for London', country: 'United Kingdom', inactive: inactive || undefined,
    }];
  });
}

// New York City — NYC DOT traffic cameras.
async function fetchNewYork() {
  const list = await getJson('https://webcams.nyctmc.org/api/cameras');
  return list.flatMap((c) => {
    if (!c.imageUrl || !Number.isFinite(num(c.latitude))) return [];
    const inactive = c.isOnline !== 'true';
    return [{
      id: `nyc-${c.id}`, name: `${c.name} · ${c.area || 'New York'}`,
      lat: round5(c.latitude), lng: round5(c.longitude), image: c.imageUrl,
      refresh: 5, source: 'NYC DOT', country: 'United States', inactive: inactive || undefined,
    }];
  });
}

// Finland — Fintraffic road weather cameras; one pin per station, with each camera direction as a view.
async function fetchFinland() {
  const data = await getJson('https://tie.digitraffic.fi/api/weathercam/v1/stations');
  return (data.features || []).flatMap((f) => {
    const [lng, lat] = f.geometry?.coordinates || [];
    const presets = (f.properties?.presets || []).filter((p) => p.inCollection);
    if (!Number.isFinite(lat) || !presets.length) return [];
    const inactive = f.properties.collectionStatus !== 'GATHERING';
    const views = presets.map((p) => `https://weathercam.digitraffic.fi/${p.id}.jpg`);
    const name = String(f.properties.name || 'Road camera').replace(/^[a-z]+\d+_/i, '').replace(/_/g, ' ');
    return [{
      id: `fi-${f.id}`, name: `${name} · Finland`, lat: round5(lat), lng: round5(lng),
      image: views[0], views: views.length > 1 ? views : undefined,
      refresh: 120, source: 'Fintraffic', country: 'Finland', inactive: inactive || undefined,
    }];
  });
}

// Singapore — LTA traffic images. Image links change every minute, so cameras point at
// /api/cam-image/sg/<id>, which redirects to the newest picture.
let sgCache = { at: 0, cams: new Map() };
async function singaporeCams() {
  if (Date.now() - sgCache.at < 60000 && sgCache.cams.size) return sgCache.cams;
  const data = await getJson('https://api.data.gov.sg/v1/transport/traffic-images');
  const cams = new Map();
  for (const c of data.items?.[0]?.cameras || []) cams.set(String(c.camera_id), c);
  sgCache = { at: Date.now(), cams };
  return cams;
}
async function fetchSingapore() {
  const cams = await singaporeCams();
  return [...cams.values()].flatMap((c) => {
    const lat = num(c.location?.latitude);
    const lng = num(c.location?.longitude);
    if (!Number.isFinite(lat)) return [];
    return [{
      id: `sg-${c.camera_id}`, name: `Traffic camera ${c.camera_id} · Singapore`, lat: round5(lat), lng: round5(lng),
      image: `/api/cam-image/sg/${encodeURIComponent(c.camera_id)}`, refresh: 60, source: 'LTA Singapore', country: 'Singapore',
    }];
  });
}

// Tiny XML helpers for flat, well-formed government feeds (no dependency needed).
const xmlBlocks = (xml, tag) => xml.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g')) || [];
const xmlText = (block, tag) => {
  const m = block.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim() : '';
};
async function getText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

// Hong Kong — Transport Department traffic snapshots.
async function fetchHongKong() {
  const xml = await getText('https://static.data.gov.hk/td/traffic-snapshot-images/code/Traffic_Camera_Locations_En.xml');
  return xmlBlocks(xml, 'image').flatMap((b) => {
    const lat = num(xmlText(b, 'latitude'));
    const lng = num(xmlText(b, 'longitude'));
    const url = xmlText(b, 'url');
    if (!Number.isFinite(lat) || !/^https:\/\//.test(url)) return [];
    const name = xmlText(b, 'description').replace(/\s*\[[^\]]*\]$/, '');
    return [{
      id: `hk-${xmlText(b, 'key')}`, name: `${name} · Hong Kong`, lat: round5(lat), lng: round5(lng),
      image: url, refresh: 120, source: 'HK Transport Department', country: 'Hong Kong',
    }];
  });
}

// New Zealand — NZTA Waka Kotahi highway cameras.
async function fetchNewZealand() {
  const xml = await getText('https://trafficnz.info/service/traffic/rest/4/cameras/all');
  return xmlBlocks(xml, 'camera').flatMap((b) => {
    // Nested <journey> blocks also contain lat/lng fields, so read the camera's own ones after removing them.
    const own = b.replace(/<journey>[\s\S]*?<\/journey>/g, '').replace(/<journeyLeg>[\s\S]*?<\/journeyLeg>/g, '');
    const lat = num(xmlText(own, 'latitude'));
    const lng = num(xmlText(own, 'longitude'));
    const img = xmlText(own, 'imageUrl');
    if (!Number.isFinite(lat) || !img.startsWith('/')) return [];
    const inactive = xmlText(own, 'offline') !== 'false';
    const desc = xmlText(own, 'description');
    return [{
      id: `nz-${xmlText(own, 'id')}`, name: `${xmlText(own, 'name')}${desc ? ` — ${desc}` : ''} · New Zealand`,
      lat: round5(lat), lng: round5(lng), image: `https://trafficnz.info${img}`,
      refresh: 60, source: 'NZTA Waka Kotahi', country: 'New Zealand', inactive: inactive || undefined,
    }];
  });
}

// British Columbia, Canada — DriveBC highway cameras.
async function fetchBritishColumbia() {
  const list = await getJson('https://www.drivebc.ca/api/webcams/');
  return list.flatMap((c) => {
    const [lng, lat] = c.location?.coordinates || [];
    if (!c.should_appear || !Number.isFinite(lat)) return [];
    const inactive = !c.is_on || c.marked_stale;
    return [{
      id: `bc-${c.id}`, name: `${c.name} — ${c.caption || ''} · British Columbia`.replace(' —  ·', ' ·'),
      lat: round5(lat), lng: round5(lng), image: `https://www.drivebc.ca/images/${encodeURIComponent(c.id)}.jpg`,
      refresh: 120, source: 'DriveBC', country: 'Canada', inactive: inactive || undefined,
    }];
  });
}

// New South Wales, Australia — Live Traffic NSW web cameras.
async function fetchNSW() {
  const list = await getJson('https://www.livetraffic.com/datajson/all-feeds-web.json');
  return list.flatMap((c) => {
    if (c.eventType !== 'liveCams') return [];
    const [lng, lat] = c.geometry?.coordinates || [];
    const href = c.properties?.href;
    if (!Number.isFinite(lat) || !/^https:\/\//.test(href || '')) return [];
    return [{
      id: `nsw-${c.id}`, name: `${c.properties.title} · New South Wales`, lat: round5(lat), lng: round5(lng),
      image: href, refresh: 60, source: 'Live Traffic NSW', country: 'Australia',
    }];
  });
}

// Ottawa, Canada — City of Ottawa traffic cameras.
async function fetchOttawa() {
  const data = await getJson('https://traffic.ottawa.ca/service/camera');
  return (data.cameras || []).flatMap((c) => {
    if (!Number.isFinite(num(c.latitude)) || c.id == null) return [];
    return [{
      id: `ott-${c.id}`, name: `${c.name} · Ottawa`, lat: round5(c.latitude), lng: round5(c.longitude),
      image: `https://traffic.ottawa.ca/map/camera?id=${encodeURIComponent(c.id)}`, refresh: 60,
      source: 'City of Ottawa', country: 'Canada',
    }];
  });
}

// More US states — OpenTrafficCamMap (MIT), a community list compiled from state DOT feeds.
// California is skipped because Caltrans is loaded directly.
async function fetchUSStates() {
  const data = await getJson('https://raw.githubusercontent.com/AidanWelch/OpenTrafficCamMap/master/cameras/USA.json');
  const out = [];
  for (const [state, counties] of Object.entries(data)) {
    if (state === 'California') continue;
    let i = 0;
    for (const cams of Object.values(counties || {})) {
      for (const c of cams || []) {
        i++;
        const lat = num(c.latitude);
        const lng = num(c.longitude);
        if (!Number.isFinite(lat) || !/^https:\/\//.test(c.url || '')) continue;
        const cam = {
          id: `us-${state.toLowerCase().replace(/[^a-z]+/g, '-')}-${i}`,
          name: `${c.description || 'Traffic camera'}${c.direction ? ` (${c.direction})` : ''} · ${state}`,
          lat: round5(lat), lng: round5(lng), source: `${state} DOT via OpenTrafficCamMap`, country: 'United States',
        };
        if (c.format === 'M3U8') Object.assign(cam, { type: 'hls', url: c.url });
        else Object.assign(cam, { image: c.url, refresh: 30 });
        out.push(cam);
      }
    }
  }
  return out;
}

// Worldwide — Windy Webcams (needs a free key in WINDY_API_KEY from https://api.windy.com/keys).
// Free-tier image links expire after ~10 minutes, so pictures go through /api/cam-image/windy/<id>,
// which looks up a fresh link. Windy's terms require visible credit, which the map panel shows.
const WINDY_KEY = process.env.WINDY_API_KEY || '';
const WINDY_COUNTRIES = (process.env.WINDY_COUNTRIES ||
  'IN,JP,KR,TH,ID,PH,VN,MY,AE,TR,EG,ZA,KE,MA,BR,AR,CL,PE,CO,MX,FR,DE,IT,ES,PT,CH,AT,NO,SE,IS,IE,NL,GR,PL,CZ,HR')
  .split(',').map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x));
const WINDY_PER_COUNTRY = Math.min(Number(process.env.WINDY_PER_COUNTRY) || 400, 1000);
const WINDY_BASE = process.env.WINDY_API_BASE || 'https://api.windy.com/webcams/api/v3'; // overridable for tests
// Windy allows ~300 requests a minute: space requests out (4/s) and wait + retry when told "too many".
let windyNext = 0;
async function windyGet(pathAndQuery) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = Math.max(0, windyNext - Date.now());
    windyNext = Math.max(Date.now(), windyNext) + 250;
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const res = await fetch(`${WINDY_BASE}/${pathAndQuery}`, {
      signal: AbortSignal.timeout(25000),
      headers: { Accept: 'application/json', 'x-windy-api-key': WINDY_KEY },
    });
    if (res.status === 429) {
      const reset = Math.min(60, Number(res.headers.get('x-ratelimit-reset')) || 10);
      windyNext = Date.now() + reset * 1000;
      continue;
    }
    if (!res.ok) throw new Error(`Windy ${pathAndQuery.split('?')[0]}: HTTP ${res.status}`);
    return res.json();
  }
  throw new Error('Windy rate limit');
}

// Small disk cache so restarting Orbit doesn't re-download everything from Windy.
const CACHE_DIR = path.join(__dirname, '.cache');
function readDiskCache(name, maxAgeMs) {
  try {
    const { at, data } = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `${name}.json`), 'utf8'));
    return Date.now() - at < maxAgeMs ? { at, data } : null;
  } catch { return null; }
}
function writeDiskCache(name, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(CACHE_DIR, `${name}.json`), JSON.stringify({ at: Date.now(), data }));
  } catch {}
}
const SIX_HOURS = 6 * 60 * 60 * 1000;

// "Cinematic" webcams: scenery (mountains, beaches, lakes…) rather than roads, rooms or weather masts.
const SCENIC = { mountain: 'Mountain', beach: 'Beach', coast: 'Coast', lake: 'Lake', landscape: 'Landscape', forest: 'Forest', river: 'River' };
function cinematicOf(categories) {
  const ids = (categories || []).map((c) => c.id);
  if (ids.some((id) => id === 'traffic' || id === 'indoor')) return undefined;
  const hit = ['mountain', 'beach', 'coast', 'lake', 'forest', 'river', 'landscape'].find((id) => ids.includes(id));
  return hit ? SCENIC[hit] : undefined;
}

let regionNames = null;
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch {}

// The Windy list changes slowly, so keep it 6 hours (the free plan has request limits).
let windyListCache = { at: 0, cams: null };
async function fetchWindy() {
  if (!WINDY_KEY) return [];
  if (!windyListCache.cams) { const d = readDiskCache('windy-countries-v3', SIX_HOURS); if (d) windyListCache = { at: d.at, cams: d.data }; }
  if (windyListCache.cams && Date.now() - windyListCache.at < 6 * 60 * 60 * 1000) return windyListCache.cams;
  const cams = await fetchWindyFresh();
  if (cams.length) { windyListCache = { at: Date.now(), cams }; writeDiskCache('windy-countries-v3', cams); }
  return cams.length ? cams : windyListCache.cams || [];
}

async function fetchWindyFresh() {
  const out = [];
  const queue = [...WINDY_COUNTRIES];
  const worker = async () => {
    while (queue.length) {
      const cc = queue.shift();
      for (let offset = 0; offset < WINDY_PER_COUNTRY; offset += 50) {
        let data;
        try {
          data = await windyGet(`webcams?limit=50&offset=${offset}&countries=${cc}&include=location,player,categories`);
        } catch (e) {
          console.warn(`Windy ${cc}: ${e.message}`);
          break;
        }
        const list = data.webcams || [];
        for (const w of list) {
          const lat = num(w.location?.latitude);
          const lng = num(w.location?.longitude);
          if (!Number.isFinite(lat)) continue;
          const stale = w.lastUpdatedOn && Date.now() - Date.parse(w.lastUpdatedOn) > 24 * 3600 * 1000;
          const inactive = (w.status && w.status !== 'active') || stale;
          const country = regionNames?.of(cc) || w.location?.country || cc;
          const place = [w.location?.city, w.location?.region].filter(Boolean)[0];
          out.push({
            id: `windy-${w.webcamId}`,
            name: `${w.title || place || 'Webcam'}${place && !String(w.title).includes(place) ? ` · ${place}` : ''}`,
            lat: round5(lat), lng: round5(lng),
            image: `/api/cam-image/windy/${encodeURIComponent(w.webcamId)}`, refresh: 300,
            player: w.player?.day || w.player?.live || undefined, cinematic: cinematicOf(w.categories), windyLive: w.player?.live ? true : undefined,
            source: 'Windy.com webcams', country, cc, inactive: inactive || undefined, credit: { text: 'Webcam provided by windy.com', url: `https://www.windy.com/webcams/${w.webcamId}` },
          });
        }
        if (list.length < 50) break;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

// --- Monuments: Windy has no "landmark" category, so we search its building, square and
// city webcams worldwide and keep those whose names mention a monument (several languages).
const MONUMENT_RE = new RegExp('\\b(' + [
  'castle', 'castello', 'castillo', 'ch[aâ]teau', 'schloss', 'burg', 'hrad', 'zamek', 'kasteel', 'citadel', 'fortress', 'fortezza', 'festung', 'alcazar', 'alc[aá]zar',
  'cathedral', 'catedral', 'cath[eé]drale', 'duomo', '[a-zäöü]+er dom', 'basilica', 'bas[ií]lica', 'abbey', 'abbaye', 'church', 'kirche', '[eé]glise', 'iglesia', 'chiesa', 'kostel', 'ko[sś]ci[oó][lł]',
  'temple', 'tempel', 'mosque', 'moschee', 'mezquita', 'pagoda', 'shrine', 'stupa', 'monastery', 'kloster',
  'palace', 'palazzo', 'palais', 'palacio', 'pal[aá]c', 'tower', 'torre', 'turm', 'bridge', 'ponte', 'pont', 'br[uü]cke',
  'monument', 'monumento', 'memorial', 'statue', 'pyramid', 'lighthouse', 'leuchtturm', 'faro', 'phare', 'arena', 'amphitheat(?:er|re)',
  'eiffel', 'colosseum', 'colosseo', 'acropolis', 'parthenon', 'kremlin', 'taj mahal', 'big ben', 'sagrada', 'notre[- ]dame', 'brandenburg',
  'golden gate', 'opera house', 'angkor', 'petra', 'machu picchu', 'alhambra', 'arc de triomphe', 'westminster abbey', 'palace of westminster', 'statue of liberty', 'giralda',
].join('|') + ')\\b', 'i');
// Stricter list for traffic cameras, whose names are full of "Bridge St", "Tower Rd" and so on.
const FAMOUS_RE = /\b(golden gate bridge|bay bridge|brooklyn bridge|tower bridge|westminster bridge|westminster abbey|big ben|statue of liberty|opera house|harbour bridge|lions gate bridge|tsing ma bridge)\b/i;
const isMonumentName = (name, strict) => (strict ? FAMOUS_RE : MONUMENT_RE).test(String(name || ''));

let windyMonumentCache = { at: 0, cams: null };
async function fetchWindyMonuments() {
  if (!WINDY_KEY) return [];
  if (!windyMonumentCache.cams) { const d = readDiskCache('windy-monuments-v3', SIX_HOURS); if (d) windyMonumentCache = { at: d.at, cams: d.data }; }
  if (windyMonumentCache.cams && Date.now() - windyMonumentCache.at < 6 * 60 * 60 * 1000) return windyMonumentCache.cams;
  const jobs = [];
  for (const [cat, max] of [['building', 2000], ['square', 1000], ['city', 3000]]) {
    for (let offset = 0; offset < max; offset += 50) jobs.push({ cat, offset });
  }
  const out = new Map();
  const worker = async () => {
    while (jobs.length) {
      const { cat, offset } = jobs.shift();
      let data;
      try {
        data = await windyGet(`webcams?limit=50&offset=${offset}&categories=${cat}&include=location,player,categories`);
      } catch (e) {
        // Past the end of a category: drop its remaining pages.
        for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].cat === cat && jobs[i].offset > offset) jobs.splice(i, 1);
        continue;
      }
      const list = data.webcams || [];
      if (list.length < 50) for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].cat === cat && jobs[i].offset > offset) jobs.splice(i, 1);
      for (const w of list) {
        if (!isMonumentName(w.title) || out.has(w.webcamId)) continue;
        const lat = num(w.location?.latitude);
        const lng = num(w.location?.longitude);
        if (!Number.isFinite(lat)) continue;
        const cc = w.location?.country_code || '';
        const stale = w.lastUpdatedOn && Date.now() - Date.parse(w.lastUpdatedOn) > 24 * 3600 * 1000;
        out.set(w.webcamId, {
          id: `windy-${w.webcamId}`, name: w.title, lat: round5(lat), lng: round5(lng),
          image: `/api/cam-image/windy/${encodeURIComponent(w.webcamId)}`, refresh: 300,
          player: w.player?.day || w.player?.live || undefined, monument: true, cinematic: cinematicOf(w.categories), windyLive: w.player?.live ? true : undefined,
          source: 'Windy.com webcams', country: regionNames?.of(cc) || w.location?.country || cc, cc,
          inactive: (w.status && w.status !== 'active') || stale || undefined,
          credit: { text: 'Webcam provided by windy.com', url: `https://www.windy.com/webcams/${w.webcamId}` },
        });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const cams = [...out.values()];
  if (cams.length) { windyMonumentCache = { at: Date.now(), cams }; writeDiskCache('windy-monuments-v3', cams); }
  return cams.length ? cams : windyMonumentCache.cams || [];
}

// --- Famous landmarks: Windy can't search by name, so we look for webcams close to each
// landmark's coordinates (data/landmarks.json). A webcam whose title names the landmark wins;
// otherwise the closest one is used and labelled "near".
let LANDMARKS = [];
try { LANDMARKS = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'landmarks.json'), 'utf8')); } catch {}
const WIDE_LANDMARK = /Matterhorn|Fuji|Table Mountain|Uluru|Niagara|Machu|Great Wall|Stonehenge|Petra|Rushmore|Neuschwanstein|Mont Saint/;
const kmBetween = (a, b) => {
  const r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
};
const landmarkWords = (name) => String(name).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z]+/).filter((w) => w.length > 3 && !LANDMARK_STOPWORDS.has(w));
// Generic words and city names don't prove a webcam shows the landmark itself.
const LANDMARK_STOPWORDS = new Set(['tower', 'bridge', 'square', 'palace', 'castle', 'cathedral', 'mount', 'mountain', 'falls', 'grand',
  'great', 'temple', 'basilica', 'harbour', 'strip', 'sign', 'gate', 'house', 'shrine', 'mosque', 'wall', 'building', 'state',
  'paris', 'london', 'rome', 'prague', 'tokyo', 'sydney', 'florence', 'venice', 'cologne', 'brooklyn', 'victoria', 'bangkok', 'shanghai',
  'athens', 'milano', 'edinburgh', 'niagara', 'vegas', 'empire', 'times', 'space', 'golden', 'statue', 'christ', 'table', 'leaning',
  'peter', 'mark', 'opera', 'sagrada', 'western', 'kremlin', 'saint', 'notre', 'dame']);

let landmarkCache = { at: 0, cams: null };

// A real live camera (from any source) close to a famous landmark and named after it is better
// than a Windy snapshot, so mark it famous too, e.g. Caltrans' live Golden Gate Bridge cameras.
function tagLiveLandmarkCams(cams) {
  for (const [landmark, llat, llng] of LANDMARKS) {
    const full = landmark.toLowerCase().split(' (')[0].split(',')[0];
    for (const c of cams) {
      const live = (c.stream && !/\.mp4(\?|$)/i.test(c.stream)) || c.type === 'hls' || c.type === 'youtube';
      if (!live || c.inactive || c.famous) continue;
      if (Math.abs(c.lat - llat) > 0.1 || Math.abs(c.lng - llng) > 0.1) continue;
      const name = c.name.toLowerCase();
      if (!name.includes(full)) continue; // street names like "Hollywood Blvd" don't count
      if (kmBetween({ lat: llat, lng: llng }, c) > 5) continue;
      Object.assign(c, { monument: true, famous: landmark });
    }
  }
}
async function fetchFamousLandmarks() {
  if (!WINDY_KEY || !LANDMARKS.length) return [];
  if (!landmarkCache.cams) { const d = readDiskCache('windy-landmarks-v3', SIX_HOURS); if (d) landmarkCache = { at: d.at, cams: d.data }; }
  if (landmarkCache.cams && Date.now() - landmarkCache.at < 6 * 60 * 60 * 1000) return landmarkCache.cams;
  // Pass 1: fetch nearby webcams for every landmark. Pass 2: assign webcams whose title names
  // the landmark first, then the closest remaining one, so neighbours don't steal each other's cams.
  const found = [];
  const queue = [...LANDMARKS];
  const worker = async () => {
    while (queue.length) {
      const [landmark, llat, llng] = queue.shift();
      const radius = WIDE_LANDMARK.test(landmark) ? 15 : 3;
      let list = [];
      try {
        list = (await windyGet(`webcams?limit=20&nearby=${llat},${llng},${radius}&include=location,player,categories`)).webcams || [];
      } catch { continue; }
      const words = landmarkWords(landmark);
      const full = String(landmark).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[-,]/g, ' ').split(' (')[0].trim();
      const scored = list.map((w) => {
        const lat = num(w.location?.latitude), lng = num(w.location?.longitude);
        const title = String(w.title || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const named = (words.length > 0 && words.some((word) => title.includes(word))) || title.replace(/-/g, ' ').includes(full);
        return { w, lat, lng, named, km: kmBetween({ lat: llat, lng: llng }, { lat, lng }) };
      }).filter((x) => Number.isFinite(x.lat)).sort((a, b) => (b.named - a.named) || (a.km - b.km));
      found.push({ landmark, scored });
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const used = new Set();
  const chosen = new Map();
  for (const pass of ['named', 'near']) {
    for (const { landmark, scored } of found) {
      if (chosen.has(landmark)) continue;
      const best = scored.find((x) => !used.has(x.w.webcamId) && (pass === 'near' || x.named));
      if (!best) continue;
      used.add(best.w.webcamId);
      chosen.set(landmark, best);
    }
  }
  const out = [];
  for (const [landmark, best] of chosen) {
    const { w } = best;
    const cc = w.location?.country_code || '';
    const stale = w.lastUpdatedOn && Date.now() - Date.parse(w.lastUpdatedOn) > 24 * 3600 * 1000;
    out.push({
      id: `windy-${w.webcamId}`, name: w.title, lat: round5(best.lat), lng: round5(best.lng),
      image: `/api/cam-image/windy/${encodeURIComponent(w.webcamId)}`, refresh: 300,
      player: w.player?.day || w.player?.live || undefined, monument: true, cinematic: cinematicOf(w.categories), windyLive: w.player?.live ? true : undefined,
      famous: landmark, famousNear: best.named ? undefined : Math.max(0.1, Math.round(best.km * 10) / 10),
      source: 'Windy.com webcams', country: regionNames?.of(cc) || w.location?.country || cc, cc,
      inactive: (w.status && w.status !== 'active') || stale || undefined,
      credit: { text: 'Webcam provided by windy.com', url: `https://www.windy.com/webcams/${w.webcamId}` },
    });
  }
  if (out.length) { landmarkCache = { at: Date.now(), cams: out }; writeDiskCache('windy-landmarks-v3', out); }
  return out.length ? out : landmarkCache.cams || [];
}

const windyImageCache = new Map(); // id -> {url, at}
async function windyImage(id) {
  const hit = windyImageCache.get(id);
  if (hit && Date.now() - hit.at < 8 * 60 * 1000) return hit.url;
  const w = await windyGet(`webcams/${encodeURIComponent(id)}?include=images`);
  const url = w.images?.current?.preview || w.images?.current?.thumbnail;
  if (!url) throw new Error('no image');
  if (windyImageCache.size > 5000) windyImageCache.clear();
  windyImageCache.set(id, { url, at: Date.now() });
  return url;
}

// Slow sources (Windy, first run: a few minutes because of its rate limit) must not hold up the
// map: give them 20 seconds, then serve everything else and let them finish in the background.
const PARTIAL = Symbol('partial');
const backgroundRuns = new Map();
function inBackground(name, loader) {
  return async () => {
    if (!backgroundRuns.has(name)) {
      backgroundRuns.set(name, loader().finally(() => {
        backgroundRuns.delete(name);
        publicCamsCache.at = 0; // rebuild the list with the new cameras on the next request
      }));
    }
    const run = backgroundRuns.get(name);
    const result = await Promise.race([run, new Promise((r) => setTimeout(() => r(PARTIAL), 20000))]);
    if (result === PARTIAL) { run.catch(() => {}); return PARTIAL; }
    return result;
  };
}

const PUBLIC_SOURCES = [
  { name: 'California (Caltrans)', load: async () => (await Promise.all(CALTRANS_DISTRICTS.map(fetchCaltransDistrict))).flat() },
  { name: 'London (TfL)', load: fetchLondon },
  { name: 'New York City (NYC DOT)', load: fetchNewYork },
  { name: 'Finland (Fintraffic)', load: fetchFinland },
  { name: 'Singapore (LTA)', load: fetchSingapore },
  { name: 'Hong Kong (Transport Department)', load: fetchHongKong },
  { name: 'New Zealand (NZTA)', load: fetchNewZealand },
  { name: 'British Columbia, Canada (DriveBC)', load: fetchBritishColumbia },
  { name: 'New South Wales, Australia (Live Traffic NSW)', load: fetchNSW },
  { name: 'Ottawa, Canada', load: fetchOttawa },
  { name: 'More US states (OpenTrafficCamMap)', load: fetchUSStates },
  { name: 'Worldwide (Windy webcams)', load: inBackground('windy', fetchWindy) },
  { name: 'Monuments (Windy webcams)', load: inBackground('windy-monuments', fetchWindyMonuments) },
  { name: 'Famous landmarks (Windy webcams)', load: inBackground('windy-landmarks', fetchFamousLandmarks) },
];

// ---------------------------------------------------------------------------
// Satellites: orbit data (TLEs). The browser computes live positions from these.
// Primary source is CelesTrak; if it's unreachable we fall back to a public TLE API.
// CelesTrak asks clients not to re-download more than every couple of hours.
// ---------------------------------------------------------------------------
const SAT_GROUPS = [
  { group: 'stations', label: 'Space stations' },
  { group: 'visual', label: 'Brightest' },
  { group: 'weather', label: 'Weather' },
  { group: 'gps-ops', label: 'GPS' },
  { group: 'science', label: 'Science' },
  { group: 'starlink', label: 'Starlink' },
];
const FRIENDLY_SAT_NAMES = {
  25544: 'International Space Station (ISS)',
  51850: 'GOES-18 (GOES-West weather satellite)',
  60133: 'GOES-19 (GOES-East weather satellite)',
  48274: 'Tiangong space station (CSS)',
  20580: 'Hubble Space Telescope (HST)',
};
const SAT_TTL_MS = 6 * 60 * 60 * 1000;
let satCache = { at: 0, gz: null, json: null, pending: null };

function parseTle(text, label) {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const out = [];
  for (let i = 0; i + 2 < lines.length + 1; i += 3) {
    const [name, l1, l2] = lines.slice(i, i + 3);
    if (!l1?.startsWith('1 ') || !l2?.startsWith('2 ')) continue;
    out.push({ id: Number(l1.slice(2, 7)), name: name.trim(), line1: l1, line2: l2, group: label });
  }
  return out;
}

async function satsFromCelestrak() {
  const results = await Promise.allSettled(SAT_GROUPS.map(async ({ group, label }) =>
    parseTle(await getText(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=tle`), label)));
  const sats = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (!sats.length) throw new Error('CelesTrak unavailable');
  return sats;
}

async function satsFromBackup() {
  // Most popular satellites first; 5 pages × 100.
  // This API is flaky under parallel load, so fetch pages one at a time with retries.
  const members = [];
  // Always try to include the famous ones: ISS, China's Tiangong (Tianhe), Hubble.
  for (const id of [25544, 48274, 20580, 51850, 60133, 58990, 41752, 39216]) { // + GOES-18/19 and INSAT-3DS/3DR/3D, whose cameras Orbit shows
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        members.push(await getJson(`https://tle.ivanstanojevic.me/api/tle/${id}`));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }
  for (const page of [1, 2, 3, 4, 5]) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await new Promise((r) => setTimeout(r, 600)); // be gentle: this API rate-limits bursts
        const data = await getJson(`https://tle.ivanstanojevic.me/api/tle/?page-size=100&page=${page}`);
        members.push(...(data.member || []));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }
  const sats = members.map((m) => ({
    id: m.satelliteId, name: m.name, line1: m.line1, line2: m.line2,
    group: /ISS|TIANHE|CSS|TIANGONG/i.test(m.name) ? 'Space stations'
      : /GOES/i.test(m.name) ? 'Weather'
      : /STARLINK/i.test(m.name) ? 'Starlink'
      : /NOAA|GOES|METEOSAT|METOP|HIMAWARI|FENGYUN|JPSS/i.test(m.name) ? 'Weather'
      : /GPS|NAVSTAR/i.test(m.name) ? 'GPS' : 'Brightest',
  }));
  if (!sats.length) throw new Error('backup TLE source unavailable');
  return sats;
}

// --- ISRO (Indian Space Research Organisation) satellites, found by name in the public TLE API.
const ISRO_QUERIES = ['INSAT', 'GSAT-', 'IRNSS', 'NVS-0', 'CARTOSAT', 'RISAT', 'OCEANSAT', 'EOS-0', 'RESOURCESAT', 'ASTROSAT', 'SCATSAT', 'XPOSAT', 'SARAL', 'HAMSAT', 'EMISAT'];
const ISRO_NAME = /^(INSAT-|GSAT-\d|IRNSS-|NVS-\d|CARTOSAT|IRS-P|RISAT-(1|2)|OCEANSAT|EOS-\d|RESOURCESAT|ASTROSAT|SCATSAT|XPOSAT|SARAL|HAMSAT|EMISAT)/i;
async function fetchIsroSats() {
  const cached = readDiskCache('isro-sats', 12 * 60 * 60 * 1000);
  if (cached) return cached.data;
  const found = new Map();
  for (const q of ISRO_QUERIES) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
        const d = await getJson(`https://tle.ivanstanojevic.me/api/tle/?search=${encodeURIComponent(q)}&page-size=100`);
        for (const m of d.member || []) {
          if (ISRO_NAME.test(m.name) && m.line1 && m.line2) found.set(m.satelliteId, { id: m.satelliteId, name: m.name, line1: m.line1, line2: m.line2, group: 'ISRO' });
        }
        break;
      } catch {}
    }
  }
  const list = [...found.values()];
  // Only save a complete-looking list, so a rate-limited run is retried next time.
  if (list.some((x) => /^INSAT/i.test(x.name)) && list.length > 30) writeDiskCache('isro-sats', list);
  return list;
}

async function getSatellites() {
  if (satCache.json && Date.now() - satCache.at < SAT_TTL_MS) return satCache;
  if (satCache.pending) return satCache.pending;
  satCache.pending = (async () => {
    let sats;
    let source = 'CelesTrak';
    try {
      sats = await satsFromCelestrak();
      // CelesTrak sometimes delivers only some lists (e.g. just Starlink). If the main ones are
      // missing, top up from the backup source so the ISS and friends are always there.
      if (sats.filter((x) => x.group !== 'Starlink').length < 50) {
        console.warn('Satellites: CelesTrak main lists missing; adding backup source');
        sats = [...(await satsFromBackup().catch(() => [])), ...sats];
        source = 'CelesTrak + TLE API';
      }
    } catch (e) {
      console.warn(`Satellites: ${e.message}; using backup source`);
      sats = await satsFromBackup();
      source = 'TLE API (tle.ivanstanojevic.me)';
    }
    // ISRO satellites go first so they keep their own group (and colour) after de-duplication.
    try { sats = [...(await fetchIsroSats()), ...sats]; } catch {}
    // De-duplicate (a satellite can be in several groups); keep the first (most specific) group.
    const seen = new Set();
    sats = sats.filter((x) => !seen.has(x.id) && seen.add(x.id));
    for (const x of sats) {
      if (ISRO_NAME.test(x.name)) x.group = 'ISRO'; // ISRO satellites keep their own colour whatever list they came from
      if (FRIENDLY_SAT_NAMES[x.id]) x.name = FRIENDLY_SAT_NAMES[x.id];
    }
    const json = Buffer.from(JSON.stringify({ updated: new Date().toISOString(), source, satellites: sats }));
    // A thin result (flaky source) is kept only briefly so we try again soon.
    const at = sats.length >= 50 ? Date.now() : Date.now() - SAT_TTL_MS + 10 * 60 * 1000;
    satCache = { at, json, gz: zlib.gzipSync(json), pending: null };
    return satCache;
  })().finally(() => (satCache.pending = null));
  return satCache.pending;
}

// ---------------------------------------------------------------------------
// Live planes (OpenSky Network, anonymous: ~100 global requests/day, so refresh every 15 min;
// the browser moves each plane along its heading between refreshes) and earthquakes (USGS).
// ---------------------------------------------------------------------------
const OPENSKY_URL = process.env.OPENSKY_URL || 'https://opensky-network.org/api/states/all';
let planeCache = { at: 0, gz: null, json: null, pending: null };
async function getPlanes() {
  if (planeCache.json && Date.now() - planeCache.at < 15 * 60 * 1000) return planeCache;
  if (planeCache.pending) return planeCache.pending;
  planeCache.pending = (async () => {
    const data = await getJson(OPENSKY_URL);
    // Keep airborne planes only: [callsign, country, lng, lat, altitude m, speed m/s, heading°]
    const planes = (data.states || [])
      .filter((p) => !p[8] && Number.isFinite(p[5]) && Number.isFinite(p[6]))
      .map((p) => [String(p[1] || '').trim(), p[2] || '', Math.round(p[5] * 1e3) / 1e3, Math.round(p[6] * 1e3) / 1e3,
        Math.round(p[7] ?? p[13] ?? 0), Math.round(p[9] || 0), Math.round(p[10] || 0)]);
    const json = Buffer.from(JSON.stringify({ time: (data.time || Math.floor(Date.now() / 1000)) * 1000, planes }));
    planeCache = { at: Date.now(), json, gz: zlib.gzipSync(json), pending: null };
    return planeCache;
  })().finally(() => (planeCache.pending = null));
  return planeCache.pending;
}

let quakeCache = { at: 0, json: null };
async function getQuakes() {
  if (quakeCache.json && Date.now() - quakeCache.at < 5 * 60 * 1000) return quakeCache;
  const data = await getJson('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson');
  const quakes = (data.features || []).map((f) => ({
    mag: f.properties.mag, place: f.properties.place, time: f.properties.time, url: f.properties.url,
    lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], depth: f.geometry.coordinates[2],
  })).filter((q) => Number.isFinite(q.lat) && Number.isFinite(q.mag));
  quakeCache = { at: Date.now(), json: Buffer.from(JSON.stringify({ quakes })) };
  return quakeCache;
}

// ---------------------------------------------------------------------------
// Broken-picture checker: slowly (4 a second) checks snapshot pictures that come straight from
// their owners, and marks cameras whose picture doesn't load as offline. Windy cams are skipped
// (their status comes from Windy and lookups would use the API quota).
// ---------------------------------------------------------------------------
const brokenImages = new Set();
const brokenStreams = new Set();
let healthRunning = false;
const liveUrl = (c) => (c.stream && !/\.mp4(\?|$)/i.test(c.stream) ? c.stream : c.type === 'hls' ? c.url : null);

// A live stream counts as working only if its playlist loads AND it allows other sites to play it
// (CORS), because that's what the viewer's browser needs.
async function streamWorks(url) {
  try {
    const res = await safeFetch(url, { signal: AbortSignal.timeout(8000), headers: { Origin: 'https://orbit.example' } });
    // Always read the body, even for errors, so the connection is released (otherwise the pool stalls).
    const text = (await res.text().catch(() => '')).slice(0, 200);
    return res.ok && text.includes('#EXTM3U') && !!res.headers.get('access-control-allow-origin');
  } catch {
    return false;
  }
}

async function checkImages(cams) {
  if (healthRunning || process.env.IMAGE_CHECK === '0') return;
  healthRunning = true;
  try {
    // 1) Live streams first: small playlists, ~8 a second, so colours are right within minutes.
    // Video-only cameras first: a dead stream there means a dead camera. Cameras with a snapshot
    // still show their picture if the stream fails, so they can wait.
    const streams = cams.filter((c) => liveUrl(c) && !c.inactive).sort((a, b) => !!a.image - !!b.image);
    console.log(`Checking ${streams.length} live streams…`);
    let k = 0;
    const streamWorker = async () => {
      while (k < streams.length) {
        const c = streams[k++];
        if (k % 500 === 0) console.log(`  …${k} streams checked`);
        if (await streamWorks(liveUrl(c))) brokenStreams.delete(c.id);
        else brokenStreams.add(c.id);
        // Apply results for video-only cameras as soon as that group is done.
        if (!c.image && streams[k]?.image) { publicCamsCache.at = 0; writeDiskCache('health', { streams: [...brokenStreams], images: [...brokenImages] }); }
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(streamWorker));
    console.log(`Stream check done: ${brokenStreams.size} of ${streams.length} live streams not working`);
    writeDiskCache('health', { streams: [...brokenStreams], images: [...brokenImages] });
    publicCamsCache.at = 0;
    // 2) Then snapshots.
    const list = cams.filter((c) => c.image && /^https:\/\//.test(c.image) && !c.image.includes('windy'));
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const c = list[i++];
        let ok = false;
        try {
          const res = await safeFetch(c.image, { method: 'GET', signal: AbortSignal.timeout(8000), headers: { Range: 'bytes=0-1023' } });
          ok = res.ok && /image|octet-stream/.test(res.headers.get('content-type') || 'image');
          res.body?.cancel().catch(() => {});
        } catch {}
        if (ok) brokenImages.delete(c.id);
        else brokenImages.add(c.id);
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    console.log(`Picture check done: ${brokenImages.size} of ${list.length} not loading`);
    writeDiskCache('health', { streams: [...brokenStreams], images: [...brokenImages] });
    publicCamsCache.at = 0; // rebuild the list with the new results on the next request
  } finally {
    healthRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Windy live streams. On the free plan Windy's "live" player links to a stream page that embeds
// the camera owner's own stream. We keep only proper, secure streaming services that allow
// embedding (feratel, ipcamlive, viewsurf, ivideon, YouTube, https HLS…) and skip anything that
// points straight at a camera device (raw IP addresses, /cgi-bin, MJPEG, plain http).
// ---------------------------------------------------------------------------
const windyLiveResolved = new Map(); // windy webcamId -> { embed } | { stream } | { none: true }
let windyLiveRunning = false;
let windyLiveLast = 0;
function safeStreamUrl(raw) {
  let u;
  try { u = new URL(raw.replace(/&#x3D;/g, '=').replace(/&amp;/g, '&')); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) || u.hostname.includes(':') || u.port) return null; // raw device address
  if (/cgi|mjpe?g|video\.cgi|snapshot\.jpg|axis-/i.test(u.pathname + u.search)) return null;          // device endpoints
  if (/(^|\.)windy\.com$|google|gstatic|fonts\./.test(u.hostname)) return null;
  return u.href;
}
async function resolveWindyLive(id) {
  const res = await fetch(`https://webcams.windy.com/webcams/stream/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10000) });
  const html = await res.text();
  const candidates = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => safeStreamUrl(m[1])).filter(Boolean);
  const url = candidates[0];
  if (!url) return { none: true };
  if (/\.m3u8(\?|$)/i.test(url)) return (await streamWorks(url)) ? { stream: url } : { none: true };
  if (!embedAllowed(url)) return { none: true }; // unknown provider: don't embed it
  // The provider must allow being shown inside other sites.
  try {
    const r = await safeFetch(url, { signal: AbortSignal.timeout(10000) });
    await r.text().catch(() => '');
    const xfo = (r.headers.get('x-frame-options') || '').toLowerCase();
    const fa = (r.headers.get('content-security-policy') || '').match(/frame-ancestors([^;]*)/i)?.[1] || '';
    if (!r.ok || /deny|sameorigin/.test(xfo) || (fa && !/\*|https:/.test(fa))) return { none: true };
  } catch { return { none: true }; }
  return { embed: url };
}
async function resolveAllWindyLive(cams) {
  if (windyLiveRunning) return;
  windyLiveRunning = true;
  try {
    const todo = cams.filter((c) => c.windyLive && !windyLiveResolved.has(c.id.slice(6)));
    console.log(`Finding live streams for ${todo.length} Windy webcams…`);
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const id = todo[i++].id.slice(6);
        try { windyLiveResolved.set(id, await resolveWindyLive(id)); } catch { windyLiveResolved.set(id, { none: true }); }
        await new Promise((r) => setTimeout(r, 300));
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
    const ok = [...windyLiveResolved.values()].filter((v) => v.embed || v.stream).length;
    console.log(`Windy live streams: ${ok} usable of ${windyLiveResolved.size}`);
    writeDiskCache('windy-live', [...windyLiveResolved]);
    publicCamsCache.at = 0;
  } finally {
    windyLiveRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Satellite cameras: NOAA GOES weather satellites (full Earth every 10 min) and NASA's DSCOVR
// EPIC camera (whole sunlit Earth from 1.5 million km, several photos a day).
// ---------------------------------------------------------------------------
let satCamCache = { at: 0, json: null };
async function getSatCams() {
  if (satCamCache.json && Date.now() - satCamCache.at < 10 * 60 * 1000) return satCamCache;
  const goes = (n) => `https://cdn.star.nesdis.noaa.gov/GOES${n}/ABI/FD/GEOCOLOR/1808x1808.jpg`;
  let epic = [];
  try {
    const list = await getJson('https://epic.gsfc.nasa.gov/api/natural');
    epic = list.slice(-24).map((e) => {
      const [y, m, d] = e.date.slice(0, 10).split('-');
      return {
        url: `https://epic.gsfc.nasa.gov/archive/natural/${y}/${m}/${d}/jpg/${encodeURIComponent(e.image)}.jpg`,
        date: e.date, lat: e.centroid_coordinates?.lat, lng: e.centroid_coordinates?.lon,
      };
    });
  } catch {}
  const imd = (n) => `https://mausam.imd.gov.in/Satellite/${n}.jpg`;
  const data = {
    insat: [
      { name: 'Full Earth · visible', note: 'INSAT-3DS daytime view centred on India (dark at night)', url: imd('3Dglobe_vis') },
      { name: 'Full Earth · infrared', note: 'Cloud-top temperatures; works day and night', url: imd('3Dglobe_ir1') },
      { name: 'India & Asia · infrared', note: 'Close-up of India and nearby seas, day and night', url: imd('3Dasiasec_ir1') },
      { name: 'India & Asia · visible', note: 'Daytime close-up of India', url: imd('3Dasiasec_vis') },
      { name: 'Water vapour', note: 'Moisture high in the atmosphere (monsoon flows, storms)', url: imd('3Dasiasec_wv') },
      { name: 'Storm clouds (CTBT)', note: 'Cold, high cloud tops that mean heavy rain and thunderstorms', url: imd('3Dasiasec_ctbt') },
    ],
    goesEast: { url: goes(19), satellite: 'GOES-19 (GOES-East)', norad: 60133, lng: -75.2 },
    goesWest: { url: goes(18), satellite: 'GOES-18 (GOES-West)', norad: 51850, lng: -137.0 },
    epic,
  };
  satCamCache = { at: Date.now(), json: Buffer.from(JSON.stringify(data)) };
  return satCamCache;
}

// ---------------------------------------------------------------------------
// Live space pictures: the Sun (NASA SDO), its corona (SOHO), aurora forecasts (NOAA SWPC),
// the newest Mars rover photos (NASA Perseverance) and NASA's Astronomy Picture of the Day.
// ---------------------------------------------------------------------------
let spaceCache = { at: 0, json: null };
let apodCache = { at: 0, data: null };
async function getSpace() {
  if (spaceCache.json && Date.now() - spaceCache.at < 10 * 60 * 1000) return spaceCache;
  const sdo = (c) => `https://sdo.gsfc.nasa.gov/assets/img/latest/latest_1024_${c}.jpg`;
  let mars = [];
  try {
    const d = await getJson('https://mars.nasa.gov/rss/api/?feed=raw_images&category=mars2020&feedtype=json&num=60&page=0&order=sol+desc');
    const keep = /NAVCAM|MCZ|HAZ|SUPERCAM|SHERLOC|WATSON|CACHECAM|HELI/i;
    mars = (d.images || [])
      .filter((i) => keep.test(i.camera?.instrument || '') && (i.image_files?.large || i.image_files?.medium))
      // Colour Mastcam-Z and Navcam views first; close-up instrument shots after.
      .sort((a, b) => (/MCZ|NAVCAM/i.test(b.camera?.instrument) - /MCZ|NAVCAM/i.test(a.camera?.instrument)))
      .slice(0, 18)
      .map((i) => ({
        url: i.image_files.large || i.image_files.medium,
        thumb: i.image_files.small || i.image_files.medium || i.image_files.large,
        camera: String(i.camera?.instrument || '').replace(/_/g, ' '), sol: i.sol, date: i.date_taken_utc,
      }))
      .filter((i) => /^https:\/\/mars\.nasa\.gov\//.test(i.url));
  } catch {}
  let apod = apodCache.data;
  if (Date.now() - apodCache.at > 3 * 60 * 60 * 1000) {
    apodCache.at = Date.now(); // try again in a few hours either way (the demo key is rate-limited)
    try {
      const a = await getJson(`https://api.nasa.gov/planetary/apod?api_key=${encodeURIComponent(process.env.NASA_API_KEY || 'DEMO_KEY')}`);
      if (a.url && /^https:\/\//.test(a.url)) {
        apod = { title: a.title, date: a.date, type: a.media_type, url: a.url, hd: a.hdurl, text: String(a.explanation || '').slice(0, 600), credit: a.copyright };
        apodCache.data = apod;
      }
    } catch {}
  }
  const data = {
    sun: [
      { name: 'Sun · golden glow (AIA 171)', note: 'Coronal loops of magnetism, ~600,000 °C', url: sdo('0171') },
      { name: 'Sun · hot corona (AIA 193)', note: 'Dark patches are coronal holes, where solar wind escapes', url: sdo('0193') },
      { name: 'Sun · flares (AIA 131)', note: 'The hottest material, seen during solar flares', url: sdo('0131') },
      { name: 'Sun · surface (HMI)', note: 'The visible surface; dark spots are sunspots', url: sdo('HMIIC') },
      { name: 'Sun · chromosphere (AIA 304)', note: 'The lower atmosphere and erupting prominences', url: sdo('0304') },
    ],
    corona: [
      { name: 'SOHO LASCO C2', note: 'The inner corona; the white circle shows the Sun’s size', url: 'https://soho.nascom.nasa.gov/data/realtime/c2/1024/latest.jpg' },
      { name: 'SOHO LASCO C3', note: 'Wide view: solar storms (CMEs), planets and stars', url: 'https://soho.nascom.nasa.gov/data/realtime/c3/1024/latest.jpg' },
    ],
    aurora: [
      { name: 'Northern lights forecast', note: 'Where aurora may be visible in the next ~30 minutes', url: 'https://services.swpc.noaa.gov/images/animations/ovation/north/latest.jpg' },
      { name: 'Southern lights forecast', note: 'Where aurora may be visible in the next ~30 minutes', url: 'https://services.swpc.noaa.gov/images/animations/ovation/south/latest.jpg' },
    ],
    mars,
    apod,
  };
  // --- Space videos: time-lapse movies NASA/ESA make from the latest images, plus frame
  // animations we play in the browser (GOES Earth views, aurora over the last 24 hours).
  const sdoMp4 = (size, c) => `https://sdo.gsfc.nasa.gov/assets/img/latest/mpeg/latest_${size}_${c}.mp4`;
  const goesFrames = async (n) => {
    try {
      const html = await getText(`https://cdn.star.nesdis.noaa.gov/GOES${n}/ABI/FD/GEOCOLOR/`);
      const files = [...new Set(html.match(new RegExp(`\\d{11}_GOES${n}-ABI-FD-GEOCOLOR-678x678\\.jpg`, 'g')) || [])].sort();
      return files.slice(-36).map((f) => ({
        url: `https://cdn.star.nesdis.noaa.gov/GOES${n}/ABI/FD/GEOCOLOR/${f}`,
        // File names start with year + day-of-year + hhmm (UTC).
        time: new Date(Date.UTC(Number(f.slice(0, 4)), 0, Number(f.slice(4, 7)), Number(f.slice(7, 9)), Number(f.slice(9, 11))))
          .toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
      }));
    } catch { return []; }
  };
  const auroraFrames = async (pole) => {
    try {
      const list = await getJson(`https://services.swpc.noaa.gov/products/animations/ovation_${pole}_24h.json`);
      return list.filter((_, i) => i % 3 === 0).map((f) => ({ url: `https://services.swpc.noaa.gov${f.url}`, time: String(f.time_tag).replace('T', ' ').replace(':00Z', ' UTC') }))
        .filter((f) => /^https:\/\/services\.swpc\.noaa\.gov\/images\//.test(f.url));
    } catch { return []; }
  };
  const [goesEast, goesWest, auroraN, auroraS] = await Promise.all([goesFrames(19), goesFrames(18), auroraFrames('north'), auroraFrames('south')]);
  data.videos = {
    movies: [
      { name: 'Sun · last 48 hours (AIA 171)', note: 'Loops of plasma dancing along magnetic fields', url: sdoMp4(512, '0171'), hd: sdoMp4(1024, '0171'), credit: 'NASA SDO' },
      { name: 'Sun · eruptions (AIA 304)', note: 'Prominences rising and erupting from the Sun', url: sdoMp4(512, '0304'), hd: sdoMp4(1024, '0304'), credit: 'NASA SDO' },
      { name: 'Sun · sunspots turning (HMI)', note: 'Watch sunspots move as the Sun rotates', url: sdoMp4(512, 'HMIIC'), hd: sdoMp4(1024, 'HMIIC'), credit: 'NASA SDO' },
      { name: 'Solar storms · inner (SOHO C2)', note: 'Coronal mass ejections blasting off the Sun', url: 'https://soho.nascom.nasa.gov/data/LATEST/current_c2small.mp4', hd: 'https://soho.nascom.nasa.gov/data/LATEST/current_c2.mp4', credit: 'ESA/NASA SOHO' },
      { name: 'Solar storms · wide (SOHO C3)', note: 'Storms spreading into space; planets and stars drift by', url: 'https://soho.nascom.nasa.gov/data/LATEST/current_c3small.mp4', hd: 'https://soho.nascom.nasa.gov/data/LATEST/current_c3.mp4', credit: 'ESA/NASA SOHO' },
    ],
    animations: [
      { name: 'Earth · last 6 hours (GOES-East)', note: 'Clouds and storms over the Americas, a frame every 10 minutes', frames: goesEast, credit: 'NOAA/NESDIS STAR' },
      { name: 'Earth · last 6 hours (GOES-West)', note: 'Clouds over the Pacific, a frame every 10 minutes', frames: goesWest, credit: 'NOAA/NESDIS STAR' },
      { name: 'Northern lights · last 24 hours', note: 'NOAA aurora forecast, frame by frame', frames: auroraN, credit: 'NOAA SWPC' },
      { name: 'Southern lights · last 24 hours', note: 'NOAA aurora forecast, frame by frame', frames: auroraS, credit: 'NOAA SWPC' },
    ].filter((a) => a.frames.length > 3),
  };
  spaceCache = { at: Date.now(), json: Buffer.from(JSON.stringify(data)) };
  return spaceCache;
}

function loadLocalPublicCams() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'public-cams.json'), 'utf8'));
    return list
      .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
      .map((c, i) => ({ id: `local-${i}`, ...c }));
  } catch {
    return [];
  }
}

async function getPublicCams() {
  if (publicCamsCache.json && Date.now() - publicCamsCache.at < PUBLIC_CAMS_TTL_MS) return publicCamsCache;
  if (publicCamsCache.pending) return publicCamsCache.pending;
  publicCamsCache.pending = (async () => {
    // Caltrans districts load individually so one bad district doesn't drop the rest.
    const caltrans = Promise.allSettled(CALTRANS_DISTRICTS.map(fetchCaltransDistrict)).then((rs) => {
      const ok = rs.filter((r) => r.status === 'fulfilled');
      if (!ok.length) throw new Error('all districts failed');
      return ok.flatMap((r) => r.value);
    });
    const results = await Promise.allSettled([caltrans, ...PUBLIC_SOURCES.slice(1).map((src) => src.load())]);
    const cams = loadLocalPublicCams();
    let failed = 0;
    let partial = false;
    const report = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value === PARTIAL) { partial = true; report.push(`  ⏳ ${PUBLIC_SOURCES[i].name}: still loading in the background`); }
      else if (r.status === 'fulfilled') { cams.push(...r.value); report.push(`  ${r.value.length ? '✅' : '⚪'} ${PUBLIC_SOURCES[i].name}: ${r.value.length} cameras`); }
      else {
        failed++;
        const why = r.reason?.cause?.code || r.reason?.cause?.message || r.reason?.message || String(r.reason);
        report.push(`  ❌ ${PUBLIC_SOURCES[i].name}: FAILED (${why})`);
      }
    });
    // If everything failed, keep serving the previous list rather than an empty one.
    if (failed === results.length && publicCamsCache.json) {
      publicCamsCache.at = Date.now() - PUBLIC_CAMS_TTL_MS + 60000; // retry in a minute
      return publicCamsCache;
    }
    // Merge duplicates (a monument cam may also come from a country list) and tag monuments.
    const byId = new Map();
    for (const c of cams) {
      const prev = byId.get(c.id);
      if (prev) {
        if (c.monument) prev.monument = true;
        if (c.famous && !prev.famous) Object.assign(prev, { famous: c.famous, famousNear: c.famousNear });
        continue;
      }
      if (!c.monument && isMonumentName(c.name, c.source !== 'Windy.com webcams')) c.monument = true;
      byId.set(c.id, c);
    }
    const merged = [...byId.values()];
    // Summary in the server window, so problems are easy to spot (and screenshot).
    console.log(`\nCamera sources (${new Date().toLocaleTimeString()}):\n${report.join('\n')}\n  → ${merged.length} cameras ready${partial ? ' (more coming)' : ''}\n`);
    tagLiveLandmarkCams(merged);
    for (const c of merged) {
      const wl = c.windyLive && windyLiveResolved.get(c.id.slice(6));
      if (wl?.embed) c.liveEmbed = wl.embed;
      if (wl?.stream) c.stream = wl.stream;
      if (brokenStreams.has(c.id)) {
        if (c.image) { c.deadStream = c.stream; delete c.stream; } // keep the snapshot: yellow, not green
        else if (!c.inactive) Object.assign(c, { inactive: true, broken: true });
      }
      if (brokenImages.has(c.id) && !c.inactive) Object.assign(c, { inactive: true, broken: true });
    }
    knownWindyIds = new Set(merged.filter((c) => c.id.startsWith('windy-')).map((c) => c.id.slice(6)));
    knownImageHosts = new Set(merged.map((c) => { try { return new URL(c.image).hostname; } catch { return null; } }).filter(Boolean));
    const json = Buffer.from(JSON.stringify({ updated: new Date().toISOString(), partial: partial || undefined, cameras: merged }));
    if (!windyLiveRunning && merged.some((c) => c.windyLive && !windyLiveResolved.has(c.id.slice(6))) && Date.now() - windyLiveLast > 60 * 1000) {
      windyLiveLast = Date.now();
      setTimeout(() => resolveAllWindyLive(merged).catch((e) => console.error('Windy live failed:', e.message)), 5000);
    }
    if (!healthRunning && Date.now() - lastHealthRun > 6 * 60 * 60 * 1000) {
      lastHealthRun = Date.now();
      setTimeout(() => checkImages(merged).catch((e) => console.error('Camera check failed:', e.message)), 10 * 1000); // start shortly after loading
    }
    // While some sources are still loading, keep this list only briefly.
    const at = failed === results.length ? 0 : partial ? Date.now() - PUBLIC_CAMS_TTL_MS + 15000 : Date.now();
    publicCamsCache = { at, json, gz: zlib.gzipSync(json), pending: null };
    return publicCamsCache;
  })().finally(() => (publicCamsCache.pending = null));
  return publicCamsCache.pending;
}

const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (e) {
    console.error('Request error:', e.message);
    if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request');
  }
});
// Guard against slow-request attacks.
server.headersTimeout = 15000;
server.requestTimeout = 30000;

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  securityHeaders(req, res, url.pathname);
  // Only GET/HEAD everywhere, plus POST for signing in.
  if (!['GET', 'HEAD'].includes(req.method) && !(req.method === 'POST' && url.pathname === '/login')) {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  const ip = clientIp(req);
  if (PRIVATE && url.pathname === '/login' && req.method === 'POST') {
    if (!sameOrigin(req)) {
      res.writeHead(403);
      return res.end();
    }
    if (isLockedOut(ip) || globalLocked()) {
      res.writeHead(303, { Location: '/login?locked' });
      return res.end();
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      const code = new URLSearchParams(body).get('code') || '';
      const member = findMember(code);
      if (!member) {
        recordFailure(ip);
        res.writeHead(303, { Location: '/login?wrong' });
        return res.end();
      }
      const https = (req.headers['x-forwarded-proto'] || '').includes('https');
      const secure = https ? '; Secure' : '';
      res.writeHead(303, {
        Location: new URL(req.headers.referer || 'http://x/', 'http://x').searchParams.get('next') === 'camera' ? '/camera' : '/',
        'Set-Cookie': `${https ? '__Host-' : ''}orbit_session=${makeSession(member.code)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`,
      });
      res.end();
    });
    return;
  }
  if (url.pathname === '/logout') {
    res.writeHead(303, { Location: '/login', 'Set-Cookie': ['orbit_session=; Path=/; Max-Age=0', '__Host-orbit_session=; Path=/; Max-Age=0; Secure'] });
    return res.end();
  }
  if (url.pathname === '/api/me') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ owner: !!sessionMember(req), private: PRIVATE }));
  }
  if (PRIVATE && OWNER_ONLY_PAGES.has(url.pathname) && !sessionMember(req)) {
    res.writeHead(303, { Location: '/login?next=camera' });
    return res.end();
  }
  if (PRIVATE && url.pathname === '/login') url.pathname = '/login.html';
  const sg = url.pathname.match(/^\/api\/cam-image\/sg\/([\w-]{1,20})$/);
  if (sg) {
    if (!imageLimiter(ip)) {
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end();
    }
    try {
      const cam = (await singaporeCams()).get(sg[1]);
      if (!cam?.image || new URL(cam.image).hostname !== 'images.data.gov.sg') throw new Error('not found');
      return await relayImage(cam.image, res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
    }
    return res.end();
  }
  // Search engines: a sitemap built from the address the site is served at.
  if (url.pathname === '/sitemap.xml') {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const base = `${proto}://${host}`;
    const urls = ['/', '/camera', '/watch', '/public', '/about']
      .map((u) => `  <url><loc>${base}${u}</loc></url>`).join('\n');
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  }
  if (url.pathname === '/api/space') {
    if (!apiLimiter(ip)) {
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end();
    }
    const cache = await getSpace();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    return res.end(cache.json);
  }
  if (url.pathname === '/api/satcams') {
    if (!apiLimiter(ip)) {
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end();
    }
    const cache = await getSatCams();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
    return res.end(cache.json);
  }
  if (url.pathname === '/api/planes' || url.pathname === '/api/quakes') {
    if (!apiLimiter(ip)) {
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end();
    }
    try {
      const cache = url.pathname === '/api/planes' ? await getPlanes() : await getQuakes();
      const gzip = cache.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=120', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
      return res.end(gzip ? cache.gz : cache.json);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unavailable' }));
    }
  }
  if ((url.pathname === '/api/satellites' || url.pathname === '/api/public-cams') && !apiLimiter(ip)) {
    res.writeHead(429, { 'Retry-After': '30' });
    return res.end();
  }
  if (url.pathname === '/api/satellites') {
    try {
      const cache = await getSatellites();
      const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
      });
      return res.end(gzip ? cache.gz : cache.json);
    } catch (e) {
      console.error(e);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ satellites: [], error: 'Could not load satellites' }));
    }
  }
  if (url.pathname === '/api/img') {
    if (!imageRelayLimiter(ip)) { res.writeHead(429, { 'Retry-After': '30' }); return res.end(); }
    let target;
    try { target = new URL(url.searchParams.get('u') || ''); } catch { res.writeHead(400); return res.end(); }
    if (target.protocol !== 'https:' || !knownImageHosts.has(target.hostname)) { res.writeHead(403); return res.end(); }
    try { await relayImage(target.href, res); } catch { if (!res.headersSent) res.writeHead(502); res.end(); }
    return;
  }
  const windy = url.pathname.match(/^\/api\/cam-image\/windy\/(\d{1,15})$/);
  if (windy) {
    if (!imageLimiter(ip)) {
      res.writeHead(429, { 'Retry-After': '30' });
      return res.end();
    }
    if (knownWindyIds.size && !knownWindyIds.has(windy[1])) {
      res.writeHead(404);
      return res.end();
    }
    try {
      const target = await windyImage(windy[1]);
      if (!/^https:\/\/([a-z0-9-]+\.)*windy\.com\//.test(target)) throw new Error('unexpected image host');
      return await relayImage(target, res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
    }
    return res.end();
  }
  if (url.pathname === '/api/public-cams') {
    try {
      const cache = await getPublicCams();
      const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=600',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
      });
      return res.end(gzip ? cache.gz : cache.json);
    } catch (e) {
      console.error(e);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ cameras: [], error: 'Could not load public cameras' }));
    }
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('Bad request');
  }
  if (pathname.includes('\0')) {
    res.writeHead(400);
    return res.end();
  }
  if (pathname === '/') pathname = '/index.html';
  if (!path.extname(pathname)) pathname += '.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // Pages and code revalidate (so updates show up); images can be cached for a day.
      'Cache-Control': ['.png', '.svg', '.ico'].includes(ext) ? 'public, max-age=86400' : 'no-cache',
    };
    // Compress text files (much faster on phones and slow connections).
    if (['.html', '.js', '.css', '.json', '.svg', '.webmanifest', '.txt'].includes(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
      // Compress each file once and reuse it, so repeated requests can't tie up the CPU.
      const key = `${filePath}:${data.length}:${data.subarray(0, 64).toString('base64')}`;
      let gz = gzipCache.get(key);
      if (!gz) { gz = zlib.gzipSync(data); if (gzipCache.size > 200) gzipCache.clear(); gzipCache.set(key, gz); }
      data = gz;
    }
    res.writeHead(200, headers);
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// Rooms: one camera ("host") per room, any number of authorised viewers.
// ---------------------------------------------------------------------------

/** @type {Map<string, {host: import('ws').WebSocket, keyHash: Buffer, name: string, location: {lat:number,lng:number}|null, viewers: Map<string, import('ws').WebSocket>}>} */
const rooms = new Map();

const ROOM_RE = /^[A-Za-z0-9_-]{6,64}$/;
const MAX_VIEWERS = Number(process.env.MAX_VIEWERS) || 8;

// Only accept a sane lat/lng pair, rounded to ~10 m.
function cleanLocation(loc) {
  const lat = Number(loc?.lat);
  const lng = Number(loc?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4 };
}

const keyMatches = (r, key) => typeof key === 'string' && crypto.timingSafeEqual(r.keyHash, hashKey(key));

const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest();

// Slow down anyone guessing access keys: max 10 failed joins per IP per 10 min.
const failures = new Map();
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 10;
setInterval(() => { const now = Date.now(); for (const [k, f] of failures) if (now - f.since > FAIL_WINDOW_MS) failures.delete(k); }, FAIL_WINDOW_MS).unref();
function isLockedOut(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.since > FAIL_WINDOW_MS) {
    failures.delete(ip);
    return false;
  }
  return f.count >= FAIL_LIMIT;
}
// Across ALL addresses: after 100 failed sign-ins in 10 minutes, everyone waits (stops botnets).
let globalFails = { count: 0, since: Date.now() };
function globalLocked() {
  if (Date.now() - globalFails.since > FAIL_WINDOW_MS) globalFails = { count: 0, since: Date.now() };
  return globalFails.count >= 100;
}
function recordFailure(ip) {
  if (Date.now() - globalFails.since > FAIL_WINDOW_MS) globalFails = { count: 0, since: Date.now() };
  globalFails.count++;
  const f = failures.get(ip);
  if (!f || Date.now() - f.since > FAIL_WINDOW_MS) failures.set(ip, { count: 1, since: Date.now() });
  else f.count++;
}

const send = (ws, msg) => {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
};

const wsPerIp = new Map();
const WS_MAX_PER_IP = 20;
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 64 * 1024,
  // Refuse connections opened by other websites, and cap connections per address.
  verifyClient: ({ req }) => sameOrigin(req) && (wsPerIp.get(clientIp(req)) || 0) < WS_MAX_PER_IP,
});

wss.on('connection', (ws, req) => {
  const isOwner = !!sessionMember(req);
  const connIp = clientIp(req);
  wsPerIp.set(connIp, (wsPerIp.get(connIp) || 0) + 1);
  ws.on('close', () => { const n = (wsPerIp.get(connIp) || 1) - 1; if (n > 0) wsPerIp.set(connIp, n); else wsPerIp.delete(connIp); });
  // At most ~50 messages a second per connection (a WebRTC handshake needs far fewer).
  let msgTokens = 100;
  let msgAt = Date.now();
  const ip = clientIp(req);
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  /** @type {{role: 'host'|'viewer', room: string, id?: string} | null} */
  let me = null;

  send(ws, { type: 'config', iceServers: ICE_SERVERS });

  ws.on('message', (raw) => {
    const now = Date.now();
    msgTokens = Math.min(100, msgTokens + ((now - msgAt) / 1000) * 50);
    msgAt = now;
    if (msgTokens < 1) return ws.close(1008, 'Too many messages');
    msgTokens -= 1;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'host': {
        if (me) return;
        // Only full-access members may broadcast through this server; anyone may watch with a key.
        if (!isOwner) return send(ws, { type: 'error', message: 'Only the site owner can start a camera here. Sign in first.' });
        const { room, key } = msg;
        const name = String(msg.name || 'Camera').slice(0, 60);
        if (!ROOM_RE.test(room || '') || typeof key !== 'string' || key.length < 6) {
          return send(ws, { type: 'error', message: 'Invalid camera ID or access key (key must be 6+ characters).' });
        }
        const existing = rooms.get(room);
        if (existing && existing.host.readyState === existing.host.OPEN) {
          // Only someone who knows the key may take over a camera ID.
          if (!crypto.timingSafeEqual(existing.keyHash, hashKey(key))) {
            return send(ws, { type: 'error', message: 'That camera ID is already in use.' });
          }
          send(existing.host, { type: 'replaced' });
          existing.host.close();
        }
        rooms.set(room, { host: ws, keyHash: hashKey(key), name, location: cleanLocation(msg.location), viewers: new Map() });
        me = { role: 'host', room };
        send(ws, { type: 'hosting', room });
        break;
      }

      case 'join': {
        if (me) return;
        const { room, key } = msg;
        if (isLockedOut(ip)) {
          return send(ws, { type: 'error', message: 'Too many failed attempts. Try again in a few minutes.' });
        }
        const r = rooms.get(room);
        if (!r) {
          // Camera IDs are random and keys are ~80 bits, so revealing "offline" is harmless
          // and lets viewers wait for a camera to come back.
          return send(ws, { type: 'error', code: 'offline', message: 'Camera is offline. Waiting for it to start…' });
        }
        if (!keyMatches(r, key)) {
          recordFailure(ip);
          return send(ws, { type: 'error', code: 'bad-key', message: 'Wrong access key for this camera.' });
        }
        if (r.viewers.size >= MAX_VIEWERS) {
          return send(ws, { type: 'error', message: 'This camera has reached its viewer limit.' });
        }
        const id = crypto.randomBytes(8).toString('hex');
        r.viewers.set(id, ws);
        me = { role: 'viewer', room, id };
        send(ws, { type: 'joined', name: r.name });
        send(r.host, { type: 'viewer-joined', id, count: r.viewers.size });
        break;
      }

      case 'status': {
        // The map asks "which of my saved cameras are live, and where are they?"
        // Only cameras whose key matches are described.
        if (!Array.isArray(msg.cameras)) return;
        if (isLockedOut(ip)) {
          return send(ws, { type: 'error', message: 'Too many failed attempts. Try again in a few minutes.' });
        }
        const cameras = msg.cameras.slice(0, 50).map(({ room, key } = {}) => {
          room = String(room || '');
          const r = rooms.get(room);
          if (!r) return { room, online: false };
          if (!keyMatches(r, key)) {
            recordFailure(ip);
            return { room, online: false, badKey: true };
          }
          return { room, online: true, name: r.name, location: r.location, viewers: r.viewers.size };
        });
        send(ws, { type: 'status', cameras });
        break;
      }

      case 'signal': {
        // Relay WebRTC offer/answer/ICE between a host and one of its viewers.
        if (!me) return;
        const r = rooms.get(me.room);
        if (!r) return;
        if (me.role === 'host' && r.host === ws) send(r.viewers.get(msg.to), { type: 'signal', data: msg.data });
        else if (me.role === 'viewer') send(r.host, { type: 'signal', from: me.id, data: msg.data });
        break;
      }

      case 'kick': {
        if (me?.role !== 'host') return;
        const r = rooms.get(me.room);
        const v = r?.viewers.get(msg.id);
        if (v) {
          send(v, { type: 'error', message: 'The camera owner disconnected you.' });
          v.close();
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!me) return;
    const r = rooms.get(me.room);
    if (!r) return;
    if (me.role === 'host' && r.host === ws) {
      for (const v of r.viewers.values()) {
        send(v, { type: 'host-left' });
        v.close();
      }
      rooms.delete(me.room);
    } else if (me.role === 'viewer') {
      r.viewers.delete(me.id);
      send(r.host, { type: 'viewer-left', id: me.id, count: r.viewers.size });
    }
  });
});

// Drop dead connections (e.g. a phone that lost signal) every 30s.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

// Restore resolved Windy live streams (kept a day) and the last camera-health results.
{
  const live = readDiskCache('windy-live', 24 * 60 * 60 * 1000);
  if (live) for (const [id, v] of live.data) windyLiveResolved.set(id, v);
}
{
  const saved = readDiskCache('health', SIX_HOURS);
  if (saved) {
    (saved.data.streams || []).forEach((id) => brokenStreams.add(id));
    (saved.data.images || []).forEach((id) => brokenImages.add(id));
    lastHealthRun = saved.at;
  }
}

process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));
process.on('uncaughtException', (e) => console.error('Uncaught:', e?.message || e));

server.listen(PORT, () => {
  console.log(`Orbit running at http://localhost:${PORT}`);
  getPublicCams().catch(() => {}); // warm the caches so the map loads fast
  getSatellites().catch(() => {});
});
