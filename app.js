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
  const SWIPE_EDGE_GUARD_PX = 28;
  const SWIPE_MIN_DX_PX = 55;
  const SWIPE_AXIS_RATIO = 1.5;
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
  const cleanUnit = (u) => (typeof u === 'string' && u.trim().toLowerCase() === 'ml' ? 'ml' : 'g');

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
  // Swipe Gesture Guardrails (pure decision helper)
  // ---------------------------------------------------------------------------
  function evaluateDaySwipe({ startX, startY, endX, endY, selectedDateKey, todayKey }) {
    if (!Number.isFinite(startX) || startX <= SWIPE_EDGE_GUARD_PX) return null;
    const dx = endX - startX;
    const dy = endY - startY;
    if (Math.abs(dx) <= SWIPE_MIN_DX_PX) return null;
    if (Math.abs(dx) <= Math.abs(dy) * SWIPE_AXIS_RATIO) return null;
    if (dx > 0) return 'prev';
    if (dx < 0 && selectedDateKey < todayKey) return 'next';
    return null;
  }

  // ---------------------------------------------------------------------------
  // Proportional Gram Rescaling & Expandable Group Helpers
  // ---------------------------------------------------------------------------
  function normalizeMealBase(meal) {
    if (!isPlainObject(meal)) {
      return { grams: null, kcal: 0, protein: 0, carbs: 0, fat: 0 };
    }
    const b = isPlainObject(meal.base) ? meal.base : null;
    if (b) {
      const bg = parseStrictNonNeg(b.grams);
      const bk = parseStrictNonNeg(b.kcal);
      const bp = parseStrictNonNeg(b.protein);
      const bc = parseStrictNonNeg(b.carbs);
      const bf = parseStrictNonNeg(b.fat);
      if (bg !== null && bg > 0 && bk !== null && bp !== null && bc !== null && bf !== null) {
        return { grams: bg, kcal: bk, protein: bp, carbs: bc, fat: bf };
      }
    }
    const mg = parseStrictNonNeg(meal.grams);
    return {
      grams: mg !== null && mg > 0 ? mg : null,
      kcal: parseStrictNonNeg(meal.kcal) ?? 0,
      protein: parseStrictNonNeg(meal.protein) ?? 0,
      carbs: parseStrictNonNeg(meal.carbs) ?? 0,
      fat: parseStrictNonNeg(meal.fat) ?? 0,
    };
  }

  function rescaleFromBase(base, newGrams) {
    if (!isPlainObject(base)) return { kcal: 0, protein: 0, carbs: 0, fat: 0 };
    const bg = parseStrictNonNeg(base.grams);
    const ng = parseStrictNonNeg(newGrams);
    if (bg === null || bg <= 0 || ng === null) {
      return {
        kcal: clampInt(base.kcal, 0, 20000) ?? 0,
        protein: clampInt(base.protein, 0, 2000) ?? 0,
        carbs: clampInt(base.carbs, 0, 2000) ?? 0,
        fat: clampInt(base.fat, 0, 2000) ?? 0,
      };
    }
    const ratio = ng / bg;
    return {
      kcal: Math.min(20000, Math.max(0, Math.round((Number(base.kcal) || 0) * ratio))),
      protein: Math.min(2000, Math.max(0, Math.round((Number(base.protein) || 0) * ratio))),
      carbs: Math.min(2000, Math.max(0, Math.round((Number(base.carbs) || 0) * ratio))),
      fat: Math.min(2000, Math.max(0, Math.round((Number(base.fat) || 0) * ratio))),
    };
  }

  function rescaleByPercent(base, pct) {
    const p = parseStrictNonNeg(pct);
    const factor = p !== null ? p / 100 : 1;
    const bg = parseStrictNonNeg(base?.grams);
    if (bg !== null && bg > 0) {
      const grams = Math.max(1, Math.round(bg * factor));
      return { grams, ...rescaleFromBase(base, grams) };
    }
    return {
      grams: null,
      kcal: Math.min(20000, Math.max(0, Math.round((Number(base?.kcal) || 0) * factor))),
      protein: Math.min(2000, Math.max(0, Math.round((Number(base?.protein) || 0) * factor))),
      carbs: Math.min(2000, Math.max(0, Math.round((Number(base?.carbs) || 0) * factor))),
      fat: Math.min(2000, Math.max(0, Math.round((Number(base?.fat) || 0) * factor))),
    };
  }

  function isGroupMeal(meal) {
    return isPlainObject(meal) && Array.isArray(meal.subItems) && meal.subItems.length >= 2;
  }

  function recalculateGroupTotals(group) {
    if (!isPlainObject(group) || !Array.isArray(group.subItems)) return group;
    const totals = sumMeals(group.subItems);
    return {
      ...group,
      kcal: Math.min(20000, Math.max(0, Math.round(totals.kcal))),
      protein: Math.min(2000, Math.max(0, Math.round(totals.protein))),
      carbs: Math.min(2000, Math.max(0, Math.round(totals.carbs))),
      fat: Math.min(2000, Math.max(0, Math.round(totals.fat))),
    };
  }

  function updateSubItemInGroup(group, subId, updates) {
    if (!isPlainObject(group) || !Array.isArray(group.subItems)) return group;
    const nextSubs = group.subItems.map((sub) => (sub.id === subId ? { ...sub, ...updates } : sub));
    return recalculateGroupTotals({ ...group, subItems: nextSubs });
  }

  function removeSubItemFromGroup(group, subId) {
    if (!isPlainObject(group) || !Array.isArray(group.subItems)) return group;
    const remaining = group.subItems.filter((sub) => sub.id !== subId);
    if (remaining.length === 0) return null;
    if (remaining.length === 1) {
      const sole = remaining[0];
      const unwrapped = {
        id: sole.id || group.id || uid(),
        name: sole.name,
        kcal: sole.kcal,
        protein: sole.protein,
        carbs: sole.carbs,
        fat: sole.fat,
        ts: group.ts ?? Date.now(),
        source: sole.source || group.source || 'text',
      };
      if (sole.grams !== undefined && sole.grams !== null) unwrapped.grams = sole.grams;
      if (sole.unit) unwrapped.unit = cleanUnit(sole.unit);
      if (isPlainObject(sole.base)) unwrapped.base = { ...sole.base };
      return unwrapped;
    }
    return recalculateGroupTotals({ ...group, subItems: remaining });
  }

  function normalizeAiPayload(data) {
    if (!isPlainObject(data)) return null;
    let rawItems = null;
    let rawGroupName = null;
    if (Array.isArray(data.items)) {
      rawItems = data.items;
      rawGroupName = data.groupName;
    } else if (data.kcal !== undefined || data.calories !== undefined) {
      rawItems = [data];
    } else {
      return null;
    }

    const items = [];
    for (const raw of rawItems) {
      if (!isPlainObject(raw)) continue;
      const kcal = clampInt(raw.kcal ?? raw.calories, 0, 20000);
      const protein = clampInt(raw.protein, 0, 2000);
      const carbs = clampInt(raw.carbs ?? raw.carbohydrates, 0, 2000);
      const fat = clampInt(raw.fat, 0, 2000);
      if ([kcal, protein, carbs, fat].some((v) => v === null)) continue;
      const grams = clampInt(raw.grams, 1, 10000) ?? 100;
      const unit = cleanUnit(raw.unit);
      const name = (typeof raw.name === 'string' && raw.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit';
      items.push({ name, grams, unit, kcal, protein, carbs, fat });
    }
    if (items.length === 0) return null;

    let groupName = null;
    if (items.length > 1 && typeof rawGroupName === 'string') {
      const cleaned = rawGroupName.replace(/\s+/g, ' ').trim();
      if (cleaned && cleaned.toLowerCase() !== 'null') groupName = cleaned.slice(0, 60);
    }
    return { groupName, items };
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

  function sanitizeMealForExport(m, fallbackTs) {
    const clean = {
      id: typeof m.id === 'string' && m.id.trim() ? m.id.trim() : uid(),
      name: (typeof m.name === 'string' && m.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit',
      kcal: clampInt(m.kcal, 0, 20000) ?? 0,
      protein: clampInt(m.protein, 0, 2000) ?? 0,
      carbs: clampInt(m.carbs, 0, 2000) ?? 0,
      fat: clampInt(m.fat, 0, 2000) ?? 0,
      ts: typeof m.ts === 'number' && Number.isFinite(m.ts) ? Math.round(m.ts) : fallbackTs,
    };
    if (typeof m.source === 'string' && m.source.length <= 20) clean.source = m.source;
    const g = parseStrictNonNeg(m.grams);
    if (g !== null && g > 0) {
      clean.grams = Math.min(10000, Math.round(g * 10) / 10);
      clean.unit = cleanUnit(m.unit);
    }
    if (isPlainObject(m.base)) {
      const nb = normalizeMealBase({ base: m.base });
      if (nb.grams !== null && nb.grams > 0) clean.base = nb;
    }
    if (Array.isArray(m.subItems) && m.subItems.length >= 2) {
      const subs = m.subItems
        .filter((s) => isPlainObject(s))
        .map((s) => {
          const item = {
            id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : uid(),
            name: (typeof s.name === 'string' && s.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit',
            kcal: clampInt(s.kcal, 0, 20000) ?? 0,
            protein: clampInt(s.protein, 0, 2000) ?? 0,
            carbs: clampInt(s.carbs, 0, 2000) ?? 0,
            fat: clampInt(s.fat, 0, 2000) ?? 0,
          };
          const sg = parseStrictNonNeg(s.grams);
          if (sg !== null && sg > 0) {
            item.grams = Math.min(10000, Math.round(sg * 10) / 10);
            item.unit = cleanUnit(s.unit);
          }
          if (isPlainObject(s.base)) {
            const sb = normalizeMealBase({ base: s.base });
            if (sb.grams !== null && sb.grams > 0) item.base = sb;
          }
          return item;
        });
      if (subs.length >= 2) clean.subItems = subs;
    }
    return clean;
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
          const fallbackTs = parseLocalDateKey(k).getTime();
          const cleanMeals = parsed.filter((m) => isPlainObject(m)).map((m) => sanitizeMealForExport(m, fallbackTs));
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

  function validateMealObjectForImport(m, dayKey, fallbackTs, allowSubItems = true) {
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
      ...(fallbackTs !== null ? { ts: m.ts !== undefined ? Math.round(m.ts) : fallbackTs } : {}),
    };
    if (typeof m.source === 'string' && m.source.length <= 20) entry.source = m.source;
    if (m.grams !== undefined && m.grams !== null) {
      if (typeof m.grams !== 'number' || !Number.isFinite(m.grams) || m.grams <= 0 || m.grams > 10000) {
        return { valid: false, error: `Ungültige Grammangabe am ${dayKey}.` };
      }
      entry.grams = Math.round(m.grams * 10) / 10;
      entry.unit = cleanUnit(m.unit);
    }
    if (m.base !== undefined && m.base !== null) {
      if (!isPlainObject(m.base)) return { valid: false, error: `Ungültige Basiswerte am ${dayKey}.` };
      const bg = m.base.grams;
      const bk = validateStrictIntRange(m.base.kcal, 0, 20000);
      const bp = validateStrictIntRange(m.base.protein, 0, 2000);
      const bc = validateStrictIntRange(m.base.carbs, 0, 2000);
      const bf = validateStrictIntRange(m.base.fat, 0, 2000);
      if (typeof bg !== 'number' || !Number.isFinite(bg) || bg <= 0 || bg > 10000 || [bk, bp, bc, bf].some((v) => v === null)) {
        return { valid: false, error: `Ungültige Basiswerte am ${dayKey}.` };
      }
      entry.base = { grams: Math.round(bg * 10) / 10, kcal: bk, protein: bp, carbs: bc, fat: bf };
    }
    if (allowSubItems && m.subItems !== undefined && m.subItems !== null) {
      if (!Array.isArray(m.subItems)) return { valid: false, error: `Ungültige Gruppe am ${dayKey}.` };
      const cleanSubs = [];
      for (const s of m.subItems) {
        const subCheck = validateMealObjectForImport(s, dayKey, null, false);
        if (!subCheck.valid) return subCheck;
        cleanSubs.push(subCheck.entry);
      }
      if (cleanSubs.length >= 2) entry.subItems = cleanSubs;
    }
    return { valid: true, entry };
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
        const memItem = { name, kcal, protein, carbs, fat, useCount, lastUsed };
        if (item.grams !== undefined && item.grams !== null) {
          if (typeof item.grams === 'number' && Number.isFinite(item.grams) && item.grams > 0 && item.grams <= 10000) {
            memItem.grams = Math.round(item.grams * 10) / 10;
            memItem.unit = cleanUnit(item.unit);
          }
        }
        const key = normName(name);
        if (!seen.has(key) && normalizedMemory.length < MAX_MEMORY_ITEMS) {
          seen.add(key);
          normalizedMemory.push(memItem);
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
        const check = validateMealObjectForImport(m, dayKey, parsedDay.getTime(), true);
        if (!check.valid) return check;
        cleanList.push(check.entry);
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
      const clean = { name, kcal, protein, carbs, fat, useCount, lastUsed };
      const g = parseStrictNonNeg(item.grams);
      if (g !== null && g > 0) {
        clean.grams = Math.min(10000, Math.round(g * 10) / 10);
        clean.unit = cleanUnit(item.unit);
      }
      seen.add(key);
      out.push(clean);
      if (out.length >= MAX_MEMORY_ITEMS) break;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Schnell-Log Aggregation (Häufig / Zuletzt) & 7-Day AI Recent History
  // ---------------------------------------------------------------------------
  function formatRelativeDayLabel(dayOffset) {
    if (dayOffset <= 0) return 'Heute';
    if (dayOffset === 1) return 'Gestern';
    return `Vor ${dayOffset} Tagen`;
  }

  /** Deep-clone any standalone meal, memory item, or expandable group for 1-Tap logging. */
  function cloneMealTemplate(template, targetDayKey, sourceOverride = null) {
    const cleanName =
      (typeof template?.name === 'string' && template.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit';
    const entry = {
      id: uid(),
      name: cleanName,
      kcal: clampInt(template?.kcal, 0, 20000) ?? 0,
      protein: clampInt(template?.protein, 0, 2000) ?? 0,
      carbs: clampInt(template?.carbs, 0, 2000) ?? 0,
      fat: clampInt(template?.fat, 0, 2000) ?? 0,
      ts: tsForDateKey(targetDayKey),
      source: sourceOverride || template?.source || 'quick',
    };

    const g = parseStrictNonNeg(template?.grams);
    if (g !== null && g > 0) {
      entry.grams = Math.min(10000, Math.round(g * 10) / 10);
      entry.unit = cleanUnit(template.unit);
    }

    if (isPlainObject(template?.base)) {
      const nb = normalizeMealBase({ base: template.base });
      if (nb.grams !== null && nb.grams > 0) {
        entry.base = nb;
      }
    } else if (entry.grams !== undefined) {
      entry.base = {
        grams: entry.grams,
        kcal: entry.kcal,
        protein: entry.protein,
        carbs: entry.carbs,
        fat: entry.fat,
      };
    }

    if (isGroupMeal(template)) {
      entry.subItems = template.subItems.map((sub) => {
        const subName =
          (typeof sub.name === 'string' && sub.name.replace(/\s+/g, ' ').trim().slice(0, 80)) || 'Mahlzeit';
        const clonedSub = {
          id: uid(),
          name: subName,
          kcal: clampInt(sub.kcal, 0, 20000) ?? 0,
          protein: clampInt(sub.protein, 0, 2000) ?? 0,
          carbs: clampInt(sub.carbs, 0, 2000) ?? 0,
          fat: clampInt(sub.fat, 0, 2000) ?? 0,
        };
        const sg = parseStrictNonNeg(sub.grams);
        if (sg !== null && sg > 0) {
          clonedSub.grams = Math.min(10000, Math.round(sg * 10) / 10);
          clonedSub.unit = cleanUnit(sub.unit);
        }
        if (isPlainObject(sub.base)) {
          const sb = normalizeMealBase({ base: sub.base });
          if (sb.grams !== null && sb.grams > 0) clonedSub.base = sb;
        } else if (clonedSub.grams !== undefined) {
          clonedSub.base = {
            grams: clonedSub.grams,
            kcal: clonedSub.kcal,
            protein: clonedSub.protein,
            carbs: clonedSub.carbs,
            fat: clonedSub.fat,
          };
        }
        return clonedSub;
      });
      return recalculateGroupTotals(entry);
    }

    return entry;
  }

  /** Aggregate all logged meals & groups across entire localStorage history (top 30 by count desc, then lastLogged desc). */
  function buildFrequentMeals(storageLike, limit = 30) {
    const byName = new Map();
    const keys = [];
    for (let i = 0; i < storageLike.length; i++) {
      const k = storageLike.key(i);
      if (k && parseLocalDateKey(k)) keys.push(k);
    }
    keys.sort(); // chronological ascending

    for (const dayKey of keys) {
      let meals;
      try {
        meals = JSON.parse(storageLike.getItem(dayKey));
      } catch {
        continue;
      }
      if (!Array.isArray(meals)) continue;
      const fallbackTs = parseLocalDateKey(dayKey).getTime();

      for (const m of meals) {
        if (!isPlainObject(m) || typeof m.name !== 'string') continue;
        const cleanName = m.name.replace(/\s+/g, ' ').trim();
        const key = normName(cleanName);
        if (!key) continue;
        const ts = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : fallbackTs;
        const existing = byName.get(key);
        if (!existing) {
          byName.set(key, { count: 1, lastLogged: ts, template: m });
        } else {
          existing.count += 1;
          if (ts >= existing.lastLogged) {
            existing.lastLogged = ts;
            existing.template = m;
          }
        }
      }
    }

    return Array.from(byName.values())
      .sort((a, b) => b.count - a.count || b.lastLogged - a.lastLogged)
      .slice(0, limit)
      .map(({ count, lastLogged, template }) => ({
        count,
        lastLogged,
        badge: `${count}×`,
        template,
      }));
  }

  /** List meals & groups logged in the last N days (default 14) in reverse chronological order, deduplicated by name. */
  function buildRecentMeals(getDayFn, { refDate = new Date(), days = 14, limit = 40 } = {}) {
    const seen = new Set();
    const out = [];

    for (let offset = 0; offset < days; offset++) {
      const d = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - offset, 12, 0, 0, 0);
      const dayKey = toLocalDateKey(d);
      const dayLabel = formatRelativeDayLabel(offset);
      const meals = [...getDayFn(dayKey)].sort((a, b) => (b.ts || 0) - (a.ts || 0));

      for (const m of meals) {
        if (!isPlainObject(m) || typeof m.name !== 'string') continue;
        const key = normName(m.name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({
          dayOffset: offset,
          dayLabel,
          badge: dayLabel,
          lastLogged: typeof m.ts === 'number' ? m.ts : d.getTime(),
          template: m,
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /** Build compact 7-day recentHistory payload for Text AI contextual matching ("Red Bull von gestern"). */
  function buildRecentHistoryForAi(getDayFn, { refDate = new Date(), days = 7, limit = 25 } = {}) {
    const seen = new Set();
    const out = [];

    const pushCandidate = (item, dayLabel) => {
      if (out.length >= limit || !isPlainObject(item) || typeof item.name !== 'string') return;
      const name = item.name.replace(/\s+/g, ' ').trim().slice(0, 80);
      const key = normName(name);
      if (!key || seen.has(key)) return;
      const kcal = clampInt(item.kcal, 0, 20000);
      const protein = clampInt(item.protein, 0, 2000);
      const carbs = clampInt(item.carbs, 0, 2000);
      const fat = clampInt(item.fat, 0, 2000);
      if ([kcal, protein, carbs, fat].some((v) => v === null)) return;
      seen.add(key);
      const entry = { dayLabel, name, kcal, protein, carbs, fat };
      const g = parseStrictNonNeg(item.grams);
      if (g !== null && g > 0) {
        entry.grams = Math.min(10000, Math.round(g));
        entry.unit = cleanUnit(item.unit);
      }
      out.push(entry);
    };

    for (let offset = 0; offset < days; offset++) {
      const d = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - offset, 12, 0, 0, 0);
      const dayLabel = formatRelativeDayLabel(offset);
      const meals = [...getDayFn(toLocalDateKey(d))].sort((a, b) => (b.ts || 0) - (a.ts || 0));

      for (const m of meals) {
        pushCandidate(m, dayLabel);
        if (isGroupMeal(m)) {
          for (const sub of m.subItems) {
            pushCandidate(sub, dayLabel);
          }
        }
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  function filterQuickItems(items, query = '') {
    const tokens = normName(query).split(' ').filter(Boolean);
    if (!tokens.length) return items;
    return items.filter((entry) => {
      const tpl = entry.template || entry;
      const subText = isGroupMeal(tpl) ? tpl.subItems.map((s) => s.name).join(' ') : '';
      const hay = normName(`${tpl.name || ''} ${subText}`);
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  /**
   * Compute 1:1 downward drag offset + proportional backdrop opacity,
   * or gentle upward rubber-band resistance (dy * 0.15).
   */
  function computeSheetDragFrame(dy, panelHeight = 400) {
    const safeH = Math.max(240, Number(panelHeight) || 400);
    if (dy >= 0) {
      const offsetY = dy;
      const backdropOpacity = Math.max(0, Math.min(1, 1 - dy / safeH));
      return { offsetY, backdropOpacity };
    }
    const offsetY = Math.max(-48, dy * 0.15);
    return { offsetY, backdropOpacity: 1 };
  }

  /** Decide whether a completed sheet drag should dismiss or spring back. */
  function shouldDismissSheetDrag(dy, velocityPxPerMs = 0) {
    if (dy > 90) return true;
    if (dy > 24 && velocityPxPerMs > 0.45) return true;
    return false;
  }

  /** Compute active sheet overlay top/height overrides when iOS visualViewport shrinks for the software keyboard. */
  function computeSheetViewportStyle(vvHeight, vvOffsetTop, layoutHeight) {
    if (!Number.isFinite(vvHeight) || vvHeight <= 0) {
      return { constrained: false, top: '', height: '', bottom: '' };
    }
    const offsetTop = Math.max(0, Math.round(Number.isFinite(vvOffsetTop) ? vvOffsetTop : 0));
    const safeLayout = Number.isFinite(layoutHeight) && layoutHeight > 0 ? layoutHeight : vvHeight;
    const kbDelta = safeLayout - vvHeight;
    if (kbDelta > 40 || offsetTop > 0) {
      return {
        constrained: true,
        top: `${offsetTop}px`,
        height: `${Math.round(vvHeight)}px`,
        bottom: 'auto',
      };
    }
    return { constrained: false, top: '', height: '', bottom: '' };
  }

  // Expose pure functions for automated Node unit verification
  if (typeof globalThis !== 'undefined') {
    globalThis.__KALORIEN_CORE__ = {
      toLocalDateKey,
      parseLocalDateKey,
      stepDateKey,
      formatDateNavLabel,
      formatRelativeDayLabel,
      evaluateDaySwipe,
      computeSheetDragFrame,
      shouldDismissSheetDrag,
      computeSheetViewportStyle,
      normalizeMealBase,
      rescaleFromBase,
      rescaleByPercent,
      isGroupMeal,
      recalculateGroupTotals,
      updateSubItemInGroup,
      removeSubItemFromGroup,
      normalizeAiPayload,
      cloneMealTemplate,
      buildFrequentMeals,
      buildRecentMeals,
      buildRecentHistoryForAi,
      filterQuickItems,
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
  // Browser DOM Application + Strict iOS Safari Anti-Zoom Guards
  // ===========================================================================
  if (!('switch' in HTMLInputElement.prototype)) {
    document.documentElement.classList.add('no-native-switch');
  }

  // Block iOS Safari pinch/gesture zoom without affecting single-finger scroll or day swipes
  for (const gestureEv of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(gestureEv, (e) => e.preventDefault(), { passive: false });
  }
  document.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches && e.touches.length > 1) e.preventDefault();
    },
    { passive: false },
  );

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
    const saved = {
      name: entry.name.slice(0, 80),
      kcal: entry.kcal,
      protein: entry.protein,
      carbs: entry.carbs,
      fat: entry.fat,
      useCount: entry.useCount ?? prevItem?.useCount ?? 0,
      lastUsed: entry.lastUsed ?? prevItem?.lastUsed ?? Date.now(),
    };
    const g = parseStrictNonNeg(entry.grams);
    if (g !== null && g > 0) {
      saved.grams = Math.min(10000, Math.round(g * 10) / 10);
      saved.unit = cleanUnit(entry.unit);
    }
    filtered.unshift(saved);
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
    const openSheetEl = document.querySelector('.sheet-overlay.is-open:not([data-closing])');
    toastEl.classList.toggle('in-sheet', !!openSheetEl);

    toastActionHandler = onAction;
    toastAction.hidden = !actionLabel;
    toastAction.textContent = actionLabel;

    if (supportsPopover) {
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
      toastEl.showPopover();
    } else {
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
  // Fixed Div Bottom Sheets, Clean Overflow Scroll Lock & iOS visualViewport Sync
  // ---------------------------------------------------------------------------
  let bodyScrollLocked = false;
  const activeSheets = new Set();

  function lockBodyScroll() {
    if (bodyScrollLocked) return;
    bodyScrollLocked = true;
    document.documentElement.classList.add('sheet-scroll-lock');
    document.body.classList.add('sheet-scroll-lock');
  }

  function unlockBodyScroll() {
    if (!bodyScrollLocked) return;
    bodyScrollLocked = false;
    document.documentElement.classList.remove('sheet-scroll-lock');
    document.body.classList.remove('sheet-scroll-lock');
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function isSheetOpen(sheet) {
    return !!(
      sheet &&
      (sheet.classList.contains('is-open') || sheet.classList.contains('is-mounting')) &&
      sheet.dataset.closing !== '1'
    );
  }

  function hasAnySheetMounted() {
    return activeSheets.size > 0 || !!document.querySelector('.sheet-overlay.is-open, .sheet-overlay.is-mounting');
  }

  function resetSheetViewport(sheet) {
    if (!sheet) return;
    sheet.style.top = '';
    sheet.style.height = '';
    sheet.style.bottom = '';
  }

  function syncSheetViewport(sheet) {
    if (!sheet) return;
    const vv = window.visualViewport;
    if (!vv) {
      resetSheetViewport(sheet);
      return;
    }
    const layoutH = window.innerHeight || document.documentElement.clientHeight || vv.height;
    const vp = computeSheetViewportStyle(vv.height, vv.offsetTop, layoutH);
    sheet.style.top = vp.top;
    sheet.style.height = vp.height;
    sheet.style.bottom = vp.bottom;
  }

  function syncAllOpenSheetsViewport() {
    activeSheets.forEach((sheet) => syncSheetViewport(sheet));
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncAllOpenSheetsViewport);
    window.visualViewport.addEventListener('scroll', syncAllOpenSheetsViewport);
  }

  function clearSheetTimers(sheet) {
    if (sheet._closeTimer) {
      clearTimeout(sheet._closeTimer);
      sheet._closeTimer = 0;
    }
    if (sheet._springTimer) {
      clearTimeout(sheet._springTimer);
      sheet._springTimer = 0;
    }
    if (sheet._openRaf1) {
      cancelAnimationFrame(sheet._openRaf1);
      sheet._openRaf1 = 0;
    }
    if (sheet._openRaf2) {
      cancelAnimationFrame(sheet._openRaf2);
      sheet._openRaf2 = 0;
    }
  }

  function openSheet(sheet) {
    if (!sheet) return;
    clearSheetTimers(sheet);

    const panel = $('.sheet-panel', sheet);
    const backdrop = $('.sheet-backdrop', sheet);
    const body = $('.sheet-body', sheet);

    if (sheet._onCloseTransitionEnd && panel) {
      panel.removeEventListener('transitionend', sheet._onCloseTransitionEnd);
      sheet._onCloseTransitionEnd = null;
    }
    delete sheet.dataset.closing;

    sheet.classList.remove('dragging', 'spring-back');
    if (panel) panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
    sheet.scrollTop = 0;
    if (body) body.scrollTop = 0;

    // Never auto-focus the close X button; blur external trigger button cleanly
    const active = document.activeElement;
    if (active && !sheet.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }

    activeSheets.delete(sheet);
    activeSheets.add(sheet);
    lockBodyScroll();
    syncSheetViewport(sheet);

    sheet.setAttribute('aria-hidden', 'false');
    sheet.classList.add('is-mounting');

    // Double requestAnimationFrame guarantees iOS Safari paints the off-screen start frame before sliding up
    sheet._openRaf1 = requestAnimationFrame(() => {
      sheet._openRaf1 = 0;
      sheet._openRaf2 = requestAnimationFrame(() => {
        sheet._openRaf2 = 0;
        if (sheet.dataset.closing === '1') return;
        sheet.classList.add('is-open');
      });
    });
  }

  function closeSheet(sheet) {
    if (!sheet) return;
    const mounted = sheet.classList.contains('is-open') || sheet.classList.contains('is-mounting');
    if (!mounted || sheet.dataset.closing === '1') return;

    clearSheetTimers(sheet);
    sheet.dataset.closing = '1';

    // Dismiss iOS keyboard immediately as sheet begins sliding down
    const active = document.activeElement;
    if (active && sheet.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }

    const panel = $('.sheet-panel', sheet);
    const backdrop = $('.sheet-backdrop', sheet);
    const wasDragging = sheet.classList.contains('dragging');

    sheet.classList.remove('dragging', 'spring-back', 'is-open');

    if (wasDragging && panel) {
      // Reflow from finger's dragged offset so it slides smoothly off-screen
      void panel.offsetHeight;
    }
    if (panel) panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';

    const finishClose = () => {
      if (sheet._closeTimer) {
        clearTimeout(sheet._closeTimer);
        sheet._closeTimer = 0;
      }
      if (sheet._onCloseTransitionEnd && panel) {
        panel.removeEventListener('transitionend', sheet._onCloseTransitionEnd);
        sheet._onCloseTransitionEnd = null;
      }
      if (sheet.dataset.closing !== '1') return;
      delete sheet.dataset.closing;
      sheet.classList.remove('is-mounting', 'is-open', 'dragging', 'spring-back');
      sheet.setAttribute('aria-hidden', 'true');
      resetSheetViewport(sheet);
      activeSheets.delete(sheet);
      if (activeSheets.size === 0) {
        unlockBodyScroll();
      }
      sheet.dispatchEvent(new Event('close'));
    };

    const durationMs = prefersReducedMotion() ? 120 : 340;
    if (panel) {
      sheet._onCloseTransitionEnd = (ev) => {
        if (ev.target !== panel) return;
        if (ev.propertyName !== 'transform' && ev.propertyName !== 'opacity') return;
        finishClose();
      };
      panel.addEventListener('transitionend', sheet._onCloseTransitionEnd);
    }
    sheet._closeTimer = setTimeout(finishClose, durationMs);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || activeSheets.size === 0) return;
    const topSheet = Array.from(activeSheets).at(-1);
    if (topSheet) {
      e.preventDefault();
      closeSheet(topSheet);
    }
  });

  function findScrollableContainer(target, stopAt) {
    let node = target;
    while (node && node !== stopAt) {
      if (node.nodeType === 1) {
        const style = getComputedStyle(node);
        const canScrollY = style.overflowY === 'auto' || style.overflowY === 'scroll';
        if (canScrollY && node.scrollHeight > node.clientHeight + 1) {
          return node;
        }
      }
      node = node.parentElement;
    }
    return null;
  }

  function isAnyScrollableAncestorScrolled(target, stopAt) {
    let node = target;
    while (node && node !== stopAt) {
      if (node.nodeType === 1) {
        const style = getComputedStyle(node);
        const canScrollY = style.overflowY === 'auto' || style.overflowY === 'scroll';
        if (canScrollY && node.scrollHeight > node.clientHeight + 1 && node.scrollTop > 0) {
          return true;
        }
      }
      node = node.parentElement;
    }
    return false;
  }

  function setupSheet(sheet) {
    const backdrop = $('.sheet-backdrop', sheet);
    const panel = $('.sheet-panel', sheet);
    const handleArea = $('.sheet-handle-area', sheet);
    const sheetBody = $('.sheet-body', sheet);

    $$('[data-close]', sheet).forEach((btn) =>
      btn.addEventListener('click', () => closeSheet(sheet)),
    );

    // Backdrop tap-to-dismiss + hard touchmove block so background never moves
    if (backdrop) {
      backdrop.addEventListener('click', () => closeSheet(sheet));
      backdrop.addEventListener(
        'touchmove',
        (event) => {
          if (event.cancelable) event.preventDefault();
        },
        { passive: false },
      );
    }

    if (!panel) return;
    let drag = null;

    panel.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1 || !sheet.classList.contains('is-open') || sheet.dataset.closing === '1') {
          drag = null;
          return;
        }
        const target = e.target;
        const fromHandle = !!(handleArea && handleArea.contains(target));
        const inField = !fromHandle && !!target.closest('input, textarea, select');
        const t = e.touches[0];
        const now = performance.now();
        drag = {
          fromHandle,
          inField,
          startX: t.clientX,
          startY: t.clientY,
          moveY: t.clientY,
          lastY: t.clientY,
          prevY: t.clientY,
          lastTime: now,
          prevTime: now,
          active: false,
          aborted: false,
          panelHeight: panel.getBoundingClientRect().height || 400,
        };
      },
      { passive: true },
    );

    panel.addEventListener(
      'touchmove',
      (e) => {
        if (!drag || drag.aborted) return;
        if (e.touches.length !== 1) {
          drag.aborted = true;
          return;
        }
        const t = e.touches[0];
        const dx = t.clientX - drag.startX;
        const dy = t.clientY - drag.startY;
        const stepDy = t.clientY - drag.moveY;
        drag.moveY = t.clientY;

        if (!drag.active) {
          // Horizontal scroll inside chip bar etc. -> yield cleanly
          if (!drag.fromHandle && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
            drag.aborted = true;
            return;
          }

          if (drag.fromHandle) {
            if (e.cancelable) e.preventDefault();
            if (Math.abs(dy) < 6) return;
            drag.active = true;
            sheet.classList.remove('spring-back');
            sheet.classList.add('dragging');
          } else {
            const scroller = findScrollableContainer(e.target, panel);
            if (!scroller) {
              // Sheet body does not overflow: block background chaining completely; pull down dismisses
              if (!drag.inField && dy > 6) {
                drag.active = true;
                sheet.classList.remove('spring-back');
                sheet.classList.add('dragging');
              } else {
                if (e.cancelable) e.preventDefault();
                return;
              }
            } else {
              const atTop = scroller.scrollTop <= 0;
              const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;

              if (atTop && dy > 6 && !drag.inField && !isAnyScrollableAncestorScrolled(e.target, panel)) {
                drag.active = true;
                sheet.classList.remove('spring-back');
                sheet.classList.add('dragging');
              } else if (atTop && stepDy > 0) {
                if (e.cancelable) e.preventDefault();
                return;
              } else if (atBottom && stepDy < 0) {
                // Prevent overscroll chaining at bottom boundary of scrollable sheet
                if (e.cancelable) e.preventDefault();
                return;
              } else {
                // Native vertical scrolling inside sheetBody / nested scrollable list
                return;
              }
            }
          }
        }

        if (e.cancelable) e.preventDefault();

        const now = performance.now();
        if (now - drag.lastTime >= 16) {
          drag.prevY = drag.lastY;
          drag.prevTime = drag.lastTime;
          drag.lastY = t.clientY;
          drag.lastTime = now;
        } else {
          drag.lastY = t.clientY;
        }

        const { offsetY, backdropOpacity } = computeSheetDragFrame(dy, drag.panelHeight);
        panel.style.transform = `translate3d(0, ${offsetY.toFixed(1)}px, 0)`;
        if (backdrop) backdrop.style.opacity = String(backdropOpacity);
      },
      { passive: false },
    );

    const endDrag = (cancelled = false) => {
      if (!drag) return;
      const state = drag;
      drag = null;
      if (!state.active) return;

      const dy = state.lastY - state.startY;
      const dt = Math.max(1, performance.now() - state.prevTime);
      const velocity = (state.lastY - state.prevY) / dt;

      if (!cancelled && shouldDismissSheetDrag(dy, velocity)) {
        closeSheet(sheet);
      } else {
        sheet.classList.remove('dragging');
        sheet.classList.add('spring-back');
        panel.style.transform = '';
        if (backdrop) backdrop.style.opacity = '';
        sheet._springTimer = setTimeout(() => {
          sheet._springTimer = 0;
          sheet.classList.remove('spring-back');
        }, 340);
      }
    };

    panel.addEventListener('touchend', () => endDrag(false), { passive: true });
    panel.addEventListener('touchcancel', () => endDrag(true), { passive: true });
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
  // Selected Date State, Native Horizontal Swipe & Heute View (< Heute >)
  // ---------------------------------------------------------------------------
  let lastKnownTodayKey = toLocalDateKey();
  let selectedDateKey = lastKnownTodayKey;
  const expandedGroups = new Set();

  const viewTodayEl = $('#view-today');
  const dayStageEl = $('#dayStage');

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

  function animateDayTransition(direction) {
    if (!direction || !dayStageEl) return;
    dayStageEl.classList.remove('slide-prev', 'slide-next');
    void dayStageEl.offsetWidth;
    dayStageEl.classList.add(direction === 'prev' ? 'slide-prev' : 'slide-next');
  }

  dayStageEl.addEventListener('animationend', () => {
    dayStageEl.classList.remove('slide-prev', 'slide-next');
  });

  function setSelectedDate(nextKey, direction = null) {
    const todayKey = toLocalDateKey();
    if (!parseLocalDateKey(nextKey)) return;
    const clamped = nextKey > todayKey ? todayKey : nextKey;
    if (clamped === selectedDateKey) return;
    const dir = direction || (clamped < selectedDateKey ? 'prev' : 'next');
    selectedDateKey = clamped;
    renderToday();
    animateDayTransition(dir);
  }

  el.prevDayBtn.addEventListener('click', () => {
    setSelectedDate(stepDateKey(selectedDateKey, -1, toLocalDateKey()), 'prev');
  });

  el.nextDayBtn.addEventListener('click', () => {
    const todayKey = toLocalDateKey();
    if (selectedDateKey >= todayKey) return;
    setSelectedDate(stepDateKey(selectedDateKey, 1, todayKey), 'next');
  });

  const jumpToToday = () => setSelectedDate(toLocalDateKey(), 'next');
  el.todayLabel.addEventListener('click', jumpToToday);
  el.jumpTodayBtn.addEventListener('click', jumpToToday);

  // --- Native Horizontal Swipe on #view-today with iOS Safari Guardrails ---
  function isInsideHorizontalScroller(node, stopAt) {
    let cur = node;
    while (cur && cur !== stopAt && cur !== document.body) {
      if (cur.nodeType === 1) {
        const tag = cur.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (cur.scrollWidth > cur.clientWidth + 2) {
          const ox = getComputedStyle(cur).overflowX;
          if (ox === 'auto' || ox === 'scroll') return true;
        }
      }
      cur = cur.parentNode;
    }
    return false;
  }

  let swipeState = null;

  viewTodayEl.addEventListener(
    'touchstart',
    (e) => {
      swipeState = null;
      if (viewTodayEl.hidden || e.touches.length !== 1) return;
      if (hasAnySheetMounted()) return;
      const t = e.touches[0];
      if (t.clientX <= SWIPE_EDGE_GUARD_PX) return; // preserve iOS Safari edge-back
      if (isInsideHorizontalScroller(e.target, viewTodayEl)) return;
      swipeState = {
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        aborted: false,
      };
    },
    { passive: true },
  );

  viewTodayEl.addEventListener(
    'touchmove',
    (e) => {
      if (!swipeState || swipeState.aborted) return;
      if (e.touches.length !== 1) {
        swipeState.aborted = true;
        return;
      }
      const t = e.touches[0];
      swipeState.lastX = t.clientX;
      swipeState.lastY = t.clientY;
      const dx = Math.abs(t.clientX - swipeState.startX);
      const dy = Math.abs(t.clientY - swipeState.startY);
      if (dy > 24 && dy > dx) {
        swipeState.aborted = true;
      }
    },
    { passive: true },
  );

  viewTodayEl.addEventListener(
    'touchend',
    (e) => {
      const st = swipeState;
      swipeState = null;
      if (!st || st.aborted || hasAnySheetMounted()) return;
      const t = e.changedTouches && e.changedTouches[0];
      const endX = t ? t.clientX : st.lastX;
      const endY = t ? t.clientY : st.lastY;
      const todayKey = toLocalDateKey();
      const dir = evaluateDaySwipe({
        startX: st.startX,
        startY: st.startY,
        endX,
        endY,
        selectedDateKey,
        todayKey,
      });
      if (dir === 'prev') {
        setSelectedDate(stepDateKey(selectedDateKey, -1, todayKey), 'prev');
      } else if (dir === 'next') {
        setSelectedDate(stepDateKey(selectedDateKey, 1, todayKey), 'next');
      }
    },
    { passive: true },
  );

  viewTodayEl.addEventListener(
    'touchcancel',
    () => {
      swipeState = null;
    },
    { passive: true },
  );

  function renderAmountTag(item) {
    const g = parseStrictNonNeg(item?.grams);
    if (g === null || g <= 0) return '';
    return `${fmt1(g)} ${cleanUnit(item.unit)}`;
  }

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

        if (isGroupMeal(m)) {
          const isOpen = expandedGroups.has(m.id);
          const subRows = m.subItems
            .map((sub) => {
              const amount = renderAmountTag(sub);
              const subMeta = amount ? `${amount} · P ${fmt(sub.protein)} · C ${fmt(sub.carbs)} · F ${fmt(sub.fat)}` : `P ${fmt(sub.protein)} · C ${fmt(sub.carbs)} · F ${fmt(sub.fat)}`;
              return `
            <li class="sub-meal" data-sub-id="${esc(sub.id)}">
              <button type="button" class="sub-meal-main" data-action="edit-sub" aria-label="${esc(sub.name)} bearbeiten">
                <span class="sub-meal-name">${esc(sub.name)}</span>
                <span class="sub-meal-kcal">${fmt(sub.kcal)} kcal</span>
                <span class="sub-meal-meta">${esc(subMeta)}</span>
              </button>
              <button type="button" class="icon-btn icon-btn-delete" data-action="delete-sub" aria-label="${esc(sub.name)} aus Gruppe löschen">
                <svg aria-hidden="true"><use href="#i-trash"/></svg>
              </button>
            </li>`;
            })
            .join('');

          return `
        <li class="meal meal-group${isOpen ? ' is-open' : ''}" data-id="${esc(m.id)}">
          <div class="meal-group-row">
            <button type="button" class="meal-main" data-action="toggle-group" aria-expanded="${isOpen}" aria-label="${esc(m.name)}, ${m.subItems.length} Teile">
              <span class="meal-title-row">
                <svg class="group-chevron" aria-hidden="true"><use href="#i-next"/></svg>
                <span class="meal-name">${esc(m.name)}</span>
              </span>
              <span class="meal-kcal">${fmt(m.kcal)} kcal</span>
              <span class="meal-meta">${timeLabel(m.ts)} <span class="group-badge">${m.subItems.length} Teile</span>${memBadge}</span>
              <span class="meal-macros">P ${fmt(m.protein)} · C ${fmt(m.carbs)} · F ${fmt(m.fat)}</span>
            </button>
            <button type="button" class="icon-btn icon-btn-delete" data-action="delete" aria-label="Gruppe ${esc(m.name)} löschen">
              <svg aria-hidden="true"><use href="#i-trash"/></svg>
            </button>
          </div>
          <div class="sub-meals-wrap">
            <ul class="sub-meals" aria-label="Bestandteile von ${esc(m.name)}">${subRows}</ul>
          </div>
        </li>`;
        }

        const amount = renderAmountTag(m);
        const metaText = amount ? `${timeLabel(m.ts)} · ${amount}` : timeLabel(m.ts);
        return `
      <li class="meal" data-id="${esc(m.id)}">
        <button type="button" class="meal-main" data-action="edit" aria-label="${esc(m.name)} bearbeiten">
          <span class="meal-name">${esc(m.name)}</span>
          <span class="meal-kcal">${fmt(m.kcal)} kcal</span>
          <span class="meal-meta">${esc(metaText)}${memBadge}</span>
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
    const action = btn.dataset.action;
    const mealEl = btn.closest('.meal');
    const id = mealEl?.dataset.id;
    if (!id) return;

    if (action === 'toggle-group') {
      const open = !expandedGroups.has(id);
      if (open) expandedGroups.add(id);
      else expandedGroups.delete(id);
      mealEl.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', String(open));
      return;
    }
    if (action === 'edit') {
      openEdit({ mealId: id, subId: null, dayKey: selectedDateKey });
    } else if (action === 'delete') {
      deleteMeal(id, selectedDateKey);
    } else if (action === 'edit-sub') {
      const subId = btn.closest('.sub-meal')?.dataset.subId;
      if (subId) openEdit({ mealId: id, subId, dayKey: selectedDateKey });
    } else if (action === 'delete-sub') {
      const subId = btn.closest('.sub-meal')?.dataset.subId;
      if (subId) deleteSubItem(id, subId, selectedDateKey);
    }
  });

  function addMealsToDay(entries, dayKey = selectedDateKey) {
    const meals = getDay(dayKey);
    for (const entry of entries) meals.push(entry);
    return saveDay(dayKey, meals);
  }

  function removeMealsFromDay(ids, dayKey) {
    const idSet = new Set(ids);
    const meals = getDay(dayKey);
    const removed = meals.filter((m) => idSet.has(m.id));
    if (removed.length === 0) return [];
    const remaining = meals.filter((m) => !idSet.has(m.id));
    return saveDay(dayKey, remaining) ? removed : [];
  }

  function refreshActiveViews() {
    renderToday();
    if (!$('#view-report').hidden) renderReport();
  }

  function logEntriesWithUndo(entries, dayKey = selectedDateKey, { toastText, onUndoExtra } = {}) {
    if (!entries.length || !addMealsToDay(entries, dayKey)) return false;
    if ($('#view-today').hidden) showView('view-today');
    else renderToday();

    const totalKcal = entries.reduce((acc, e) => acc + (Number(e.kcal) || 0), 0);
    const addedIds = entries.map((e) => e.id);
    toast(toastText || `+${fmt(totalKcal)} kcal hinzugefügt`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        if (removeMealsFromDay(addedIds, dayKey).length > 0) {
          if (onUndoExtra) onUndoExtra();
          refreshActiveViews();
        }
      },
    });
    return true;
  }

  function deleteMeal(id, dayKey = selectedDateKey) {
    const [removed] = removeMealsFromDay([id], dayKey);
    if (!removed) return;
    expandedGroups.delete(id);
    refreshActiveViews();
    toast(`„${removed.name}“ gelöscht`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        if (addMealsToDay([removed], dayKey)) refreshActiveViews();
      },
    });
  }

  function deleteSubItem(groupId, subId, dayKey = selectedDateKey) {
    const meals = getDay(dayKey);
    const idx = meals.findIndex((m) => m.id === groupId);
    if (idx === -1 || !isGroupMeal(meals[idx])) return;

    const prevGroup = JSON.parse(JSON.stringify(meals[idx]));
    const targetSub = prevGroup.subItems.find((s) => s.id === subId);
    if (!targetSub) return;

    const updated = removeSubItemFromGroup(meals[idx], subId);
    if (updated === null) {
      meals.splice(idx, 1);
      expandedGroups.delete(groupId);
    } else {
      meals[idx] = updated;
      if (!isGroupMeal(updated)) expandedGroups.delete(groupId);
    }

    if (!saveDay(dayKey, meals)) return;
    refreshActiveViews();

    toast(`„${targetSub.name}“ gelöscht`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        const list = getDay(dayKey);
        const curIdx = list.findIndex((m) => m.id === (updated ? updated.id : groupId));
        if (curIdx !== -1) list[curIdx] = prevGroup;
        else list.push(prevGroup);
        expandedGroups.add(prevGroup.id);
        if (saveDay(dayKey, list)) refreshActiveViews();
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Edit meal / sub-item (+ Live Gram Rescaling + "Für KI merken")
  // ---------------------------------------------------------------------------
  const editSheet = $('#editSheet');
  const editForm = $('#editForm');
  const editTitle = $('#editTitle');
  const editGrams = $('#editGrams');
  const editAmountLabel = $('#editAmountLabel');
  const editUnitLabel = $('#editUnitLabel');
  const editFractionChips = $('#editFractionChips');
  const editRepeatTodayBtn = $('#editRepeatTodayBtn');

  let editingMealId = null;
  let editingSubId = null;
  let editingDayKey = null;
  let editingOrigName = '';
  let editingWasRemembered = false;
  let editingUnit = 'g';
  let editingBase = null;
  let editingTargetSnapshot = null;
  let editMacrosManuallyEdited = false;
  setupSheet(editSheet);

  function syncEditFractionChips() {
    const curGrams = parseStrictNonNeg(editGrams.value);
    const bg = parseStrictNonNeg(editingBase?.grams);
    $$('.preset-pill', editFractionChips).forEach((btn) => {
      const pct = Number(btn.dataset.pct);
      let active = false;
      if (!editMacrosManuallyEdited && bg !== null && bg > 0 && curGrams !== null) {
        const expected = Math.max(1, Math.round(bg * (pct / 100)));
        active = Math.abs(curGrams - expected) <= 0.5;
      }
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function openEdit({ mealId, subId = null, dayKey = selectedDateKey }) {
    const meals = getDay(dayKey);
    const parent = meals.find((m) => m.id === mealId);
    if (!parent) return;

    const target = subId && isGroupMeal(parent) ? parent.subItems.find((s) => s.id === subId) : parent;
    if (!target) return;

    editingMealId = mealId;
    editingSubId = subId;
    editingDayKey = dayKey;
    editingOrigName = target.name;
    editingWasRemembered = isRemembered(target.name);
    editingUnit = cleanUnit(target.unit);
    editingBase = normalizeMealBase(target);
    editingTargetSnapshot = target;
    editMacrosManuallyEdited = false;

    editTitle.textContent = subId ? 'Bestandteil bearbeiten' : 'Mahlzeit bearbeiten';
    editAmountLabel.textContent = `Menge (${editingUnit})`;
    editUnitLabel.textContent = editingUnit;
    const g = parseStrictNonNeg(target.grams);
    editGrams.value = g !== null && g > 0 ? String(Math.round(g * 10) / 10) : '';

    editForm.elements.name.value = target.name;
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) {
      editForm.elements[k].value = Math.round(target[k] || 0);
    }
    editForm.elements.remember.checked = editingWasRemembered;
    editRepeatTodayBtn.hidden = dayKey === toLocalDateKey();
    syncEditFractionChips();
    openSheet(editSheet);
  }

  editGrams.addEventListener('input', () => {
    const newG = parseStrictNonNeg(editGrams.value);
    const bg = parseStrictNonNeg(editingBase?.grams);
    if (bg !== null && bg > 0 && newG !== null) {
      const scaled = rescaleFromBase(editingBase, newG);
      editForm.elements.kcal.value = scaled.kcal;
      editForm.elements.protein.value = scaled.protein;
      editForm.elements.carbs.value = scaled.carbs;
      editForm.elements.fat.value = scaled.fat;
      editMacrosManuallyEdited = false;
    }
    syncEditFractionChips();
  });

  editFractionChips.addEventListener('click', (e) => {
    const pill = e.target.closest('.preset-pill');
    if (!pill || !editingBase) return;
    const pct = Number(pill.dataset.pct);
    const scaled = rescaleByPercent(editingBase, pct);
    if (scaled.grams !== null) {
      editGrams.value = String(scaled.grams);
    }
    editForm.elements.kcal.value = scaled.kcal;
    editForm.elements.protein.value = scaled.protein;
    editForm.elements.carbs.value = scaled.carbs;
    editForm.elements.fat.value = scaled.fat;
    editMacrosManuallyEdited = false;
    $$('.preset-pill', editFractionChips).forEach((b) => b.setAttribute('aria-pressed', String(b === pill)));
  });

  for (const k of ['kcal', 'protein', 'carbs', 'fat']) {
    editForm.elements[k].addEventListener('input', () => {
      editMacrosManuallyEdited = true;
      $$('.preset-pill', editFractionChips).forEach((b) => b.setAttribute('aria-pressed', 'false'));
    });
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

    const rawGramsText = editGrams.value.trim();
    let nextGrams = null;
    if (rawGramsText !== '') {
      const parsedG = parseStrictNonNeg(rawGramsText);
      if (parsedG === null || parsedG <= 0 || parsedG > 10000) {
        toast('Bitte eine gültige Menge eingeben.', { error: true });
        editGrams.focus();
        return;
      }
      nextGrams = Math.round(parsedG * 10) / 10;
    }

    const targetDay = editingDayKey || selectedDateKey;
    const meals = getDay(targetDay);
    const mealIdx = meals.findIndex((m) => m.id === editingMealId);
    if (mealIdx === -1) {
      closeSheet(editSheet);
      return;
    }

    const cleanName = name.slice(0, 80);
    const updates = { name: cleanName, ...vals };
    if (nextGrams !== null) {
      updates.grams = nextGrams;
      updates.unit = editingUnit;
      const hadBaseGrams = parseStrictNonNeg(editingBase?.grams);
      if (editMacrosManuallyEdited || hadBaseGrams === null || hadBaseGrams <= 0) {
        updates.base = { grams: nextGrams, ...vals };
      } else {
        updates.base = { ...editingBase };
      }
    } else if (editMacrosManuallyEdited) {
      updates.base = { grams: null, ...vals };
    }

    if (editingSubId && isGroupMeal(meals[mealIdx])) {
      meals[mealIdx] = updateSubItemInGroup(meals[mealIdx], editingSubId, updates);
    } else {
      Object.assign(meals[mealIdx], updates);
    }

    if (!saveDay(targetDay, meals)) return;

    const remember = !!f.remember.checked;
    let feedback = 'Gespeichert';
    if (remember) {
      const memPayload = { name: cleanName, ...vals };
      if (nextGrams !== null) {
        memPayload.grams = nextGrams;
        memPayload.unit = editingUnit;
      }
      if (upsertMemory(memPayload, editingWasRemembered ? editingOrigName : null)) {
        feedback = 'Gespeichert & für KI gemerkt';
      }
    } else if (editingWasRemembered) {
      removeMemory(editingOrigName);
      feedback = 'Gespeichert · aus KI-Gedächtnis entfernt';
    }

    closeSheet(editSheet);
    refreshActiveViews();
    toast(feedback);
  });

  $('#editDelete').addEventListener('click', () => {
    const mealId = editingMealId;
    const subId = editingSubId;
    const targetDay = editingDayKey || selectedDateKey;
    closeSheet(editSheet);
    if (!mealId) return;
    if (subId) deleteSubItem(mealId, subId, targetDay);
    else deleteMeal(mealId, targetDay);
  });

  editRepeatTodayBtn.addEventListener('click', () => {
    if (!editingTargetSnapshot) return;
    const f = editForm.elements;
    let sourceTpl = editingTargetSnapshot;

    if (!isGroupMeal(editingTargetSnapshot)) {
      const name = f.name.value.replace(/\s+/g, ' ').trim();
      const vals = {
        kcal: clampInt(f.kcal.value, 0, 20000),
        protein: clampInt(f.protein.value, 0, 2000),
        carbs: clampInt(f.carbs.value, 0, 2000),
        fat: clampInt(f.fat.value, 0, 2000),
      };
      if (name && !Object.values(vals).some((v) => v === null)) {
        const parsedG = parseStrictNonNeg(editGrams.value);
        sourceTpl = {
          name: name.slice(0, 80),
          ...vals,
          grams: parsedG !== null && parsedG > 0 ? Math.round(parsedG * 10) / 10 : undefined,
          unit: editingUnit,
          base:
            parsedG !== null && parsedG > 0 && !editMacrosManuallyEdited && editingBase && editingBase.grams > 0
              ? { ...editingBase }
              : undefined,
        };
      }
    }

    const todayKey = toLocalDateKey();
    const cloned = cloneMealTemplate(sourceTpl, todayKey, 'quick');
    closeSheet(editSheet);
    logEntriesWithUndo([cloned], todayKey, {
      toastText: `+${fmt(cloned.kcal)} kcal für Heute geloggt`,
    });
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
      .map((m) => {
        const amount = renderAmountTag(m);
        const prefix = amount ? `${amount} · ` : '';
        return `
      <li class="memory-item">
        <div class="memory-info">
          <span class="memory-name">${esc(m.name)}</span>
          <span class="memory-vals">${esc(prefix)}${fmt(m.kcal)} kcal · P ${fmt(m.protein)} · C ${fmt(m.carbs)} · F ${fmt(m.fat)}</span>
        </div>
        <button type="button" class="icon-btn icon-btn-delete" data-del-memory="${esc(m.name)}" aria-label="${esc(m.name)} aus KI-Gedächtnis löschen">
          <svg aria-hidden="true"><use href="#i-trash"/></svg>
        </button>
      </li>`;
      })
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
    openSheet(settingsSheet);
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
    closeSheet(settingsSheet);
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
    expandedGroups.clear();
    fillTargets(getTargets());
    renderMemory();
    refreshActiveViews();
    closeSheet(settingsSheet);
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

    const rolling = computeRolling7DayAverage(getDay, t, now);
    $('#rollingSample').textContent =
      rolling.activeDays === 0
        ? 'Keine aktiven Tage'
        : `aus ${rolling.activeDays} ${rolling.activeDays === 1 ? 'Tag' : 'Tagen'}`;
    $('#rollingKcal').innerHTML = rolling.avgKcal === null ? '–' : `${fmt(rolling.avgKcal)}<small>kcal</small>`;
    $('#rollingProtein').innerHTML = rolling.avgProtein === null ? '–' : `${fmt(rolling.avgProtein)}<small>g</small>`;
    $('#rollingKcalDelta').textContent = formatDelta(rolling.kcalDelta, 'kcal', t.kcal);
    $('#rollingProteinDelta').textContent = formatDelta(rolling.proteinDelta, 'g', t.protein);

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
  // Shared Gemini API Helper
  // ---------------------------------------------------------------------------
  let activeRequestJob = null;

  function errorForStatus(status) {
    if (status === 404) return 'Analyse-Dienst nicht gefunden (API nicht deployt).';
    if (status === 413) return 'Das Foto ist zu groß.';
    if (status === 429) return 'Zu viele Anfragen – bitte kurz warten.';
    if (status >= 500) return 'Serverfehler bei der Analyse. Bitte erneut versuchen.';
    return `Analyse fehlgeschlagen (HTTP ${status}).`;
  }

  function cancelActiveRequest() {
    if (activeRequestJob) {
      activeRequestJob.userCancelled = true;
      activeRequestJob.controller.abort();
      activeRequestJob = null;
    }
  }

  async function requestAiAnalysis({ image = null, text = '' }) {
    if (!navigator.onLine) {
      throw new Error('Keine Internetverbindung.');
    }
    const controller = new AbortController();
    const job = { controller, userCancelled: false, timedOut: false };
    activeRequestJob = job;
    const timer = setTimeout(() => {
      job.timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const userMemory = getMemory().map((m) => {
        const out = { name: m.name, kcal: m.kcal, protein: m.protein, carbs: m.carbs, fat: m.fat };
        if (m.grams) {
          out.grams = m.grams;
          out.unit = cleanUnit(m.unit);
        }
        return out;
      });
      const body = { text };
      if (userMemory.length > 0) body.userMemory = userMemory;
      if (image) {
        body.imageBase64 = image.base64;
        body.mimeType = image.mimeType;
      } else {
        const recentHistory = buildRecentHistoryForAi(getDay, { refDate: new Date(), days: 7, limit: 25 });
        if (recentHistory.length > 0) body.recentHistory = recentHistory;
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

      const normalized = normalizeAiPayload(data);
      if (!normalized) throw new Error('Ungültige Antwort vom Server.');
      return normalized;
    } catch (err) {
      if (job.userCancelled) {
        const cancelled = new Error('cancelled');
        cancelled.isCancelled = true;
        throw cancelled;
      }
      if (job.timedOut) {
        throw new Error('Zeitüberschreitung – die Analyse dauert zu lange. Bitte erneut versuchen.');
      }
      if (err instanceof TypeError) {
        throw new Error('Netzwerkfehler – bitte Verbindung prüfen.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (activeRequestJob === job) activeRequestJob = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Multi-Item AI Ergebnis-Sheet (Review + Live Scaling + Grouping)
  // ---------------------------------------------------------------------------
  const reviewSheet = $('#reviewSheet');
  const reviewForm = $('#reviewForm');
  const reviewItemsList = $('#reviewItemsList');
  const reviewGroupWrap = $('#reviewGroupWrap');
  const reviewGroupToggle = $('#reviewGroupToggle');
  const reviewGroupNameWrap = $('#reviewGroupNameWrap');
  const reviewGroupNameInput = $('#reviewGroupNameInput');
  const reviewRemember = $('#reviewRemember');
  const reviewTotalKcal = $('#reviewTotalKcal');
  const reviewTotalMacros = $('#reviewTotalMacros');
  const reviewAddBtn = $('#reviewAddBtn');
  const reviewDiscardBtn = $('#reviewDiscardBtn');
  setupSheet(reviewSheet);

  let reviewState = null; // { source, targetDay, items: [...] }

  function updateReviewTotalsAndGroupUI() {
    if (!reviewState) return;
    const checked = reviewState.items.filter((it) => it.checked);
    const totals = sumMeals(checked);

    reviewTotalKcal.textContent = fmt(totals.kcal);
    reviewTotalMacros.textContent = `P ${fmt(totals.protein)} · C ${fmt(totals.carbs)} · F ${fmt(totals.fat)}`;
    reviewAddBtn.disabled = checked.length === 0;

    const canGroup = checked.length >= 2;
    reviewGroupWrap.hidden = !canGroup;
    reviewGroupNameWrap.hidden = !canGroup || !reviewGroupToggle.checked;
  }

  function openReviewSheet(aiResult, { portionPct = 100, source = 'text', targetDay = selectedDateKey } = {}) {
    const factor = (parseStrictNonNeg(portionPct) ?? 100) / 100;
    const items = aiResult.items.map((item) => {
      const base = {
        grams: item.grams,
        kcal: item.kcal,
        protein: item.protein,
        carbs: item.carbs,
        fat: item.fat,
      };
      const scaledGrams = Math.max(1, Math.round(item.grams * factor));
      const scaled = rescaleFromBase(base, scaledGrams);
      return {
        checked: true,
        name: item.name,
        unit: item.unit,
        base,
        grams: scaledGrams,
        ...scaled,
      };
    });

    reviewState = { source, targetDay, items };

    reviewItemsList.innerHTML = items
      .map(
        (it, idx) => `
      <li class="review-item" data-idx="${idx}">
        <div class="review-item-top">
          <input type="checkbox" class="review-check" data-field="checked" checked aria-label="${esc(it.name)} übernehmen">
          <input type="text" class="review-name-input" data-field="name" value="${esc(it.name)}" maxlength="80" autocomplete="off" aria-label="Name">
        </div>
        <div class="review-item-bottom">
          <div class="review-gram-wrap">
            <input type="text" class="review-gram-input" data-field="grams" inputmode="decimal" value="${it.grams}" autocomplete="off" aria-label="Menge in ${esc(it.unit)}">
            <span class="review-gram-unit" aria-hidden="true">${esc(it.unit)}</span>
          </div>
          <span class="review-item-macros" data-role="macros"><strong>${fmt(it.kcal)} kcal</strong> · P ${fmt(it.protein)} · C ${fmt(it.carbs)} · F ${fmt(it.fat)}</span>
        </div>
      </li>`,
      )
      .join('');

    const hasGroup = items.length >= 2 && Boolean(aiResult.groupName);
    reviewGroupToggle.checked = hasGroup;
    reviewGroupNameInput.value = aiResult.groupName || (items.length >= 2 ? 'Mahlzeit' : '');
    reviewRemember.checked = false;

    updateReviewTotalsAndGroupUI();
    openSheet(reviewSheet);
  }

  reviewItemsList.addEventListener('input', (e) => {
    if (!reviewState) return;
    const row = e.target.closest('.review-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const item = reviewState.items[idx];
    if (!item) return;

    const field = e.target.dataset.field;
    if (field === 'name') {
      item.name = e.target.value;
    } else if (field === 'grams') {
      const parsed = parseStrictNonNeg(e.target.value);
      const nextGrams = parsed !== null ? Math.min(10000, parsed) : 0;
      item.grams = nextGrams;
      const scaled = rescaleFromBase(item.base, nextGrams);
      Object.assign(item, scaled);
      const readout = $('[data-role="macros"]', row);
      if (readout) {
        readout.innerHTML = `<strong>${fmt(item.kcal)} kcal</strong> · P ${fmt(item.protein)} · C ${fmt(item.carbs)} · F ${fmt(item.fat)}`;
      }
      updateReviewTotalsAndGroupUI();
    }
  });

  reviewItemsList.addEventListener('change', (e) => {
    if (!reviewState) return;
    if (e.target.dataset.field !== 'checked') return;
    const row = e.target.closest('.review-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const item = reviewState.items[idx];
    if (!item) return;
    item.checked = !!e.target.checked;
    row.classList.toggle('unchecked', !item.checked);
    updateReviewTotalsAndGroupUI();
  });

  reviewGroupToggle.addEventListener('change', () => {
    if (reviewGroupToggle.checked && !reviewGroupNameInput.value.trim()) {
      reviewGroupNameInput.value = 'Mahlzeit';
    }
    updateReviewTotalsAndGroupUI();
  });

  reviewDiscardBtn.addEventListener('click', () => {
    reviewState = null;
    closeSheet(reviewSheet);
  });

  reviewSheet.addEventListener('close', () => {
    reviewState = null;
  });

  reviewForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!reviewState) return;

    const chosen = reviewState.items.filter((it) => it.checked);
    if (chosen.length === 0) {
      toast('Bitte mindestens einen Eintrag auswählen.', { error: true });
      return;
    }

    const nowTs = tsForDateKey(reviewState.targetDay);
    const asGroup = chosen.length >= 2 && reviewGroupToggle.checked;
    const remember = !!reviewRemember.checked;
    const savedMemoryNames = [];
    let entriesToLog = [];

    if (asGroup) {
      const gName = (reviewGroupNameInput.value.replace(/\s+/g, ' ').trim() || 'Mahlzeit').slice(0, 60);
      const subItems = chosen.map((it) => {
        const cleanName = (it.name.replace(/\s+/g, ' ').trim() || 'Mahlzeit').slice(0, 80);
        const gramsVal = it.grams > 0 ? Math.round(it.grams * 10) / 10 : it.base.grams;
        return {
          id: uid(),
          name: cleanName,
          grams: gramsVal,
          unit: it.unit,
          kcal: it.kcal,
          protein: it.protein,
          carbs: it.carbs,
          fat: it.fat,
          base: { ...it.base },
        };
      });
      const groupEntry = recalculateGroupTotals({
        id: uid(),
        name: gName,
        kcal: 0,
        protein: 0,
        carbs: 0,
        fat: 0,
        ts: nowTs,
        source: reviewState.source,
        subItems,
      });
      entriesToLog = [groupEntry];
      if (remember) {
        if (upsertMemory({ name: groupEntry.name, kcal: groupEntry.kcal, protein: groupEntry.protein, carbs: groupEntry.carbs, fat: groupEntry.fat, useCount: 1, lastUsed: Date.now() })) {
          savedMemoryNames.push(groupEntry.name);
        }
      }
    } else {
      entriesToLog = chosen.map((it, idx) => {
        const cleanName = (it.name.replace(/\s+/g, ' ').trim() || 'Mahlzeit').slice(0, 80);
        const gramsVal = it.grams > 0 ? Math.round(it.grams * 10) / 10 : it.base.grams;
        const entry = {
          id: uid(),
          name: cleanName,
          grams: gramsVal,
          unit: it.unit,
          kcal: it.kcal,
          protein: it.protein,
          carbs: it.carbs,
          fat: it.fat,
          base: { ...it.base },
          ts: nowTs + idx,
          source: reviewState.source,
        };
        if (remember) {
          if (upsertMemory({ name: entry.name, grams: entry.grams, unit: entry.unit, kcal: entry.kcal, protein: entry.protein, carbs: entry.carbs, fat: entry.fat, useCount: 1, lastUsed: Date.now() })) {
            savedMemoryNames.push(entry.name);
          }
        }
        return entry;
      });
    }

    const targetDay = reviewState.targetDay;
    reviewState = null;
    closeSheet(reviewSheet);
    logEntriesWithUndo(entriesToLog, targetDay, {
      onUndoExtra: savedMemoryNames.length > 0 ? () => savedMemoryNames.forEach((n) => removeMemory(n)) : null,
    });
  });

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
  const barcodeFallbackLabel = $('.btn-label', barcodeFallbackBtn);
  const photoBtn = $('#photoBtn');
  const photoBtnLabel = $('#photoBtnLabel');
  setupSheet(barcodeSheet);

  let activeBarcodeProduct = null;
  let barcodeFallbackImage = null;
  let barcodeFallbackPct = 100;
  let zxingReaderPromise = null;

  function setPhotoPreparing(on) {
    photoBtn.disabled = on;
    photoBtn.classList.toggle('loading', on);
    photoBtnLabel.textContent = on ? 'Lädt …' : 'Foto';
  }

  function setBarcodeFallbackLoading(on) {
    barcodeFallbackBtn.disabled = on;
    barcodeFallbackBtn.classList.toggle('loading', on);
    barcodeFallbackLabel.textContent = on ? 'Analysiere …' : 'Stattdessen mit KI prüfen';
  }

  async function detectWithNativeBarcodeDetector(canvas) {
    if (!('BarcodeDetector' in window)) return undefined;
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
    return null;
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
    if (!scanCanvas || !scanCanvas.width || !scanCanvas.height) return null;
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

  function buildPortionMealName(product) {
    const base =
      product.brand && !normName(product.name).includes(normName(product.brand))
        ? `${product.name} (${product.brand})`
        : product.name;
    return base.slice(0, 80);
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

  function openBarcodeSheet(product, { portionPct = 100, fallbackImage = null } = {}) {
    activeBarcodeProduct = product;
    barcodeFallbackImage = fallbackImage;
    barcodeFallbackPct = portionPct;
    setBarcodeFallbackLoading(false);

    barcodeBrand.textContent = product.brand || `EAN ${product.code}`;
    barcodeTitle.textContent = product.name;
    const p100 = product.per100;
    barcodePer100.textContent =
      `Pro 100 g: ${fmt(p100.kcal)} kcal · P ${fmt1(p100.protein)} g · C ${fmt1(p100.carbs)} g · F ${fmt1(p100.fat)} g`;

    const initialGrams = Math.max(1, Math.round(product.defaultGrams * (portionPct / 100)));
    barcodeChips.innerHTML = product.chips
      .map(
        (c) =>
          `<button type="button" class="gram-chip" data-grams="${c.grams}" aria-pressed="${c.grams === initialGrams}">${esc(c.label)}</button>`,
      )
      .join('');

    barcodeGrams.value = String(initialGrams);
    barcodeRemember.checked = false;
    updateBarcodePreview();

    openSheet(barcodeSheet);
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
    const mealName = buildPortionMealName(activeBarcodeProduct);
    const targetDay = selectedDateKey;
    const roundedGrams = Math.round(grams * 10) / 10;
    const entry = {
      id: uid(),
      name: mealName,
      grams: roundedGrams,
      unit: 'g',
      ...scaled,
      base: {
        grams: 100,
        kcal: Math.round(activeBarcodeProduct.per100.kcal),
        protein: Math.round(activeBarcodeProduct.per100.protein),
        carbs: Math.round(activeBarcodeProduct.per100.carbs),
        fat: Math.round(activeBarcodeProduct.per100.fat),
      },
      ts: tsForDateKey(targetDay),
      source: 'barcode',
    };

    const remember = !!barcodeRemember.checked;
    if (remember) {
      upsertMemory({ name: mealName, grams: roundedGrams, unit: 'g', ...scaled, useCount: 1, lastUsed: Date.now() });
    }

    barcodeFallbackImage = null;
    activeBarcodeProduct = null;
    closeSheet(barcodeSheet);
    logEntriesWithUndo([entry], targetDay, {
      toastText: `+${fmt(entry.kcal)} kcal hinzugefügt`,
      onUndoExtra: remember ? () => removeMemory(mealName) : null,
    });
  });

  barcodeFallbackBtn.addEventListener('click', async () => {
    if (!barcodeFallbackImage || activeRequestJob) {
      if (!barcodeFallbackImage) closeSheet(barcodeSheet);
      return;
    }
    const image = barcodeFallbackImage;
    const pct = barcodeFallbackPct;
    const targetDay = selectedDateKey;
    setBarcodeFallbackLoading(true);
    try {
      const aiResult = await requestAiAnalysis({ image, text: '' });
      barcodeFallbackImage = null;
      activeBarcodeProduct = null;
      setBarcodeFallbackLoading(false);
      closeSheet(barcodeSheet);
      openReviewSheet(aiResult, { portionPct: pct, source: 'photo', targetDay });
    } catch (err) {
      if (err && err.isCancelled) return;
      toast(err && err.message ? err.message : 'Analyse fehlgeschlagen.', { error: true });
    } finally {
      setBarcodeFallbackLoading(false);
    }
  });

  barcodeSheet.addEventListener('close', () => {
    if (barcodeFallbackBtn.disabled) cancelActiveRequest();
    setBarcodeFallbackLoading(false);
    activeBarcodeProduct = null;
    barcodeFallbackImage = null;
  });

  // ---------------------------------------------------------------------------
  // Photo Staging Sheet (Context Note + 4 Portion Presets BEFORE Analysis)
  // ---------------------------------------------------------------------------
  const photoStagingSheet = $('#photoStagingSheet');
  const photoStagingForm = $('#photoStagingForm');
  const stagingImg = $('#stagingImg');
  const stagingRetakeBtn = $('#stagingRetakeBtn');
  const stagingText = $('#stagingText');
  const stagingPresets = $('#stagingPresets');
  const stagingAnalyzeBtn = $('#stagingAnalyzeBtn');
  const stagingAnalyzeLabel = $('.btn-label', stagingAnalyzeBtn);
  const fileInput = $('#fileInput');
  setupSheet(photoStagingSheet);

  let stagedPhoto = null; // { compressed, scanCanvas }
  let stagedPortionPct = 100;
  let stagingBusy = false;

  function releaseStagedCanvas() {
    if (stagedPhoto && stagedPhoto.scanCanvas) {
      stagedPhoto.scanCanvas.width = stagedPhoto.scanCanvas.height = 0;
      stagedPhoto.scanCanvas = null;
    }
  }

  function setStagingLoading(on) {
    stagingBusy = on;
    stagingAnalyzeBtn.disabled = on;
    stagingAnalyzeBtn.classList.toggle('loading', on);
    stagingAnalyzeBtn.setAttribute('aria-busy', String(on));
    stagingAnalyzeLabel.textContent = on ? 'Analysiere …' : 'Analysieren';
    stagingText.readOnly = on;
    stagingRetakeBtn.disabled = on;
  }

  function setStagingPortion(pct) {
    stagedPortionPct = pct;
    $$('.preset-pill', stagingPresets).forEach((b) =>
      b.setAttribute('aria-pressed', String(Number(b.dataset.pct) === pct)),
    );
  }

  function openPhotoStaging(assets) {
    releaseStagedCanvas();
    stagedPhoto = assets;
    stagingImg.src = assets.compressed.dataUrl;
    stagingText.value = '';
    setStagingPortion(100);
    setStagingLoading(false);
    openSheet(photoStagingSheet);
  }

  stagingPresets.addEventListener('click', (e) => {
    if (stagingBusy) return;
    const pill = e.target.closest('.preset-pill');
    if (!pill) return;
    setStagingPortion(Number(pill.dataset.pct));
  });

  stagingRetakeBtn.addEventListener('click', () => {
    if (stagingBusy) return;
    fileInput.value = '';
    fileInput.click();
  });

  photoStagingSheet.addEventListener('close', () => {
    if (stagingBusy) cancelActiveRequest();
    setStagingLoading(false);
    releaseStagedCanvas();
    stagedPhoto = null;
    stagingImg.removeAttribute('src');
    stagingText.blur();
  });

  photoStagingForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (stagingBusy || !stagedPhoto) return;

    const hint = stagingText.value.trim();
    const portionPct = stagedPortionPct;
    const targetDay = selectedDateKey;
    const compressed = stagedPhoto.compressed;
    const scanCanvas = stagedPhoto.scanCanvas;
    setStagingLoading(true);

    try {
      // Smart Hybrid Flow: if text hint is empty, try fast Barcode + OpenFoodFacts first
      if (!hint && scanCanvas) {
        const code = await detectBarcodeWithTimeout(scanCanvas, BARCODE_TIMEOUT_MS);
        const product = code ? await lookupOpenFoodFacts(code) : null;
        if (!isSheetOpen(photoStagingSheet)) return;
        if (product) {
          setStagingLoading(false);
          closeSheet(photoStagingSheet);
          openBarcodeSheet(product, { portionPct, fallbackImage: compressed });
          return;
        }
      }

      // Hint entered OR no valid barcode match -> send photo + optional hint + userMemory to /api/analyze
      const aiResult = await requestAiAnalysis({ image: compressed, text: hint });
      setStagingLoading(false);
      closeSheet(photoStagingSheet);
      openReviewSheet(aiResult, { portionPct, source: 'photo', targetDay });
    } catch (err) {
      if (err && err.isCancelled) return;
      toast(err && err.message ? err.message : 'Analyse fehlgeschlagen.', { error: true });
    } finally {
      setStagingLoading(false);
    }
  });

  /** Decode image once to create both the <=1024px JPEG payload and <=1200px barcode canvas. */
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

  photoBtn.addEventListener('click', () => {
    if (photoBtn.disabled) return;
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    setPhotoPreparing(true);
    try {
      const assets = await preparePhotoAssets(file);
      setPhotoPreparing(false);
      openPhotoStaging(assets);
    } catch (err) {
      console.error(err);
      setPhotoPreparing(false);
      toast('Foto konnte nicht verarbeitet werden. Bitte erneut versuchen.', { error: true });
    } finally {
      fileInput.value = '';
    }
  });

  // ---------------------------------------------------------------------------
  // Text Sheet (+ 1-Tap KI-Gedächtnis Chips -> Multi-Item Review Sheet)
  // ---------------------------------------------------------------------------
  const analyzeSheet = $('#analyzeSheet');
  const analyzeForm = $('#analyzeForm');
  const analyzeText = $('#analyzeText');
  const analyzeBtn = $('#analyzeBtn');
  const analyzeLabel = $('.btn-label', analyzeBtn);
  const memoryChipsWrap = $('#memoryChipsWrap');
  const memoryChips = $('#memoryChips');
  setupSheet(analyzeSheet);

  let visibleChipItems = [];
  let textBusy = false;

  function setTextLoading(on) {
    textBusy = on;
    analyzeBtn.disabled = on;
    analyzeBtn.classList.toggle('loading', on);
    analyzeBtn.setAttribute('aria-busy', String(on));
    analyzeLabel.textContent = on ? 'Analysiere …' : 'Analysieren';
    analyzeText.readOnly = on;
  }

  function renderMemoryChips(filterQuery = '') {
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
    if (!chip || textBusy) return;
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
    if (item.grams && item.grams > 0) {
      entry.grams = item.grams;
      entry.unit = cleanUnit(item.unit);
      entry.base = {
        grams: item.grams,
        kcal: item.kcal,
        protein: item.protein,
        carbs: item.carbs,
        fat: item.fat,
      };
    }

    closeSheet(analyzeSheet);
    logEntriesWithUndo([entry], targetDay, {
      toastText: `+${fmt(entry.kcal)} kcal hinzugefügt`,
      onUndoExtra: () => restoreMemoryUse(item.name, prevUseState),
    });
  });

  function openTextSheet() {
    setTextLoading(false);
    analyzeText.value = '';
    renderMemoryChips('');
    openSheet(analyzeSheet);
    analyzeText.focus({ preventScroll: true });
  }

  analyzeText.addEventListener('input', () => {
    renderMemoryChips(analyzeText.value);
  });

  $('#textBtn').addEventListener('click', openTextSheet);

  analyzeText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      analyzeForm.requestSubmit();
    }
  });

  analyzeSheet.addEventListener('close', () => {
    if (textBusy) cancelActiveRequest();
    setTextLoading(false);
    analyzeText.blur();
  });

  analyzeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (textBusy) return;

    const text = analyzeText.value.trim();
    if (!text) {
      toast('Bitte beschreibe kurz deine Mahlzeit.', { error: true });
      analyzeText.focus();
      return;
    }

    const targetDay = selectedDateKey;
    setTextLoading(true);
    try {
      const aiResult = await requestAiAnalysis({ image: null, text });
      setTextLoading(false);
      closeSheet(analyzeSheet);
      openReviewSheet(aiResult, { portionPct: 100, source: 'text', targetDay });
    } catch (err) {
      if (err && err.isCancelled) return;
      toast(err && err.message ? err.message : 'Analyse fehlgeschlagen.', { error: true });
    } finally {
      setTextLoading(false);
    }
  });

  // ---------------------------------------------------------------------------
  // Schnell-Log Sheet (Häufig / Zuletzt / Gemerkt + Live Search + 1-Tap Log)
  // ---------------------------------------------------------------------------
  const quickLogSheet = $('#quickLogSheet');
  const quickSearchInput = $('#quickSearchInput');
  const quickTabs = $('#quickTabs');
  const quickLogList = $('#quickLogList');
  const quickLogEmpty = $('#quickLogEmpty');
  const quickBtn = $('#quickBtn');
  setupSheet(quickLogSheet);

  let activeQuickTab = 'frequent';
  let visibleQuickEntries = [];

  function syncQuickTabsUi() {
    $$('[role="tab"]', quickTabs).forEach((btn) => {
      const selected = btn.dataset.qtab === activeQuickTab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    });
  }

  function getQuickTabItems(tab) {
    if (tab === 'recent') {
      return buildRecentMeals(getDay, { refDate: new Date(), days: 14, limit: 40 }).map((item) => ({
        ...item,
        fromMemory: false,
      }));
    }
    if (tab === 'memory') {
      return sortAndFilterMemory(getMemory(), '').map((m) => ({
        badge: m.useCount > 0 ? `${m.useCount}×` : '',
        template: m,
        fromMemory: true,
      }));
    }
    return buildFrequentMeals(localStorage, 30).map((item) => ({
      ...item,
      fromMemory: false,
    }));
  }

  function renderQuickLog() {
    const query = quickSearchInput.value.trim();
    const rawItems = getQuickTabItems(activeQuickTab);
    visibleQuickEntries = filterQuickItems(rawItems, query);

    if (visibleQuickEntries.length === 0) {
      quickLogList.innerHTML = '';
      quickLogEmpty.hidden = false;
      if (query) {
        quickLogEmpty.textContent = `Keine Treffer für „${query}“.`;
      } else if (activeQuickTab === 'recent') {
        quickLogEmpty.textContent = 'Keine Mahlzeiten in den letzten 14 Tagen.';
      } else if (activeQuickTab === 'memory') {
        quickLogEmpty.textContent =
          'Noch keine Mahlzeiten gemerkt. Aktiviere „Für KI merken“, um Favoriten zu speichern.';
      } else {
        quickLogEmpty.textContent =
          'Noch keine Mahlzeiten geloggt. Häufige Einträge erscheinen hier automatisch.';
      }
      return;
    }

    quickLogEmpty.hidden = true;
    quickLogList.innerHTML = visibleQuickEntries
      .map((entry, idx) => {
        const tpl = entry.template;
        const grouped = isGroupMeal(tpl);
        const groupBadge = grouped ? `<span class="quick-badge">${tpl.subItems.length} Teile</span>` : '';
        const metaBadge = entry.badge ? `<span class="quick-badge">${esc(entry.badge)}</span>` : '';
        let subLine = '';
        if (grouped) {
          subLine = tpl.subItems.map((s) => s.name).join(' · ');
        } else if (tpl.grams && tpl.grams > 0) {
          subLine = `${fmt(tpl.grams)} ${cleanUnit(tpl.unit)}`;
        }
        return `
        <li class="quick-item">
          <button type="button" class="quick-row" data-quick-idx="${idx}" aria-label="${esc(tpl.name)}, ${fmt(tpl.kcal)} Kilokalorien sofort hinzufügen">
            <span class="quick-row-title">
              <span class="quick-name">${esc(tpl.name)}</span>
              ${groupBadge}${metaBadge}
            </span>
            <span class="quick-kcal">${fmt(tpl.kcal)} kcal</span>
            <span class="quick-sub">${subLine ? esc(subLine) : '&nbsp;'}</span>
            <span class="quick-macros">P ${fmt(tpl.protein)} · C ${fmt(tpl.carbs)} · F ${fmt(tpl.fat)}</span>
          </button>
        </li>`;
      })
      .join('');
  }

  function setQuickTab(tab) {
    if (!['frequent', 'recent', 'memory'].includes(tab)) return;
    activeQuickTab = tab;
    syncQuickTabsUi();
    renderQuickLog();
  }

  function openQuickLogSheet() {
    activeQuickTab = 'frequent';
    quickSearchInput.value = '';
    syncQuickTabsUi();
    renderQuickLog();
    openSheet(quickLogSheet);
  }

  quickBtn.addEventListener('click', openQuickLogSheet);

  quickTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-qtab]');
    if (!btn) return;
    setQuickTab(btn.dataset.qtab);
  });

  quickTabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = $$('[role="tab"]', quickTabs);
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    e.preventDefault();
    const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    setQuickTab(next.dataset.qtab);
    next.focus();
  });

  quickSearchInput.addEventListener('input', renderQuickLog);

  quickLogList.addEventListener('click', (e) => {
    const row = e.target.closest('[data-quick-idx]');
    if (!row) return;
    const entry = visibleQuickEntries[Number(row.dataset.quickIdx)];
    if (!entry || !entry.template) return;

    const targetDay = selectedDateKey;
    const tpl = entry.template;
    const shouldTrackMemory = entry.fromMemory || isRemembered(tpl.name);
    const prevUseState = shouldTrackMemory ? recordMemoryUse(tpl.name) : null;
    const cloned = cloneMealTemplate(tpl, targetDay, entry.fromMemory ? 'memory' : 'quick');

    closeSheet(quickLogSheet);
    logEntriesWithUndo([cloned], targetDay, {
      toastText: `+${fmt(cloned.kcal)} kcal hinzugefügt`,
      onUndoExtra: prevUseState ? () => restoreMemoryUse(tpl.name, prevUseState) : null,
    });
  });

  quickLogSheet.addEventListener('close', () => {
    quickSearchInput.blur();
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
    if (isSheetOpen(settingsSheet)) renderMemory();
    if (isSheetOpen(analyzeSheet)) renderMemoryChips(analyzeText.value);
    if (isSheetOpen(quickLogSheet)) renderQuickLog();
  });

  renderToday();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('SW registration failed', err));
    });
  }
})();
