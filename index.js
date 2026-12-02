'use strict';
/**
 * Cmz Movie Bot - WhatsApp bot (Baileys) for distributing films.
 * API: CineVibes (api.chamindu.site) -> CineSubz + SinhalaSub
 * Sections: 0 supervisor | 1 config+logging | 2 session (MEGA) | 3 API layer |
 *           4 helpers | 5 request flow + queue | 6 commands | 7 protection |
 *           8 schedulers | 9 connection
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
process.env.TZ = process.env.TZ || 'Asia/Colombo';

// ============================================================================
// 0. SUPERVISOR - parent process restarts the bot if it ever exits/crashes.
// ============================================================================
if (!process.env.__CMZ_CHILD) {
  const { spawn } = require('child_process');
  let stopping = false, child;
  const run = () => {
    child = spawn(process.execPath, [__filename], { stdio: 'inherit', env: { ...process.env, __CMZ_CHILD: '1' } });
    child.on('exit', (code, sig) => {
      if (stopping) return process.exit(0);
      console.log(`[supervisor] bot exited (${code ?? sig}), restarting in 3s...`);
      setTimeout(run, 3000);
    });
  };
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stopping = true; if (child) child.kill(s); setTimeout(() => process.exit(0), 2000); });
  run();
  return; // parent does nothing else
}

const http = require('http');
const axios = require('axios');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const db = require('./db');
const {
  default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

// ============================================================================
// 1. CONFIG + LOGGING + ANTI-CRASH
// ============================================================================
const OWNER = (process.env.OWNER_NUMBER || '94761021289').replace(/\D/g, '');
const PREFIX = process.env.PREFIX || '!';
const BOT_NAME = process.env.BOT_NAME || 'Cmz Movie Bot';
const BASE_URL = (process.env.BASE_URL || 'https://api.chamindu.site').replace(/\/+$/, '');
const TZ = process.env.TZ;
const SESSION_DIR = path.join(db.DATA_DIR, 'session');
const TMP_DIR = path.join(db.DATA_DIR, 'tmp');
const START_TIME = Date.now();
const SESSION_TTL = 5 * 60 * 1000; // user has 5 min to answer number prompts
fs.mkdirSync(TMP_DIR, { recursive: true });

const logErr = (where, e) => {
  const line = `[${new Date().toISOString()}] ${where}: ${e?.stack || e?.message || e}\n`;
  console.error(line);
  try { fs.appendFileSync(path.join(db.DATA_DIR, 'error.log'), line); } catch {}
};
process.on('uncaughtException', (e) => logErr('uncaughtException', e));
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e));
const safe = (name, fn) => async (...a) => { try { await fn(...a); } catch (e) { logErr(name, e); } };

db.init();
const S = () => db.settings;
const apiKey = () => S().apiKey || process.env.API_KEY || '';

// Seed the default collections once: CineSubz (with resolve) + SinhalaSub (direct links).
// URL templates support {query} {slug} {url} {api_key}
if (!db.getSites().length) {
  db.addSite({
    name: 'CineSubz',
    infoApi:    `${BASE_URL}/api/v1/movies/cinesubz/search?q={query}&api_key={api_key}`,
    detailApi:  `${BASE_URL}/api/v1/movies/cinesubz/infodl?q={slug}&api_key={api_key}`,
    resolveApi: `${BASE_URL}/api/v1/movies/cinesubz/resolve?url={url}&api_key={api_key}`,
  });
  db.addSite({
    name: 'SinhalaSub',
    infoApi:   `${BASE_URL}/api/v1/movies/sinhalasub/search?q={query}&api_key={api_key}`,
    detailApi: `${BASE_URL}/api/v1/movies/sinhalasub/infodl?q={slug}&api_key={api_key}`,
  });
  console.log('Seeded 2 collections: CineSubz + SinhalaSub');
}

// ============================================================================
// 2. SESSION - MEGA SESSION ID
// ============================================================================
async function prepareSession() {
  const sid = (process.env.SESSION_ID || '').trim();
  if (!sid.startsWith('MEGA_SESSION#')) return false; // QR mode
  if (fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) return true; // already restored
  try {
    const { File } = require('megajs');
    const file = File.fromURL('https://mega.nz/file/' + sid.replace('MEGA_SESSION#', ''));
    await file.loadAttributes();
    const buf = await file.downloadBuffer();
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(path.join(SESSION_DIR, 'creds.json'), buf);
    console.log('Session restored from MEGA (no QR needed).');
    return true;
  } catch (e) { logErr('MEGA download', e); console.log('Could not download session from MEGA -> falling back to QR.'); return false; }
}
async function uploadSessionToMega() {
  try {
    if (!process.env.MEGA_EMAIL || !process.env.MEGA_PASSWORD) { console.log('Set MEGA_EMAIL + MEGA_PASSWORD in .env to auto-upload the session.'); return; }
    const { Storage } = require('megajs');
    const buf = fs.readFileSync(path.join(SESSION_DIR, 'creds.json'));
    const storage = await new Storage({ email: process.env.MEGA_EMAIL, password: process.env.MEGA_PASSWORD, userAgent: 'Mozilla/5.0' }).ready;
    const file = await storage.upload({ name: `cmz-creds-${Date.now()}.json`, allowUploadBuffering: true }, buf).complete;
    const link = await file.link();
    console.log('\n==================== MEGA SESSION ID ====================');
    console.log('MEGA_SESSION#' + link.replace('https://mega.nz/file/', ''));
    console.log('Put this in .env as SESSION_ID=... (keep it SECRET, it is a login key)\n=========================================================\n');
    try { storage.close(); } catch {}
  } catch (e) { logErr('MEGA upload', e); }
}

// ============================================================================
// 3. API LAYER - CineVibes (CineSubz + SinhalaSub)
// ============================================================================
const fill = (tpl, v) => {
  let u = tpl.replace('{api_key}', encodeURIComponent(apiKey()));
  for (const k of ['query', 'id', 'slug', 'url', 'quality'])
    u = u.replace(`{${k}}`, encodeURIComponent(v[k] ?? ''));
  return /^https?:\/\//i.test(u) ? u : 'https://' + u;
};
const http_get = async (url) => (await axios.get(url, { timeout: 25000 })).data;
const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; };
const unwrap = (r) => r?.data?.data ?? r?.data ?? r?.result ?? r;

// ---- Parsers: CineVibes uses { data: [...] } and { data: { downloads: [{quality, link}] } } ----
function parseList(r) {
  const d = unwrap(r);
  const arr = Array.isArray(d) ? d : d?.results || d?.movies || d?.films || d?.items || [];
  return arr.map((x) => ({
    // CineSubz/SinhalaSub return the full movie page URL in "slug" or "url"
    id:    pick(x, ['slug', 'url', 'id', 'film_id', '_id']),
    title: pick(x, ['title', 'name']),
    year:  pick(x, ['year', 'release_year']),
    poster: pick(x, ['poster', 'image', 'thumbnail', 'cover']),
  })).filter((x) => x.id && x.title);
}
const normQ = (s) => { const m = String(s).match(/(480|720|1080)/); return m ? m[1] + 'p' : null; };
function parseLinks(raw) {
  const out = {};
  if (Array.isArray(raw)) for (const l of raw) { const q = normQ(pick(l, ['quality', 'label', 'name', 'resolution']) || ''); const u = typeof l === 'string' ? l : pick(l, ['link', 'url', 'download', 'href']); if (q && u) out[q] = u; }
  else if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) { const q = normQ(k); const u = typeof v === 'string' ? v : pick(v, ['link', 'url', 'download', 'href']); if (q && u) out[q] = u; }
  return out;
}
function parseDetail(r) {
  const d = unwrap(r) || {};
  const genre = pick(d, ['genre', 'genres', 'category']);
  // CineVibes API returns "downloads": [{ quality, link }]
  const dls = pick(d, ['downloads', 'download', 'download_links', 'downloadLinks', 'links', 'dl']) || [];
  const links = {};
  if (Array.isArray(dls)) {
    for (const dl of dls) {
      const q = normQ(pick(dl, ['quality', 'label', 'resolution']) || '');
      const u = pick(dl, ['link', 'url', 'download', 'href']);
      if (q && u) links[q] = u;
    }
  } else if (dls && typeof dls === 'object') {
    Object.assign(links, parseLinks(dls));
  }
  return {
    id:      pick(d, ['slug', 'url', 'id', 'film_id', '_id']),
    title:   pick(d, ['title', 'name']) || 'Unknown',
    year:    pick(d, ['year', 'release_year']),
    poster:  pick(d, ['poster', 'image', 'thumbnail', 'cover']),
    story:   pick(d, ['story', 'overview', 'description', 'plot', 'synopsis']),
    rating:  pick(d, ['rating', 'imdb', 'score']),
    genre:   Array.isArray(genre) ? genre.join(', ') : genre,
    duration: pick(d, ['duration', 'runtime', 'time']),
    links,
  };
}

async function searchSite(site, query) {
  return parseList(await http_get(fill(site.infoApi, { query }))).map((x) => ({ ...x, site: site.name }));
}
async function searchAll(query) {
  const groups = [];
  for (const site of db.getSites()) {
    try { const items = await searchSite(site, query); if (items.length) groups.push({ site: site.name, items }); }
    catch (e) { logErr(`search ${site.name}`, e); }
  }
  return groups;
}
// ONE call to infodl. Everything (details + all links) is kept in memory for the session.
async function getDetail(item) {
  const site = db.getSites().find((s) => s.name === item.site);
  if (!site) throw new Error('site missing');
  const d = parseDetail(await http_get(fill(site.detailApi, { slug: item.id })));
  if (!d.title || d.title === 'Unknown') throw new Error('empty detail');
  return {
    ...d,
    id: d.id || item.id,
    title: d.title === 'Unknown' ? item.title : d.title,
    poster: d.poster || item.poster,
    year: d.year || item.year,
    site: site.name,
  };
}
async function getLink(detail, quality) {
  const raw = detail.links[quality];
  if (!raw) return null;

  // CineSubz: download URLs are zt-links and must be resolved first.
  // SinhalaSub: links are already direct -> skip resolve.
  const site = db.getSites().find((s) => s.name === detail.site);
  const needsResolve = site?.resolveApi && /zt-links|cinesubz\.lk/i.test(raw);
  if (!needsResolve) return raw;

  try {
    const resolved = unwrap(await http_get(fill(site.resolveApi, { url: raw })));
    const direct = typeof resolved === 'string'
      ? resolved
      : pick(resolved, ['url', 'link', 'download']);
    if (direct) { detail.links[quality] = direct; return direct; }
  } catch (e) { logErr('resolve', e); }
  return raw; // fall back to the raw link if resolve fails
}

// ============================================================================
// 4. HELPERS
// ============================================================================
let sock = null;
const num = (j) => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtUptime = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 86400)}d ${Math.floor(s / 3600) % 24}h ${Math.floor(s / 60) % 60}m ${s % 60}s`; };
const fmt12 = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h >= 12 ? 'PM' : 'AM'}`; };
const nowHHMM = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
const validTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

function getText(m) {
  const c = m.message; if (!c) return '';
  const x = c.ephemeralMessage?.message || c.viewOnceMessage?.message || c;
  return x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || '';
}
const getMentions = (m) => { const c = m.message; const x = c?.ephemeralMessage?.message || c || {}; return x.extendedTextMessage?.contextInfo?.mentionedJid || []; };
// Owner check tolerant of @lid ids: looks at every id field Baileys may provide.
function isOwner(m) {
  const k = m.key;
  return [k.participant, k.participantAlt, k.participantPn, k.remoteJid, k.remoteJidAlt].some((j) => j && !String(j).endsWith('@g.us') && num(j) === OWNER);
}

// send() records every group message so it can be auto-deleted later
async function send(jid, content, opts) {
  const m = await sock.sendMessage(jid, content, opts);
  if (m?.key?.id && jid.endsWith('@g.us')) db.trackSent(jid, m.key.id);
  return m;
}
const reply = (m, text, extra = {}) => send(m.key.remoteJid, { text, ...extra }, { quoted: m });
const editMsg = async (jid, key, text) => { try { await sock.sendMessage(jid, { text, edit: key }); } catch {} };

const metaCache = new Map();
async function groupMeta(jid) {
  const c = metaCache.get(jid); if (c && Date.now() - c.t < 60000) return c.m;
  const m = await sock.groupMetadata(jid); metaCache.set(jid, { t: Date.now(), m }); return m;
}
async function isGroupAdmin(jid, user) {
  try { const m = await groupMeta(jid); return m.participants.some((p) => (num(p.id) === num(user) || num(p.phoneNumber) === num(user)) && p.admin); } catch { return false; }
}

function cardText(d, withFrom = true) {
  return [
    withFrom ? `[From: ${d.site}]` : '',
    `🎬 ${d.title}${d.year ? ` (${d.year})` : ''}`,
    d.rating ? `⭐ Rating: ${d.rating}` : '', d.genre ? `🎭 Genre: ${d.genre}` : '',
    d.story ? `📝 Story: ${String(d.story).slice(0, 600)}` : '', d.duration ? `⏰ Duration: ${d.duration}` : '',
  ].filter(Boolean).join('\n');
}
async function sendCard(jid, d, text, extra = {}) {
  if (d.poster) { try { return await send(jid, { image: { url: d.poster }, caption: text, ...extra }); } catch (e) { logErr('poster', e); } }
  return send(jid, { text, ...extra });
}

// ============================================================================
// 5. REQUEST FLOW + QUEUE
// ============================================================================
const sessions = new Map(); // chat|user -> {stage, results|detail, ts}
const queue = []; let running = false;

async function handleRequest(m, chat, sender, text) {
  const uid = num(sender), key = `${chat}|${uid}`;
  if (db.data.closed) return reply(m, `Group closed bro, open at ${fmt12(S().openTime)}`);

  const sess = sessions.get(key);
  if (/^\d{1,2}$/.test(text) && sess && Date.now() - sess.ts < SESSION_TTL) {
    return sess.stage === 'select' ? pickFilm(m, chat, sender, key, sess, +text) : pickQuality(m, chat, sender, key, sess, +text);
  }
  if (text.length < 2 || text.length > 100) return;
  if (db.getCount(chat, uid) >= S().dailyLimit) return reply(m, 'Bro, today limit over. Try tomorrow ❤️', { mentions: [sender] });
  if (S().antispam && spamHit(uid, 'req')) return spamPunish(m, chat, sender);

  db.stat('request', { user: uid });
  let groupsFound;
  try { groupsFound = await searchAll(text); } catch (e) { logErr('search', e); return reply(m, 'API error bro 🥺 Try again later'); }

  if (!groupsFound.length) {
    // suggestions: search again with the longest word, plus matches from the uploaded cache
    const sugg = new Set(db.searchCache(text.split(/\s+/)[0]).map((x) => x.title));
    const word = text.split(/\s+/).sort((a, b) => b.length - a.length)[0];
    if (word && word.toLowerCase() !== text.toLowerCase()) { try { (await searchAll(word)).forEach((g) => g.items.slice(0, 5).forEach((i) => sugg.add(i.title))); } catch {} }
    let msg = 'Sorry bro, film eka hambune na 🥺 Try another name';
    if (sugg.size) msg += '\n\nDid you mean 👇\n' + [...sugg].slice(0, 5).map((t) => `• ${t}`).join('\n');
    return reply(m, msg);
  }
  let n = 0; const flat = []; let out = '';
  for (const g of groupsFound) {
    out += `--- 🎬 From ${g.site} ---\n`;
    for (const it of g.items.slice(0, 10)) { n++; flat.push(it); out += `${n}. ${it.title}${it.year ? ` (${it.year})` : ''}\n`; }
    out += '\n';
  }
  sessions.set(key, { stage: 'select', results: flat, ts: Date.now() });
  await reply(m, out + 'Number eka reply karanna bro 👇');
}

async function pickFilm(m, chat, sender, key, sess, n) {
  const item = sess.results[n - 1];
  if (!item) return reply(m, 'Invalid number bro 🥺');
  let detail;
  try { detail = await getDetail(item); } catch (e) { logErr('detail', e); sessions.delete(key); return reply(m, 'Film details ganna beri una bro 🥺 Try again'); }
  sessions.set(key, { stage: 'quality', detail, ts: Date.now() }); // saved ONCE: details + all links
  await sendCard(chat, detail, cardText(detail), { mentions: [] });
  await send(chat, { text: 'Quality eka thoranna bro 👇\n1. 480p\n2. 720p\n3. 1080p' });
}

async function pickQuality(m, chat, sender, key, sess, n) {
  const quality = { 1: '480p', 2: '720p', 3: '1080p' }[n];
  if (!quality) return reply(m, 'Invalid number bro. 1, 2 or 3 🥺');
  const uid = num(sender);
  if (db.getCount(chat, uid) >= S().dailyLimit) { sessions.delete(key); return reply(m, 'Bro, today limit over. Try tomorrow ❤️', { mentions: [sender] }); }
  const movieJid = db.pairFor(chat);
  if (!movieJid) { sessions.delete(key); return reply(m, 'Movie Group ekak set karala na bro. Owner ta kiyanna 🥺'); }
  let link;
  try { link = await getLink(sess.detail, quality); } catch (e) { logErr('getLink', e); }
  if (!link) return reply(m, `${quality} eka me film ekata na bro 🥺 Wena quality ekak thoranna`);

  sessions.delete(key);
  db.incCount(chat, uid); // reserve the slot now (refunded if the job fails)
  queue.push({ chat, sender, movieJid, detail: sess.detail, quality, link, m });
  const pos = queue.length + (running ? 1 : 0);
  if (pos > 1) await reply(m, `Bro, oyage request eka Queue eke thiyenawa. Position: ${pos} ⏳`, { mentions: [sender] });
  runQueue();
}

async function runQueue() {
  if (running) return; running = true;
  while (queue.length) { const job = queue.shift(); try { await processJob(job); } catch (e) { logErr('job', e); } }
  running = false;
}

async function downloadFile(url, dest, onProgress) {
  const res = await axios.get(url, { responseType: 'stream', timeout: 0, maxRedirects: 5 });
  const total = +res.headers['content-length'] || 0; let got = 0, last = 0;
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(dest);
    res.data.on('data', (c) => { got += c.length; if (total && Date.now() - last > 4000) { last = Date.now(); onProgress(Math.floor((got / total) * 100)); } });
    res.data.on('error', reject); w.on('error', reject); w.on('finish', resolve); res.data.pipe(w);
  });
  if (total && got < total) throw new Error('incomplete download');
}

async function processJob(job) {
  const { chat, sender, movieJid, detail, quality, link, m } = job;
  const tag = `@${num(sender)}`, mentions = [sender];
  const cacheKey = `${detail.site}|${detail.id}|${quality}`;
  const tmp = path.join(TMP_DIR, `${Date.now()}-${String(detail.id).replace(/\W/g, '').slice(-20)}-${quality}.mp4`);
  let pm;
  try {
    // C) already uploaded? -> do NOT download again
    if (db.getCache(cacheKey)) {
      await send(movieJid, { text: `Me film eka kalin upload karala thiyenne bro ✅\n🎬 ${detail.title} (${quality})\nRequested by ${tag}`, mentions });
      await send(chat, { text: `${tag} film eka Movie Group eke thiyenawa bro ✅`, mentions });
      return db.stat('upload', { title: detail.title });
    }
    pm = await send(chat, { text: 'Downloading... 0% ⏳' }, { quoted: m });
    let ok = false;
    for (let attempt = 0; attempt <= 2 && !ok; attempt++) { // 1 try + 2 auto retries
      try {
        await downloadFile(link, tmp, (p) => editMsg(chat, pm.key, `Downloading... ${p}% ⏳`));
        ok = true;
      } catch (e) {
        logErr(`download attempt ${attempt + 1}`, e);
        if (attempt < 2) await editMsg(chat, pm.key, `Download failed, retrying (${attempt + 1}/2)... 🔁`);
      }
    }
    if (!ok) { db.decCount(chat, num(sender)); return editMsg(chat, pm.key, 'Download failed bro 🥺 Try again'); }

    await editMsg(chat, pm.key, 'Downloading... 100% ✅');
    const cardMsg = await sendCard(movieJid, detail, `${cardText(detail)}\n\n📥 Quality: ${quality}\nRequested by ${tag}`, { mentions });
    await editMsg(chat, pm.key, 'Uploading to Movie Group... 50% 🚀');
    await sleep(500); await editMsg(chat, pm.key, 'Uploading to Movie Group... 80% 🚀');
    const fileName = `${detail.title} (${detail.year || 'film'}) ${quality}.mp4`.replace(/[\\/:*?"<>|]/g, '');
    const docMsg = await send(movieJid, { document: { url: tmp }, mimetype: 'video/mp4', fileName, caption: `🎬 ${detail.title} | ${quality}` });
    db.setCache(cacheKey, { site: detail.site, filmId: detail.id, title: detail.title, year: detail.year, quality, msgId: docMsg?.key?.id, cardId: cardMsg?.key?.id, movieJid, ts: Date.now() });
    db.stat('upload', { title: detail.title });
    await editMsg(chat, pm.key, 'Upload complete 100% ✅ Movie Group eka balanna bro 🎉');
  } catch (e) {
    logErr('processJob', e); db.decCount(chat, num(sender));
    if (pm) await editMsg(chat, pm.key, 'Download failed bro 🥺 Try again'); else await send(chat, { text: 'Something went wrong bro 🥺 Try again' });
  } finally { fs.rm(tmp, { force: true }, () => {}); }
}

// Movie group: user types a film name -> answer from the upload cache
async function handleMovieGroupText(m, chat, text) {
  if (text.length < 3 || text.length > 80) return;
  const hits = db.searchCache(text).slice(0, 5);
  if (!hits.length) return;
  await reply(m, 'Me film eka thiyenawa bro ✅\n' + hits.map((h) => `🎬 ${h.title}${h.year ? ` (${h.year})` : ''} - ${h.qualities.join(', ')}`).join('\n') + '\n\nScroll up karala balanna 👆');
}

// ============================================================================
// 6. COMMANDS
// ============================================================================
async function resolveJidArg(m, arg) {
  if (arg && arg.includes('@g.us')) return arg;
  if (!arg && m.key.remoteJid.endsWith('@g.us')) return m.key.remoteJid;
  return null;
}
async function listGroupsText() {
  const line = async (j) => { let n = ''; try { n = (await groupMeta(j)).subject; } catch {} return `• ${n || '(unknown)'}\n  ${j}`; };
  const rq = await Promise.all(db.groups('request').map(line)), mv = await Promise.all(db.groups('movie').map(line));
  const pairs = Object.entries(db.data.pairs).map(([a, b]) => `${a} ➜ ${b}`);
  return `📥 *Request Groups (${rq.length})*\n${rq.join('\n') || '-'}\n\n🎞 *Movie Groups (${mv.length})*\n${mv.join('\n') || '-'}${pairs.length ? `\n\n🔗 *Pairs*\n${pairs.join('\n')}` : ''}`;
}
const onoff = (v) => (v ? 'ON ✅' : 'OFF ❌');
function settingsText() {
  const s = S();
  return `⚙️ *${BOT_NAME} Settings*\n\n` +
    `dailylimit: ${s.dailyLimit}\nopentime: ${s.openTime}\nclosetime: ${s.closeTime}\nautoclose: ${onoff(s.autoClose)}\n` +
    `autodelete: ${onoff(s.autoDelete)}\nautodeletetime: ${s.autoDeleteHours}h\nautodeletemovie: ${onoff(s.autoDeleteMovie)}\n` +
    `antilink: ${onoff(s.antilink)}\nantibadword: ${onoff(s.antibadword)}\nantispam: ${onoff(s.antispam)}\nwelcome: ${onoff(s.welcome)}\n` +
    `apikey: ${apiKey() ? '••••' + apiKey().slice(-3) : 'not set'}\nbadwords: ${s.badWords.length}\n\n` +
    `Change: ${PREFIX}apply <setting> <value>\nExample: ${PREFIX}apply dailylimit 5\n${PREFIX}apply closetime 23:00\n${PREFIX}apply addbadword <word> | delbadword <word>\n${PREFIX}apply apikey <key>`;
}
function applySetting(key, val) {
  const s = S(); const b = (v) => { v = String(v).toLowerCase(); return v === 'on' ? true : v === 'off' ? false : null; };
  switch (key) {
    case 'dailylimit': if (!(+val > 0)) return 'Number ekak denna bro'; s.dailyLimit = +val; break;
    case 'opentime': if (!validTime(val)) return 'Format HH:MM (24h) eg 07:00'; s.openTime = val; break;
    case 'closetime': if (!validTime(val)) return 'Format HH:MM (24h) eg 23:00'; s.closeTime = val; break;
    case 'autodeletetime': if (!(+val > 0)) return 'Hours number ekak denna bro'; s.autoDeleteHours = +val; break;
    case 'autoclose': case 'autodelete': case 'autodeletemovie': case 'antilink': case 'antibadword': case 'antispam': case 'welcome': {
      if (b(val) === null) return 'Use on / off';
      const map = { autoclose: 'autoClose', autodelete: 'autoDelete', autodeletemovie: 'autoDeleteMovie', antilink: 'antilink', antibadword: 'antibadword', antispam: 'antispam', welcome: 'welcome' };
      s[map[key]] = b(val); break;
    }
    case 'apikey': if (!val) return 'Give the key'; s.apiKey = val; break;
    case 'addbadword': if (!val) return 'Give a word'; if (!s.badWords.includes(val.toLowerCase())) s.badWords.push(val.toLowerCase()); break;
    case 'delbadword': s.badWords = s.badWords.filter((w) => w !== (val || '').toLowerCase()); break;
    default: return null;
  }
  db.save(); return true;
}

async function setGroupsClosed(closed, announce = true) {
  db.data.closed = closed; db.save();
  for (const jid of db.groups('request')) {
    try {
      await sock.groupSettingUpdate(jid, closed ? 'announcement' : 'not_announcement'); // needs bot = admin
      if (announce) await send(jid, { text: closed ? `🔒 Group closed bro. Open at ${fmt12(S().openTime)}` : '🔓 Group open bro! Film name eka type karanna 🎬' });
    } catch (e) { logErr('group open/close ' + jid, e); }
  }
}

const COMMANDS = {
  alive: { run: (m) => reply(m, `${BOT_NAME} Alive ✅ | Uptime: ${fmtUptime(Date.now() - START_TIME)}`) },
  ping: { run: async (m) => { const t = Date.now(); const r = await reply(m, 'Pinging...'); await editMsg(m.key.remoteJid, r.key, `🏓 Pong! ${Date.now() - t} ms`); } },
  help: { run: (m) => reply(m, helpText()) },
  menu: { run: (m) => reply(m, `🎬 *${BOT_NAME}*\n\n1️⃣ Request Group eke film name eka type karanna\n2️⃣ Result list eken number eka reply karanna\n3️⃣ Quality (1/2/3) thoranna\n4️⃣ Film eka Movie Group ekata upload wenawa ✅\n\nDaily limit: ${S().dailyLimit} films per group.`) },

  addreq: { owner: 1, run: async (m, a) => { const j = await resolveJidArg(m, a[0]); if (!j) return reply(m, `Usage: ${PREFIX}addreq <JID> (or send inside the group)`); await reply(m, db.addGroup('request', j) ? `Request Group added ✅\n${j}` : 'Already added'); } },
  addmovie: { owner: 1, run: async (m, a) => { const j = await resolveJidArg(m, a[0]); if (!j) return reply(m, `Usage: ${PREFIX}addmovie <JID> (or send inside the group)`); await reply(m, db.addGroup('movie', j) ? `Movie Group added ✅\n${j}` : 'Already added'); } },
  removereq: { owner: 1, run: async (m, a) => { const j = await resolveJidArg(m, a[0]); if (!j) return reply(m, `Usage: ${PREFIX}removereq <JID>`); await reply(m, db.removeGroup('request', j) ? 'Request Group removed ✅' : 'Not found'); } },
  removemovie: { owner: 1, run: async (m, a) => { const j = await resolveJidArg(m, a[0]); if (!j) return reply(m, `Usage: ${PREFIX}removemovie <JID>`); await reply(m, db.removeGroup('movie', j) ? 'Movie Group removed ✅' : 'Not found'); } },
  pair: { owner: 1, run: async (m, a) => { if (!a[0]?.includes('@g.us') || !a[1]?.includes('@g.us')) return reply(m, `Usage: ${PREFIX}pair <RequestJID> <MovieJID>`); db.setPair(a[0], a[1]); await reply(m, 'Paired ✅'); } },
  listgroups: { owner: 1, run: async (m) => reply(m, await listGroupsText()) },

  addsite: { owner: 1, run: (m, a) => { if (a.length < 3) return reply(m, `Usage: ${PREFIX}addsite <Name> <InfoAPI> <DetailAndDlAPI>\nUse placeholders {query} {slug} {api_key}\nUse _ for spaces in Name.`); db.addSite({ name: a[0].replace(/_/g, ' '), infoApi: a[1], detailApi: a[2] }); return reply(m, `Collection "${a[0].replace(/_/g, ' ')}" added ✅`); } },
  removesite: { owner: 1, run: (m, a) => reply(m, db.removeSite((a[0] || '').replace(/_/g, ' ')) ? 'Removed ✅' : 'Not found') },
  listsites: { owner: 1, run: (m) => reply(m, '🎞 *Collections*\n' + db.getSites().map((s, i) => `${i + 1}. ${s.name}\n   info: ${s.infoApi.replace(/api_key=[^&]*/, 'api_key=***')}\n   detail: ${s.detailApi.replace(/api_key=[^&]*/, 'api_key=***')}${s.resolveApi ? '\n   resolve: yes' : ''}`).join('\n')) },

  close: { owner: 1, run: async (m) => { await setGroupsClosed(true); await reply(m, 'Request Groups closed 🔒'); } },
  open: { owner: 1, run: async (m) => { await setGroupsClosed(false); await reply(m, 'Request Groups opened 🔓'); } },

  restart: { owner: 1, run: async (m) => { await reply(m, `Restarting ${BOT_NAME}...`); db.saveNow(); setTimeout(() => process.exit(0), 1500); } }, // supervisor relaunches us
  broadcast: { owner: 1, run: async (m, a, raw) => {
    if (!raw) return reply(m, `Usage: ${PREFIX}broadcast <message>`);
    const all = [...new Set([...db.groups('request'), ...db.groups('movie')])]; let ok = 0;
    for (const j of all) { try { await send(j, { text: `📢 *Broadcast*\n\n${raw}` }); ok++; await sleep(1200); } catch (e) { logErr('broadcast ' + j, e); } }
    await reply(m, `Broadcast sent to ${ok} groups`);
  } },
  jid: { owner: 1, run: async (m) => {
    const chat = m.key.remoteJid;
    if (chat.endsWith('@g.us')) { let n = ''; try { n = (await groupMeta(chat)).subject; } catch {} return reply(m, `Group JID: ${chat}\nGroup Name: ${n}`); }
    return reply(m, `Your JID: ${chat}`);
  } },
  stats: { owner: 1, run: (m) => {
    const st = db.getStats(); const top = Object.entries(st.films).sort((a, b) => b[1] - a[1])[0];
    return reply(m, `📊 *Today's Stats* (${st.date})\n\nTotal Requests: ${st.requests}\nTotal Uploads: ${st.uploads}\nMost Requested: ${top ? `${top[0]} (${top[1]})` : '-'}\nActive Users: ${Object.keys(st.users).length}\nTotal Groups: ${db.groups('request').length + db.groups('movie').length}`);
  } },
  block: { owner: 1, run: (m, a) => { const n = target(m, a); if (!n) return reply(m, `Usage: ${PREFIX}block <number/@user>`); db.block(n); return reply(m, `Blocked ${n} 🚫`); } },
  unblock: { owner: 1, run: (m, a) => { const n = target(m, a); if (!n) return reply(m, `Usage: ${PREFIX}unblock <number/@user>`); db.unblock(n); return reply(m, `Unblocked ${n} ✅`); } },
  blocklist: { owner: 1, run: (m) => reply(m, db.data.blocked.length ? '🚫 *Blocked*\n' + db.data.blocked.map((n) => `• ${n}`).join('\n') : 'Block list empty') },

  setting: { owner: 1, run: (m) => reply(m, settingsText()) },
  apply: { owner: 1, run: async (m, a) => {
    if (a.length < 1) return reply(m, `Usage: ${PREFIX}apply <setting> <value>`);
    const r = applySetting(a[0].toLowerCase(), a.slice(1).join(' ').trim());
    if (r === null) return reply(m, 'Unknown setting. Send !setting to see the list.');
    return reply(m, r === true ? `Updated ✅ ${a[0]} = ${a.slice(1).join(' ')}` : r);
  } },
  antilink: { owner: 1, run: (m, a) => toggleCmd(m, 'antilink', a[0]) },
  antibadword: { owner: 1, run: (m, a) => toggleCmd(m, 'antibadword', a[0]) },
  antispam: { owner: 1, run: (m, a) => toggleCmd(m, 'antispam', a[0]) },
};
COMMANDS.getjid = COMMANDS.id = COMMANDS.jid;
const toggleCmd = (m, key, v) => { const r = applySetting(key, v || ''); return reply(m, r === true ? `${key} ${onoff(S()[key])}` : r || 'Use on / off'); };
function target(m, a) { const men = getMentions(m)[0]; const n = men ? num(men) : (a[0] || '').replace(/\D/g, ''); return n || null; }
function helpText() {
  return `🎬 *${BOT_NAME}*\n\n*Everyone*\n${PREFIX}alive  ${PREFIX}ping  ${PREFIX}help  ${PREFIX}menu\n\n*Owner*\n${PREFIX}addreq / ${PREFIX}addmovie / ${PREFIX}removereq [JID]\n${PREFIX}pair <ReqJID> <MovieJID>\n${PREFIX}listgroups  ${PREFIX}jid\n${PREFIX}addsite / ${PREFIX}removesite / ${PREFIX}listsites\n${PREFIX}open  ${PREFIX}close\n${PREFIX}broadcast <msg>\n${PREFIX}stats\n${PREFIX}block / ${PREFIX}unblock / ${PREFIX}blocklist\n${PREFIX}setting  ${PREFIX}apply <setting> <value>\n${PREFIX}antilink / ${PREFIX}antibadword / ${PREFIX}antispam on|off\n${PREFIX}restart`;
}

