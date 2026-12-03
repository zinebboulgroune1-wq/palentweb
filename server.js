/* palentweb: website + admin dashboard (visitors, journeys, sources, pages, leads, bookings). No dependencies. Node 18+. */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const TZ = process.env.STATS_TZ || 'Europe/Istanbul';
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const KEEP_DAYS = +process.env.KEEP_DAYS || 400;
const PUB = path.join(__dirname, 'public');

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) console.warn('[palentweb] ADMIN_EMAIL / ADMIN_PASSWORD are not set: admin login is disabled until you add them in Railway Variables.');
if (!process.env.SESSION_SECRET) console.warn('[palentweb] SESSION_SECRET not set: admins will be logged out on every restart.');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------------- storage ---------------- */
const F = { visits: path.join(DATA_DIR, 'visits.ndjson'), leads: path.join(DATA_DIR, 'leads.json'), bookings: path.join(DATA_DIR, 'bookings.json') };
function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return [] } }
function writeJSON(f, v) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, f) }
let visits = [];
try { visits = fs.readFileSync(F.visits, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch {}
const leads = readJSON(F.leads), bookings = readJSON(F.bookings);
(function prune() {
  const cut = Date.now() - KEEP_DAYS * 864e5, before = visits.length;
  visits = visits.filter(v => v.at >= cut);
  if (visits.length !== before) { const tmp = F.visits + '.tmp'; fs.writeFileSync(tmp, visits.map(v => JSON.stringify(v)).join('\n') + (visits.length ? '\n' : '')); fs.renameSync(tmp, F.visits) }
})();
console.log(`[palentweb] data in ${DATA_DIR}: ${visits.length} visits, ${leads.length} leads, ${bookings.length} bookings`);
const saveLeads = () => writeJSON(F.leads, leads), saveBookings = () => writeJSON(F.bookings, bookings);

/* ---------------- helpers ---------------- */
const str = (v, n = 200) => (typeof v === 'string' ? v : v == null ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const id = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const ipOf = req => (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '');
const isBot = ua => /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|monitor|curl|wget|python-requests/i.test(ua || '');
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, Object.assign({ 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy() } else chunks.push(c) });
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); if (!raw) return resolve({}); try { resolve(JSON.parse(raw)) } catch { reject(Object.assign(new Error('bad json'), { code: 400 })) } });
    req.on('error', reject);
  });
}
/* simple fixed-window rate limiter */
const RL = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); let e = RL.get(key);
  if (!e || now > e.reset) { e = { n: 0, reset: now + windowMs }; RL.set(key, e) }
  e.n++; return e.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of RL) if (now > e.reset) RL.delete(k) }, 60e3).unref();

/* ---------------- sessions (signed cookie) ---------------- */
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeSession() { const exp = Date.now() + 12 * 3600e3, v = `${exp}.${crypto.randomBytes(9).toString('base64url')}`; return `${v}.${sign(v)}` }
function cookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()) }); return o }
function authed(req) {
  const c = cookies(req).pw_admin; if (!c) return false;
  const i = c.lastIndexOf('.'), v = c.slice(0, i), s = c.slice(i + 1);
  const good = sign(v); if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return false;
  return +v.split('.')[0] > Date.now();
}
const secure = req => (req.headers['x-forwarded-proto'] || '').includes('https');
const eqSafe = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y) };

/* ---------------- traffic source ---------------- */
function sourceOf(ref, utm, host) {
  const u = (utm && (utm.source || '')).toLowerCase(), clid = utm && utm.clid;
  const map = [[/google|gclid/, 'Google'], [/bing/, 'Bing'], [/yahoo/, 'Yahoo'], [/duckduckgo/, 'DuckDuckGo'], [/yandex/, 'Yandex'], [/instagram|^ig$/, 'Instagram'],
    [/facebook|^fb$|fbclid|messenger/, 'Facebook'], [/tiktok|ttclid/, 'TikTok'], [/whatsapp|wa\.me/, 'WhatsApp'], [/snapchat|sc-static/, 'Snapchat'],
    [/twitter|^x$|t\.co$|x\.com/, 'X (Twitter)'], [/linkedin|lnkd/, 'LinkedIn'], [/youtube|youtu\.be/, 'YouTube'], [/telegram|t\.me/, 'Telegram'], [/pinterest/, 'Pinterest'], [/chatgpt|openai|claude|perplexity/, 'AI assistants']];
  for (const s of [u, clid || ''].filter(Boolean)) for (const [re, n] of map) if (re.test(s)) return n;
  let h = ''; try { h = new URL(ref).hostname.replace(/^www\./, '').toLowerCase() } catch {}
  if (!h || (host && h === String(host).replace(/^www\./, '').toLowerCase())) return u ? u.replace(/^./, c => c.toUpperCase()) : 'Direct';
  for (const [re, n] of map) if (re.test(h)) return n;
  return h;
}
const lastSrc = vid => { if (!vid) return ''; for (let i = visits.length - 1; i >= 0; i--) if (visits[i].vid === vid && visits[i].src) return visits[i].src; return '' };
const STATUS_L = ['new', 'contacted', 'won', 'lost'], STATUS_B = ['new', 'confirmed', 'done', 'cancelled'];

