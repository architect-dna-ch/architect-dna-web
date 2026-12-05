import { list, put, del } from '@vercel/blob';
import crypto from 'node:crypto';

// Launch: Muharrem's music week. Every Sunday night the ARC-DNA app posts the week's most-played songs
// (Monday to Sunday); /launch shows them until the next upload replaces them. Write-once blobs, newest
// wins; older weeks are deleted. The phone makes its own random key; the first upload registers its
// SHA-256 (launch/owner-*.json) and from then on only that key may upload. No secret in any source.

const sha = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');
const clip = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    if (req.method === 'GET') {
      const { blobs } = await list({ prefix: 'launch/w-' });
      if (!blobs.length) return res.status(404).json({ error: 'no week yet' });
      blobs.sort((a, b) => b.pathname.localeCompare(a.pathname));
      const d = await (await fetch(blobs[0].url, { cache: 'no-store' })).json();
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      return res.status(200).json(d);
    }
    if (req.method !== 'POST') return res.status(405).end();
    res.setHeader('Cache-Control', 'no-store');
    const b = req.body || {};
    const key = String(b.key || '');
    if (key.length < 32) return res.status(403).json({ error: 'forbidden' });
    const own = (await list({ prefix: 'launch/owner-' })).blobs;
    if (!own.length) {
      await put('launch/owner-' + sha(key) + '.json', '{}', { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
    } else if (!own.some(o => o.pathname === 'launch/owner-' + sha(key) + '.json')) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const tracks = (Array.isArray(b.tracks) ? b.tracks : []).slice(0, 50)
      .map(t => ({ t: clip(t.t, 120), a: clip(t.a, 120), n: Math.max(1, Math.min(9999, Math.round(+t.n) || 1)) }))
      .filter(t => t.t);
    if (!tracks.length) return res.status(400).json({ error: 'empty' });
    const now = Date.now();
    const doc = { from: +b.from || 0, to: +b.to || now, at: now, tracks };
    await put(`launch/w-${String(now).padStart(15, '0')}.json`, JSON.stringify(doc),
      { access: 'public', addRandomSuffix: false, contentType: 'application/json' });
    const { blobs } = await list({ prefix: 'launch/w-' });
    blobs.sort((x, y) => y.pathname.localeCompare(x.pathname));
    const old = blobs.slice(1).map(x => x.url);
    if (old.length) await del(old);
    return res.status(200).json({ ok: true, n: tracks.length });
  } catch (e) {
    return res.status(500).json({ error: 'storage error' });
  }
}
