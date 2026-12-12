// Single Vercel function that handles every API route: /api/app?r=<route>
const crypto = require('crypto');
const { UAParser } = require('ua-parser-js');
const { db, ensureSchema } = require('../lib/db');

const ONLINE_WINDOW = '90 seconds'; // no heartbeat for this long = gone
const SESSION_HOURS = 12;

// ---------- helpers ----------
const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const isUuid = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return { visitId: req.body.trim() }; }
  }
  return {};
}

// Vercel sets x-real-ip / x-forwarded-for itself, so visitors can't spoof them.
function clientIp(req) {
  let ip = req.headers['x-real-ip'] ||
    String(req.headers['x-forwarded-for'] || '').split(',')[0] ||
    (req.socket && req.socket.remoteAddress) || '';
  ip = String(ip).trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
// Approximate location from the visitor's network, provided by Vercel's edge.
function geo(req) {
  const h = (k) => {
    const v = req.headers[k];
    if (!v) return null;
    try { return decodeURIComponent(v); } catch { return v; }
  };
  const cc = h('x-vercel-ip-country');
  let country = null;
  if (cc) { try { country = regionNames.of(cc); } catch { country = cc; } }
  const lat = parseFloat(h('x-vercel-ip-latitude'));
  const lon = parseFloat(h('x-vercel-ip-longitude'));
  return {
    country, region: h('x-vercel-ip-country-region'), city: h('x-vercel-ip-city'),
    lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null,
  };
}

// ---------- validation of browser-supplied values (never trust the client) ----------
// Each returns the cleaned value, or null when the input is missing, the wrong type or out of range.
function num(v, min, max, decimals = 0) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return null;
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}
const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
const oneOf = (v, allowed) => (typeof v === 'string' && allowed.includes(v) ? v : null);
const bool = (v) => (typeof v === 'boolean' ? v : null);
// Short plain-text token such as a UTM tag: printable characters only, no control codes.
function tag(v, max = 100) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s) ? s : null;
}
function httpUrl(v, max = 500) {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href.slice(0, max) : null;
  } catch { return null; }
}
const DEVICE_MEMORY = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];

function clientDetails(b) {
  const vw = int(b.viewportW, 1, 20000);
  const vh = int(b.viewportH, 1, 20000);
  return {
    viewport: vw && vh ? `${vw}x${vh}` : null,
    pixel_ratio: num(b.pixelRatio, 0.1, 10, 2),
    color_depth: int(b.colorDepth, 1, 64),
    touch_points: int(b.touchPoints, 0, 256),
    cpu_cores: int(b.cpuCores, 1, 1024),
    device_memory: DEVICE_MEMORY.includes(b.deviceMemory) ? b.deviceMemory : null,
    conn_type: oneOf(b.connType, ['slow-2g', '2g', '3g', '4g']),
    downlink: num(b.downlink, 0, 10000, 2),
    rtt: int(b.rtt, 0, 60000),
    color_scheme: oneOf(b.colorScheme, ['light', 'dark', 'no-preference']),
    reduced_motion: bool(b.reducedMotion),
    landing_url: httpUrl(b.landingUrl),
    utm_source: tag(b.utmSource),
    utm_medium: tag(b.utmMedium),
    utm_campaign: tag(b.utmCampaign),
  };
}

// ---------- IP intelligence (ISP, ASN, VPN/proxy/hosting) ----------
// Uses IPinfo. Set IPINFO_TOKEN. IPINFO_PLAN=lite (free: ISP + ASN only, VPN flag stays blank)
// or IPINFO_PLAN=core / plus (paid: adds VPN/proxy and hosting flags). Fails soft to nulls.
const NO_INTEL = { isp: null, asn: null, ip_anonymous: null, ip_hosting: null };
const intelCache = new Map(); // per warm instance, avoids repeat lookups for the same IP

