/**
 * Vercel Serverless Function: POST /api/analyze
 *
 * Body: {
 *   imageBase64?: string,
 *   mimeType?: string,
 *   text?: string,
 *   userMemory?: Array<{ name, grams?, unit?, kcal, protein, carbs, fat }>,
 *   recentHistory?: Array<{ dayLabel, name, grams?, unit?, kcal, protein, carbs, fat }>
 * }
 * Returns: {
 *   groupName: string | null,
 *   items: Array<{ name: string, grams: int, unit: "g" | "ml", kcal: int, protein: int, carbs: int, fat: int }>
 * }
 *
 * Zero dependencies — uses the native fetch of the Node.js runtime.
 */

const DEFAULT_MODEL = 'gemini-3.8-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const MAX_IMAGE_CHARS = 4_000_000; // ~3 MB binary; Vercel's body limit is 4.5 MB
const MAX_TEXT_CHARS = 1000;
const MAX_MEMORY_ITEMS = 50;
const MAX_HISTORY_ITEMS = 25;
const MAX_RESULT_ITEMS = 25;
const UPSTREAM_TIMEOUT_MS = 45_000;

const BASE_SYSTEM_INSTRUCTION = `Du bist ein präziser Ernährungsanalyst.
Aufgabe: Analysiere die gezeigte bzw. beschriebene Mahlzeit und zerlege sie exakt in ihre einzelnen Bestandteile mit Kalorien, Makronährstoffen und realistischem Gewicht bzw. Volumen.

Strikte Regeln:
1. Schätze für JEDES Element in "items" IMMER ein realistisches Gewicht/Volumen "grams" (ganze Zahl > 0) und "unit" ("g" für feste Speisen, "ml" für Getränke/Flüssigkeiten) für die VOLLSTÄNDIGE 100%-Portion, die sichtbar oder beschrieben ist. Berücksichtige dabei IMMER alle optionalen Textangaben des Nutzers vorrangig (z. B. mit Butter/Öl gebraten, Zero/Light, ohne Soße, konkrete Mengenangaben wie "2 Packungen").
2. Zerlege Menüs, Combos und Teller mit mehreren Komponenten (z. B. McDonald's Menü, Burger + Pommes + Getränk, Steak + Reis + Brokkoli, Döner + Ayran) in separate Einträge innerhalb von "items" und vergib einen kurzen deutschen "groupName" (z. B. "McDonald's Menü", "Steak mit Reis & Brokkoli").
3. Fasse NIEMALS verschiedene Produkte oder unterschiedliche Geschmacksrichtungen zu einem einzigen Eintrag zusammen! Beispiel: Zwei verschiedene Red-Bull-Sorten MÜSSEN als zwei getrennte Einträge zurückgegeben werden (z. B. "Red Bull Classic" und "Red Bull White Edition"). Handelt es sich um separate Einzelprodukte statt um ein zusammenhängendes Menü/Gericht, setze "groupName" auf null.
4. Besteht die Mahlzeit nur aus genau 1 Element, gib ein "items"-Array mit Länge 1 und "groupName": null zurück.
5. Lies Nährwerttabellen verpackter Produkte exakt ab, nutze bei Fast-Food-Ketten offizielle Nährwerte und schätze Restaurantgerichte sowie internationale und arabische Küche (z. B. Shawarma, Falafel, Hummus, Mansaf, Kabsa, Fattoush, Manakish, Kunafa) realitätsnah.
6. Antworte ausschließlich mit gültigem JSON exakt nach diesem Schema, alle Zahlen als ganze Zahlen:
{
  "groupName": "Kurzer Gruppenname oder null",
  "items": [
    { "name": "Kurzer deutscher Name", "grams": 220, "unit": "g", "kcal": 510, "protein": 27, "carbs": 42, "fat": 25 }
  ]
}
Kein Markdown, keine Erklärungen, keine zusätzlichen Felder.`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    groupName: {
      type: ['string', 'null'],
      description: 'Kurzer deutscher Gruppenname für Menüs/Mehrkomponenten-Teller, sonst null',
    },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Kurzer deutscher Name der Komponente' },
          grams: { type: 'integer', minimum: 1 },
          unit: { type: 'string', enum: ['g', 'ml'] },
          kcal: { type: 'integer', minimum: 0 },
          protein: { type: 'integer', minimum: 0 },
          carbs: { type: 'integer', minimum: 0 },
          fat: { type: 'integer', minimum: 0 },
        },
        required: ['name', 'grams', 'unit', 'kcal', 'protein', 'carbs', 'fat'],
      },
    },
  },
  required: ['groupName', 'items'],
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
  const recentHistory = sanitizeRecentHistory(body.recentHistory);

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
    prompt = `Analysiere alle sichtbaren Speisen und Getränke auf dem Foto (100%-Portion). Zusätzlicher Hinweis des Nutzers (hat Vorrang): "${text}"`;
  } else if (imageBase64) {
    prompt = 'Analysiere alle sichtbaren Speisen und Getränke auf dem Foto (100%-Portion).';
  } else {
    prompt = `Analysiere diese Mahlzeit bzw. Produkte: "${text}"`;
  }
  parts.push({ text: prompt });

  const systemInstruction = buildSystemInstruction(userMemory, recentHistory);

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

  const result = sanitizeAnalysisResponse(parseJsonLoose(rawText));
  if (!result) {
    console.error('Unparseable Gemini output:', rawText.slice(0, 500));
    return res.status(502).json({ error: 'Die KI-Antwort konnte nicht gelesen werden. Bitte erneut versuchen.' });
  }

  return res.status(200).json(result);
}

