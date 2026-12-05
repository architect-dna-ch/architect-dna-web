import { list, put, del } from '@vercel/blob';
import crypto from 'node:crypto';

// ARC Cloud: a private profile for ARC apps (first: ARC Notes). End-to-end encrypted.
// The device derives two secrets from name + passphrase (PBKDF2): one AES key that never leaves the
// device, and an access token. The server only ever sees the token (it stores its SHA-256) and
// ciphertext. The first write for a name registers it; after that only the same token gets in.
//
//   cloud/<user>/owner-<sha256(token)>.json   who owns the profile
//   cloud/<user>/<app>/<id>-<at>.json          one encrypted item, newest version wins (older deleted)

const userOk = u => /^[a-z0-9_-]{3,24}$/.test(u);
const appOk = a => /^[a-z]{2,16}$/.test(a);
const idOk = i => /^[a-z0-9-]{8,40}$/.test(i);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hits = new Map();
function rate(ip, n, ms) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < ms);
  if (a.length >= n) return false; a.push(now); hits.set(ip, a); return true;
}
async function listAll(prefix) {
  const out = []; let cursor;
  do { const r = await list({ prefix, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : undefined; } while (cursor);
  return out;
}

async function auth(u, tok, register) {
  if (!userOk(u) || !/^[a-f0-9]{64}$/.test(String(tok || ''))) return 'bad';
  const own = await listAll(`cloud/${u}/owner-`);
  const mine = `cloud/${u}/owner-${sha(tok)}.json`;
  if (!own.length) {
    if (!register) return 'none';
    await put(mine, '{}', { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
    return 'ok';
  }
  return own.some(o => o.pathname === mine) ? 'ok' : 'denied';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  if (!rate(ip, 600, 3_600_000)) return res.status(429).json({ error: 'too many' });
  const b = req.body || {};
  const u = String(b.u || '').toLowerCase(), app = String(b.app || 'notes');
  if (!appOk(app)) return res.status(400).json({ error: 'bad app' });
  try {
    if (b.action === 'login') {                       // register on first use, else check
      const a = await auth(u, b.tok, true);
      if (a !== 'ok') return res.status(a === 'denied' ? 403 : 400).json({ error: a === 'denied' ? 'wrong passphrase or name taken' : 'bad' });
      return res.status(200).json({ ok: true });
    }
    const a = await auth(u, b.tok, false);
    if (a !== 'ok') return res.status(403).json({ error: 'not allowed' });

    if (b.action === 'list') {                         // newest version of every item: id, at, url
      const blobs = await listAll(`cloud/${u}/${app}/`);
      const best = {};
      for (const x of blobs) {
        const m = x.pathname.match(/\/([a-z0-9-]+)-(\d+)\.json$/);
        if (!m) continue;
        if (!best[m[1]] || best[m[1]].at < +m[2]) best[m[1]] = { id: m[1], at: +m[2], url: x.url };
      }
      return res.status(200).json({ items: Object.values(best) });
    }

    if (b.action === 'put') {                          // one encrypted item
      const id = String(b.id || ''), at = Math.floor(+b.at || 0), data = String(b.data || '');
      if (!idOk(id) || !at || data.length > 400_000) return res.status(400).json({ error: 'bad item' });
      const old = (await listAll(`cloud/${u}/${app}/${id}-`));
      const newer = old.find(o => { const m = o.pathname.match(/-(\d+)\.json$/); return m && +m[1] > at; });
      if (newer) return res.status(409).json({ error: 'newer exists' });
      const r = await put(`cloud/${u}/${app}/${id}-${String(at).padStart(14, '0')}.json`, JSON.stringify({ d: data }),
        { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
      const gone = old.map(o => o.url).filter(x => x !== r.url);
      if (gone.length) await del(gone);
      return res.status(200).json({ ok: true, url: r.url });
    }
    return res.status(400).json({ error: 'bad action' });
  } catch (e) {
    return res.status(500).json({ error: 'storage error' });
  }
}
