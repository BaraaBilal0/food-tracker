/* Kalorien — KI Food Tracker (Vanilla JS, no build step) */
'use strict';

(() => {
  // ---------------------------------------------------------------------------
  // Constants & pure helpers (shared with Node unit tests)
  // ---------------------------------------------------------------------------
  const DEFAULT_TARGETS = Object.freeze({ kcal: 3000, protein: 180, carbs: 350, fat: 95 });
  const TARGETS_KEY = 'ft-targets';
  const MEMORY_KEY = 'ft-memory';
  const MAX_MEMORY_ITEMS = 50;
  const BACKUP_SCHEMA_VERSION = 1;
  const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const LEGACY_DAY_KEY_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
  const IMG_MAX_W = 1024;
  const IMG_MAX_H = 1366;
  const IMG_QUALITY = 0.75;
  const BARCODE_CANVAS_MAX = 1200;
  const BARCODE_TIMEOUT_MS = 1500;
  const OFF_TIMEOUT_MS = 3000;
  const REQUEST_TIMEOUT_MS = 60_000;
  const ZXING_ESM_URL = 'https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm';

  const nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
  const fmt = (n) => nf.format(Math.round(n || 0));
  const fmt1 = (n) => nf1.format(Math.round((Number(n) || 0) * 10) / 10);
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

  const clampInt = (v, min, max) => {
    if (v === null || v === undefined || typeof v === 'boolean') return null;
    const s = typeof v === 'string' ? v.trim().replace(',', '.') : v;
    if (s === '') return null;
    const n = Math.round(Number(s));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
  };

  const parseStrictNonNeg = (v) => {
    if (v === null || v === undefined || typeof v === 'boolean') return null;
    if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
    if (typeof v === 'string') {
      const s = v.trim().replace(',', '.');
      if (!s) return null;
      const n = Number(s);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    return null;
  };

  /** Strict local-timezone calendar date key: YYYY-MM-DD (NEVER uses toISOString). */
  function toLocalDateKey(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** Parse YYYY-MM-DD into a local noon Date; returns null on invalid calendar dates. */
  function parseLocalDateKey(key) {
    if (typeof key !== 'string' || !DAY_KEY_RE.test(key)) return null;
    const [ys, ms, ds] = key.split('-');
    const y = Number(ys);
    const m = Number(ms);
    const day = Number(ds);
    const d = new Date(y, m - 1, day, 12, 0, 0, 0);
    if (d.getFullYear() !== y || d.getMonth() + 1 !== m || d.getDate() !== day) return null;
    return d;
  }

  /** Step a YYYY-MM-DD key by deltaDays in local time, optionally clamped to maxKey (today). */
  function stepDateKey(key, deltaDays, maxKey = null) {
    const base = parseLocalDateKey(key) || new Date();
    const stepped = new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays, 12, 0, 0, 0);
    const nextKey = toLocalDateKey(stepped);
    if (maxKey && DAY_KEY_RE.test(maxKey) && nextKey > maxKey) return maxKey;
    return nextKey;
  }

  const shortNavDateFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short' });
  const shortNavDateYearFmt = new Intl.DateTimeFormat('de-DE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: '2-digit',
  });

  function formatDateNavLabel(key, todayKey = toLocalDateKey()) {
    if (key === todayKey) return 'Heute';
    if (key === stepDateKey(todayKey, -1, null)) return 'Gestern';
    const d = parseLocalDateKey(key);
    if (!d) return key;
    return key.slice(0, 4) === todayKey.slice(0, 4) ? shortNavDateFmt.format(d) : shortNavDateYearFmt.format(d);
  }

  function tsForDateKey(key, now = new Date()) {
    if (key === toLocalDateKey(now)) return now.getTime();
    const d = parseLocalDateKey(key);
    if (!d) return now.getTime();
    return new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate(),
      now.getHours(),
      now.getMinutes(),
      now.getSeconds(),
      now.getMilliseconds(),
    ).getTime();
  }

  const timeLabel = (ts) => {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const uid = () =>
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  function sumMeals(meals) {
    return meals.reduce(
      (acc, m) => {
        acc.kcal += Number(m.kcal) || 0;
        acc.protein += Number(m.protein) || 0;
        acc.carbs += Number(m.carbs) || 0;
        acc.fat += Number(m.fat) || 0;
        return acc;
      },
      { kcal: 0, protein: 0, carbs: 0, fat: 0 },
    );
  }

  // ---------------------------------------------------------------------------
  // OpenFoodFacts 0ms Plausibility Math-Check & Portion Scaling
  // ---------------------------------------------------------------------------
  function validateOffNutriments(nutriments) {
    if (!isPlainObject(nutriments)) return { valid: false, reason: 'missing_nutriments' };

    const kcal = parseStrictNonNeg(nutriments['energy-kcal_100g']);
    const P = parseStrictNonNeg(nutriments.proteins_100g);
    const C = parseStrictNonNeg(nutriments.carbohydrates_100g);
    const F = parseStrictNonNeg(nutriments.fat_100g);

    if (kcal === null || P === null || C === null || F === null) {
      return { valid: false, reason: 'incomplete_nutriments' };
    }

    const atwater = P * 4 + C * 4 + F * 9;

    // Zero-calorie allowance (water, diet soda, black coffee/tea)
    if (kcal <= 5 && P <= 1 && C <= 1 && F <= 1) {
      return {
        valid: true,
        zeroCal: true,
        atwater,
        per100: { kcal, protein: P, carbs: C, fat: F },
      };
    }

    // Atwater plausibility bounds (0.65x..1.25x tolerates fiber/polyols while rejecting broken DB rows)
    if (atwater > 0 && kcal >= atwater * 0.65 && kcal <= atwater * 1.25) {
      return {
        valid: true,
        zeroCal: false,
        atwater,
        per100: { kcal, protein: P, carbs: C, fat: F },
      };
    }

    return { valid: false, reason: 'implausible_atwater', kcal, atwater };
  }

  function parseGramHint(rawQty, rawText = '') {
    let n = parseStrictNonNeg(rawQty);
    if ((n === null || n <= 0) && typeof rawText === 'string') {
      const m = /(\d+(?:[.,]\d+)?)\s*(?:g|gr|gramm|ml)\b/i.exec(rawText);
      if (m) n = parseStrictNonNeg(m[1]);
    }
    if (n === null || n < 5 || n > 2500) return null;
    return Math.round(n);
  }

  function buildQuickGrams(servingGrams, packageGrams) {
    const chips = [{ grams: 100, label: '100 g' }];
    const seen = new Set([100]);
    if (servingGrams && !seen.has(servingGrams)) {
      seen.add(servingGrams);
      chips.push({ grams: servingGrams, label: `Portion · ${servingGrams} g` });
    }
    if (packageGrams && !seen.has(packageGrams)) {
      seen.add(packageGrams);
      chips.push({ grams: packageGrams, label: `Packung · ${packageGrams} g` });
    }
    return chips;
  }

  function parseOffProduct(apiData, code = '') {
    if (!isPlainObject(apiData) || Number(apiData.status) !== 1 || !isPlainObject(apiData.product)) {
      return null;
    }
    const p = apiData.product;
    const check = validateOffNutriments(p.nutriments);
    if (!check.valid) return null;

    const nameDe = typeof p.product_name_de === 'string' ? p.product_name_de.replace(/\s+/g, ' ').trim() : '';
    const nameGeneric = typeof p.product_name === 'string' ? p.product_name.replace(/\s+/g, ' ').trim() : '';
    const rawBrands = typeof p.brands === 'string' ? p.brands.split(',')[0].replace(/\s+/g, ' ').trim() : '';

    const name = (nameDe || nameGeneric || rawBrands || 'Gescanntes Produkt').slice(0, 72);
    const brand = rawBrands && normName(rawBrands) !== normName(name) ? rawBrands.slice(0, 40) : '';

    const servingGrams = parseGramHint(p.serving_quantity, p.serving_size);
    const packageGrams = parseGramHint(p.product_quantity);
    const chips = buildQuickGrams(servingGrams, packageGrams);
    const defaultGrams = servingGrams || (packageGrams && packageGrams <= 400 ? packageGrams : 100);

    return {
      code: String(code || ''),
      name,
      brand,
      per100: check.per100,
      chips,
      defaultGrams,
    };
  }

  function scalePortion(per100, grams) {
    const g = Number(grams);
    const factor = Number.isFinite(g) && g > 0 ? g / 100 : 0;
    return {
      kcal: Math.min(20000, Math.max(0, Math.round((per100.kcal || 0) * factor))),
      protein: Math.min(2000, Math.max(0, Math.round((per100.protein || 0) * factor))),
      carbs: Math.min(2000, Math.max(0, Math.round((per100.carbs || 0) * factor))),
      fat: Math.min(2000, Math.max(0, Math.round((per100.fat || 0) * factor))),
    };
  }

  // ---------------------------------------------------------------------------
  // Memory Sorting / Filtering, Rolling 7-Day Average & Backup Validation
  // ---------------------------------------------------------------------------
  function sortAndFilterMemory(list, query = '') {
    const sorted = [...list].sort((a, b) => (b.useCount || 0) - (a.useCount || 0) || (b.lastUsed || 0) - (a.lastUsed || 0));
    const tokens = normName(query).split(' ').filter(Boolean);
    if (!tokens.length) return sorted;
    return sorted.filter((item) => {
      const hay = normName(item.name);
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  function computeRolling7DayAverage(getDayFn, targets, refDate = new Date()) {
    let activeDays = 0;
    let kcalSum = 0;
    let proteinSum = 0;

    for (let i = 0; i < 7; i++) {
      const d = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - i, 12, 0, 0, 0);
      const totals = sumMeals(getDayFn(toLocalDateKey(d)));
      if (totals.kcal > 0) {
        activeDays++;
        kcalSum += totals.kcal;
        proteinSum += totals.protein;
      }
    }

    if (activeDays === 0) {
      return { activeDays: 0, avgKcal: null, avgProtein: null, kcalDelta: null, proteinDelta: null };
    }

    const avgKcal = Math.round(kcalSum / activeDays);
    const avgProtein = Math.round(proteinSum / activeDays);
    return {
      activeDays,
      avgKcal,
      avgProtein,
      kcalDelta: avgKcal - (targets.kcal || DEFAULT_TARGETS.kcal),
      proteinDelta: avgProtein - (targets.protein || DEFAULT_TARGETS.protein),
    };
  }

  function validateStrictIntRange(val, min, max) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    const rounded = Math.round(val);
    if (rounded < min || rounded > max) return null;
    return rounded;
  }

  function createBackupPayload(storageLike, exportedAt = new Date().toISOString()) {
    let targets = null;
    try {
      const rawTargets = storageLike.getItem(TARGETS_KEY);
      if (rawTargets) {
        const parsed = JSON.parse(rawTargets);
        if (isPlainObject(parsed)) {
          const kcal = clampInt(parsed.kcal, 500, 20000);
          const protein = clampInt(parsed.protein, 0, 2000);
          const carbs = clampInt(parsed.carbs, 0, 2000);
          const fat = clampInt(parsed.fat, 0, 2000);
          if ([kcal, protein, carbs, fat].every((v) => v !== null)) {
            targets = { kcal, protein, carbs, fat };
          }
        }
      }
    } catch {
      /* ignore corrupt key on export */
    }

    let memory = [];
    try {
      const rawMem = storageLike.getItem(MEMORY_KEY);
      if (rawMem) {
        const parsed = JSON.parse(rawMem);
        if (Array.isArray(parsed)) {
          memory = normalizeMemoryArray(parsed);
        }
      }
    } catch {
      /* ignore */
    }

    const days = {};
    const keys = [];
    for (let i = 0; i < storageLike.length; i++) {
      const k = storageLike.key(i);
      if (k && parseLocalDateKey(k)) keys.push(k);
    }
    keys.sort();
    for (const k of keys) {
      try {
        const parsed = JSON.parse(storageLike.getItem(k));
        if (Array.isArray(parsed)) {
          const cleanMeals = parsed
            .filter((m) => isPlainObject(m))
            .map((m) => ({
              id: typeof m.id === 'string' && m.id.trim() ? m.id.trim() : uid(),
              name: (typeof m.name === 'string' && m.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit',
              kcal: clampInt(m.kcal, 0, 20000) ?? 0,
              protein: clampInt(m.protein, 0, 2000) ?? 0,
              carbs: clampInt(m.carbs, 0, 2000) ?? 0,
              fat: clampInt(m.fat, 0, 2000) ?? 0,
              ts: typeof m.ts === 'number' && Number.isFinite(m.ts) ? Math.round(m.ts) : parseLocalDateKey(k).getTime(),
              ...(typeof m.source === 'string' ? { source: m.source } : {}),
            }));
          if (cleanMeals.length > 0) days[k] = cleanMeals;
        }
      } catch {
        /* ignore */
      }
    }

    return {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt,
      data: {
        targets,
        memory,
        days,
      },
    };
  }

  function validateBackupPayload(rawInput) {
    let payload = rawInput;
    if (typeof rawInput === 'string') {
      try {
        payload = JSON.parse(rawInput);
      } catch {
        return { valid: false, error: 'Ungültige JSON-Datei.' };
      }
    }

    if (!isPlainObject(payload)) {
      return { valid: false, error: 'Ungültiges Backup-Format.' };
    }
    if (payload.schemaVersion !== BACKUP_SCHEMA_VERSION) {
      return { valid: false, error: 'Nicht unterstützte Backup-Version.' };
    }
    if (typeof payload.exportedAt !== 'string' || Number.isNaN(Date.parse(payload.exportedAt))) {
      return { valid: false, error: 'Zeitstempel im Backup fehlt oder ist ungültig.' };
    }
    if (!isPlainObject(payload.data)) {
      return { valid: false, error: 'Datenblock im Backup fehlt.' };
    }

    const data = payload.data;
    const allowedDataKeys = new Set(['targets', 'memory', 'days', TARGETS_KEY, MEMORY_KEY]);
    for (const k of Object.keys(data)) {
      if (!allowedDataKeys.has(k) && !parseLocalDateKey(k)) {
        return { valid: false, error: `Unbekannter Schlüssel im Backup („${k.slice(0, 24)}“).` };
      }
    }

    // 1. Validate targets
    const rawTargets = data.targets !== undefined ? data.targets : data[TARGETS_KEY];
    let normalizedTargets = null;
    if (rawTargets !== undefined && rawTargets !== null) {
      if (!isPlainObject(rawTargets)) {
        return { valid: false, error: 'Tagesziele im Backup sind beschädigt.' };
      }
      const kcal = validateStrictIntRange(rawTargets.kcal, 500, 20000);
      const protein = validateStrictIntRange(rawTargets.protein, 0, 2000);
      const carbs = validateStrictIntRange(rawTargets.carbs, 0, 2000);
      const fat = validateStrictIntRange(rawTargets.fat, 0, 2000);
      if ([kcal, protein, carbs, fat].some((v) => v === null)) {
        return { valid: false, error: 'Ungültige Zielwerte im Backup.' };
      }
      normalizedTargets = { kcal, protein, carbs, fat };
    }

    // 2. Validate memory
    const rawMemory = data.memory !== undefined ? data.memory : data[MEMORY_KEY];
    const normalizedMemory = [];
    if (rawMemory !== undefined && rawMemory !== null) {
      if (!Array.isArray(rawMemory)) {
        return { valid: false, error: 'KI-Gedächtnis im Backup ist kein Array.' };
      }
      const seen = new Set();
      for (const item of rawMemory) {
        if (!isPlainObject(item) || typeof item.name !== 'string') {
          return { valid: false, error: 'Ungültiger Eintrag im KI-Gedächtnis.' };
        }
        const name = item.name.replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!name) return { valid: false, error: 'Leerer Name im KI-Gedächtnis.' };
        const kcal = validateStrictIntRange(item.kcal, 0, 20000);
        const protein = validateStrictIntRange(item.protein, 0, 2000);
        const carbs = validateStrictIntRange(item.carbs, 0, 2000);
        const fat = validateStrictIntRange(item.fat, 0, 2000);
        if ([kcal, protein, carbs, fat].some((v) => v === null)) {
          return { valid: false, error: 'Ungültige Nährwerte im KI-Gedächtnis.' };
        }
        const useCount = item.useCount === undefined ? 0 : validateStrictIntRange(item.useCount, 0, 1_000_000);
        const lastUsed = item.lastUsed === undefined ? 0 : validateStrictIntRange(item.lastUsed, 0, 9_999_999_999_999);
        if (useCount === null || lastUsed === null) {
          return { valid: false, error: 'Ungültige Zähler im KI-Gedächtnis.' };
        }
        const key = normName(name);
        if (!seen.has(key) && normalizedMemory.length < MAX_MEMORY_ITEMS) {
          seen.add(key);
          normalizedMemory.push({ name, kcal, protein, carbs, fat, useCount, lastUsed });
        }
      }
    }

    // 3. Validate days
    let rawDaysSource = {};
    if (data.days !== undefined) {
      if (!isPlainObject(data.days)) {
        return { valid: false, error: 'Tagesprotokolle im Backup sind beschädigt.' };
      }
      rawDaysSource = data.days;
    } else {
      for (const k of Object.keys(data)) {
        if (parseLocalDateKey(k)) rawDaysSource[k] = data[k];
      }
    }

    const normalizedDays = {};
    let mealCount = 0;
    for (const [dayKey, rawMeals] of Object.entries(rawDaysSource)) {
      const parsedDay = parseLocalDateKey(dayKey);
      if (!parsedDay) {
        return { valid: false, error: `Ungültiges Datum im Backup („${String(dayKey).slice(0, 16)}“).` };
      }
      if (!Array.isArray(rawMeals)) {
        return { valid: false, error: `Mahlzeiten für ${dayKey} sind ungültig.` };
      }
      const cleanList = [];
      for (const m of rawMeals) {
        if (!isPlainObject(m) || typeof m.name !== 'string') {
          return { valid: false, error: `Beschädigter Mahlzeit-Eintrag am ${dayKey}.` };
        }
        const name = m.name.replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!name) return { valid: false, error: `Mahlzeit ohne Namen am ${dayKey}.` };
        const kcal = validateStrictIntRange(m.kcal, 0, 20000);
        const protein = validateStrictIntRange(m.protein, 0, 2000);
        const carbs = validateStrictIntRange(m.carbs, 0, 2000);
        const fat = validateStrictIntRange(m.fat, 0, 2000);
        if ([kcal, protein, carbs, fat].some((v) => v === null)) {
          return { valid: false, error: `Ungültige Nährwerte am ${dayKey}.` };
        }
        if (m.ts !== undefined && (typeof m.ts !== 'number' || !Number.isFinite(m.ts) || m.ts < 0)) {
          return { valid: false, error: `Ungültiger Zeitstempel am ${dayKey}.` };
        }
        const entry = {
          id: typeof m.id === 'string' && m.id.trim() ? m.id.trim().slice(0, 64) : uid(),
          name,
          kcal,
          protein,
          carbs,
          fat,
          ts: m.ts !== undefined ? Math.round(m.ts) : parsedDay.getTime(),
        };
        if (typeof m.source === 'string' && m.source.length <= 20) entry.source = m.source;
        cleanList.push(entry);
      }
      if (cleanList.length > 0) {
        normalizedDays[dayKey] = cleanList;
        mealCount += cleanList.length;
      }
    }

    return {
      valid: true,
      summary: {
        dayCount: Object.keys(normalizedDays).length,
        mealCount,
        memoryCount: normalizedMemory.length,
        hasTargets: normalizedTargets !== null,
      },
      normalized: {
        targets: normalizedTargets,
        memory: normalizedMemory,
        days: normalizedDays,
      },
    };
  }

  function normalizeMemoryArray(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      const name = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      const key = normName(name);
      if (!key || seen.has(key)) continue;
      const kcal = clampInt(item.kcal, 0, 20000);
      const protein = clampInt(item.protein, 0, 2000);
      const carbs = clampInt(item.carbs, 0, 2000);
      const fat = clampInt(item.fat, 0, 2000);
      if ([kcal, protein, carbs, fat].some((v) => v === null)) continue;
      const useCount = clampInt(item.useCount, 0, 1_000_000) ?? 0;
      const lastUsed = clampInt(item.lastUsed, 0, 9_999_999_999_999) ?? 0;
      seen.add(key);
      out.push({ name, kcal, protein, carbs, fat, useCount, lastUsed });
      if (out.length >= MAX_MEMORY_ITEMS) break;
    }
    return out;
  }

  // Expose pure functions for automated Node unit verification
  if (typeof globalThis !== 'undefined') {
    globalThis.__KALORIEN_CORE__ = {
      toLocalDateKey,
      parseLocalDateKey,
      stepDateKey,
      formatDateNavLabel,
      validateOffNutriments,
      parseOffProduct,
      scalePortion,
      buildQuickGrams,
      sortAndFilterMemory,
      computeRolling7DayAverage,
      createBackupPayload,
      validateBackupPayload,
    };
  }

  if (typeof document === 'undefined') return;

  // ===========================================================================
  // Browser DOM Application
  // ===========================================================================
  if (!('switch' in HTMLInputElement.prototype)) {
    document.documentElement.classList.add('no-native-switch');
  }

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---------------------------------------------------------------------------
  // Storage (localStorage) & non-destructive legacy key migration
  // ---------------------------------------------------------------------------
  const store = {
    read(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    write(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch {
        toast('Speichern fehlgeschlagen – Gerätespeicher voll oder blockiert.', { error: true });
        return false;
      }
    },
  };

  function migrateLegacyDateKeys() {
    try {
      const toMigrate = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || DAY_KEY_RE.test(k)) continue;
        const m = LEGACY_DAY_KEY_RE.exec(k);
        if (!m) continue;
        const padded = `${m[1]}-${pad(Number(m[2]))}-${pad(Number(m[3]))}`;
        if (padded !== k && parseLocalDateKey(padded)) {
          toMigrate.push([k, padded]);
        }
      }
      for (const [oldKey, newKey] of toMigrate) {
        const oldList = store.read(oldKey, []);
        if (Array.isArray(oldList) && oldList.length > 0) {
          const existing = getDay(newKey);
          const existingIds = new Set(existing.map((x) => x.id));
          for (const item of oldList) {
            if (isPlainObject(item) && (!item.id || !existingIds.has(item.id))) {
              existing.push(item);
            }
          }
          localStorage.setItem(newKey, JSON.stringify(existing));
        }
        localStorage.removeItem(oldKey);
      }
    } catch {
      /* ignore storage errors */
    }
  }

  migrateLegacyDateKeys();

  function getTargets() {
    const t = store.read(TARGETS_KEY, null) || {};
    return {
      kcal: clampInt(t.kcal, 500, 20000) ?? DEFAULT_TARGETS.kcal,
      protein: clampInt(t.protein, 0, 2000) ?? DEFAULT_TARGETS.protein,
      carbs: clampInt(t.carbs, 0, 2000) ?? DEFAULT_TARGETS.carbs,
      fat: clampInt(t.fat, 0, 2000) ?? DEFAULT_TARGETS.fat,
    };
  }

  function getDay(key) {
    if (!parseLocalDateKey(key)) return [];
    const list = store.read(key, []);
    return Array.isArray(list) ? list.filter((m) => isPlainObject(m)) : [];
  }

  function saveDay(key, meals) {
    if (!parseLocalDateKey(key)) return false;
    if (meals.length === 0) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
      return true;
    }
    return store.write(key, meals);
  }

  // ---------------------------------------------------------------------------
  // KI-Gedächtnis (User Memory with useCount & lastUsed)
  // ---------------------------------------------------------------------------
  function getMemory() {
    return normalizeMemoryArray(store.read(MEMORY_KEY, []));
  }

  function saveMemory(list) {
    if (list.length === 0) {
      try {
        localStorage.removeItem(MEMORY_KEY);
      } catch {
        /* ignore */
      }
      return true;
    }
    return store.write(MEMORY_KEY, list.slice(0, MAX_MEMORY_ITEMS));
  }

  function isRemembered(name) {
    const key = normName(name);
    if (!key) return false;
    return getMemory().some((m) => normName(m.name) === key);
  }

  function upsertMemory(entry, previousName = null) {
    const list = getMemory();
    const key = normName(entry.name);
    const prevKey = previousName ? normName(previousName) : null;
    const prevItem = list.find((m) => {
      const k = normName(m.name);
      return k === key || (prevKey && k === prevKey);
    });
    const filtered = list.filter((m) => {
      const k = normName(m.name);
      return k !== key && (!prevKey || k !== prevKey);
    });
    filtered.unshift({
      name: entry.name.slice(0, 80),
      kcal: entry.kcal,
      protein: entry.protein,
      carbs: entry.carbs,
      fat: entry.fat,
      useCount: entry.useCount ?? prevItem?.useCount ?? 0,
      lastUsed: entry.lastUsed ?? prevItem?.lastUsed ?? Date.now(),
    });
    return saveMemory(filtered);
  }

  function recordMemoryUse(name) {
    const key = normName(name);
    const list = getMemory();
    const item = list.find((m) => normName(m.name) === key);
    if (!item) return null;
    const prevState = { useCount: item.useCount || 0, lastUsed: item.lastUsed || 0 };
    item.useCount = prevState.useCount + 1;
    item.lastUsed = Date.now();
    saveMemory(list);
    return prevState;
  }

  function restoreMemoryUse(name, prevState) {
    if (!prevState) return;
    const key = normName(name);
    const list = getMemory();
    const item = list.find((m) => normName(m.name) === key);
    if (!item) return;
    item.useCount = prevState.useCount;
    item.lastUsed = prevState.lastUsed;
    saveMemory(list);
  }

  function removeMemory(name) {
    const key = normName(name);
    const list = getMemory();
    const idx = list.findIndex((m) => normName(m.name) === key);
    if (idx === -1) return null;
    const [removed] = list.splice(idx, 1);
    return saveMemory(list) ? removed : null;
  }

  // ---------------------------------------------------------------------------
  // Toast (rendered in the top layer via popover so it shows above modal sheets)
  // ---------------------------------------------------------------------------
  const toastEl = $('#toast');
  const toastMsg = $('#toastMsg');
  const toastAction = $('#toastAction');
  const supportsPopover = typeof toastEl.showPopover === 'function';
  let toastTimer = 0;
  let toastActionHandler = null;

  if (supportsPopover) {
    toastEl.setAttribute('popover', 'manual');
    toastEl.hidden = false;
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (supportsPopover) {
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
    } else {
      toastEl.hidden = true;
    }
    toastActionHandler = null;
  }

  function toast(message, { error = false, actionLabel = '', onAction = null, duration } = {}) {
    clearTimeout(toastTimer);
    toastMsg.textContent = message;
    toastEl.classList.toggle('error', error);
    toastEl.setAttribute('aria-live', error ? 'assertive' : 'polite');
    toastEl.classList.toggle('in-sheet', !!document.querySelector('dialog[open]'));

    toastActionHandler = onAction;
    toastAction.hidden = !actionLabel;
    toastAction.textContent = actionLabel;

    if (supportsPopover) {
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
      toastEl.showPopover();
    } else {
      (document.querySelector('dialog[open]') || document.body).append(toastEl);
      toastEl.hidden = false;
    }
    toastEl.style.animation = 'none';
    void toastEl.offsetWidth;
    toastEl.style.animation = '';

    toastTimer = setTimeout(hideToast, duration ?? (error ? 5000 : actionLabel ? 4500 : 2600));
  }

  toastAction.addEventListener('click', () => {
    const fn = toastActionHandler;
    hideToast();
    if (fn) fn();
  });

  // ---------------------------------------------------------------------------
  // Dialog helpers (bottom sheets)
  // ---------------------------------------------------------------------------
  const supportsClosedBy = 'closedBy' in HTMLDialogElement.prototype;

  function setupSheet(dialog) {
    $$('[data-close]', dialog).forEach((btn) => btn.addEventListener('click', () => dialog.close()));
    if (!supportsClosedBy) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        const inside =
          r.top <= event.clientY && event.clientY <= r.top + r.height &&
          r.left <= event.clientX && event.clientX <= r.left + r.width;
        if (!inside) dialog.close();
      });
    }
  }

  if (window.visualViewport) {
    const vv = window.visualViewport;
    const root = document.documentElement;
    const updateKb = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      root.style.setProperty('--kb', kb > 80 ? `${Math.round(kb)}px` : '0px');
    };
    vv.addEventListener('resize', updateKb);
    vv.addEventListener('scroll', updateKb);
  }

  // ---------------------------------------------------------------------------
  // View switching (Heute | Bericht)
  // ---------------------------------------------------------------------------
  const tabs = [$('#tab-today'), $('#tab-report')];

  function showView(id) {
    tabs.forEach((tab) => {
      const active = tab.getAttribute('aria-controls') === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      $(`#${tab.getAttribute('aria-controls')}`).hidden = !active;
    });
    if (id === 'view-report') renderReport();
    else renderToday();
    window.scrollTo({ top: 0 });
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => showView(tab.getAttribute('aria-controls')));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      next.focus();
      showView(next.getAttribute('aria-controls'));
    });
  });

  // ---------------------------------------------------------------------------
  // Selected Date State & Heute View (< Heute >)
  // ---------------------------------------------------------------------------
  let lastKnownTodayKey = toLocalDateKey();
  let selectedDateKey = lastKnownTodayKey;

  const el = {
    prevDayBtn: $('#prevDayBtn'),
    nextDayBtn: $('#nextDayBtn'),
    todayLabel: $('#todayLabel'),
    jumpTodayBtn: $('#jumpTodayBtn'),
    kcalEaten: $('#kcalEaten'),
    kcalTarget: $('#kcalTarget'),
    kcalBar: $('#kcalBar'),
    kcalRest: $('#kcalRest'),
    mealList: $('#mealList'),
    emptyState: $('#emptyState'),
  };

  function setBar(bar, value, target) {
    const p = target > 0 ? value / target : 0;
    bar.style.setProperty('--p', Math.min(1, Math.max(0, p)).toFixed(4));
  }

  function setSelectedDate(nextKey) {
    const todayKey = toLocalDateKey();
    if (!parseLocalDateKey(nextKey)) return;
    selectedDateKey = nextKey > todayKey ? todayKey : nextKey;
    renderToday();
  }

  el.prevDayBtn.addEventListener('click', () => {
    setSelectedDate(stepDateKey(selectedDateKey, -1, toLocalDateKey()));
  });

  el.nextDayBtn.addEventListener('click', () => {
    const todayKey = toLocalDateKey();
    if (selectedDateKey >= todayKey) return;
    setSelectedDate(stepDateKey(selectedDateKey, 1, todayKey));
  });

  const jumpToToday = () => setSelectedDate(toLocalDateKey());
  el.todayLabel.addEventListener('click', jumpToToday);
  el.jumpTodayBtn.addEventListener('click', jumpToToday);

  function renderToday() {
    const todayKey = toLocalDateKey();
    if (selectedDateKey > todayKey) selectedDateKey = todayKey;
    const isToday = selectedDateKey === todayKey;

    const t = getTargets();
    const meals = getDay(selectedDateKey).sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const sum = sumMeals(meals);
    const memSet = new Set(getMemory().map((m) => normName(m.name)));

    el.todayLabel.textContent = formatDateNavLabel(selectedDateKey, todayKey);
    el.todayLabel.disabled = isToday;
    if (isToday) {
      el.todayLabel.removeAttribute('title');
      el.todayLabel.setAttribute('aria-current', 'date');
    } else {
      el.todayLabel.title = 'Zurück zu Heute';
      el.todayLabel.removeAttribute('aria-current');
    }
    el.nextDayBtn.disabled = isToday;
    el.jumpTodayBtn.hidden = isToday;

    el.kcalEaten.textContent = fmt(sum.kcal);
    el.kcalTarget.textContent = fmt(t.kcal);
    setBar(el.kcalBar, sum.kcal, t.kcal);

    const rest = t.kcal - Math.round(sum.kcal);
    el.kcalRest.textContent = rest >= 0 ? `${fmt(rest)} kcal übrig` : `${fmt(-rest)} kcal über Ziel`;
    el.kcalRest.classList.toggle('over', rest < 0);

    for (const key of ['protein', 'carbs', 'fat']) {
      $(`#${key}Val`).innerHTML = `${fmt(sum[key])} <small>/ ${fmt(t[key])} g</small>`;
      setBar($(`#${key}Bar`), sum[key], t[key]);
    }

    el.mealList.innerHTML = meals
      .map((m) => {
        const memBadge = memSet.has(normName(m.name))
          ? '<span class="meal-mem" title="Im KI-Gedächtnis" aria-label="Im KI-Gedächtnis"><svg aria-hidden="true"><use href="#i-spark"/></svg></span>'
          : '';
        return `
      <li class="meal" data-id="${esc(m.id)}">
        <button type="button" class="meal-main" data-action="edit" aria-label="${esc(m.name)} bearbeiten">
          <span class="meal-name">${esc(m.name)}</span>
          <span class="meal-kcal">${fmt(m.kcal)} kcal</span>
          <span class="meal-meta">${timeLabel(m.ts)}${memBadge}</span>
          <span class="meal-macros">P ${fmt(m.protein)} · C ${fmt(m.carbs)} · F ${fmt(m.fat)}</span>
        </button>
        <button type="button" class="icon-btn icon-btn-delete" data-action="delete" aria-label="${esc(m.name)} löschen">
          <svg aria-hidden="true"><use href="#i-trash"/></svg>
        </button>
      </li>`;
      })
      .join('');
    el.emptyState.hidden = meals.length > 0;
    el.emptyState.textContent = isToday
      ? 'Noch nichts erfasst. Mach ein Foto oder beschreibe deine Mahlzeit.'
      : 'Keine Einträge an diesem Tag. Tippe unten auf Foto oder Text zum Nachtragen.';
  }

  el.mealList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.closest('.meal')?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'edit') openEdit(id, selectedDateKey);
    else if (btn.dataset.action === 'delete') deleteMeal(id, selectedDateKey);
  });

  function addMealToDay(entry, dayKey = selectedDateKey) {
    const meals = getDay(dayKey);
    meals.push(entry);
    return saveDay(dayKey, meals);
  }

  function removeMealFromDay(id, dayKey) {
    const meals = getDay(dayKey);
    const idx = meals.findIndex((m) => m.id === id);
    if (idx === -1) return null;
    const [removed] = meals.splice(idx, 1);
    return saveDay(dayKey, meals) ? removed : null;
  }

  function refreshActiveViews() {
    renderToday();
    if (!$('#view-report').hidden) renderReport();
  }

  function logEntryWithUndo(entry, dayKey = selectedDateKey, { toastText, onUndoExtra } = {}) {
    if (!addMealToDay(entry, dayKey)) return false;
    if ($('#view-today').hidden) showView('view-today');
    else renderToday();

    toast(toastText || `+${fmt(entry.kcal)} kcal hinzugefügt`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        if (removeMealFromDay(entry.id, dayKey)) {
          if (onUndoExtra) onUndoExtra();
          refreshActiveViews();
        }
      },
    });
    return true;
  }

  function deleteMeal(id, dayKey = selectedDateKey) {
    const removed = removeMealFromDay(id, dayKey);
    if (!removed) return;
    refreshActiveViews();
    toast(`„${removed.name}“ gelöscht`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        if (addMealToDay(removed, dayKey)) refreshActiveViews();
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Edit meal (+ "Für KI merken") — targets editingDayKey
  // ---------------------------------------------------------------------------
  const editSheet = $('#editSheet');
  const editForm = $('#editForm');
  let editingId = null;
  let editingDayKey = null;
  let editingOrigName = '';
  let editingWasRemembered = false;
  setupSheet(editSheet);

  function openEdit(id, dayKey = selectedDateKey) {
    const meal = getDay(dayKey).find((m) => m.id === id);
    if (!meal) return;
    editingId = id;
    editingDayKey = dayKey;
    editingOrigName = meal.name;
    editingWasRemembered = isRemembered(meal.name);
    editForm.elements.name.value = meal.name;
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) editForm.elements[k].value = Math.round(meal[k] || 0);
    editForm.elements.remember.checked = editingWasRemembered;
    editSheet.showModal();
  }

  editForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = editForm.elements;
    const name = f.name.value.replace(/\s+/g, ' ').trim();
    const vals = {
      kcal: clampInt(f.kcal.value, 0, 20000),
      protein: clampInt(f.protein.value, 0, 2000),
      carbs: clampInt(f.carbs.value, 0, 2000),
      fat: clampInt(f.fat.value, 0, 2000),
    };
    if (!name || Object.values(vals).some((v) => v === null)) {
      toast('Bitte Name und gültige Zahlen eingeben.', { error: true });
      return;
    }
    const targetDay = editingDayKey || selectedDateKey;
    const meals = getDay(targetDay);
    const meal = meals.find((m) => m.id === editingId);
    if (!meal) {
      editSheet.close();
      return;
    }
    const cleanName = name.slice(0, 80);
    Object.assign(meal, { name: cleanName }, vals);
    if (!saveDay(targetDay, meals)) return;

    const remember = !!f.remember.checked;
    let feedback = 'Gespeichert';
    if (remember) {
      if (upsertMemory({ name: cleanName, ...vals }, editingWasRemembered ? editingOrigName : null)) {
        feedback = 'Gespeichert & für KI gemerkt';
      }
    } else if (editingWasRemembered) {
      removeMemory(editingOrigName);
      feedback = 'Gespeichert · aus KI-Gedächtnis entfernt';
    }

    editSheet.close();
    refreshActiveViews();
    toast(feedback);
  });

  $('#editDelete').addEventListener('click', () => {
    const id = editingId;
    const targetDay = editingDayKey || selectedDateKey;
    editSheet.close();
    if (id) deleteMeal(id, targetDay);
  });

  // ---------------------------------------------------------------------------
  // Settings (daily targets + KI-Gedächtnis + 1-Click JSON Backup)
  // ---------------------------------------------------------------------------
  const settingsSheet = $('#settingsSheet');
  const settingsForm = $('#settingsForm');
  const memoryList = $('#memoryList');
  const memoryEmpty = $('#memoryEmpty');
  const memoryCount = $('#memoryCount');
  const exportBackupBtn = $('#exportBackupBtn');
  const importBackupBtn = $('#importBackupBtn');
  const importFileInput = $('#importFileInput');
  const importPreview = $('#importPreview');
  const importSummary = $('#importSummary');
  const importCancelBtn = $('#importCancelBtn');
  const importConfirmBtn = $('#importConfirmBtn');
  let pendingImportNormalized = null;
  let pendingImportSummary = null;
  setupSheet(settingsSheet);

  function fillTargets(t) {
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) settingsForm.elements[k].value = t[k];
  }

  function resetImportPreview() {
    pendingImportNormalized = null;
    pendingImportSummary = null;
    importPreview.hidden = true;
    importSummary.textContent = '';
    importFileInput.value = '';
  }

  function renderMemory() {
    const list = sortAndFilterMemory(getMemory());
    memoryCount.textContent = String(list.length);
    memoryList.innerHTML = list
      .map(
        (m) => `
      <li class="memory-item">
        <div class="memory-info">
          <span class="memory-name">${esc(m.name)}</span>
          <span class="memory-vals">${fmt(m.kcal)} kcal · P ${fmt(m.protein)} · C ${fmt(m.carbs)} · F ${fmt(m.fat)}</span>
        </div>
        <button type="button" class="icon-btn icon-btn-delete" data-del-memory="${esc(m.name)}" aria-label="${esc(m.name)} aus KI-Gedächtnis löschen">
          <svg aria-hidden="true"><use href="#i-trash"/></svg>
        </button>
      </li>`,
      )
      .join('');
    memoryEmpty.hidden = list.length > 0;
  }

  memoryList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-memory]');
    if (!btn) return;
    const removed = removeMemory(btn.dataset.delMemory);
    if (!removed) return;
    renderMemory();
    renderToday();
    toast(`„${removed.name}“ vergessen`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        upsertMemory(removed);
        renderMemory();
        renderToday();
      },
    });
  });

  $('#openSettings').addEventListener('click', () => {
    fillTargets(getTargets());
    renderMemory();
    resetImportPreview();
    settingsSheet.showModal();
  });

  settingsSheet.addEventListener('close', resetImportPreview);

  $('#settingsReset').addEventListener('click', () => fillTargets(DEFAULT_TARGETS));

  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = settingsForm.elements;
    const t = {
      kcal: clampInt(f.kcal.value, 500, 20000),
      protein: clampInt(f.protein.value, 0, 2000),
      carbs: clampInt(f.carbs.value, 0, 2000),
      fat: clampInt(f.fat.value, 0, 2000),
    };
    if (Object.values(t).some((v) => v === null)) {
      toast('Bitte gültige Zahlen eingeben.', { error: true });
      return;
    }
    if (!store.write(TARGETS_KEY, t)) return;
    settingsSheet.close();
    refreshActiveViews();
    toast('Tagesziele gespeichert');
  });

  // --- Backup Export ---
  exportBackupBtn.addEventListener('click', () => {
    try {
      const payload = createBackupPayload(localStorage, new Date().toISOString());
      const json = JSON.stringify(payload, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const filename = `kalorien-backup-${toLocalDateKey()}.json`;
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.append(a);
      a.click();
      a.remove();
      // Delay revokeObjectURL so iOS Safari standalone PWA completes the download
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast('Backup exportiert');
    } catch (err) {
      console.error(err);
      toast('Export fehlgeschlagen.', { error: true });
    }
  });

  // --- Backup Import (validate strictly BEFORE touching localStorage) ---
  importBackupBtn.addEventListener('click', () => {
    importFileInput.value = '';
    importFileInput.click();
  });

  importFileInput.addEventListener('change', async () => {
    const file = importFileInput.files && importFileInput.files[0];
    if (!file) return;
    try {
      const rawText = await file.text();
      const check = validateBackupPayload(rawText);
      if (!check.valid) {
        resetImportPreview();
        toast(check.error || 'Ungültige Backup-Datei.', { error: true });
        return;
      }
      pendingImportNormalized = check.normalized;
      pendingImportSummary = check.summary;
      const { dayCount, mealCount, memoryCount, hasTargets } = check.summary;
      const parts = [
        `${fmt(dayCount)} ${dayCount === 1 ? 'Tag' : 'Tage'} (${fmt(mealCount)} ${mealCount === 1 ? 'Mahlzeit' : 'Mahlzeiten'})`,
        `${fmt(memoryCount)} im KI-Gedächtnis`,
      ];
      if (hasTargets) parts.push('inkl. Tagesziele');
      importSummary.textContent = `Backup geprüft: ${parts.join(' · ')}. Aktuelle Daten werden ersetzt.`;
      importPreview.hidden = false;
    } catch (err) {
      console.error(err);
      resetImportPreview();
      toast('Datei konnte nicht gelesen werden.', { error: true });
    } finally {
      importFileInput.value = '';
    }
  });

  importCancelBtn.addEventListener('click', resetImportPreview);

  importConfirmBtn.addEventListener('click', () => {
    if (!pendingImportNormalized || !pendingImportSummary) return;
    const { targets, memory, days } = pendingImportNormalized;
    const { dayCount } = pendingImportSummary;

    try {
      // Remove existing app keys only after validation has completely succeeded
      const existingDayKeys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && parseLocalDateKey(k)) existingDayKeys.push(k);
      }
      for (const k of existingDayKeys) localStorage.removeItem(k);
      localStorage.removeItem(TARGETS_KEY);
      localStorage.removeItem(MEMORY_KEY);

      if (targets) localStorage.setItem(TARGETS_KEY, JSON.stringify(targets));
      if (memory.length > 0) localStorage.setItem(MEMORY_KEY, JSON.stringify(memory));
      for (const [dayKey, meals] of Object.entries(days)) {
        localStorage.setItem(dayKey, JSON.stringify(meals));
      }
    } catch (err) {
      console.error(err);
      toast('Wiederherstellung fehlgeschlagen – Speicher voll.', { error: true });
      return;
    }

    resetImportPreview();
    fillTargets(getTargets());
    renderMemory();
    refreshActiveViews();
    settingsSheet.close();
    toast(`Backup wiederhergestellt · ${fmt(dayCount)} ${dayCount === 1 ? 'Tag' : 'Tage'}`);
  });

  // ---------------------------------------------------------------------------
  // Bericht (Smart 7-Day Rolling Average + Period Stats & Chart)
  // ---------------------------------------------------------------------------
  let reportRange = 7;
  const weekdayFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short' });
  const longDateFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short' });

  $$('[data-range]').forEach((btn) =>
    btn.addEventListener('click', () => {
      reportRange = Number(btn.dataset.range);
      $$('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      renderReport();
    }),
  );

  function formatDelta(delta, unit, target) {
    if (delta === null) return `Ziel ${fmt(target)} ${unit}`;
    if (delta === 0) return `±0 ${unit} zum Ziel (${fmt(target)} ${unit})`;
    return delta > 0
      ? `+${fmt(delta)} ${unit} über Ziel (${fmt(target)})`
      : `−${fmt(-delta)} ${unit} unter Ziel (${fmt(target)})`;
  }

  function renderReport() {
    const t = getTargets();
    const now = new Date();

    // 1. Smart 7-Day Rolling Average (today + previous 6 calendar days, totalKcal > 0 only)
    const rolling = computeRolling7DayAverage(getDay, t, now);
    $('#rollingSample').textContent =
      rolling.activeDays === 0
        ? 'Keine aktiven Tage'
        : `aus ${rolling.activeDays} ${rolling.activeDays === 1 ? 'Tag' : 'Tagen'}`;
    $('#rollingKcal').innerHTML = rolling.avgKcal === null ? '–' : `${fmt(rolling.avgKcal)}<small>kcal</small>`;
    $('#rollingProtein').innerHTML = rolling.avgProtein === null ? '–' : `${fmt(rolling.avgProtein)}<small>g</small>`;
    $('#rollingKcalDelta').textContent = formatDelta(rolling.kcalDelta, 'kcal', t.kcal);
    $('#rollingProteinDelta').textContent = formatDelta(rolling.proteinDelta, 'g', t.protein);

    // 2. Period stats & bar chart (7 or 30 days)
    const days = [];
    for (let i = reportRange - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12, 0, 0, 0);
      const meals = getDay(toLocalDateKey(d));
      days.push({ date: d, count: meals.length, ...sumMeals(meals), isToday: i === 0 });
    }

    const active = days.filter((d) => d.kcal > 0);
    const n = active.length;
    const avgKcal = n ? active.reduce((a, d) => a + d.kcal, 0) / n : null;
    const avgProtein = n ? active.reduce((a, d) => a + d.protein, 0) / n : null;
    const onTarget = active.filter((d) => Math.abs(d.kcal - t.kcal) <= t.kcal * 0.1).length;

    $('#avgKcal').textContent = avgKcal === null ? '–' : fmt(avgKcal);
    $('#avgKcalSub').textContent = n ? `${n} von ${reportRange} Tagen aktiv` : 'Noch keine Daten';
    $('#avgProtein').innerHTML = avgProtein === null ? '–' : `${fmt(avgProtein)}<small>g</small>`;
    $('#avgProteinSub').textContent = `Ziel ${fmt(t.protein)} g`;
    $('#onTarget').innerHTML = `${onTarget}<small>/ ${n}</small>`;
    $('#onTargetSub').textContent = 'Tage ±10 % vom Ziel';
    $('#targetLegend').textContent = `Ziel ${fmt(t.kcal)}`;

    const chart = $('#chart');
    const max = Math.max(t.kcal * 1.2, ...days.map((d) => d.kcal)) * 1.05;
    const pct = (v) => ((v / max) * 100).toFixed(2);
    const isMonth = reportRange > 7;

    const bars = days
      .map((d, i) => {
        let cls = 'chart-bar';
        if (d.kcal <= 0) cls += ' empty-day';
        else if (d.kcal > t.kcal * 1.1) cls += ' over';
        else if (d.kcal < t.kcal * 0.9) cls += ' under';
        if (d.isToday) cls += ' today';
        const title = `${longDateFmt.format(d.date)}: ${fmt(d.kcal)} kcal`;
        return `<div class="chart-col" title="${esc(title)}"><div class="${cls}" style="--h:${pct(d.kcal)}%;--i:${i}"></div></div>`;
      })
      .join('');

    const labels = days
      .map((d, i) => {
        const fromEnd = days.length - 1 - i;
        let text = '';
        if (!isMonth) text = weekdayFmt.format(d.date).replace('.', '');
        else if (fromEnd % 5 === 0) text = String(d.date.getDate());
        return `<span class="${d.isToday ? 'today' : ''}">${esc(text)}</span>`;
      })
      .join('');

    chart.dataset.range = String(reportRange);
    chart.style.setProperty('--gap', isMonth ? '3px' : '10px');
    chart.innerHTML = `
      <div class="chart-plot">
        <div class="target-line" style="--t:${pct(t.kcal)}%"></div>
        ${bars}
      </div>
      <div class="chart-labels" aria-hidden="true">${labels}</div>`;
    chart.setAttribute(
      'aria-label',
      `Kalorien der letzten ${reportRange} Tage. ` +
        (n ? `Durchschnitt ${fmt(avgKcal)} kcal, Ziel ${fmt(t.kcal)} kcal, ${onTarget} von ${n} Tagen im Zielbereich.` : 'Noch keine Daten.'),
    );
  }

  // ---------------------------------------------------------------------------
  // Hybrid Barcode Scanner + OpenFoodFacts + Portion Bottom Sheet
  // ---------------------------------------------------------------------------
  const barcodeSheet = $('#barcodeSheet');
  const barcodeForm = $('#barcodeForm');
  const barcodeBrand = $('#barcodeBrand');
  const barcodeTitle = $('#barcodeTitle');
  const barcodePer100 = $('#barcodePer100');
  const barcodeKcal = $('#barcodeKcal');
  const barcodeP = $('#barcodeP');
  const barcodeC = $('#barcodeC');
  const barcodeF = $('#barcodeF');
  const barcodeGrams = $('#barcodeGrams');
  const barcodeChips = $('#barcodeChips');
  const barcodeRemember = $('#barcodeRemember');
  const barcodeFallbackBtn = $('#barcodeFallbackBtn');
  const photoBtn = $('#photoBtn');
  const photoBtnLabel = $('#photoBtnLabel');
  setupSheet(barcodeSheet);

  let activeBarcodeProduct = null;
  let zxingReaderPromise = null;
  let handingOffToAi = false;

  function setPhotoScanning(on) {
    photoBtn.disabled = on;
    photoBtn.classList.toggle('loading', on);
    photoBtnLabel.textContent = on ? 'Prüfe …' : 'Foto';
  }

  async function detectWithNativeBarcodeDetector(canvas) {
    if (!('BarcodeDetector' in window)) return undefined; // undefined = unsupported
    const wanted = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
    let formats = wanted;
    if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      formats = wanted.filter((f) => supported.includes(f));
      if (!formats.length) return undefined;
    }
    const detector = new window.BarcodeDetector({ formats });
    const hits = await detector.detect(canvas);
    for (const hit of hits || []) {
      const raw = typeof hit.rawValue === 'string' ? hit.rawValue.trim() : '';
      if (/^\d{8,14}$/.test(raw)) return raw;
    }
    return null; // supported, ran cleanly, no barcode in photo
  }

  async function getZxingOneDReader() {
    if (!zxingReaderPromise) {
      zxingReaderPromise = import(ZXING_ESM_URL)
        .then((mod) => new mod.BrowserMultiFormatOneDReader())
        .catch((err) => {
          zxingReaderPromise = null;
          throw err;
        });
    }
    return zxingReaderPromise;
  }

  function decodeCanvasWithZxing(reader, canvas) {
    try {
      const res = reader.decodeFromCanvas(canvas);
      const raw = res && (typeof res.getText === 'function' ? res.getText() : res.text);
      const clean = typeof raw === 'string' ? raw.trim() : '';
      return /^\d{8,14}$/.test(clean) ? clean : null;
    } catch {
      return null;
    }
  }

  function rotateCanvas90(source) {
    const rot = document.createElement('canvas');
    rot.width = source.height;
    rot.height = source.width;
    const ctx = rot.getContext('2d');
    ctx.translate(rot.width / 2, rot.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, -source.width / 2, -source.height / 2);
    return rot;
  }

  async function detectBarcodeInternal(scanCanvas, deadlineMs) {
    try {
      const nativeCode = await detectWithNativeBarcodeDetector(scanCanvas);
      if (typeof nativeCode === 'string') return nativeCode;
      if (nativeCode === null) return null;
    } catch {
      /* fall through to ZXing CDN fallback */
    }

    if (!navigator.onLine || Date.now() >= deadlineMs) return null;
    try {
      const reader = await getZxingOneDReader();
      if (Date.now() >= deadlineMs) return null;
      const direct = decodeCanvasWithZxing(reader, scanCanvas);
      if (direct) return direct;

      // Retry rotated 90° for vertical barcodes on portrait photos if time remains
      if (Date.now() < deadlineMs - 180) {
        const rotated = rotateCanvas90(scanCanvas);
        try {
          return decodeCanvasWithZxing(reader, rotated);
        } finally {
          rotated.width = rotated.height = 0;
        }
      }
    } catch {
      /* offline or CDN blocked — fall back silently to Gemini */
    }
    return null;
  }

  async function detectBarcodeWithTimeout(scanCanvas, timeoutMs = BARCODE_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let timer = 0;
    try {
      return await Promise.race([
        detectBarcodeInternal(scanCanvas, deadline),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function lookupOpenFoodFacts(code) {
    if (!code || !navigator.onLine) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OFF_TIMEOUT_MS);
    try {
      const url =
        `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json` +
        '?fields=product_name,product_name_de,brands,serving_size,serving_quantity,product_quantity,nutriments';
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      return parseOffProduct(json, code);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function parseGramsInput() {
    const n = parseStrictNonNeg(barcodeGrams.value);
    if (n === null || n <= 0) return 0;
    return Math.min(10000, n);
  }

  function buildPortionMealName(product, grams) {
    const gRound = Math.round(grams * 10) / 10;
    const gLabel = nf1.format(gRound);
    const base = product.brand && !normName(product.name).includes(normName(product.brand))
      ? `${product.name} (${product.brand})`
      : product.name;
    const hasWeightAlready = new RegExp(`\\b${Math.round(gRound)}\\s*(?:g|ml)\\b`, 'i').test(base);
    const full = hasWeightAlready ? base : `${base} · ${gLabel} g`;
    return full.slice(0, 80);
  }

  function updateBarcodePreview() {
    if (!activeBarcodeProduct) return;
    const grams = parseGramsInput();
    const scaled = scalePortion(activeBarcodeProduct.per100, grams);
    barcodeKcal.textContent = fmt(scaled.kcal);
    barcodeP.textContent = `${fmt(scaled.protein)} g`;
    barcodeC.textContent = `${fmt(scaled.carbs)} g`;
    barcodeF.textContent = `${fmt(scaled.fat)} g`;

    $$('.gram-chip', barcodeChips).forEach((chip) => {
      const chipG = Number(chip.dataset.grams);
      chip.setAttribute('aria-pressed', String(grams > 0 && Math.abs(chipG - grams) < 0.05));
    });
  }

  function openBarcodeSheet(product) {
    activeBarcodeProduct = product;
    handingOffToAi = false;
    barcodeBrand.textContent = product.brand || `EAN ${product.code}`;
    barcodeTitle.textContent = product.name;
    const p100 = product.per100;
    barcodePer100.textContent =
      `Pro 100 g: ${fmt(p100.kcal)} kcal · P ${fmt1(p100.protein)} g · C ${fmt1(p100.carbs)} g · F ${fmt1(p100.fat)} g`;

    barcodeChips.innerHTML = product.chips
      .map(
        (c) =>
          `<button type="button" class="gram-chip" data-grams="${c.grams}" aria-pressed="${c.grams === product.defaultGrams}">${esc(c.label)}</button>`,
      )
      .join('');

    barcodeGrams.value = String(product.defaultGrams);
    barcodeRemember.checked = false;
    updateBarcodePreview();

    if (!barcodeSheet.open) barcodeSheet.showModal();
  }

  barcodeGrams.addEventListener('input', updateBarcodePreview);

  barcodeChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.gram-chip');
    if (!chip) return;
    barcodeGrams.value = chip.dataset.grams;
    updateBarcodePreview();
  });

  barcodeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!activeBarcodeProduct) return;
    const grams = parseGramsInput();
    if (grams <= 0) {
      toast('Bitte eine gültige Gramm-Menge eingeben.', { error: true });
      barcodeGrams.focus();
      return;
    }

    const scaled = scalePortion(activeBarcodeProduct.per100, grams);
    const mealName = buildPortionMealName(activeBarcodeProduct, grams);
    const targetDay = selectedDateKey;
    const entry = {
      id: uid(),
      name: mealName,
      ...scaled,
      ts: tsForDateKey(targetDay),
      source: 'barcode',
    };

    const remember = !!barcodeRemember.checked;
    if (remember) {
      upsertMemory({ name: mealName, ...scaled, useCount: 1, lastUsed: Date.now() });
    }

    pendingImage = null;
    activeBarcodeProduct = null;
    barcodeSheet.close();
    logEntryWithUndo(entry, targetDay, {
      toastText: `+${fmt(entry.kcal)} kcal hinzugefügt`,
      onUndoExtra: remember ? () => removeMemory(mealName) : null,
    });
  });

  barcodeFallbackBtn.addEventListener('click', () => {
    if (!pendingImage) {
      barcodeSheet.close();
      return;
    }
    handingOffToAi = true;
    activeBarcodeProduct = null;
    barcodeSheet.close();
    openAnalyze('photo');
    void runAnalyzeRequest();
  });

  barcodeSheet.addEventListener('close', () => {
    activeBarcodeProduct = null;
    if (!handingOffToAi) {
      pendingImage = null;
    }
    handingOffToAi = false;
  });

  // ---------------------------------------------------------------------------
  // Analyze flow (Foto / Text + 1-Tap KI-Gedächtnis Chips + userMemory injection)
  // ---------------------------------------------------------------------------
  const analyzeSheet = $('#analyzeSheet');
  const analyzeForm = $('#analyzeForm');
  const analyzeTitle = $('#analyzeTitle');
  const analyzeText = $('#analyzeText');
  const analyzeBtn = $('#analyzeBtn');
  const analyzeLabel = $('.btn-label', analyzeBtn);
  const previewWrap = $('#previewWrap');
  const previewImg = $('#previewImg');
  const memoryChipsWrap = $('#memoryChipsWrap');
  const memoryChips = $('#memoryChips');
  const fileInput = $('#fileInput');
  setupSheet(analyzeSheet);

  let pendingImage = null; // { base64, mimeType, dataUrl }
  let inFlight = null; // { controller, userCancelled, timedOut }
  let visibleChipItems = [];

  function setLoading(on) {
    analyzeBtn.disabled = on;
    analyzeBtn.classList.toggle('loading', on);
    analyzeBtn.setAttribute('aria-busy', String(on));
    analyzeLabel.textContent = on ? 'Analysiere …' : 'Analysieren';
    analyzeText.readOnly = on;
  }

  function renderMemoryChips(filterQuery = '') {
    if (pendingImage) {
      memoryChipsWrap.hidden = true;
      memoryChips.innerHTML = '';
      visibleChipItems = [];
      return;
    }
    visibleChipItems = sortAndFilterMemory(getMemory(), filterQuery);
    if (visibleChipItems.length === 0) {
      memoryChipsWrap.hidden = true;
      memoryChips.innerHTML = '';
      return;
    }
    memoryChipsWrap.hidden = false;
    memoryChips.innerHTML = visibleChipItems
      .map(
        (m, idx) => `
        <button type="button" class="memory-chip" role="listitem" data-chip-idx="${idx}" aria-label="${esc(m.name)}, ${fmt(m.kcal)} Kilokalorien sofort hinzufügen">
          <span class="memory-chip-name">${esc(m.name)}</span>
          <span class="memory-chip-kcal">${fmt(m.kcal)} kcal</span>
        </button>`,
      )
      .join('');
  }

  memoryChips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip-idx]');
    if (!chip || inFlight) return;
    const item = visibleChipItems[Number(chip.dataset.chipIdx)];
    if (!item) return;

    const targetDay = selectedDateKey;
    const prevUseState = recordMemoryUse(item.name);
    const entry = {
      id: uid(),
      name: item.name,
      kcal: item.kcal,
      protein: item.protein,
      carbs: item.carbs,
      fat: item.fat,
      ts: tsForDateKey(targetDay),
      source: 'memory',
    };

    analyzeSheet.close();
    logEntryWithUndo(entry, targetDay, {
      toastText: `+${fmt(entry.kcal)} kcal hinzugefügt`,
      onUndoExtra: () => restoreMemoryUse(item.name, prevUseState),
    });
  });

  function openAnalyze(mode) {
    setLoading(false);
    analyzeText.value = '';
    if (mode === 'photo' && pendingImage) {
      analyzeTitle.textContent = 'Foto analysieren';
      previewImg.src = pendingImage.dataUrl;
      previewWrap.hidden = false;
      analyzeText.rows = 2;
      analyzeText.placeholder = 'Optional: z.B. 2 Packungen, mit extra Öl...';
      renderMemoryChips('');
    } else {
      pendingImage = null;
      analyzeTitle.textContent = 'Mahlzeit beschreiben';
      previewImg.removeAttribute('src');
      previewWrap.hidden = true;
      analyzeText.rows = 3;
      analyzeText.placeholder = "z.B. 2 Cheeseburger von McDonald's";
      renderMemoryChips('');
    }
    if (!analyzeSheet.open) analyzeSheet.showModal();
    if (mode === 'text') analyzeText.focus();
    else analyzeBtn.focus({ focusVisible: false });
  }

  analyzeText.addEventListener('input', () => {
    if (!pendingImage) renderMemoryChips(analyzeText.value);
  });

  $('#textBtn').addEventListener('click', () => openAnalyze('text'));

  photoBtn.addEventListener('click', () => {
    if (photoBtn.disabled) return;
    fileInput.value = '';
    fileInput.click();
  });

  /** Decode image once to create both the <=1200px barcode canvas and <=1024px JPEG payload. */
  async function preparePhotoAssets(file) {
    if (file.type && !file.type.startsWith('image/')) throw new Error('Keine Bilddatei');
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      const w0 = img.naturalWidth;
      const h0 = img.naturalHeight;
      if (!w0 || !h0) throw new Error('Leeres Bild');

      // 1. Compressed JPEG for Gemini API (<=1024px wide, 0.75 quality)
      const scale = Math.min(1, IMG_MAX_W / w0, IMG_MAX_H / h0);
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      const uploadCanvas = document.createElement('canvas');
      uploadCanvas.width = w;
      uploadCanvas.height = h;
      const uCtx = uploadCanvas.getContext('2d');
      uCtx.fillStyle = '#000000';
      uCtx.fillRect(0, 0, w, h);
      uCtx.imageSmoothingQuality = 'high';
      uCtx.drawImage(img, 0, 0, w, h);
      const dataUrl = uploadCanvas.toDataURL('image/jpeg', IMG_QUALITY);
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      uploadCanvas.width = uploadCanvas.height = 0;
      if (!base64) throw new Error('Kodierung fehlgeschlagen');

      // 2. Crisp <=1200px canvas for client-side EAN/UPC detection
      const bScale = Math.min(1, BARCODE_CANVAS_MAX / Math.max(w0, h0));
      const bw = Math.max(1, Math.round(w0 * bScale));
      const bh = Math.max(1, Math.round(h0 * bScale));
      const scanCanvas = document.createElement('canvas');
      scanCanvas.width = bw;
      scanCanvas.height = bh;
      const bCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
      bCtx.fillStyle = '#ffffff';
      bCtx.fillRect(0, 0, bw, bh);
      bCtx.imageSmoothingQuality = 'high';
      bCtx.drawImage(img, 0, 0, bw, bh);

      return {
        compressed: { base64, mimeType: 'image/jpeg', dataUrl },
        scanCanvas,
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    setPhotoScanning(true);
    let scanCanvas = null;
    try {
      const assets = await preparePhotoAssets(file);
      pendingImage = assets.compressed;
      scanCanvas = assets.scanCanvas;

      // Step 1: Fast client-side barcode scan (strict 1.5s cap)
      const code = await detectBarcodeWithTimeout(scanCanvas, BARCODE_TIMEOUT_MS);
      scanCanvas.width = scanCanvas.height = 0;
      scanCanvas = null;

      // Step 2: OpenFoodFacts lookup (3s cap) + 0ms Atwater plausibility math-check
      const product = code ? await lookupOpenFoodFacts(code) : null;

      setPhotoScanning(false);
      if (product) {
        openBarcodeSheet(product);
      } else {
        // Seamless automatic fallback to Gemini /api/analyze with zero extra taps
        openAnalyze('photo');
        void runAnalyzeRequest();
      }
    } catch (err) {
      console.error(err);
      pendingImage = null;
      setPhotoScanning(false);
      toast('Foto konnte nicht verarbeitet werden. Bitte erneut versuchen.', { error: true });
    } finally {
      if (scanCanvas) scanCanvas.width = scanCanvas.height = 0;
      fileInput.value = '';
    }
  });

  analyzeText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      analyzeForm.requestSubmit();
    }
  });

  analyzeSheet.addEventListener('close', () => {
    if (inFlight) {
      inFlight.userCancelled = true;
      inFlight.controller.abort();
    }
    analyzeText.blur();
  });

  function errorForStatus(status) {
    if (status === 404) return 'Analyse-Dienst nicht gefunden (API nicht deployt).';
    if (status === 413) return 'Das Foto ist zu groß.';
    if (status === 429) return 'Zu viele Anfragen – bitte kurz warten.';
    if (status >= 500) return 'Serverfehler bei der Analyse. Bitte erneut versuchen.';
    return `Analyse fehlgeschlagen (HTTP ${status}).`;
  }

  async function runAnalyzeRequest() {
    if (inFlight) return;

    const text = analyzeText.value.trim();
    if (!pendingImage && !text) {
      toast('Bitte beschreibe kurz deine Mahlzeit.', { error: true });
      analyzeText.focus();
      return;
    }
    if (!navigator.onLine) {
      toast('Keine Internetverbindung.', { error: true });
      return;
    }

    const targetDay = selectedDateKey;
    const controller = new AbortController();
    const job = { controller, userCancelled: false, timedOut: false };
    inFlight = job;
    const timer = setTimeout(() => {
      job.timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    setLoading(true);

    try {
      const userMemory = getMemory().map(({ name, kcal, protein, carbs, fat }) => ({
        name,
        kcal,
        protein,
        carbs,
        fat,
      }));
      const body = { text };
      if (userMemory.length > 0) body.userMemory = userMemory;
      if (pendingImage) {
        body.imageBase64 = pendingImage.base64;
        body.mimeType = pendingImage.mimeType;
      }
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON response */
      }
      if (!res.ok) throw new Error((data && data.error) || errorForStatus(res.status));

      const entry = {
        id: uid(),
        name: (typeof data?.name === 'string' && data.name.trim().slice(0, 80)) || 'Mahlzeit',
        kcal: clampInt(data?.kcal, 0, 20000),
        protein: clampInt(data?.protein, 0, 2000),
        carbs: clampInt(data?.carbs, 0, 2000),
        fat: clampInt(data?.fat, 0, 2000),
        ts: tsForDateKey(targetDay),
        source: pendingImage ? 'photo' : 'text',
      };
      if ([entry.kcal, entry.protein, entry.carbs, entry.fat].some((v) => v === null)) {
        throw new Error('Ungültige Antwort vom Server.');
      }

      inFlight = null;
      pendingImage = null;
      analyzeSheet.close();
      logEntryWithUndo(entry, targetDay, {
        toastText: `${entry.name} · +${fmt(entry.kcal)} kcal`,
      });
    } catch (err) {
      if (job.userCancelled) return;
      let msg;
      if (job.timedOut) msg = 'Zeitüberschreitung – die Analyse dauert zu lange. Bitte erneut versuchen.';
      else if (err instanceof TypeError) msg = 'Netzwerkfehler – bitte Verbindung prüfen.';
      else msg = err && err.message ? err.message : 'Analyse fehlgeschlagen.';
      toast(msg, { error: true });
    } finally {
      clearTimeout(timer);
      if (inFlight === job) inFlight = null;
      setLoading(false);
    }
  }

  analyzeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void runAnalyzeRequest();
  });

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------
  function refreshIfNewDay() {
    const nowToday = toLocalDateKey();
    if (nowToday !== lastKnownTodayKey) {
      const wasOnToday = selectedDateKey === lastKnownTodayKey;
      lastKnownTodayKey = nowToday;
      if (wasOnToday) selectedDateKey = nowToday;
      refreshActiveViews();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshIfNewDay();
  });
  setInterval(refreshIfNewDay, 60_000);

  window.addEventListener('storage', () => {
    refreshActiveViews();
    if (settingsSheet.open) renderMemory();
    if (analyzeSheet.open && !pendingImage) renderMemoryChips(analyzeText.value);
  });

  renderToday();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('SW registration failed', err));
    });
  }
})();
