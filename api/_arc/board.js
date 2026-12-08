// ARC Whiteboard AI — the tablet sends a snapshot of the handwritten board plus a mode; a vision
// model on Groq (same key as /api/lens) answers with JSON that the app writes back onto the board
// in handwriting: a sorted structure, a title + summary, purple additions, red corrections, or the
// result of a sum that ends in "=". Nothing is stored.
const MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const MAX_IMAGE_CHARS = 4_000_000;

const BASE = `Du siehst ein Foto eines digitalen Whiteboards mit handschriftlichen Notizen eines Lernenden (Schweiz, KV / Berufsschule).
Antworte NUR mit einem JSON-Objekt, ohne Text davor oder danach.
Schreibe auf Deutsch mit Schweizer Rechtschreibung («ss» statt «ß»), ausser die Notizen sind in einer anderen Sprache – dann in deren Sprache.
Alles ist kurz, wie eine handschriftliche Randnotiz. Keine Floskeln, keine Emojis.
«y» ist die senkrechte Position der gemeinten Zeile im Bild als Anteil von 0 (oberer Rand) bis 1 (unterer Rand).
Wenn etwas unleserlich ist, lass es weg statt zu raten.`;

const MODES = {
  struktur: {
    task: `Aufgabe: Ordne die Begriffe und Notizen in sinnvolle Gruppen mit je einem Oberbegriff.
Höchstens 5 Gruppen, je höchstens 6 Begriffe. Begriffe kurz (1–4 Wörter) und aus den Notizen übernommen – erfinde nichts dazu.
Reihenfolge: vom Grundlegenden zum Detail.
JSON: {"title":"Thema in max. 5 Wörtern","groups":[{"name":"Oberbegriff","terms":["Begriff","Begriff"]}]}`,
    max: 700,
  },
  zusammenfassung: {
    task: `Aufgabe: Gib dem Thema einen kurzen Titel (max. 5 Wörter) und fasse die Notizen in 3–5 Punkten zusammen (je max. 12 Wörter).
Nur was auf dem Board steht, in klaren eigenen Worten.
JSON: {"title":"…","points":["…","…"]}`,
    max: 600,
  },
  ergaenzen: {
    task: `Aufgabe: Ergänze wichtige Fakten, die zu einzelnen Zeilen fehlen. Höchstens 5 Ergänzungen, je max. 10 Wörter.
Nur was fachlich sicher stimmt und wirklich fehlt – nichts wiederholen, was schon dasteht.
JSON: {"items":[{"y":0.42,"text":"…"}]}`,
    max: 600,
  },
  korrigieren: {
    task: `Aufgabe: Finde echte fachliche Fehler, Rechenfehler und Rechtschreibfehler. Wenn alles stimmt: leere Liste.
Pro Fehler: «y» der Zeile und die kurze Korrektur (max. 10 Wörter), z. B. "richtig: 1291" oder "Dativ: dem Kunden".
JSON: {"items":[{"y":0.3,"text":"…"}]}`,
    max: 600,
  },
  mathe: {
    task: `Aufgabe: Im Bild steht eine handgeschriebene Rechnung oder Gleichung, die mit «=» endet.
Berechne das Ergebnis exakt. Brüche gekürzt, Dezimalzahlen mit Punkt, höchstens 6 Nachkommastellen, Einheiten übernehmen.
Wenn die Zeile nicht mit «=» endet, keine Rechnung ist oder unleserlich ist: "result" leer lassen.
Nur das Ergebnis, keine Erklärung.
JSON: {"expr":"die Rechnung, wie du sie liest","result":"…"}`,
    max: 200,
  },
};

const clip = (s, n) => String(s || '').slice(0, n);

/** Keep only the fields the app uses, with sane lengths, whatever the model returned. */
function clean(mode, o) {
  const num = v => Math.max(0, Math.min(1, Number(v) || 0));
  const arr = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);
  if (mode === 'struktur') {
    return {
      title: clip(o.title, 60),
      groups: arr(o.groups, 5).map(g => ({ name: clip(g && g.name, 40), terms: arr(g && g.terms, 6).map(t => clip(t, 50)).filter(Boolean) }))
        .filter(g => g.name || g.terms.length),
    };
  }
  if (mode === 'zusammenfassung') return { title: clip(o.title, 60), points: arr(o.points, 5).map(p => clip(p, 120)).filter(Boolean) };
  if (mode === 'mathe') return { expr: clip(o.expr, 120), result: clip(o.result, 40) };
  return { items: arr(o.items, 5).map(i => ({ y: num(i && i.y), text: clip(i && i.text, 100) })).filter(i => i.text) };
}

function parseJson(s) {
  try { return JSON.parse(s); } catch (e) { /* fall through */ }
  const m = String(s || '').match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) { /* fall through */ } }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'not configured' });

  const b = req.body || {};
  const mode = String(b.mode || '');
  const spec = Object.prototype.hasOwnProperty.call(MODES, mode) ? MODES[mode] : null;
  if (!spec) return res.status(400).json({ error: 'unknown mode' });
  const image = String(b.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return res.status(400).json({ error: 'bad image' });
  if (image.length > MAX_IMAGE_CHARS) return res.status(413).json({ error: 'image too large' });

  const messages = [
    { role: 'system', content: BASE + '\n\n' + spec.task },
    { role: 'user', content: [{ type: 'text', text: 'Hier ist das Board.' }, { type: 'image_url', image_url: { url: image } }] },
  ];
  const ask = async json => {
    const body = { model: MODEL, messages, max_tokens: spec.max, temperature: 0.2 };
    if (json) body.response_format = { type: 'json_object' };
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  };

  try {
    let r = await ask(true);
    if (!r.ok && r.status === 400) r = await ask(false);       // model without JSON mode: ask plainly
    if (!r.ok) {
      const msg = r.data && r.data.error && r.data.error.message || `HTTP ${r.status}`;
      return res.status(502).json({ error: 'vision model unavailable', detail: clip(msg, 200) });
    }
    const text = r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content;
    const o = parseJson(text);
    if (!o) return res.status(502).json({ error: 'no JSON from model' });
    return res.status(200).json(clean(mode, o));
  } catch (e) {
    return res.status(502).json({ error: 'vision model unreachable' });
  }
}
