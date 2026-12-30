/**
 * Vercel Serverless Function: POST /api/analyze
 *
 * Body: { imageBase64?: string, mimeType?: string, text?: string, userMemory?: Array<{ name, kcal, protein, carbs, fat }> }
 * Returns: { name: string, kcal: int, protein: int, carbs: int, fat: int }
 *
 * Zero dependencies — uses the native fetch of the Node.js runtime.
 */

const DEFAULT_MODEL = 'gemini-3.8-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const MAX_IMAGE_CHARS = 4_000_000; // ~3 MB binary; Vercel's body limit is 4.5 MB
const MAX_TEXT_CHARS = 1000;
const MAX_MEMORY_ITEMS = 50;
const UPSTREAM_TIMEOUT_MS = 45_000;

const BASE_SYSTEM_INSTRUCTION = `Du bist ein präziser Ernährungsanalyst.
Aufgabe: Schätze Kalorien und Makronährstoffe der gezeigten bzw. beschriebenen Mahlzeit so genau wie möglich.

Regeln:
- Lies Nährwerttabellen und Etiketten verpackter Produkte exakt ab und rechne auf die tatsächlich verzehrte Menge hoch.
- Erkenne Fast-Food-Produkte bekannter Ketten und nutze deren offizielle Nährwerte.
- Erkenne Restaurantgerichte sowie internationale und arabische Küche (z. B. Shawarma, Falafel, Hummus, Mansaf, Kabsa, Fattoush, Manakish, Kunafa) und schätze realistische Portionsgrößen.
- Die optionalen Textangaben des Nutzers haben IMMER Vorrang vor deiner visuellen Einschätzung: Mengen (z. B. "2 Packungen", "halbe Portion"), zusätzliches Öl/Butter/Soßen oder nur teilweise gegessene Portionen müssen exakt berücksichtigt werden.
- Wenn nur Text vorliegt, nutze typische Standardportionen, sofern keine Menge genannt ist.
- Antworte ausschließlich mit gültigem JSON exakt nach diesem Schema, alle Zahlen als ganze Zahlen (Protein, Kohlenhydrate, Fett in Gramm):
{ "name": "Kurzer deutscher Name der Mahlzeit", "kcal": 0, "protein": 0, "carbs": 0, "fat": 0 }
- Kein Markdown, keine Erklärungen, keine zusätzlichen Felder.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Kurzer deutscher Name der Mahlzeit' },
    kcal: { type: 'integer', minimum: 0 },
    protein: { type: 'integer', minimum: 0 },
    carbs: { type: 'integer', minimum: 0 },
    fat: { type: 'integer', minimum: 0 },
  },
  required: ['name', 'kcal', 'protein', 'carbs', 'fat'],
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Nur POST-Anfragen sind erlaubt.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Server-Konfiguration fehlt: GEMINI_API_KEY ist nicht gesetzt.' });
  }
  const model = (process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();

  // --- Parse & validate input -------------------------------------------
  let body = req.body;
  try {
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') body = body ? JSON.parse(body) : {};
  } catch {
    return res.status(400).json({ error: 'Ungültiges JSON im Request.' });
  }
  if (!body || typeof body !== 'object') body = {};

  const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT_CHARS) : '';
  let imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  let mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
  const userMemory = sanitizeMemory(body.userMemory);

  // Accept data URLs as well ("data:image/jpeg;base64,....")
  const dataUrl = /^data:([\w/+.-]+);base64,/i.exec(imageBase64);
  if (dataUrl) {
    mimeType = mimeType || dataUrl[1].toLowerCase();
    imageBase64 = imageBase64.slice(dataUrl[0].length);
  }

  if (imageBase64) {
    if (imageBase64.length > MAX_IMAGE_CHARS) {
      return res.status(413).json({ error: 'Das Bild ist zu groß.' });
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(imageBase64)) {
      return res.status(400).json({ error: 'Ungültige Bilddaten.' });
    }
    mimeType = mimeType || 'image/jpeg';
    if (!ALLOWED_MIME.has(mimeType)) {
      return res.status(400).json({ error: 'Nicht unterstütztes Bildformat.' });
    }
  }

  if (!imageBase64 && !text) {
    return res.status(400).json({ error: 'Bitte ein Foto oder eine Beschreibung senden.' });
  }

  // --- Build Gemini request ---------------------------------------------
  const parts = [];
  if (imageBase64) {
    parts.push({ inlineData: { mimeType, data: imageBase64.replace(/\s/g, '') } });
  }
  let prompt;
  if (imageBase64 && text) {
    prompt = `Analysiere die Mahlzeit auf dem Foto. Zusätzliche Angaben des Nutzers (haben Vorrang): "${text}"`;
  } else if (imageBase64) {
    prompt = 'Analysiere die Mahlzeit auf dem Foto.';
  } else {
    prompt = `Analysiere diese Mahlzeit: "${text}"`;
  }
  parts.push({ text: prompt });

  const systemInstruction = buildSystemInstruction(userMemory);

  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseJsonSchema: RESPONSE_SCHEMA,
    },
  };

  // --- Call Gemini ---------------------------------------------------------
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err && err.name === 'AbortError';
    console.error('Gemini request failed:', err);
    return res.status(timedOut ? 504 : 502).json({
      error: timedOut ? 'Die KI-Analyse hat zu lange gedauert. Bitte erneut versuchen.' : 'KI-Dienst nicht erreichbar.',
    });
  }
  clearTimeout(timer);

  let data;
  try {
    data = await upstream.json();
  } catch {
    data = null;
  }

  if (!upstream.ok) {
    const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${upstream.status}`;
    console.error('Gemini API error:', upstream.status, msg);
    const status = upstream.status === 429 ? 429 : 502;
    return res.status(status).json({
      error: status === 429 ? 'Zu viele Anfragen – bitte kurz warten und erneut versuchen.' : 'Die KI-Analyse ist fehlgeschlagen.',
      detail: msg,
    });
  }

  const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
  const rawText =
    candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('')
      : '';

  if (!rawText) {
    const blocked = data && data.promptFeedback && data.promptFeedback.blockReason;
    return res.status(502).json({
      error: blocked ? 'Die Anfrage wurde von der KI blockiert.' : 'Keine Antwort von der KI erhalten.',
    });
  }

  const result = sanitize(parseJsonLoose(rawText));
  if (!result) {
    console.error('Unparseable Gemini output:', rawText.slice(0, 500));
    return res.status(502).json({ error: 'Die KI-Antwort konnte nicht gelesen werden. Bitte erneut versuchen.' });
  }

  return res.status(200).json(result);
}