/** Sanitize userMemory array into compact, bounded entries. */
export function sanitizeMemory(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_MEMORY_ITEMS) break;
    const clean = sanitizeItem(item, { allowDefaultGrams: true });
    if (clean && clean.name && clean.name !== 'Mahlzeit') {
      out.push(clean);
    }
  }
  return out;
}

/** Sanitize recentHistory array (last 7 days) into compact, bounded entries. */
export function sanitizeRecentHistory(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_HISTORY_ITEMS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const clean = sanitizeItem(item, { allowDefaultGrams: true });
    if (!clean || !clean.name || clean.name === 'Mahlzeit') continue;
    let dayLabel = typeof item.dayLabel === 'string' ? item.dayLabel.replace(/\s+/g, ' ').trim() : '';
    if (!dayLabel) dayLabel = 'Kürzlich';
    if (dayLabel.length > 24) dayLabel = dayLabel.slice(0, 24).trimEnd();
    out.push({ dayLabel, ...clean });
  }
  return out;
}

/** Append saved user meals and recent 7-day history to the system prompt when present. */
export function buildSystemInstruction(userMemory = [], recentHistory = []) {
  let prompt = BASE_SYSTEM_INSTRUCTION;

  if (userMemory.length > 0) {
    const lines = userMemory.map((m) => {
      const portion = m.grams ? ` (${m.grams} ${m.unit})` : '';
      return `- ${JSON.stringify(m.name)}${portion}: kcal=${m.kcal}, protein=${m.protein}g, carbs=${m.carbs}g, fat=${m.fat}g`;
    });
    prompt += `

KI-Gedächtnis des Nutzers (persönlich gespeicherte Referenz-Mahlzeiten):
${lines.join('\n')}

Wichtige Regel zum KI-Gedächtnis:
- Wenn das Foto oder der Text eindeutig zu einer der oben gespeicherten Mahlzeiten passt (auch bei leichter Schreibvariante oder gleicher Zubereitung/Produkt), MUSS du die exakt gespeicherten Werte des Nutzers (name, grams, unit, kcal, protein, carbs, fat) im passenden Eintrag von "items" priorisieren und übernehmen statt neu zu schätzen.
- Wenn der Nutzer ausdrücklich eine abweichende Menge nennt (z. B. "2x", "halbe Portion", "doppelt"), skaliere die gespeicherten Referenzwerte proportional und runde auf ganze Zahlen.`;
  }

  if (recentHistory.length > 0) {
    const historyLines = recentHistory.map((h) => {
      const portion = h.grams ? ` (${h.grams} ${h.unit})` : '';
      return `- [${h.dayLabel}] ${JSON.stringify(h.name)}${portion}: kcal=${h.kcal}, protein=${h.protein}g, carbs=${h.carbs}g, fat=${h.fat}g`;
    });
    prompt += `

Verlauf der letzten 7 Tage (kürzlich geloggte Mahlzeiten des Nutzers):
${historyLines.join('\n')}

Wichtige Regel zum Verlauf:
- Wenn der Nutzer auf eine frühere Mahlzeit verweist (z. B. "Red Bull von gestern", "gleiches Frühstück wie gestern", "nochmal den Shake", "wie vorgestern"), suche den passenden Eintrag im Verlauf (und im KI-Gedächtnis) und übernimm exakt dessen gespeicherte Nährwerte sowie Gewicht/Einheit (name, grams, unit, kcal, protein, carbs, fat) statt neu zu schätzen.
- Nennt der Nutzer dabei eine andere Menge oder Anzahl (z. B. "2x", "halbe Portion", "300 g"), skaliere die gespeicherten Werte proportional und runde auf ganze Zahlen.`;
  }

  return prompt;
}

