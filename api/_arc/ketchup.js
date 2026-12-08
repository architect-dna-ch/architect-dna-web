// ARC Ketchup ("catch up") — photo of the board mid-lesson → what the teacher is explaining, in
// plain words, plus good questions to ask right now in the lesson's language. A follow-up mode
// answers one question about the same photo. Groq vision model, same key as /api/lens. Nothing stored.
const MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const MAX_IMAGE_CHARS = 6_000_000;
const IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const CONTEXT = `Du hilfst einer lernenden Person (Schweiz, Berufsschule) im Unterricht, die kurz den Faden verloren hat.
Sie zeigt dir ein Foto der Wandtafel / des Whiteboards / der Folie. Lies ALLES darauf genau, auch Tabellen, Pfeile, Unterstrichenes und Randnotizen.
Erkläre auf Deutsch (Schweizer Rechtschreibung, «ss» statt «ß»), kurz, konkret, wie eine Kollegin, die neben dir sitzt. Keine Floskeln.
Beispiele und Fachbegriffe in der Sprache des Fachs lassen (z. B. Französisch bleibt Französisch).
Erfinde nichts, was nicht auf der Tafel steht oder direkt daraus folgt. Unleserliches weglassen.`;

const PROMPTS = {
  catchup: {
    task: `Antworte NUR mit JSON:
{
 "subject": "Fach, z. B. Französisch",
 "topic": "Thema in max. 6 Wörtern",
 "lang": "Sprache des Fachs als Code, z. B. fr, en, de",
 "gist": "Worum es geht, in 2–3 einfachen Sätzen",
 "rules": [{"rule": "eine Regel oder Kernaussage von der Tafel, kurz", "example": "Beispiel von der Tafel oder ein ganz einfaches eigenes"}],
 "terms": [{"term": "Fachbegriff von der Tafel", "meaning": "was er bedeutet, max. 10 Wörter"}],
 "questions": [{"q": "eine Frage an die Lehrperson in der Sprache des Fachs (bei Sprachfächern) sonst Deutsch", "de": "dieselbe Frage auf Deutsch", "why": "warum die Frage gut ist, max. 8 Wörter"}]
}
Regeln: höchstens 6 rules, 6 terms. Genau 4 questions: echte, kurze Fragen, die man im Unterricht wirklich stellen kann – eine Verständnisfrage, eine zu einer Ausnahme oder Grenze der Regel, eine «Gilt das auch für …?», eine zu einem Beispiel. Natürlich formuliert, nicht schleimig.`,
    max: 1600,
  },
  frage: {
    task: `Die Person stellt dir eine Frage zu dem, was auf der Tafel steht. Beantworte sie kurz und konkret (max. 80 Wörter), mit einem Beispiel, wenn es hilft.
Wenn die Frage nichts mit der Tafel zu tun hat, beantworte sie trotzdem kurz.
Antworte NUR mit JSON: {"answer":"…"}`,
    max: 500,
  },
};

const clip = (s, n) => String(s == null ? '' : s).slice(0, n).trim();
const arr = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);

function parseJson(s) {
  try { return JSON.parse(s); } catch (e) { /* fall through */ }
  const m = String(s || '').match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) { /* fall through */ } }
  return null;
}

function clean(mode, o) {
  if (mode === 'frage') return { answer: clip(o.answer, 900) };
  return {
    subject: clip(o.subject, 40),
    topic: clip(o.topic, 80),
    lang: clip(o.lang, 8),
    gist: clip(o.gist, 500),
    rules: arr(o.rules, 6).map(r => ({ rule: clip(r && r.rule, 200), example: clip(r && r.example, 200) })).filter(r => r.rule),
    terms: arr(o.terms, 6).map(t => ({ term: clip(t && t.term, 60), meaning: clip(t && t.meaning, 120) })).filter(t => t.term),
    questions: arr(o.questions, 5).map(q => ({ q: clip(q && q.q, 200), de: clip(q && q.de, 200), why: clip(q && q.why, 80) })).filter(q => q.q),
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
  const mode = String(b.mode || 'catchup');
  const spec = Object.prototype.hasOwnProperty.call(PROMPTS, mode) ? PROMPTS[mode] : null;
  if (!spec) return res.status(400).json({ error: 'unknown mode' });
  const image = String(b.image || '');
  if (!IMAGE.test(image)) return res.status(400).json({ error: 'bad image' });
  if (image.length > MAX_IMAGE_CHARS) return res.status(413).json({ error: 'image too large' });
  const question = clip(b.question, 500);
  if (mode === 'frage' && !question) return res.status(400).json({ error: 'no question' });

  const text = mode === 'frage' ? `Meine Frage: ${question}` : 'Was erklärt die Lehrperson gerade?';
  const messages = [
    { role: 'system', content: CONTEXT + '\n\n' + spec.task },
    { role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: image } }] },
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
    if (!r.ok && r.status === 400) r = await ask(false);
    if (!r.ok) {
      const msg = (r.data && r.data.error && r.data.error.message) || `HTTP ${r.status}`;
      return res.status(502).json({ error: 'model unavailable', detail: clip(msg, 200) });
    }
    const out = r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content;
    const o = parseJson(out);
    if (!o) return res.status(502).json({ error: 'no JSON from model' });
    return res.status(200).json(clean(mode, o));
  } catch (e) {
    return res.status(502).json({ error: 'model unreachable' });
  }
}
