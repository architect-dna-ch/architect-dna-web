import { list, put } from '@vercel/blob';
import crypto from 'node:crypto';

// ARC Bits: small end-to-end encrypted messages between ARC Mesh nodes — text, emojis, short voice,
// little ARC cards. Identity is the ARC Mesh node (name + device key). Each node publishes an ECDH public
// key; sender and receiver derive the same AES key on their devices, so the server and the carrying nodes
// only ever see ciphertext. Online nodes "carry" recent bits (keep encrypted copies) and earn credibility.
//
//   bits/pk/<name>/<ts>.json              public key (newest wins)
//   bits/q/<to>/<ts>-<rand>-<from>.json   one encrypted bit for <to>
//   bits/carry/<node>/<bitid>.json        <node> carries that bit (1 point)

const nameOk = n => /^[a-z0-9_-]{3,24}$/.test(n);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hits = new Map();
function rate(ip, n, ms) { const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < ms); if (a.length >= n) return false; a.push(now); hits.set(ip, a); return true; }
async function listAll(prefix, max = 5000) { const out = []; let cursor; do { const r = await list({ prefix, limit: 1000, cursor }); out.push(...r.blobs); cursor = r.hasMore && out.length < max ? r.cursor : undefined; } while (cursor); return out; }
const putJ = (p, o) => put(p, JSON.stringify(o), { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
const TTL = 30 * 86_400_000;

async function isNode(name, key) {
  if (!nameOk(name) || String(key || '').length < 32) return false;
  const own = await listAll(`mesh/n/${name}/owner-`);
  return own.some(o => o.pathname === `mesh/n/${name}/owner-${sha(key)}.json`);
}
async function pubkey(name) {
  const k = await listAll(`bits/pk/${name}/`);
  if (!k.length) return null;
  k.sort((a, b) => b.pathname.localeCompare(a.pathname));
  return (await (await fetch(k[0].url, { cache: 'no-store' })).json()).jwk;
}
const parseBit = b => { const m = b.pathname.match(/^bits\/q\/([a-z0-9_-]+)\/(\d+)-([a-z0-9]+)-([a-z0-9_-]+)\.json$/); return m && { to: m[1], at: +m[2], id: m[2] + '-' + m[3], from: m[4], url: b.url }; };

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  try {
    if (req.method === 'GET') {
      const n = String(req.query.pk || '').toLowerCase();
      if (!nameOk(n)) return res.status(400).json({ error: 'bad name' });
      const jwk = await pubkey(n);
      return jwk ? res.status(200).json({ jwk }) : res.status(404).json({ error: 'no such node' });
    }
    if (req.method !== 'POST') return res.status(405).end();
    if (!rate(ip, 900, 3_600_000)) return res.status(429).json({ error: 'too many' });
    const b = req.body || {};
    const me = String(b.name || '').toLowerCase();
    if (!(await isNode(me, b.key))) return res.status(403).json({ error: 'not a node' });

    if (b.action === 'pk') {
      const jwk = b.jwk || {};
      if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || jwk.d) return res.status(400).json({ error: 'bad key' });
      await putJ(`bits/pk/${me}/${String(Date.now()).padStart(15, '0')}.json`, { jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } });
      return res.status(200).json({ ok: true });
    }

    if (b.action === 'send') {
      const to = String(b.to || '').toLowerCase(), ct = String(b.ct || ''), iv = String(b.iv || '');
      if (!nameOk(to) || !ct || !/^[A-Za-z0-9+/=]{16,24}$/.test(iv)) return res.status(400).json({ error: 'bad bit' });
      if (ct.length > 300_000) return res.status(413).json({ error: 'too big' });
      if (!(await listAll(`bits/pk/${to}/`)).length) return res.status(404).json({ error: 'no such node' });
      const at = Date.now(), rand = crypto.randomBytes(5).toString('hex');
      const r = await putJ(`bits/q/${to}/${at}-${rand}-${me}.json`, { from: me, iv, ct });
      return res.status(200).json({ ok: true, id: at + '-' + rand, at, url: r.url });
    }

    if (b.action === 'inbox') {
      const since = +b.since || 0;
      const items = (await listAll(`bits/q/${me}/`)).map(parseBit).filter(x => x && x.at > since && Date.now() - x.at < TTL);
      items.sort((x, y) => x.at - y.at);
      return res.status(200).json({ items });
    }

    if (b.action === 'carry') {                 // recent bits of others this node doesn't hold yet (max 5)
      const mine = new Set((await listAll(`bits/carry/${me}/`)).map(x => x.pathname.split('/').pop().replace('.json', '')));
      const recent = (await listAll('bits/q/', 600)).map(parseBit).filter(x => x && x.to !== me && x.from !== me && Date.now() - x.at < 7 * 86_400_000 && !mine.has(x.id));
      recent.sort((x, y) => y.at - x.at);
      return res.status(200).json({ items: recent.slice(0, 5).map(x => ({ id: x.id, url: x.url })) });
    }

    if (b.action === 'carried') {
      const ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 5).map(String).filter(i => /^\d+-[a-z0-9]+$/.test(i));
      for (const id of ids) { try { await putJ(`bits/carry/${me}/${id}.json`, {}); } catch (e) { } }
      return res.status(200).json({ ok: true, n: ids.length });
    }
    return res.status(400).json({ error: 'bad action' });
  } catch (e) {
    return res.status(500).json({ error: 'storage error' });
  }
}
