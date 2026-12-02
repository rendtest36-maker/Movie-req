'use strict';
/**
 * db.js - JSON file database (settings.json + database.json).
 * Every other file talks ONLY to the functions exported here, so to move to
 * MongoDB later you only need to re-implement this file (keep the same exports).
 * Data lives in memory and is flushed to disk (debounced, atomic write).
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || './');
const TZ = process.env.TZ || 'Asia/Colombo';
const DB_FILE = path.join(DATA_DIR, 'database.json');
const SET_FILE = path.join(DATA_DIR, 'settings.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const KEEP_BACKUPS = 7;

const DEFAULT_DB = JSON.parse(fs.readFileSync(path.join(__dirname, 'database.json'), 'utf8'));
const DEFAULT_SET = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));

let data, settings, timer = null;

const clone = (o) => JSON.parse(JSON.stringify(o));
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD

function load(file, def) {
  try {
    if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(def, null, 2)); return clone(def); }
    return { ...clone(def), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    // corrupt file: keep a copy, start fresh so the bot never crashes on boot
    try { fs.renameSync(file, file + '.corrupt-' + Date.now()); } catch {}
    return clone(def);
  }
}
function writeAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function init() { data = load(DB_FILE, DEFAULT_DB); settings = load(SET_FILE, DEFAULT_SET); rollDaily(); saveNow(); }
function saveNow() { try { writeAtomic(DB_FILE, data); writeAtomic(SET_FILE, settings); } catch (e) { console.error('db save error', e); } }
function save() { if (timer) return; timer = setTimeout(() => { timer = null; saveNow(); }, 2000); }

// ---------- daily limit (resets automatically when the date changes = 12 AM) ----------
function rollDaily() {
  const t = today();
  if (data.daily.date !== t) data.daily = { date: t, counts: {} };
  if (data.stats.date !== t) data.stats = { date: t, requests: 0, uploads: 0, films: {}, users: {} };
}
const ck = (g, u) => `${g}|${u}`;
function getCount(g, u) { rollDaily(); return data.daily.counts[ck(g, u)] || 0; }
function incCount(g, u) { rollDaily(); data.daily.counts[ck(g, u)] = getCount(g, u) + 1; save(); }
function decCount(g, u) { rollDaily(); data.daily.counts[ck(g, u)] = Math.max(0, getCount(g, u) - 1); save(); }

// ---------- groups ----------
const listKey = (t) => (t === 'request' ? 'requestGroups' : 'movieGroups');
function groups(t) { return data[listKey(t)]; }
function addGroup(t, jid) { const l = groups(t); if (l.includes(jid)) return false; l.push(jid); save(); return true; }
function removeGroup(t, jid) {
  const l = groups(t); const i = l.indexOf(jid); if (i < 0) return false; l.splice(i, 1);
  delete data.pairs[jid]; for (const k of Object.keys(data.pairs)) if (data.pairs[k] === jid) delete data.pairs[k];
  save(); return true;
}
function setPair(req, mov) { data.pairs[req] = mov; save(); }
function pairFor(req) { return data.pairs[req] || data.movieGroups[0] || null; }
function groupType(jid) { return data.requestGroups.includes(jid) ? 'request' : data.movieGroups.includes(jid) ? 'movie' : null; }

// ---------- sites / collections ----------
function getSites() { return data.sites; }
function addSite(s) { data.sites = data.sites.filter((x) => x.name.toLowerCase() !== s.name.toLowerCase()); data.sites.push(s); save(); }
function removeSite(name) { const n = data.sites.length; data.sites = data.sites.filter((x) => x.name.toLowerCase() !== name.toLowerCase()); save(); return data.sites.length < n; }

// ---------- uploaded cache ----------
function getCache(k) { return data.uploadCache[k]; }
function setCache(k, v) { data.uploadCache[k] = v; save(); }
function searchCache(q) {
  q = q.toLowerCase(); const out = {};
  for (const v of Object.values(data.uploadCache)) {
    if (!v.title.toLowerCase().includes(q)) continue;
    const key = v.site + '|' + v.filmId; (out[key] = out[key] || { title: v.title, year: v.year, qualities: [] }).qualities.push(v.quality);
  }
  return Object.values(out);
}

// ---------- block lists ----------
function isBlocked(n) { return data.blocked.includes(n); }
function block(n) { if (!data.blocked.includes(n)) data.blocked.push(n); save(); }
function unblock(n) { data.blocked = data.blocked.filter((x) => x !== n); save(); }
function tempBlock(n, ms) { data.tempBlocks[n] = Date.now() + ms; save(); }
function isTempBlocked(n) { const t = data.tempBlocks[n]; if (!t) return false; if (t < Date.now()) { delete data.tempBlocks[n]; return false; } return true; }
function addWarn(g, u) { const k = ck(g, u); data.warns[k] = (data.warns[k] || 0) + 1; save(); return data.warns[k]; }
function resetWarn(g, u) { delete data.warns[ck(g, u)]; save(); }

// ---------- stats ----------
function stat(field, extra) {
  rollDaily();
  if (field === 'request') { data.stats.requests++; if (extra?.user) data.stats.users[extra.user] = 1; }
  if (field === 'upload') { data.stats.uploads++; if (extra?.title) data.stats.films[extra.title] = (data.stats.films[extra.title] || 0) + 1; }
  save();
}
function getStats() { rollDaily(); return data.stats; }

// ---------- sent-message tracking for auto-delete ----------
function trackSent(jid, id) { data.sent.push({ jid, id, ts: Date.now() }); save(); }
function takeDueSent(maxAgeMs) {
  const now = Date.now(); const due = [], keep = [];
  for (const r of data.sent) (now - r.ts >= maxAgeMs ? due : keep).push(r);
  if (due.length) { data.sent = keep; save(); }
  return due;
}
function dropOldSent(maxAgeMs) { const now = Date.now(); data.sent = data.sent.filter((r) => now - r.ts < maxAgeMs); save(); }

// ---------- backup: once per day, keep last 7 ----------
function backup() {
  const t = today(); if (data.lastBackup === t) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, `backup-${t}.json`);
  fs.writeFileSync(file, JSON.stringify({ database: data, settings }, null, 2));
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^backup-.*\.json$/.test(f)).sort();
  while (files.length > KEEP_BACKUPS) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
  data.lastBackup = t; save();
}

module.exports = {
  init, save, saveNow, backup, today, DATA_DIR,
  get data() { return data; }, get settings() { return settings; },
  getCount, incCount, decCount,
  groups, addGroup, removeGroup, setPair, pairFor, groupType,
  getSites, addSite, removeSite,
  getCache, setCache, searchCache,
  isBlocked, block, unblock, tempBlock, isTempBlocked, addWarn, resetWarn,
  stat, getStats, trackSent, takeDueSent, dropOldSent,
};