function isPublicIp(ip) {
  if (!ip || ip === '::1' || ip === 'localhost') return false;
  if (/^(10\.|127\.|0\.|169\.254\.|192\.168\.)/.test(ip)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return false;
  if (/^(fc|fd|fe80)/i.test(ip)) return false;
  return /^[0-9a-f.:]+$/i.test(ip);
}

function parseIntel(j) {
  if (!j || typeof j !== 'object') return NO_INTEL;
  const s = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const b = (v) => (typeof v === 'boolean' ? v : null);
  const asObj = j.as && typeof j.as === 'object' ? j.as : (j.asn && typeof j.asn === 'object' ? j.asn : null);
  // Lite: { asn: "AS15169", as_name }. Core/Plus: { as: { asn, name, type }, is_anonymous, is_hosting }.
  // Legacy ipinfo.io: { org: "AS15169 Google LLC", privacy: { vpn, proxy, tor, relay, hosting } }.
  let asn = s(asObj ? asObj.asn : j.asn, 20);
  let isp = s(asObj ? asObj.name : j.as_name, 200);
  const org = s(j.org, 200);
  if (org) {
    const m = org.match(/^(AS\d+)\s+(.*)$/);
    if (m) { asn = asn || m[1]; isp = isp || m[2]; } else isp = isp || org;
  }
  if (asn && !/^AS\d{1,10}$/i.test(asn)) asn = null;
  let anon = b(j.is_anonymous);
  let hosting = b(j.is_hosting);
  const a = j.anonymous && typeof j.anonymous === 'object' ? j.anonymous : null;
  if (a && [a.is_vpn, a.is_proxy, a.is_tor, a.is_relay].some((x) => x === true)) anon = true;
  const p = j.privacy && typeof j.privacy === 'object' ? j.privacy : null;
  if (p) {
    if (anon == null) anon = [p.vpn, p.proxy, p.tor, p.relay].some((x) => x === true);
    if (hosting == null && typeof p.hosting === 'boolean') hosting = p.hosting;
  }
  if (hosting == null && asObj && asObj.type === 'hosting') hosting = true;
  // Core/Plus omit or null the flags when nothing is detected: treat as "checked, not detected".
  const paid = j.is_anonymous !== undefined || j.is_hosting !== undefined || !!a || !!p;
  if (paid) { if (anon == null) anon = false; if (hosting == null) hosting = false; }
  return { isp, asn: asn ? asn.toUpperCase() : null, ip_anonymous: anon, ip_hosting: hosting };
}

async function ipIntel(ip) {
  const token = process.env.IPINFO_TOKEN;
  if (!token || !isPublicIp(ip)) return NO_INTEL;
  if (intelCache.has(ip)) return intelCache.get(ip);
  try {
    const plan = String(process.env.IPINFO_PLAN || 'lite').toLowerCase();
    const base = plan === 'lite' ? 'https://api.ipinfo.io/lite/' : 'https://api.ipinfo.io/lookup/';
    const r = await fetch(base + encodeURIComponent(ip), {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return NO_INTEL;
    const out = parseIntel(await r.json());
    if (intelCache.size > 500) intelCache.clear();
    intelCache.set(ip, out);
    return out;
  } catch {
    return NO_INTEL;
  }
}

function getCookie(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}

function secret() {
  return process.env.SESSION_SECRET ||
    crypto.createHash('sha256').update('openroom:' + process.env.ADMIN_PASS + ':' + process.env.DATABASE_URL).digest('hex');
}
const sign = (exp) => crypto.createHmac('sha256', secret()).update(String(exp)).digest('hex');
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function isAdmin(req) {
  if (!process.env.ADMIN_PASS) return false;
  const tok = getCookie(req, 'admin_session');
  if (!tok) return false;
  const [exp, mac] = tok.split('.');
  return mac && Number(exp) > Date.now() && safeEqual(mac, sign(exp));
}
const secureFlag = (req) =>
  (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';

// ---------- visitor routes ----------
async function visit(req, res) {
  const sql = db();
  const ua = req.headers['user-agent'] || '';
  const p = new UAParser(ua).getResult();
  const b = body(req);
  const g = geo(req);
  const ip = clientIp(req);
  const intel = await ipIntel(ip); // never throws; nulls on any failure
  const id = crypto.randomUUID();
  await sql`insert into visits ${sql({
    id,
    ip,
    ...intel,
    ...clientDetails(b),
    country: g.country, region: g.region, city: g.city, lat: g.lat, lon: g.lon,
    os: [p.os.name, p.os.version].filter(Boolean).join(' ') || null,
    browser: [p.browser.name, p.browser.version].filter(Boolean).join(' ') || null,
    device: p.device.type ? [p.device.type, p.device.vendor, p.device.model].filter(Boolean).join(' ') : 'desktop',
    user_agent: clip(ua, 400),
    language: clip(b.language, 40),
    timezone: clip(b.timezone, 60),
    screen: clip(b.screen, 30),
    referrer: clip(b.referrer, 300),
  })}`;
  res.status(200).json({ visitId: id });
}

async function join(req, res) {
  const { visitId, name: raw } = body(req);
  const name = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!isUuid(visitId)) return res.status(400).json({ error: 'Invalid session. Refresh the page.' });
  if (!name) return res.status(400).json({ error: 'Please enter a name' });
  const sql = db();
  const r = await sql`update visits set name = ${name}, joined_at = coalesce(joined_at, now()),
    last_seen = now(), left_at = null where id = ${visitId} returning id`;
  if (!r.length) return res.status(400).json({ error: 'Session expired. Refresh the page.' });
  const history = await sql`select id, name, text, sent_at from messages order by id desc limit 50`;
  res.status(200).json({ ok: true, history: history.reverse() });
}

async function message(req, res) {
  const { visitId, text: raw } = body(req);
  const text = String(raw || '').trim().slice(0, 500);
  if (!isUuid(visitId) || !text) return res.status(400).json({ error: 'Bad request' });
  const sql = db();
  // Only joined visitors, at most one message every 0.4s.
  const v = await sql`update visits set last_msg_at = now(), last_seen = now(), left_at = null
    where id = ${visitId} and name is not null
      and (last_msg_at is null or last_msg_at < now() - interval '400 milliseconds')
    returning name`;
  if (!v.length) return res.status(429).json({ error: 'Slow down' });
  const [m] = await sql`insert into messages (name, text) values (${v[0].name}, ${text})
    returning id, name, text, sent_at`;
  await sql`insert into message_authors (message_id, visit_id) values (${m.id}, ${visitId})`;
  res.status(200).json(m);
}

// Engagement counters only ever go up: keep the largest value seen. Visible time can't
// exceed the time since the visit started (plus a little slack for clock skew).
function engagementSet(sql, b) {
  const secs = int(b.visibleSecs, 0, 7 * 24 * 3600);
  const away = int(b.awayCount, 0, 100000);
  return sql`
    visible_secs = case when ${secs}::int is null then visible_secs else greatest(coalesce(visible_secs, 0),
      least(${secs}::int, (extract(epoch from now() - entered_at) + 5)::int)) end,
    away_count = case when ${away}::int is null then away_count
      else greatest(coalesce(away_count, 0), ${away}::int) end`;
}

async function heartbeat(req, res) {
  const b = body(req);
  if (isUuid(b.visitId)) {
    const sql = db();
    await sql`update visits set last_seen = now(), left_at = null, ${engagementSet(sql, b)} where id = ${b.visitId}`;
  }
  res.status(204).end();
}

async function leave(req, res) {
  const b = body(req);
  if (isUuid(b.visitId)) {
    const sql = db();
    await sql`update visits set left_at = now(), last_seen = now(), ${engagementSet(sql, b)} where id = ${b.visitId}`;
  }
  res.status(204).end();
}

function config(req, res) {
  // Public by design: the browser key can only read chat messages (see RLS in lib/db.js).
  res.status(200).json({
    supabaseUrl: process.env.SUPABASE_URL || null,
    supabaseKey: process.env.SUPABASE_ANON_KEY || null,
    // Microsoft Clarity project ID (public, it ships in every page that uses Clarity).
    clarityId: /^[a-z0-9]{6,20}$/i.test(process.env.CLARITY_PROJECT_ID || '') ? process.env.CLARITY_PROJECT_ID : null,
  });
}

// ---------- admin routes ----------
async function login(req, res) {
  if (!process.env.ADMIN_USER || !process.env.ADMIN_PASS) {
    return res.status(503).json({ error: 'Admin login is disabled until ADMIN_USER and ADMIN_PASS are set.' });
  }
  const sql = db();
  const ip = clientIp(req);
  await sql`delete from login_attempts where at < now() - interval '1 day'`;
  const [{ n }] = await sql`select count(*)::int as n from login_attempts
    where ip = ${ip} and at > now() - interval '15 minutes'`;
  if (n >= 5) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

  const { username, password } = body(req);
  const ok = safeEqual(username || '', process.env.ADMIN_USER) & safeEqual(password || '', process.env.ADMIN_PASS);
  if (!ok) {
    await sql`insert into login_attempts (ip) values (${ip})`;
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  await sql`delete from login_attempts where ip = ${ip}`;
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  res.setHeader('Set-Cookie', `admin_session=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${secureFlag(req)}`);
  res.status(200).json({ ok: true });
}

function logout(req, res) {
  res.setHeader('Set-Cookie', `admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag(req)}`);
  res.status(200).json({ ok: true });
}

const visitCols = (sql) => sql`
  id, name, ip, city, region, country, lat, lon, os, browser, device, user_agent,
  language, timezone, screen, referrer, entered_at, joined_at,
  viewport, pixel_ratio, color_depth, touch_points, cpu_cores, device_memory,
  conn_type, downlink, rtt, color_scheme, reduced_motion,
  landing_url, utm_source, utm_medium, utm_campaign,
  visible_secs, away_count, isp, asn, ip_anonymous, ip_hosting,
  (left_at is null and last_seen > now() - ${ONLINE_WINDOW}::interval) as online,
  case when left_at is not null then left_at
       when last_seen > now() - ${ONLINE_WINDOW}::interval then null
       else last_seen end as left_at`;

async function visits(req, res) {
  const sql = db();
  const q = String(req.query.q || '').trim().slice(0, 100);
  const limit = Math.min(parseInt(req.query.limit, 10) || 200, 2000);
  const like = '%' + q.replace(/[%_\\]/g, '\\$&') + '%';
  const rows = await sql`select ${visitCols(sql)} from visits
    where ${q} = '' or name ilike ${like} or ip ilike ${like} or city ilike ${like}
      or country ilike ${like} or os ilike ${like} or browser ilike ${like}
      or isp ilike ${like} or asn ilike ${like} or utm_source ilike ${like} or utm_campaign ilike ${like}
    order by entered_at desc limit ${limit}`;
  res.status(200).json(rows);
}

async function stats(req, res) {
  const sql = db();
  const tz = String(req.query.tz || 'UTC');
  let todayExpr;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); todayExpr = tz; } catch { todayExpr = 'UTC'; }
  const [s] = await sql`select
    count(*) filter (where left_at is null and last_seen > now() - ${ONLINE_WINDOW}::interval and name is not null)::int as "onlineNow",
    count(*) filter (where left_at is null and last_seen > now() - ${ONLINE_WINDOW}::interval)::int as "onPageNow",
    count(*)::int as "totalVisits",
    count(*) filter (where (entered_at at time zone ${todayExpr})::date = (now() at time zone ${todayExpr})::date)::int as "visitsToday",
    count(*) filter (where joined_at is not null)::int as "joinedChat",
    (select count(*) from messages)::int as messages
    from visits`;
  res.status(200).json(s);
}

async function adminMessages(req, res) {
  const sql = db();
  const rows = await sql`select m.name, m.text, m.sent_at, v.ip from messages m
    left join message_authors a on a.message_id = m.id
    left join visits v on v.id = a.visit_id
    order by m.id desc limit 300`;
  res.status(200).json(rows);
}

async function exportCsv(req, res) {
  const sql = db();
  const rows = await sql`select ${visitCols(sql)} from visits order by entered_at desc limit 100000`;
  const cols = ['name', 'ip', 'city', 'region', 'country', 'lat', 'lon', 'os', 'browser', 'device',
    'language', 'timezone', 'screen', 'viewport', 'pixel_ratio', 'color_depth', 'touch_points',
    'cpu_cores', 'device_memory', 'conn_type', 'downlink', 'rtt', 'color_scheme', 'reduced_motion',
    'isp', 'asn', 'ip_anonymous', 'ip_hosting', 'referrer', 'landing_url', 'utm_source', 'utm_medium',
    'utm_campaign', 'entered_at', 'joined_at', 'left_at', 'visible_secs', 'away_count', 'user_agent'];
  const esc = (v) => {
    if (v == null) return '';
    let s = v instanceof Date ? v.toISOString() : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="visitors.csv"');
  res.status(200).send(csv);
}

// ---------- router ----------
const routes = {
  'POST visit': visit,
  'POST join': join,
  'POST message': message,
  'POST heartbeat': heartbeat,
  'POST leave': leave,
  'GET config': config,
  'POST admin/login': login,
  'POST admin/logout': logout,
};
const adminRoutes = {
  'GET admin/me': (req, res) => res.status(200).json({ ok: true }),
  'GET admin/visits': visits,
  'GET admin/stats': stats,
  'GET admin/messages': adminMessages,
  'GET admin/export': exportCsv,
};

module.exports = async function handler(req, res) {
  const key = `${req.method} ${String(req.query.r || '')}`;
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (routes[key]) {
      if (key !== 'GET config' && key !== 'POST admin/logout') await ensureSchema();
      return await routes[key](req, res);
    }
    if (adminRoutes[key]) {
      if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
      await ensureSchema();
      return await adminRoutes[key](req, res);
    }
    res.status(404).json({ error: 'Not found' });
  } catch (e) {
    console.error(key, e);
    res.status(500).json({ error: 'Server error' });
  }
};