/* ---------------- public API ---------------- */
function corsHeaders(req) {
  const o = (req.headers.origin || '').replace(/\/$/, '');
  if (o && ALLOWED.includes(o)) return { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' };
  return {};
}
/* live presence (memory only): sid -> { at, path, vid } */
const LIVE = new Map();
setInterval(() => { const cut = Date.now() - 30 * 60e3; for (const [k, v] of LIVE) if (v.at < cut) LIVE.delete(k) }, 60e3).unref();
const num = (v, lo, hi) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined };
const TYPES = new Set(['visit', 'view', 'leave', 'event', 'meta', 'ping']);
async function track(req, res) {
  const ip = ipOf(req), ua = str(req.headers['user-agent'], 300);
  if (limited('t:' + ip, 240, 60e3)) return send(res, 429, { ok: false }, corsHeaders(req));
  const b = await readBody(req, 8 * 1024);
  if (isBot(ua)) return send(res, 204, '', corsHeaders(req));
  const t = TYPES.has(b.t) ? b.t : 'visit', vid = str(b.vid, 40), sid = str(b.sid, 40), now = Date.now();
  const path = str(b.path, 120) || undefined;
  if (sid) LIVE.set(sid, { at: now, path: path || (LIVE.get(sid) || {}).path, vid });
  if (t === 'ping') return send(res, 204, '', corsHeaders(req));
  let v;
  if (t === 'visit' || t === 'view') {
    const utm = b.utm && typeof b.utm === 'object' ? b.utm : {};
    v = { t, at: now, vid, sid, path: path || '/', lang: str(b.lang, 5), tz: str(b.tz, 60), country: str(req.headers['cf-ipcountry'] || b.country, 60), device: str(b.device, 20), os: str(b.os, 20), br: str(b.br, 30) };
    if (t === 'visit') Object.assign(v, { src: sourceOf(str(b.ref, 300), { source: str(utm.source, 60), clid: str(utm.clid, 20) }, req.headers.host), ref: str(b.ref, 300), camp: str(utm.campaign, 80) || undefined, med: str(utm.medium, 40) || undefined, clid: str(utm.clid, 10) || undefined, newv: !!b.newv });
    if (t === 'view') { delete v.lang; delete v.tz; delete v.country; delete v.device; delete v.os; delete v.br }
  } else if (t === 'leave') {
    v = { t, at: now, vid, sid, path: path || '/', dur: num(b.dur, 0, 3 * 3600e3) || 0, scroll: num(b.scroll, 0, 100) || 0 };
  } else if (t === 'event') {
    v = { t, at: now, vid, sid, path: path || '/', name: str(b.name, 20).toLowerCase().replace(/[^a-z_:-]/g, '') || 'click', label: str(b.label, 80) };
  } else {
    v = { t, at: now, vid, sid, app: str(b.app, 24) || undefined, sw: num(b.sw, 0, 9999), sh: num(b.sh, 0, 9999), vw: num(b.vw, 0, 9999), dpr: num(b.dpr, 0, 9), conn: str(b.conn, 10) || undefined,
      med: str(b.medium, 40) || undefined, term: str(b.term, 80) || undefined, cont: str(b.content, 80) || undefined, ref: str(b.ref, 300) || undefined, ua: ua.slice(0, 200) };
    if (sessionMeta.has(sid)) return send(res, 204, '', corsHeaders(req));
    if (sid) sessionMeta.add(sid);
  }
  visits.push(v); fs.appendFile(F.visits, JSON.stringify(v) + '\n', () => {});
  send(res, 204, '', corsHeaders(req));
}
const sessionMeta = new Set(visits.filter(v => v.t === 'meta').map(v => v.sid));
async function addLead(req, res) {
  const ip = ipOf(req);
  if (limited('l:' + ip, 8, 10 * 60e3)) return send(res, 429, { ok: false, error: 'Too many requests' }, corsHeaders(req));
  const b = await readBody(req);
  if (b.website) return send(res, 200, { ok: true }, corsHeaders(req)); // honeypot
  const name = str(b.name, 80), phone = str(b.phone, 40);
  if (!name || !phone) return send(res, 400, { ok: false, error: 'name and phone are required' }, corsHeaders(req));
  const l = { id: id(), at: Date.now(), status: 'new', note: '', name, phone, email: str(b.email, 120), country: str(b.country, 60), field: str(b.field, 80),
    services: Array.isArray(b.services) ? b.services.slice(0, 12).map(s => str(s, 60)).filter(Boolean) : [], pkg: str(b.pkg, 80), sup: !!b.sup,
    msg: str(b.msg, 2000), lang: str(b.lang, 5), tz: str(b.tz, 60), vid: str(b.vid, 40), src: str(b.src, 60) || lastSrc(str(b.vid, 40)), page: str(b.page, 120) };
  leads.unshift(l); if (leads.length > 5000) leads.length = 5000; saveLeads();
  send(res, 200, { ok: true, id: l.id }, corsHeaders(req));
}
async function addBooking(req, res) {
  const ip = ipOf(req);
  if (limited('b:' + ip, 6, 10 * 60e3)) return send(res, 429, { ok: false, error: 'Too many requests' }, corsHeaders(req));
  const b = await readBody(req);
  if (b.website) return send(res, 200, { ok: true }, corsHeaders(req));
  const name = str(b.name, 80), phone = str(b.phone, 40), date = str(b.date, 10), time = str(b.time, 10);
  if (!name || !phone || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) return send(res, 400, { ok: false, error: 'invalid booking' }, corsHeaders(req));
  const k = { id: id(), at: Date.now(), status: 'new', note: '', name, phone, date, time, dateLabel: str(b.dateLabel, 60), tz: str(b.tz, 60), lang: str(b.lang, 5), vid: str(b.vid, 40), src: str(b.src, 60) || lastSrc(str(b.vid, 40)) };
  bookings.unshift(k); if (bookings.length > 5000) bookings.length = 5000; saveBookings();
  send(res, 200, { ok: true, id: k.id }, corsHeaders(req));
}

