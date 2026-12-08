// ARC Whiteboard AI — the tablet sends a snapshot of the handwritten board plus a mode; a vision
// model on Groq (same key as /api/lens) answers with JSON that the app writes back onto the board
// in handwriting: a sorted structure, a title + summary, purple additions, red corrections, or the
// result of a sum that ends in "=". Nothing is stored.
import { chat } from './_vision.js';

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
  pruefen: {
    task: `Aufgabe: Das Bild zeigt ein Arbeitsblatt oder eine Übung mit den Antworten der lernenden Person (angekreuzte Kästchen, handgeschriebene Wörter in Lücken, Rechnungen, Notizen). Das Blatt kann im Bild gedreht sein.
Lies zuerst die Aufgabenstellung. Prüfe dann JEDE Antwort der Person streng, aber fair. Zähle auch leere Lücken als Antwort (ok:false).
Pro Antwort:
- "nr": Aufgabennummer, z. B. "1.3" (Übung 1, Nr. 3)
- "x","y": Mitte der Antwort der Person im Bild, als Anteil von 0 bis 1 (x von links, y von oben, so wie das Bild vorliegt)
- "ok": true oder false
- "answer": was die Person geschrieben oder angekreuzt hat ("" wenn leer)
- "fix": die richtige Lösung (nur wenn falsch)
- "why": warum, höchstens 10 Wörter, so dass man die Regel versteht (nur wenn falsch)
Höchstens 40 Einträge, in der Reihenfolge des Blatts.
JSON: {"items":[{"nr":"1.1","x":0.3,"y":0.2,"ok":true,"answer":"des"}],"summary":"ein ehrlicher Satz: was sitzt, was üben"}`,
    max: 3000,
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
  if (mode === 'pruefen') {
    return {
      summary: clip(o.summary, 220),
      items: arr(o.items, 40).map(i => ({
        nr: clip(i && i.nr, 10), x: num(i && i.x), y: num(i && i.y), ok: !!(i && (i.ok === true || i.ok === 'true')),
        answer: clip(i && i.answer, 40), fix: clip(i && i.fix, 60), why: clip(i && i.why, 100),
      })),
    };
  }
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
  try {
    const r = await chat(apiKey, { messages, max_tokens: spec.max, temperature: 0.2 });
    if (!r.ok) return res.status(502).json({ error: 'vision model unavailable', detail: r.detail });
    const o = parseJson(r.text);
    if (!o) return res.status(502).json({ error: 'no JSON from model' });
    return res.status(200).json(clean(mode, o));
  } catch (e) {
    return res.status(502).json({ error: 'vision model unreachable', detail: String(e && e.message || e).slice(0, 200) });
  }
}
