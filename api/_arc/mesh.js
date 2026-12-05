import { list, put } from '@vercel/blob';
import crypto from 'node:crypto';

// ARC Mesh: an open network of people's own devices. Anyone joins with a node name; the device makes
// its own key and the first join registers its SHA-256. While a node is online it sends a heartbeat;
// every distinct online hour is one credibility point. Points are a non-transferable ledger for now.
//
//   mesh/n/<name>/owner-<sha256(key)>.json   identity (its upload time = joined)
//   mesh/n/<name>/h/<YYYYMMDDHH>-<dev>.json   one online hour (write-once; a second beat that hour is a no-op)

const nameOk = n => /^[a-z0-9_-]{3,24}$/.test(n);
const devOk = d => /^(android|web|mac|tablet|ios|pc)$/.test(d);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hits = new Map();
function rate(ip, n, ms) { const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < ms); if (a.length >= n) return false; a.push(now); hits.set(ip, a); return true; }
async function listAll(prefix) { const out = []; let cursor; do { const r = await list({ prefix, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor); return out; }
const putJ = (p, o) => put(p, JSON.stringify(o), { access: 'public', addRandomSuffix: false, contentType: 'application/json' });

const RANKS = [[0, 'Node'], [24, 'Relay'], [168, 'Pillar'], [720, 'Backbone'], [4380, 'Core']];
function profile(name, blobs, carried = 0) {
  const owner = blobs.find(b => b.pathname.includes('/owner-'));
  if (!owner) return null;
  const hours = new Set(), days = new Set(), devs = new Set();
  let last = 0;
  for (const b of blobs) {
    const m = b.pathname.match(/\/h\/(\d{10})-([a-z]+)\.json$/);
    if (!m) continue;
    hours.add(m[1]); days.add(m[1].slice(0, 8)); devs.add(m[2]);
    last = Math.max(last, new Date(b.uploadedAt).getTime());
  }
  const joined = new Date(owner.uploadedAt).getTime();
  const points = hours.size + carried;
  const rank = RANKS.filter(r => points >= r[0]).pop()[1];
  const daysIn = Math.floor((Date.now() - joined) / 86_400_000);
  const badges = [];
  if (daysIn >= 30) badges.push('30 Tage dabei');
  if (daysIn >= 365) badges.push('1 Jahr dabei');
  if (days.size >= 7) badges.push('7 Tage online');
  if (devs.size >= 2) badges.push('Mehrere Geräte');
  if (carried >= 10) badges.push('Bit-Träger');
  return { name, joined, daysIn, points, carried, onlineHours: hours.size, onlineDays: days.size, devices: [...devs], rank, badges, online: Date.now() - last < 70 * 60_000 };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  try {
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=120, stale-while-revalidate=600');
      const n = String(req.query.n || '').toLowerCase();
      if (n) {
        if (!nameOk(n)) return res.status(400).json({ error: 'bad name' });
        const p = profile(n, await listAll(`mesh/n/${n}/`), (await listAll(`bits/carry/${n}/`)).length);
        return p ? res.status(200).json(p) : res.status(404).json({ error: 'no such node' });
      }
      const all = await listAll('mesh/n/');
      const by = {};
      for (const b of all) { const m = b.pathname.match(/^mesh\/n\/([a-z0-9_-]+)\//); if (m) (by[m[1]] = by[m[1]] || []).push(b); }
      const carry = {};
      for (const c of await listAll('bits/carry/')) { const m = c.pathname.match(/^bits\/carry\/([a-z0-9_-]+)\//); if (m) carry[m[1]] = (carry[m[1]] || 0) + 1; }
      const nodes = Object.keys(by).map(k => profile(k, by[k], carry[k] || 0)).filter(Boolean).sort((a, b) => b.points - a.points || a.joined - b.joined);
      nodes.forEach((x, i) => { x.place = i + 1; });
      return res.status(200).json({ nodes: nodes.slice(0, 100), total: nodes.length, online: nodes.filter(x => x.online).length });
    }
    if (req.method !== 'POST') return res.status(405).end();
    res.setHeader('Cache-Control', 'no-store');
    if (!rate(ip, 120, 3_600_000)) return res.status(429).json({ error: 'too many' });
    const b = req.body || {};
    const name = String(b.name || '').toLowerCase(), key = String(b.key || '');
    if (!nameOk(name) || key.length < 32) return res.status(400).json({ error: 'bad' });
    const own = await listAll(`mesh/n/${name}/owner-`);
    const mine = `mesh/n/${name}/owner-${sha(key)}.json`;
    if (!own.length) {
      if (b.action !== 'join') return res.status(404).json({ error: 'join first' });
      await putJ(mine, {});
    } else if (!own.some(o => o.pathname === mine)) {
      return res.status(403).json({ error: 'name taken' });
    }
    if (b.action === 'join') return res.status(200).json({ ok: true });
    if (b.action === 'beat') {
      const dev = devOk(String(b.dev)) ? String(b.dev) : 'web';
      const d = new Date();
      const hour = d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0') + String(d.getUTCHours()).padStart(2, '0');
      try { await putJ(`mesh/n/${name}/h/${hour}-${dev}.json`, {}); } catch (e) { /* already counted this hour */ }
      return res.status(200).json({ ok: true, hour });
    }
    return res.status(400).json({ error: 'bad action' });
  } catch (e) {
    return res.status(500).json({ error: 'storage error' });
  }
}