async function runCommand(m, text, owner) {
  const raw = text.slice(PREFIX.length).trim();
  const [name, ...a] = raw.split(/\s+/); const cmd = COMMANDS[(name || '').toLowerCase()];
  if (!cmd || (cmd.owner && !owner)) return; // non-owners get no response on admin commands
  const rest = raw.slice(name.length).trim();
  await cmd.run(m, a, rest);
}

// ============================================================================
// 7. GROUP PROTECTION (antilink / antibadword / antispam)
// ============================================================================
const spamLog = new Map(); // uid -> {msgs:[{t,text}], reqs:[t]}
function spamHit(uid, kind, text) {
  const now = Date.now(); const e = spamLog.get(uid) || { msgs: [], reqs: [] }; spamLog.set(uid, e);
  e.msgs = e.msgs.filter((x) => now - x.t < 60000); e.reqs = e.reqs.filter((t) => now - t < 60000);
  if (kind === 'req') { e.reqs.push(now); return e.reqs.length >= 5; }
  e.msgs.push({ t: now, text }); return e.msgs.filter((x) => x.text === text).length >= 5;
}
async function spamPunish(m, chat, sender) {
  db.tempBlock(num(sender), 10 * 60 * 1000);
  await send(chat, { text: `@${num(sender)} Spam karanna epa bro ⚠️ Minutes 10k block kalaa.`, mentions: [sender] });
}
const LINK_RE = /(https?:\/\/|www\.|chat\.whatsapp\.com\/)\S+/i;
const delMsg = (m) => sock.sendMessage(m.key.remoteJid, { delete: m.key }).catch((e) => logErr('delete msg (is bot admin?)', e));