/* ---------------- analytics ---------------- */
const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const hourOf = (ms) => +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(ms);
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const wdayOf = (ms) => WD[new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(ms)] || 0;
function top(arr, key, n = 8) {
  const m = new Map(); arr.forEach(x => { const k = (typeof key === 'function' ? key(x) : x[key]) || '—'; m.set(k, (m.get(k) || 0) + 1) });
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, v }));
}
const SEARCH = new Set(['Google', 'Bing', 'Yahoo', 'DuckDuckGo', 'Yandex']);
const SOCIAL = new Set(['Instagram', 'Facebook', 'TikTok', 'Snapchat', 'X (Twitter)', 'LinkedIn', 'YouTube', 'Pinterest', 'Messenger', 'Threads']);
const MSG = new Set(['WhatsApp', 'Telegram']);
function channelOf(src, clid, med) {
  if (clid || /cpc|ppc|paid|ads?$|cpm/i.test(med || '')) return 'paid';
  if (SEARCH.has(src)) return 'search'; if (SOCIAL.has(src)) return 'social'; if (MSG.has(src)) return 'messaging';
  if (src === 'AI assistants') return 'ai'; if (!src || src === 'Direct') return 'direct'; if (/email|mail/i.test(med || '')) return 'email';
  return 'referral';
}
const hostOf = r => { try { return new URL(r).hostname.replace(/^www\./, '') } catch { return '' } };
const cityOf = tz => { const p = String(tz || '').split('/'); return p.length > 1 ? p[p.length - 1].replace(/_/g, ' ') : '' };
/* group raw events into sessions */
let SCACHE = { n: -1, at: 0, list: [] };
function allSessions() {
  if (SCACHE.n === visits.length && Date.now() - SCACHE.at < 15e3) return SCACHE.list;
  const m = new Map();
  for (const v of visits) { const key = v.sid || ('v:' + v.vid + ':' + dayKey(v.at)); let s = m.get(key); if (!s) { s = []; m.set(key, s) } s.push(v) }
  const leadBy = new Map(), add = (map, x, kind) => { if (!x.vid) return; let a = map.get(x.vid); if (!a) { a = []; map.set(x.vid, a) } a.push({ kind, id: x.id, at: x.at, name: x.name }) };
  leads.forEach(x => add(leadBy, x, 'lead')); bookings.forEach(x => add(leadBy, x, 'booking'));
  const list = [];
  for (const [key, ev] of m) {
    ev.sort((a, b) => a.at - b.at);
    const vi = ev.find(e => e.t === 'visit'); if (!vi) continue;
    const meta = ev.find(e => e.t === 'meta') || {};
    const pages = [];
    for (const e of ev) if (e.t === 'visit' || e.t === 'view') {
      const lp = pages[pages.length - 1]; if (lp && lp.path === e.path && e.at - lp.at < 2000) continue;
      pages.push({ path: e.path, at: e.at, dur: 0, ld: 0, scroll: 0 });
    }
    for (const e of ev) if (e.t === 'leave') { for (let i = pages.length - 1; i >= 0; i--) if (pages[i].path === e.path && pages[i].at <= e.at + 1500) { pages[i].ld += e.dur || 0; pages[i].scroll = Math.max(pages[i].scroll, e.scroll || 0); break } }
    const lv = LIVE.get(vi.sid), lastAt = Math.max(ev[ev.length - 1].at, lv ? lv.at : 0);
    pages.forEach((p, i) => { const gap = Math.min((i < pages.length - 1 ? pages[i + 1].at : lastAt) - p.at, 30 * 60e3); p.dur = Math.max(0, p.ld || gap); delete p.ld });
    const events = ev.filter(e => e.t === 'event').map(e => ({ at: e.at, name: e.name, label: e.label, path: e.path }));
    const dur = Math.min(pages.reduce((a, p) => a + p.dur, 0), 4 * 3600e3);
    let src = vi.src || 'Direct'; const app = meta.app || '';
    if (app && (src === 'Direct' || !src)) src = app === 'Messenger' ? 'Facebook' : app;
    const med = vi.med || meta.med || '';
    const conv = (leadBy.get(vi.vid) || []).filter(x => x.at >= vi.at - 60e3 && x.at <= lastAt + 45 * 60e3);
    list.push({ sid: key, vid: vi.vid, start: vi.at, end: lastAt, dur, pages, events, src, ch: channelOf(src, vi.clid, med), app, ref: hostOf(vi.ref || meta.ref || ''), refUrl: vi.ref || '',
      camp: vi.camp || '', med, term: meta.term || '', cont: meta.cont || '', newv: !!vi.newv, lang: vi.lang || '', tz: vi.tz || '', country: vi.country || '', city: cityOf(vi.tz),
      device: vi.device || '', os: vi.os || '', br: vi.br || '', screen: meta.sw ? meta.sw + '×' + meta.sh : '', vw: meta.vw || 0, conn: meta.conn || '',
      conv: conv.map(x => ({ kind: x.kind, id: x.id })), bounce: pages.length <= 1 && !events.length, live: !!(lv && Date.now() - lv.at < 5 * 60e3), cur: lv ? lv.path : '' });
  }
  list.sort((a, b) => b.start - a.start);
  SCACHE = { n: visits.length, at: Date.now(), list };
  return list;
}
const summary = s => ({ sid: s.sid, vid: s.vid, start: s.start, end: s.end, dur: s.dur, n: s.pages.length, entry: s.pages[0] && s.pages[0].path, exit: s.pages.length ? s.pages[s.pages.length - 1].path : '',
  src: s.src, ch: s.ch, app: s.app, ref: s.ref, camp: s.camp, newv: s.newv, country: s.country, city: s.city, device: s.device, os: s.os, br: s.br, lang: s.lang,
  clicks: s.events.length, wa: s.events.filter(e => e.name === 'whatsapp').length, conv: s.conv.length, bounce: s.bounce, live: s.live, cur: s.cur });