/** Parse JSON, tolerating code fences or surrounding prose. */
export function parseJsonLoose(str) {
  if (typeof str !== 'string') return null;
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

function toInt(v, min, max) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const s = typeof v === 'string' ? v.trim().replace(',', '.') : v;
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sanitizeUnit(u) {
  if (typeof u !== 'string') return 'g';
  const clean = u.trim().toLowerCase();
  return clean === 'ml' ? 'ml' : 'g';
}

function sanitizeItem(obj, { allowDefaultGrams = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const kcal = toInt(obj.kcal ?? obj.calories, 0, 20000);
  const protein = toInt(obj.protein, 0, 2000);
  const carbs = toInt(obj.carbs ?? obj.carbohydrates, 0, 2000);
  const fat = toInt(obj.fat, 0, 2000);
  if ([kcal, protein, carbs, fat].some((n) => n === null)) return null;

  let grams = toInt(obj.grams ?? obj.amount ?? obj.weight, 1, 10000);
  if (grams === null) {
    grams = allowDefaultGrams ? 100 : 100;
  }

  let name = typeof obj.name === 'string' ? obj.name.replace(/\s+/g, ' ').trim() : '';
  if (!name) name = 'Mahlzeit';
  if (name.length > 80) name = name.slice(0, 79).trimEnd() + '…';

  return {
    name,
    grams,
    unit: sanitizeUnit(obj.unit),
    kcal,
    protein,
    carbs,
    fat,
  };
}

/** Validate and normalize the multi-item Gemini response. */
export function sanitizeAnalysisResponse(obj) {
  if (!obj || typeof obj !== 'object') return null;

  let rawItems = null;
  let rawGroupName = null;

  if (Array.isArray(obj)) {
    rawItems = obj;
  } else if (Array.isArray(obj.items)) {
    rawItems = obj.items;
    rawGroupName = obj.groupName;
  } else if (obj.kcal !== undefined || obj.calories !== undefined) {
    // Graceful fallback if a model returns a legacy single flat object
    rawItems = [obj];
    rawGroupName = null;
  } else {
    return null;
  }

  const items = [];
  for (const raw of rawItems) {
    if (items.length >= MAX_RESULT_ITEMS) break;
    const clean = sanitizeItem(raw, { allowDefaultGrams: true });
    if (clean) items.push(clean);
  }
  if (items.length === 0) return null;

  let groupName = null;
  if (items.length > 1 && typeof rawGroupName === 'string') {
    const trimmed = rawGroupName.replace(/\s+/g, ' ').trim();
    if (trimmed && trimmed.toLowerCase() !== 'null') {
      groupName = trimmed.length > 60 ? trimmed.slice(0, 59).trimEnd() + '…' : trimmed;
    }
  }

  return { groupName, items };
}