/** returns true if the message was handled/blocked */
async function protect(m, chat, sender, text) {
  const s = S(); const uid = num(sender);
  if (s.antispam && text && spamHit(uid, 'msg', text)) { await delMsg(m); await spamPunish(m, chat, sender); return true; }
  if (s.antilink && LINK_RE.test(text) && !(await isGroupAdmin(chat, sender))) {
    await delMsg(m); await send(chat, { text: `@${uid} Link danna epa bro ⚠️`, mentions: [sender] }); return true;
  }
  if (s.antibadword && text && s.badWords.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text))) {
    await delMsg(m); const w = db.addWarn(chat, uid);
    if (w >= 3) { db.block(uid); db.resetWarn(chat, uid); await send(chat, { text: `@${uid} warn 3/3 - blocked from the bot 🚫`, mentions: [sender] }); }
    else await send(chat, { text: `@${uid} Bad words danna epa bro ⚠️ (warn ${w}/3)`, mentions: [sender] });
    return true;
  }
  return false;
}

// ============================================================================
// MESSAGE ROUTER
// ============================================================================
const onMessage = safe('onMessage', async (m) => {
  if (!m.message) return;
  const chat = m.key.remoteJid; if (!chat || chat === 'status@broadcast') return;
  const isGroup = chat.endsWith('@g.us');
  const sender = isGroup ? m.key.participant || '' : chat;
  const text = getText(m).trim();
  const isCmd = text.startsWith(PREFIX);
  if (m.key.fromMe && !isCmd) return; // never react to the bot's own messages
  const owner = m.key.fromMe || isOwner(m);
  if (!owner && (db.isBlocked(num(sender)) || db.isTempBlocked(num(sender)))) return;

  const type = isGroup ? db.groupType(chat) : null;
  if (isGroup && type && !owner && !isCmd && (await protect(m, chat, sender, text))) return;
  if (isCmd) return runCommand(m, text, owner);
  if (!isGroup || !type || !text) return;
  if (type === 'request') return handleRequest(m, chat, sender, text);
  return handleMovieGroupText(m, chat, text);
});

