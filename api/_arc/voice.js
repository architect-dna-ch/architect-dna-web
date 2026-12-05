import { list, put, del } from '@vercel/blob';
import crypto from 'node:crypto';

// Voice messages with a secret link: record on /voice, send, share the link. Whoever has the link can
// listen; nobody else can find it (128-bit random token, nothing is listed or indexed). Each message is
// two write-once blobs: voice/<token>.<ext> (the audio) and voice/<token>.json (name, time, length).
// Messages older than 30 days are deleted the next time someone opens them.

const MAX_BYTES = 3_000_000;          // base64 must stay under the 4.5 MB request limit; 5 min at 48 kbps ≈ 1.8 MB
const TTL_MS = 30 * 86_400_000;
const hits = new Map();
function rate(ip, n, ms) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < ms);
  if (a.length >= n) return false;
  a.push(now); hits.set(ip, a); return true;
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
async function listAll(prefix) { const out = []; let cursor; do { const r = await list({ prefix, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor); return out; }
const tokOk = t => /^[a-f0-9]{32}$/.test(String(t || ''));
const clip = (s, n) => String(s || '').replace(/[^\p{L}\p{N} .,'-]/gu, '').trim().slice(0, n);

async function find(t) {
  const { blobs } = await list({ prefix: `voice/${t}.` });
  return { audio: blobs.find(b => !b.pathname.endsWith('.json')), meta: blobs.find(b => b.pathname.endsWith('.json')) };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  try {
    if (req.method === 'GET') {
      const t = String(req.query.t || '');
      if (!tokOk(t)) return res.status(400).json({ error: 'bad link' });
      const { audio, meta } = await find(t);
      if (!audio) return res.status(404).json({ error: 'gone' });
      let m = {};
      if (meta) try { m = await (await fetch(meta.url, { cache: 'no-store' })).json(); } catch (e) { }
      const at = m.at || new Date(audio.uploadedAt).getTime();
      if (Date.now() - at > TTL_MS) { await del([audio.url, meta && meta.url].filter(Boolean)); return res.status(410).json({ error: 'expired' }); }
      return res.status(200).json({ url: audio.url, name: m.name || '', at, secs: m.secs || 0, note: m.note || '' });
    }
    if (req.method !== 'POST') return res.status(405).end();
    const b = req.body || {};

    if (b.action === 'send') {
      if (!rate(ip, 20, 3_600_000)) return res.status(429).json({ error: 'too many' });
      const type = String(b.type || '');
      const ext = /mp4|m4a|aac/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : 'webm';
      const buf = Buffer.from(String(b.audio || ''), 'base64');
      if (buf.length < 800) return res.status(400).json({ error: 'empty' });
      if (buf.length > MAX_BYTES) return res.status(413).json({ error: 'too long' });
      const t = crypto.randomBytes(16).toString('hex');
      const ct = ext === 'm4a' ? 'audio/mp4' : ext === 'ogg' ? 'audio/ogg' : 'audio/webm';
      await put(`voice/${t}.${ext}`, buf, { access: 'public', addRandomSuffix: false, contentType: ct });
      await put(`voice/${t}.json`, JSON.stringify({ name: clip(b.name, 40), note: clip(b.note, 140), secs: Math.min(600, Math.max(0, Math.round(+b.secs) || 0)), at: Date.now() }),
        { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
      return res.status(200).json({ ok: true, t });
    }

    // "Meine Nachrichten": the site owner's device sees every message, so nothing depends on keeping a link.
    // The first device that asks registers its own random key (voice/owner-<sha>.json); afterwards only that key.
    if (b.action === 'mine') {
      if (!rate(ip, 60, 3_600_000)) return res.status(429).json({ error: 'too many' });
      const key = String(b.key || '');
      if (!/^[a-f0-9]{48}$/.test(key)) return res.status(400).json({ error: 'bad key' });
      const owners = await listAll('voice/owner-');
      if (!owners.length) await put(`voice/owner-${sha(key)}.json`, '{}', { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
      else if (!owners.some(o => o.pathname === `voice/owner-${sha(key)}.json`)) return res.status(403).json({ error: 'not owner' });
      const all = await listAll('voice/');
      const metas = all.filter(x => /^voice\/[a-f0-9]{32}\.json$/.test(x.pathname));
      const items = await Promise.all(metas.map(async m => {
        const t = m.pathname.slice(6, 38);
        let d = {}; try { d = await (await fetch(m.url, { cache: 'no-store' })).json(); } catch (e) { }
        const audio = all.find(x => x.pathname.startsWith(`voice/${t}.`) && !x.pathname.endsWith('.json'));
        return audio && { t, at: d.at || new Date(m.uploadedAt).getTime(), secs: d.secs || 0, name: d.name || '', note: d.note || '', url: audio.url };
      }));
      return res.status(200).json({ items: items.filter(Boolean).sort((a, b) => b.at - a.at) });
    }

    if (b.action === 'delete') {
      const t = String(b.t || '');
      if (!tokOk(t)) return res.status(400).json({ error: 'bad link' });
      const { audio, meta } = await find(t);
      const urls = [audio && audio.url, meta && meta.url].filter(Boolean);
      if (urls.length) await del(urls);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'bad action' });
  } catch (e) {
    return res.status(500).json({ error: 'storage error' });
  }
}