/** Sanitize userMemory array into compact, bounded entries. */
function sanitizeMemory(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_MEMORY_ITEMS) break;
    const clean = sanitize(item);
    if (clean && clean.name && clean.name !== 'Mahlzeit') {
      out.push(clean);
    }
  }
  return out;
}

/** Append saved user meals to the system prompt when present. */
function buildSystemInstruction(userMemory) {
  if (!userMemory.length) return BASE_SYSTEM_INSTRUCTION;
  const lines = userMemory.map(
    (m) => `- ${JSON.stringify(m.name)}: kcal=${m.kcal}, protein=${m.protein}g, carbs=${m.carbs}g, fat=${m.fat}g`,
  );
  return `${BASE_SYSTEM_INSTRUCTION}

KI-Gedächtnis des Nutzers (persönlich gespeicherte Referenz-Mahlzeiten):
${lines.join('\n')}

Wichtige Regel zum KI-Gedächtnis:
- Wenn das Foto oder der Text eindeutig zu einer der oben gespeicherten Mahlzeiten passt (auch bei leichter Schreibvariante oder gleicher Zubereitung/Produkt), MUSS du die exakt gespeicherten Werte des Nutzers (name, kcal, protein, carbs, fat) priorisieren und übernehmen statt neu zu schätzen.
- Wenn der Nutzer ausdrücklich eine abweichende Menge nennt (z. B. "2x", "halbe Portion", "doppelt"), skaliere die gespeicherten Referenzwerte proportional und runde auf ganze Zahlen.`;
}

/** Parse JSON, tolerating code fences or surrounding prose. */
function parseJsonLoose(str) {
  try {
    return JSON.parse(str);
  } catch {
    const match = /\{[\s\S]*\}/.exec(str);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

/** Coerce to the strict output schema with sane, non-negative integers. */
function sanitize(obj) {
  if (Array.isArray(obj)) obj = obj[0];
  if (!obj || typeof obj !== 'object') return null;

  const toInt = (v, max) => {
    const n = typeof v === 'string' ? parseFloat(v.replace(',', '.')) : Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(0, Math.round(n)));
  };

  const kcal = toInt(obj.kcal ?? obj.calories, 20000);
  const protein = toInt(obj.protein, 2000);
  const carbs = toInt(obj.carbs ?? obj.carbohydrates, 2000);
  const fat = toInt(obj.fat, 2000);
  if ([kcal, protein, carbs, fat].some((n) => n === null)) return null;

  let name = typeof obj.name === 'string' ? obj.name.replace(/\s+/g, ' ').trim() : '';
  if (!name) name = 'Mahlzeit';
  if (name.length > 80) name = name.slice(0, 79).trimEnd() + '…';

  return { name, kcal, protein, carbs, fat };
}