const onParticipants = safe('welcome', async (ev) => {
  if (ev.action !== 'add' || !S().welcome || !db.groupType(ev.id)) return;
  for (const p of ev.participants) {
    const jid = typeof p === 'string' ? p : p.id;
    await send(ev.id, { text: `Welcome bro @${num(jid)} ❤️ Film ekak one nam Request Group eke film name eka type karanna 🎬`, mentions: [jid] });
  }
});

// ============================================================================
// 8. SCHEDULERS (every minute): open/close, auto-delete; daily: backup
// ============================================================================
function inClosedWindow(now, open, close) { return close > open ? now >= close || now < open : now >= close && now < open; }
const tick = safe('tick', async () => {
  if (!sock?.user) return;
  const s = S();
  // --- auto close / open (default 11 PM / 7 AM) ---
  if (s.autoClose) {
    const desired = inClosedWindow(nowHHMM(), s.openTime, s.closeTime);
    if (db.data.sched.lastDesired !== desired) { db.data.sched.lastDesired = desired; await setGroupsClosed(desired); }
  }
  // --- auto delete (request groups; movie groups only if enabled) ---
  if (s.autoDelete) {
    for (const r of db.takeDueSent(s.autoDeleteHours * 3600 * 1000)) {
      const t = db.groupType(r.jid);
      if (t === 'request' || (t === 'movie' && s.autoDeleteMovie)) {
        try { await sock.sendMessage(r.jid, { delete: { remoteJid: r.jid, fromMe: true, id: r.id } }); await sleep(400); } catch (e) { logErr('auto-delete', e); }
      }
    }
  }
  db.dropOldSent(14 * 24 * 3600 * 1000);
  // --- daily backup + stale session cleanup ---
  try { db.backup(); } catch (e) { logErr('backup', e); }
  for (const [k, v] of sessions) if (Date.now() - v.ts > SESSION_TTL) sessions.delete(k);
});