const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
function kpisOf(S, L, B) {
  const users = new Set(S.map(s => s.vid)), pv = S.reduce((a, s) => a + s.pages.length, 0);
  return { sessions: S.length, users: users.size, newUsers: S.filter(s => s.newv).length, pageviews: pv, pps: S.length ? +(pv / S.length).toFixed(1) : 0,
    avgDur: Math.round(avg(S.map(s => s.dur))), bounce: S.length ? Math.round(S.filter(s => s.bounce).length / S.length * 100) : 0,
    leads: L.length, bookings: B.length, convSessions: S.filter(s => s.conv.length).length, conv: S.length ? +(S.filter(s => s.conv.length).length / S.length * 100).toFixed(1) : 0,
    clicks: S.reduce((a, s) => a + s.events.length, 0), wa: S.reduce((a, s) => a + s.events.filter(e => e.name === 'whatsapp').length, 0) };
}
function groupTable(S, keyFn, n = 25) {
  const m = new Map();
  S.forEach(s => { const k = keyFn(s) || '—'; let g = m.get(k); if (!g) { g = { k, sessions: 0, users: new Set(), newv: 0, pv: 0, dur: 0, bounce: 0, conv: 0, wa: 0 }; m.set(k, g) }
    g.sessions++; g.users.add(s.vid); if (s.newv) g.newv++; g.pv += s.pages.length; g.dur += s.dur; if (s.bounce) g.bounce++; if (s.conv.length) g.conv++; g.wa += s.events.filter(e => e.name === 'whatsapp').length });
  return [...m.values()].sort((a, b) => b.sessions - a.sessions).slice(0, n).map(g => ({ k: g.k, sessions: g.sessions, users: g.users.size, newPct: Math.round(g.newv / g.sessions * 100), pps: +(g.pv / g.sessions).toFixed(1),
    avgDur: Math.round(g.dur / g.sessions), bounce: Math.round(g.bounce / g.sessions * 100), conv: g.conv, convRate: +(g.conv / g.sessions * 100).toFixed(1), wa: g.wa }));
}
const bucket = (v, edges, labels) => { for (let i = 0; i < edges.length; i++) if (v < edges[i]) return labels[i]; return labels[labels.length - 1] };
function stats(days) {
  const now = Date.now(), from = now - days * 864e5, prevFrom = from - days * 864e5;
  const all = allSessions(), S = all.filter(s => s.start >= from), Sp = all.filter(s => s.start >= prevFrom && s.start < from);
  const inR = x => x.at >= from, inP = x => x.at >= prevFrom && x.at < from;
  const L = leads.filter(inR), B = bookings.filter(inR), Lp = leads.filter(inP), Bp = bookings.filter(inP);
  const series = []; for (let i = days - 1; i >= 0; i--) series.push({ d: dayKey(now - i * 864e5), sessions: 0, u: new Set(), pageviews: 0, leads: 0, bookings: 0 });
  const idx = new Map(series.map((s, i) => [s.d, i]));
  S.forEach(s => { const i = idx.get(dayKey(s.start)); if (i != null) { series[i].sessions++; series[i].u.add(s.vid); series[i].pageviews += s.pages.length } });
  L.forEach(x => { const i = idx.get(dayKey(x.at)); if (i != null) series[i].leads++ }); B.forEach(x => { const i = idx.get(dayKey(x.at)); if (i != null) series[i].bookings++ });
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0)); S.forEach(s => heat[wdayOf(s.start)][hourOf(s.start)]++);
  /* pages */
  const pm = new Map(), pg = k => { let g = pm.get(k); if (!g) { g = { k, views: 0, sess: new Set(), time: 0, timed: 0, scroll: 0, scrolled: 0, entries: 0, exits: 0 }; pm.set(k, g) } return g };
  S.forEach(s => s.pages.forEach((p, i) => { const g = pg(p.path); g.views++; g.sess.add(s.sid); if (p.dur > 0) { g.time += p.dur; g.timed++ } if (p.scroll) { g.scroll += p.scroll; g.scrolled++ } if (i === 0) g.entries++; if (i === s.pages.length - 1) g.exits++ }));
  const pages = [...pm.values()].sort((a, b) => b.views - a.views).slice(0, 30).map(g => ({ k: g.k, views: g.views, sessions: g.sess.size, avgTime: g.timed ? Math.round(g.time / g.timed) : 0,
    scroll: g.scrolled ? Math.round(g.scroll / g.scrolled) : 0, entries: g.entries, exits: g.exits, exitRate: g.sess.size ? Math.round(g.exits / g.sess.size * 100) : 0 }));
  const em = new Map(); S.forEach(s => s.events.forEach(e => { const k = e.name + '|' + (e.label || ''); let g = em.get(k); if (!g) { g = { name: e.name, label: e.label || '', n: 0, sess: new Set() }; em.set(k, g) } g.n++; g.sess.add(s.sid) }));
  const events = [...em.values()].sort((a, b) => b.n - a.n).slice(0, 30).map(g => ({ name: g.name, label: g.label, n: g.n, sessions: g.sess.size }));
  const multi = S.filter(s => s.pages.length > 1);
  const live = all.filter(s => s.live).length;
  return {
    range: days, tz: TZ, active: live,
    kpi: kpisOf(S, L, B), prev: kpisOf(Sp, Lp, Bp),
    series: series.map(s => ({ d: s.d, sessions: s.sessions, users: s.u.size, pageviews: s.pageviews, leads: s.leads, bookings: s.bookings })),
    channels: top(S, 'ch', 10), sources: groupTable(S, s => s.src), apps: top(S.filter(s => s.app), 'app', 10), referrers: top(S.filter(s => s.ref), 'ref', 15),
    campaigns: groupTable(S.filter(s => s.camp || s.med), s => [s.src, s.med, s.camp].filter(Boolean).join(' / '), 20),
    countries: groupTable(S, s => s.country, 20), cities: top(S.filter(s => s.city), s => s.city + (s.country ? ', ' + s.country : ''), 15),
    devices: top(S, 'device', 5), os: top(S, 'os', 8), browsers: top(S, 'br', 8), screens: top(S.filter(s => s.screen), 'screen', 8), langs: top(S, 'lang', 5),
    visitorType: [{ k: 'new', v: S.filter(s => s.newv).length }, { k: 'returning', v: S.filter(s => !s.newv).length }],
    durations: top(S, s => bucket(s.dur, [10e3, 30e3, 60e3, 180e3, 600e3], ['0-10s', '10-30s', '30s-1m', '1-3m', '3-10m', '10m+']), 6),
    depth: top(S, s => bucket(s.pages.length, [2, 3, 4, 6], ['1', '2', '3', '4-5', '6+']), 5),
    pages, entries: top(S, s => s.pages[0] && s.pages[0].path, 10), exits: top(S, s => s.pages.length ? s.pages[s.pages.length - 1].path : '', 10),
    journeys: top(multi, s => s.pages.slice(0, 5).map(p => p.path).join(' → '), 12), events, heat,
    leadSources: top(L, 'src', 8),
    latest: { leads: leads.slice(0, 5), bookings: bookings.filter(b => b.status !== 'cancelled').slice(0, 5), sessions: S.slice(0, 8).map(summary) },
    pending: { leads: leads.filter(l => l.status === 'new').length, bookings: bookings.filter(b => b.status === 'new').length }
  };
}
function sessionsList(q) {
  const days = Math.min(365, Math.max(1, +q.get('days') || 30)), from = Date.now() - days * 864e5;
  const f = { src: q.get('src') || '', ch: q.get('ch') || '', dev: q.get('dev') || '', country: q.get('country') || '', type: q.get('type') || '', conv: q.get('conv') === '1', q: (q.get('q') || '').toLowerCase().slice(0, 80) };
  let S = allSessions().filter(s => s.start >= from);
  if (f.src) S = S.filter(s => s.src === f.src); if (f.ch) S = S.filter(s => s.ch === f.ch); if (f.dev) S = S.filter(s => s.device === f.dev);
  if (f.country) S = S.filter(s => s.country === f.country); if (f.type) S = S.filter(s => (f.type === 'new') === s.newv); if (f.conv) S = S.filter(s => s.conv.length);
  if (f.q) S = S.filter(s => [s.vid, s.city, s.country, s.src, s.ref, s.camp, s.os, s.br, ...s.pages.map(p => p.path), ...s.events.map(e => e.label)].join(' ').toLowerCase().includes(f.q));
  const off = Math.max(0, +q.get('offset') || 0), lim = Math.min(200, Math.max(1, +q.get('limit') || 50));
  return { total: S.length, items: S.slice(off, off + lim).map(summary) };
}
function sessionDetail(sid) {
  const all = allSessions(), s = all.find(x => x.sid === sid); if (!s) return null;
  const hist = all.filter(x => x.vid && x.vid === s.vid);
  const first = hist.length ? hist[hist.length - 1].start : s.start;
  return { session: Object.assign({}, s, { conv: s.conv }), visitor: { vid: s.vid, sessions: hist.length, first, pageviews: hist.reduce((a, x) => a + x.pages.length, 0), time: hist.reduce((a, x) => a + x.dur, 0),
    history: hist.slice(0, 30).map(summary), leads: leads.filter(l => l.vid && l.vid === s.vid), bookings: bookings.filter(b => b.vid && b.vid === s.vid) } };
}
function liveNow() {
  const now = Date.now(), all = allSessions().filter(s => s.live);
  return { now, items: all.map(s => Object.assign(summary(s), { last: (LIVE.get(s.sid) || {}).at || s.end, onSite: now - s.start })) };
}
const csvCell = v => { let s = Array.isArray(v) ? v.join(' | ') : v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"' };
function toCSV(rows, cols) { return '﻿' + cols.join(',') + '\n' + rows.map(r => cols.map(c => csvCell(c === 'at' ? new Date(r.at).toISOString() : r[c])).join(',')).join('\n') }

/* ---------------- admin API ---------------- */
async function admin(req, res, url) {
  const p = url.pathname;
  if (p === '/api/admin/login' && req.method === 'POST') {
    const ip = ipOf(req);
    if (limited('login:' + ip, 6, 15 * 60e3)) return send(res, 429, { ok: false, error: 'locked' });
    if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return send(res, 503, { ok: false, error: 'not_configured' });
    const b = await readBody(req, 4096);
    const ok = eqSafe(str(b.email, 200).toLowerCase(), ADMIN_EMAIL) & eqSafe(String(b.password || ''), ADMIN_PASSWORD);
    if (!ok) { await new Promise(r => setTimeout(r, 600)); return send(res, 401, { ok: false, error: 'invalid' }) }
    return send(res, 200, { ok: true }, { 'Set-Cookie': `pw_admin=${makeSession()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure(req) ? '; Secure' : ''}` });
  }
  if (p === '/api/admin/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': `pw_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure(req) ? '; Secure' : ''}` });
  if (!authed(req)) return send(res, 401, { ok: false, error: 'auth' });
  if (req.method !== 'GET' && (req.headers['x-pw'] !== '1')) return send(res, 403, { ok: false });   // CSRF guard: custom header only same-origin JS can send
  if (p === '/api/admin/me') return send(res, 200, { ok: true, email: ADMIN_EMAIL });
  if (p === '/api/admin/stats') return send(res, 200, stats(Math.min(365, Math.max(1, +url.searchParams.get('days') || 30))));
  if (p === '/api/admin/sessions') return send(res, 200, sessionsList(url.searchParams));
  if (p === '/api/admin/live') return send(res, 200, liveNow());
  if (p.startsWith('/api/admin/session/')) { const d = sessionDetail(decodeURIComponent(p.slice(19))); return d ? send(res, 200, d) : send(res, 404, { ok: false }) }
  if (p === '/api/admin/export/sessions.csv') { const days = Math.min(365, Math.max(1, +url.searchParams.get('days') || 30)), from = Date.now() - days * 864e5;
    const rows = allSessions().filter(x => x.start >= from).map(x => Object.assign(summary(x), { at: x.start, durSec: Math.round(x.dur / 1000), pages: x.pages.map(pp => pp.path).join(' > '), events: x.events.map(e => e.name + (e.label ? ':' + e.label : '')).join(' | ') }));
    return send(res, 200, toCSV(rows, ['at', 'vid', 'src', 'ch', 'app', 'ref', 'camp', 'country', 'city', 'device', 'os', 'br', 'lang', 'newv', 'n', 'durSec', 'pages', 'events', 'conv']), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="palentweb-visitors.csv"' }) }
  if (p === '/api/admin/leads' && req.method === 'GET') return send(res, 200, { items: leads });
  if (p === '/api/admin/bookings' && req.method === 'GET') return send(res, 200, { items: bookings });
  if (p === '/api/admin/export/leads.csv') return send(res, 200, toCSV(leads, ['at', 'status', 'name', 'phone', 'email', 'country', 'field', 'services', 'pkg', 'msg', 'src', 'note']), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="palentweb-leads.csv"' });
  if (p === '/api/admin/export/bookings.csv') return send(res, 200, toCSV(bookings, ['at', 'status', 'date', 'time', 'tz', 'name', 'phone', 'src', 'note']), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="palentweb-bookings.csv"' });
  const m = p.match(/^\/api\/admin\/(leads|bookings)\/([a-z0-9]+)$/);
  if (m) {
    const list = m[1] === 'leads' ? leads : bookings, save = m[1] === 'leads' ? saveLeads : saveBookings, allowed = m[1] === 'leads' ? STATUS_L : STATUS_B;
    const i = list.findIndex(x => x.id === m[2]); if (i < 0) return send(res, 404, { ok: false });
    if (req.method === 'PATCH') { const b = await readBody(req, 8192); if (b.status && allowed.includes(b.status)) list[i].status = b.status; if (typeof b.note === 'string') list[i].note = str(b.note, 1000); list[i].upd = Date.now(); save(); return send(res, 200, { ok: true, item: list[i] }) }
    if (req.method === 'DELETE') { list.splice(i, 1); save(); return send(res, 200, { ok: true }) }
  }
  return send(res, 404, { ok: false });
}

/* ---------------- static ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json' };
const zlib = require('zlib');
const GZIP_EXT = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.xml', '.webmanifest']);
const GZ_CACHE = new Map();
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' };
function serveFile(req, res, file, extra = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found', BASE_HEADERS);
    const ext = path.extname(file).toLowerCase(), etag = `"${st.size}-${st.mtimeMs | 0}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, Object.assign({ ETag: etag }, BASE_HEADERS)); return res.end() }
    const h = Object.assign({ 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, ETag: etag, 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400' }, BASE_HEADERS, extra);
    if (GZIP_EXT.has(ext) && st.size > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const key = file + etag; let gz = GZ_CACHE.get(key);
      if (!gz) { try { gz = zlib.gzipSync(fs.readFileSync(file), { level: 9 }); GZ_CACHE.set(key, gz) } catch (e) { gz = null } }
      if (gz) { h['Content-Encoding'] = 'gzip'; h['Content-Length'] = gz.length; h.Vary = 'Accept-Encoding'; res.writeHead(200, h); return res.end(req.method === 'HEAD' ? undefined : gz) }
    }
    res.writeHead(200, h); if (req.method === 'HEAD') return res.end(); fs.createReadStream(file).pipe(res);
  });
}


/* index.html with the analytics script added (no need to edit index.html) */
const TRACKER = String.raw`(function () {
  'use strict';
  if (window.__pwt) return; window.__pwt = 1;
  var EP = '/api/track';
  function ids() { try { return { vid: localStorage.getItem('pw-vid') || '', sid: sessionStorage.getItem('pw-sid') || '' } } catch (e) { return { vid: '', sid: '' } } }
  function post(o, beacon) {
    var id = ids(); if (!id.sid) return; o.vid = id.vid; o.sid = id.sid; var body = JSON.stringify(o);
    if (beacon && navigator.sendBeacon) { try { if (navigator.sendBeacon(EP, new Blob([body], { type: 'application/json' }))) return } catch (e) {} }
    try { fetch(EP, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {}) } catch (e) {}
  }
  function curPath() { var h = location.hash; return h && h.indexOf('#/') === 0 ? h.split('?')[0] : '#/home' }
  function appOf(ua) {
    var A = [[/Instagram/, 'Instagram'], [/FBAN\/Messenger|MessengerForiOS|FB_IAB\/Orca/, 'Messenger'], [/FBAN|FBAV|FB_IAB|FBIOS|FB4A/, 'Facebook'], [/musical_ly|Bytedance|BytedanceWebview|TikTok|trill_/i, 'TikTok'],
      [/Snapchat/, 'Snapchat'], [/LinkedInApp/, 'LinkedIn'], [/Twitter|TwitterAndroid/, 'X (Twitter)'], [/Telegram/, 'Telegram'], [/WhatsApp/, 'WhatsApp'], [/Pinterest/, 'Pinterest'], [/Threads|Barcelona/, 'Threads'], [/ Line\//, 'LINE'], [/GSA\//, 'Google']];
    for (var i = 0; i < A.length; i++) if (A[i][0].test(ua)) return A[i][1];
    return '';
  }
  var page = null, vis = document.visibilityState === 'visible';
  function newPage() { page = { path: curPath(), acc: 0, since: vis ? Date.now() : 0, scroll: scrollPct() } }
  function scrollPct() { var d = document.documentElement, h = Math.max(d.scrollHeight, document.body ? document.body.scrollHeight : 0), y = (window.scrollY || d.scrollTop) + innerHeight; return h ? Math.min(100, Math.round(y / h * 100)) : 0 }
  function flush(beacon) {
    if (!page) return; var dur = page.acc + (page.since ? Date.now() - page.since : 0);
    if (dur > 300) post({ t: 'leave', path: page.path, dur: dur, scroll: page.scroll }, beacon);
    page.acc = 0; page.since = vis ? Date.now() : 0;
  }
  function start() {
    var q = new URLSearchParams(location.search), c = navigator.connection || {};
    post({ t: 'meta', app: appOf(navigator.userAgent || ''), sw: screen.width, sh: screen.height, vw: innerWidth, dpr: window.devicePixelRatio || 1, conn: c.effectiveType || '',
      medium: q.get('utm_medium') || '', term: q.get('utm_term') || '', content: q.get('utm_content') || '', ref: document.referrer || '' });
    newPage();
    addEventListener('scroll', function () { if (page) { var p = scrollPct(); if (p > page.scroll) page.scroll = p } }, { passive: true });
    addEventListener('hashchange', function () { if (curPath() === (page && page.path)) return; flush(false); setTimeout(newPage, 60) });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { flush(true); vis = false; if (page) page.since = 0 }
      else { vis = true; if (page) page.since = Date.now(); post({ t: 'ping', path: curPath() }) }
    });
    addEventListener('pagehide', function () { flush(true) });
    setInterval(function () { if (vis) post({ t: 'ping', path: curPath() }) }, 20000);
    document.addEventListener('click', function (e) {
      var el = e.target && e.target.closest ? e.target.closest('a,button,[role="button"]') : null; if (!el) return;
      var href = el.getAttribute('href') || '', txt = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60), name = '', label = txt;
      if (/wa\.me|whatsapp/i.test(href)) name = 'whatsapp';
      else if (/^tel:/i.test(href)) { name = 'call'; label = href.slice(4) }
      else if (/^mailto:/i.test(href)) { name = 'email'; label = href.slice(7) }
      else if (/instagram\.com|facebook\.com|tiktok\.com|youtube\.com|linkedin\.com|x\.com|twitter\.com|snapchat\.com|t\.me/i.test(href)) { name = 'social'; try { label = new URL(href, location.href).hostname.replace(/^www\./, '') } catch (er) {} }
      else if (/^https?:/i.test(href)) { try { var u = new URL(href); if (u.hostname !== location.hostname) { name = 'outbound'; label = u.hostname.replace(/^www\./, '') } } catch (er) {} }
      if (!name && /ابدأ|احجز|اطلب|استشار|تواصل|ابعت|أرسل|إرسال|اشترك|start|book|order|consult|contact|send|submit|get started|quote|subscribe/i.test(txt)) name = 'cta';
      if (!name && /عربي|EN$|^EN\b|English/i.test(txt) && txt.length < 12) name = 'lang';
      if (name) post({ t: 'event', name: name, label: label, path: curPath() });
    }, true);
    document.addEventListener('submit', function (e) { var f = e.target; post({ t: 'event', name: 'form', label: (f && (f.id || f.getAttribute('name') || f.getAttribute('aria-label'))) || 'form', path: curPath() }) }, true);
  }
  var tries = 0;
  (function wait() { if (ids().sid) return start(); if (++tries < 40) setTimeout(wait, 500) })();
})();
`;
let IDX = { m: 0, raw: null, gz: null, etag: '' };
function serveIndex(req, res) {
  const f = path.join(PUB, 'index.html');
  fs.stat(f, (err, st) => {
    if (err) return send(res, 404, 'Not found', BASE_HEADERS);
    if (IDX.m !== st.mtimeMs || !IDX.raw) {
      let html = fs.readFileSync(f, 'utf8'); const tag = '<script src="/pw-t.js" defer></script>';
      html = html.includes('</body>') ? html.replace('</body>', tag + '</body>') : html + tag;
      IDX = { m: st.mtimeMs, raw: Buffer.from(html), gz: zlib.gzipSync(html, { level: 9 }), etag: `"i${st.size}-${st.mtimeMs | 0}-t2"` };
    }
    if (req.headers['if-none-match'] === IDX.etag) { res.writeHead(304, Object.assign({ ETag: IDX.etag }, BASE_HEADERS)); return res.end() }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), body = gz ? IDX.gz : IDX.raw;
    const h = Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, ETag: IDX.etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' }, BASE_HEADERS);
    if (gz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
  });
}

/* ---------------- router ---------------- */
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const p = url.pathname;
  try {
    if (req.method === 'OPTIONS' && p.startsWith('/api/')) { res.writeHead(204, corsHeaders(req)); return res.end() }
    if (p === '/api/health') return send(res, 200, { ok: true, admin: !!(ADMIN_EMAIL && ADMIN_PASSWORD) }, corsHeaders(req));
    if (p === '/api/track' && req.method === 'POST') return await track(req, res);
    if (p === '/pw-t.js') return send(res, 200, TRACKER, Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, BASE_HEADERS));
    if (p === '/api/lead' && req.method === 'POST') return await addLead(req, res);
    if (p === '/api/booking' && req.method === 'POST') return await addBooking(req, res);
    if (p.startsWith('/api/admin/')) return await admin(req, res, url);
    if (p.startsWith('/api/')) return send(res, 404, { ok: false });
    if (p === '/admin' || p === '/admin/') return serveFile(req, res, path.join(__dirname, 'admin', 'admin.html'), { 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex, nofollow' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    let rel = decodeURIComponent(p); if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(PUB, rel));
    if (!file.startsWith(PUB + path.sep)) return send(res, 403, 'Forbidden');
    if (file === path.join(PUB, 'index.html') || (!path.extname(file) && !fs.existsSync(file))) return serveIndex(req, res);
    return serveFile(req, res, file);
  } catch (e) {
    const code = e && e.code && Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) console.error(e);
    if (!res.headersSent) send(res, code, { ok: false });
  }
}).listen(PORT, () => console.log(`[palentweb] listening on :${PORT}`));
