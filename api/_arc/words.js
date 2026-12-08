// ARC Wörter — the tablet app for words worth keeping. Three small jobs for a model on Groq (same
// key as /api/lens and /api/board):
//   lesen      photo of a book page  → its text, sentence by sentence, so a word can be tapped
//   erklaeren  word + its sentence   → base form and a short meaning in that context
//   schrift    handwriting snapshot  → exactly what was written (no autocorrect: it grades recall)
// Nothing is stored.
const MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const MAX_IMAGE_CHARS = 6_000_000;
const IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const PROMPTS = {
  lesen: {
    system: `Du siehst ein Foto einer Buchseite oder eines gedruckten Textes.
Gib den Fliesstext genau so wieder, wie er dasteht, in Lesereihenfolge und aufgeteilt in Sätze.
Lass Seitenzahlen, Kopf- und Fusszeilen weg. Am Zeilenende getrennte Wörter wieder zusammenfügen.
Nichts korrigieren, nichts übersetzen, nichts zusammenfassen. Unleserliches weglassen.
Antworte NUR mit JSON: {"lang":"de","sentences":["…","…"]}`,
    user: 'Hier ist die Seite.',
    max: 3500,
  },
  schrift: {
    system: `Du siehst Handschrift, die jemand gerade auf einem Tablet geschrieben hat – meist ein einzelnes Wort oder ein kurzer Satz.
Lies GENAU, was dasteht, Buchstabe für Buchstabe. Korrigiere KEINE Rechtschreibfehler und ergänze nichts – es wird damit geprüft, ob die Person das Wort richtig weiss.
Gross-/Kleinschreibung so, wie sie geschrieben ist. Wenn nichts lesbar ist: leerer Text.
Antworte NUR mit JSON: {"text":"…"}`,
    user: 'Was steht hier?',
    max: 300,
  },
  erklaeren: {
    system: `Eine lernende Person (Schweiz, Berufsschule) hat beim Lesen ein Wort angetippt, das sie anspricht und selbst benutzen möchte.
Erkläre es so, dass sie es danach in einem eigenen Satz verwenden kann.
- "lemma": Grundform ohne Artikel (Verb im Infinitiv, Nomen im Nominativ Singular). Bei festen Wendungen die ganze Wendung.
- "meaning": was es in DIESEM Satz bedeutet, einfach und auf Deutsch, höchstens 15 Wörter. Bei Nomen das Geschlecht am Anfang (der/die/das).
- "translation": nur wenn das Wort nicht Deutsch ist: die deutsche Übersetzung (1–3 Wörter), sonst "".
- "register": "neutral", "gehoben", "umgangssprachlich" oder "fachlich".
Schweizer Rechtschreibung («ss» statt «ß»). Keine Beispielsätze – den eigenen Satz schreibt die Person selbst.
Antworte NUR mit JSON: {"lemma":"…","meaning":"…","translation":"","register":"neutral"}`,
    max: 250,
  },
};

const clip = (s, n) => String(s == null ? '' : s).slice(0, n).trim();

function parseJson(s) {
  try { return JSON.parse(s); } catch (e) { /* fall through */ }
  const m = String(s || '').match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) { /* fall through */ } }
  return null;
}

function clean(mode, o) {
  if (mode === 'lesen') {
    const list = Array.isArray(o.sentences) ? o.sentences : String(o.text || '').split(/(?<=[.!?…])\s+/);
    return { lang: clip(o.lang, 8), sentences: list.map(s => clip(s, 600)).filter(Boolean).slice(0, 120) };
  }
  if (mode === 'schrift') return { text: clip(o.text, 300) };
  const reg = ['neutral', 'gehoben', 'umgangssprachlich', 'fachlich'];
  return {
    lemma: clip(o.lemma, 60),
    meaning: clip(o.meaning, 160),
    translation: clip(o.translation, 60),
    register: reg.includes(o.register) ? o.register : 'neutral',
  };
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
  const spec = Object.prototype.hasOwnProperty.call(PROMPTS, mode) ? PROMPTS[mode] : null;
  if (!spec) return res.status(400).json({ error: 'unknown mode' });

  let user;
  if (mode === 'erklaeren') {
    const word = clip(b.word, 60), sentence = clip(b.sentence, 600);
    if (!word) return res.status(400).json({ error: 'no word' });
    user = `Wort: «${word}»\nSatz: «${sentence || '(kein Satz)'}»`;
  } else {
    const image = String(b.image || '');
    if (!IMAGE.test(image)) return res.status(400).json({ error: 'bad image' });
    if (image.length > MAX_IMAGE_CHARS) return res.status(413).json({ error: 'image too large' });
    user = [{ type: 'text', text: spec.user }, { type: 'image_url', image_url: { url: image } }];
  }
  const messages = [{ role: 'system', content: spec.system }, { role: 'user', content: user }];

  const ask = async json => {
    const body = { model: MODEL, messages, max_tokens: spec.max, temperature: mode === 'erklaeren' ? 0.3 : 0 };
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
    if (!r.ok && r.status === 400) r = await ask(false);
    if (!r.ok) {
      const msg = (r.data && r.data.error && r.data.error.message) || `HTTP ${r.status}`;
      return res.status(502).json({ error: 'model unavailable', detail: clip(msg, 200) });
    }
    const text = r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content;
    const o = parseJson(text);
    if (!o) return res.status(502).json({ error: 'no JSON from model' });
    return res.status(200).json(clean(mode, o));
  } catch (e) {
    return res.status(502).json({ error: 'model unreachable' });
  }
}