// ============================================================================
// 9. CONNECTION (auto-reconnect)
// ============================================================================
let qrMode = false, tickTimer = null;
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  qrMode = !state.creds.registered;
  sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }), browser: [BOT_NAME, 'Chrome', '1.0.0'], markOnlineOnConnect: false, getMessage: async () => undefined });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', ({ messages, type }) => { if (type === 'notify') messages.forEach((m) => onMessage(m)); });
  sock.ev.on('group-participants.update', onParticipants);
  sock.ev.on('connection.update', safe('conn', async ({ connection, lastDisconnect, qr }) => {
    if (qr) { console.log('Scan this QR with WhatsApp > Linked devices:'); qrcode.generate(qr, { small: true }); }
    if (connection === 'open') {
      console.log(`✅ ${BOT_NAME} connected as ${sock.user?.id}`);
      if (qrMode) { qrMode = false; setTimeout(uploadSessionToMega, 5000); } // first QR login -> push session to MEGA
      if (!tickTimer) tickTimer = setInterval(tick, 60 * 1000);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log('Logged out. Deleting session. Get a new SESSION_ID (clear SESSION_ID in .env and scan QR).');
        fs.rmSync(SESSION_DIR, { recursive: true, force: true }); process.exit(1);
      }
      console.log(`Connection closed (${code}). Reconnecting...`);
      setTimeout(() => start().catch((e) => { logErr('reconnect', e); process.exit(1); }), 3000);
    }
  }));
}

// tiny HTTP server so Render/Railway see a healthy web service
http.createServer((_, res) => { res.writeHead(200); res.end(`${BOT_NAME} running | uptime ${fmtUptime(Date.now() - START_TIME)}`); }).listen(process.env.PORT || 3000);

(async () => { await prepareSession(); await start(); })().catch((e) => { logErr('fatal start', e); process.exit(1); });