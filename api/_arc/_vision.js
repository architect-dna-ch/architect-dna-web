// Shared Groq chat call for the image endpoints (board, words, ketchup).
// Groq retires models now and then; when the configured one is refused, this asks Groq which models
// exist right now and tries the vision-capable ones, so the apps keep working without a redeploy.
const BASE = 'https://api.groq.com/openai/v1';
const PREFERRED = [
  process.env.GROQ_VISION_MODEL,
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
].filter(Boolean);
const VISION_HINT = /(vision|llama-4|scout|maverick|-vl|vl-|gemma-3|pixtral|qwen.*vl)/i;

let working = null;        // the model that answered last, reused while this function instance lives

const modelGone = (status, msg) =>
  status === 404 || /decommission|deprecat|does not exist|not found|model_not_found|no longer supported|not support|image|vision|multimodal|content must be a string|messages\.\d+\.content/i.test(msg || '');

const NOT_CHAT = /(whisper|tts|guard|distil|playai|orpheus|embed|compound|prompt-guard|safeguard)/i;

/** Groq's current models: likely-vision names first, then any other chat model (each refusal is quick). */
async function listVisionModels(apiKey) {
  try {
    const r = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
    const j = await r.json();
    const ids = (j.data || []).filter(m => m.active !== false).map(m => m.id).filter(id => !NOT_CHAT.test(id));
    return [...ids.filter(id => VISION_HINT.test(id)), ...ids.filter(id => !VISION_HINT.test(id))].slice(0, 12);
  } catch (e) {
    return [];
  }
}

async function once(apiKey, model, body, json) {
  const b = { ...body, model };
  if (json) b.response_format = { type: 'json_object' };
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(b),
  });
  const data = await r.json().catch(() => ({}));
  const msg = (data && data.error && data.error.message) || '';
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return { ok: r.ok, status: r.status, msg, text };
}

/**
 * body: {messages, max_tokens, temperature}. json: ask for a JSON object (falls back to plain
 * when a model refuses JSON mode). Returns {ok, text, model} or {ok:false, status, detail}.
 */
export async function chat(apiKey, body, json = true) {
  const tried = new Set();
  let queue = working ? [working, ...PREFERRED] : [...PREFERRED];
  let discovered = false, last = { status: 502, msg: 'no model' };
  while (queue.length) {
    const model = queue.shift();
    if (tried.has(model)) continue;
    tried.add(model);
    let r = await once(apiKey, model, body, json);
    if (!r.ok && r.status === 400 && json && !modelGone(r.status, r.msg)) r = await once(apiKey, model, body, false);
    if (r.ok) { working = model; return { ok: true, text: r.text || '', model }; }
    last = r;
    if (!modelGone(r.status, r.msg)) break;               // a real error (key, rate limit, bad image): don't hop models
    if (!queue.length && !discovered) { discovered = true; queue = await listVisionModels(apiKey); }
  }
  return { ok: false, status: last.status, detail: String(last.msg || `HTTP ${last.status}`).slice(0, 240) };
}
