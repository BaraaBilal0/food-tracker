/* Kalorien — KI Food Tracker (Vanilla JS, no build step) */
'use strict';

(() => {
  // ---------------------------------------------------------------------------
  // Constants & helpers
  // ---------------------------------------------------------------------------
  const DEFAULT_TARGETS = Object.freeze({ kcal: 3000, protein: 180, carbs: 350, fat: 95 });
  const TARGETS_KEY = 'ft-targets';
  const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const IMG_MAX_W = 1024;
  const IMG_MAX_H = 1366;
  const IMG_QUALITY = 0.75;
  const REQUEST_TIMEOUT_MS = 60_000;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 });
  const fmt = (n) => nf.format(Math.round(n || 0));
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const clampInt = (v, min, max) => {
    const n = Math.round(Number(String(v).replace(',', '.')));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
  };

  /** Local calendar date key: YYYY-MM-DD */
  const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeLabel = (ts) => {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const uid = () =>
    (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

  // ---------------------------------------------------------------------------
  // Storage (localStorage)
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
    if (!DAY_KEY_RE.test(key)) return [];
    const list = store.read(key, []);
    return Array.isArray(list) ? list.filter((m) => m && typeof m === 'object') : [];
  }

  function saveDay(key, meals) {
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
      // Re-show so it is stacked above any dialog opened after it.
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
      toastEl.showPopover();
    } else {
      (document.querySelector('dialog[open]') || document.body).append(toastEl);
      toastEl.hidden = false;
    }
    // Restart the entrance animation.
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
    // Light-dismiss fallback for browsers without <dialog closedby> (e.g. Safari).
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

  // Keep sheets above the iOS on-screen keyboard.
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
  // Heute
  // ---------------------------------------------------------------------------
  const el = {
    todayLabel: $('#todayLabel'),
    kcalEaten: $('#kcalEaten'),
    kcalTarget: $('#kcalTarget'),
    kcalBar: $('#kcalBar'),
    kcalRest: $('#kcalRest'),
    mealList: $('#mealList'),
    emptyState: $('#emptyState'),
  };
  const dayFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
  let renderedDay = dateKey();

  function setBar(bar, value, target) {
    const p = target > 0 ? value / target : 0;
    bar.style.setProperty('--p', Math.min(1, Math.max(0, p)).toFixed(4));
    bar.classList.toggle('over', p > 1.1);
  }

  function renderToday() {
    renderedDay = dateKey();
    const t = getTargets();
    const meals = getDay(renderedDay).sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const sum = sumMeals(meals);

    el.todayLabel.textContent = dayFmt.format(new Date());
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
      .map(
        (m) => `
      <li class="meal" data-id="${esc(m.id)}">
        <button type="button" class="meal-main" data-action="edit" aria-label="${esc(m.name)} bearbeiten">
          <span class="meal-name">${esc(m.name)}</span>
          <span class="meal-kcal">${fmt(m.kcal)} kcal</span>
          <span class="meal-meta">${timeLabel(m.ts)}</span>
          <span class="meal-macros"><span class="p">P ${fmt(m.protein)}</span> · <span class="c">C ${fmt(m.carbs)}</span> · <span class="f">F ${fmt(m.fat)}</span></span>
        </button>
        <button type="button" class="icon-btn" data-action="delete" aria-label="${esc(m.name)} löschen">
          <svg aria-hidden="true"><use href="#i-trash"/></svg>
        </button>
      </li>`,
      )
      .join('');
    el.emptyState.hidden = meals.length > 0;
  }

  el.mealList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.closest('.meal')?.dataset.id;
    if (!id) return;
    if (btn.dataset.action === 'edit') openEdit(id);
    else if (btn.dataset.action === 'delete') deleteMeal(id);
  });

  function addMeal(entry) {
    const key = dateKey();
    const meals = getDay(key);
    meals.push(entry);
    return saveDay(key, meals);
  }

  function deleteMeal(id, dayKey = renderedDay) {
    const meals = getDay(dayKey);
    const idx = meals.findIndex((m) => m.id === id);
    if (idx === -1) return;
    const [removed] = meals.splice(idx, 1);
    if (!saveDay(dayKey, meals)) return;
    renderToday();
    toast(`„${removed.name}“ gelöscht`, {
      actionLabel: 'Rückgängig',
      onAction: () => {
        const list = getDay(dayKey);
        list.push(removed);
        if (saveDay(dayKey, list)) renderToday();
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Edit meal
  // ---------------------------------------------------------------------------
  const editSheet = $('#editSheet');
  const editForm = $('#editForm');
  let editingId = null;
  setupSheet(editSheet);

  function openEdit(id) {
    const meal = getDay(renderedDay).find((m) => m.id === id);
    if (!meal) return;
    editingId = id;
    editForm.elements.name.value = meal.name;
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) editForm.elements[k].value = Math.round(meal[k] || 0);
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
    const meals = getDay(renderedDay);
    const meal = meals.find((m) => m.id === editingId);
    if (!meal) {
      editSheet.close();
      return;
    }
    Object.assign(meal, { name: name.slice(0, 80) }, vals);
    if (!saveDay(renderedDay, meals)) return;
    editSheet.close();
    renderToday();
    toast('Gespeichert');
  });

  $('#editDelete').addEventListener('click', () => {
    const id = editingId;
    editSheet.close();
    if (id) deleteMeal(id);
  });

  // ---------------------------------------------------------------------------
  // Settings (daily targets)
  // ---------------------------------------------------------------------------
  const settingsSheet = $('#settingsSheet');
  const settingsForm = $('#settingsForm');
  setupSheet(settingsSheet);

  function fillTargets(t) {
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) settingsForm.elements[k].value = t[k];
  }

  $('#openSettings').addEventListener('click', () => {
    fillTargets(getTargets());
    settingsSheet.showModal();
  });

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
    renderToday();
    if (!$('#view-report').hidden) renderReport();
    toast('Tagesziele gespeichert');
  });

  // ---------------------------------------------------------------------------
  // Bericht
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

  function renderReport() {
    const t = getTargets();
    const days = [];
    const now = new Date();
    for (let i = reportRange - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const meals = getDay(dateKey(d));
      days.push({ date: d, count: meals.length, ...sumMeals(meals), isToday: i === 0 });
    }

    const logged = days.filter((d) => d.count > 0);
    const n = logged.length;
    const avgKcal = n ? logged.reduce((a, d) => a + d.kcal, 0) / n : null;
    const avgProtein = n ? logged.reduce((a, d) => a + d.protein, 0) / n : null;
    const onTarget = logged.filter((d) => Math.abs(d.kcal - t.kcal) <= t.kcal * 0.1).length;

    $('#avgKcal').textContent = avgKcal === null ? '–' : fmt(avgKcal);
    $('#avgKcalSub').textContent = n ? `${n} von ${reportRange} Tagen erfasst` : 'Noch keine Daten';
    $('#avgProtein').innerHTML = avgProtein === null ? '–' : `${fmt(avgProtein)}<small>g</small>`;
    $('#avgProteinSub').textContent = `Ziel ${fmt(t.protein)} g`;
    $('#onTarget').innerHTML = `${onTarget}<small>/ ${n}</small>`;
    $('#onTargetSub').textContent = 'Tage ±10 % vom Ziel';
    $('#targetLegend').textContent = `Ziel ${fmt(t.kcal)}`;

    // --- Bar chart (pure HTML/CSS) ---
    const chart = $('#chart');
    const max = Math.max(t.kcal * 1.2, ...days.map((d) => d.kcal)) * 1.05;
    const pct = (v) => ((v / max) * 100).toFixed(2);
    const isMonth = reportRange > 7;

    const bars = days
      .map((d, i) => {
        let cls = 'chart-bar';
        if (!d.count) cls += ' empty-day';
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
  // Analyze flow (Foto / Text)
  // ---------------------------------------------------------------------------
  const analyzeSheet = $('#analyzeSheet');
  const analyzeForm = $('#analyzeForm');
  const analyzeTitle = $('#analyzeTitle');
  const analyzeText = $('#analyzeText');
  const analyzeBtn = $('#analyzeBtn');
  const analyzeLabel = $('.btn-label', analyzeBtn);
  const previewWrap = $('#previewWrap');
  const previewImg = $('#previewImg');
  const fileInput = $('#fileInput');
  setupSheet(analyzeSheet);

  let pendingImage = null; // { base64, mimeType, dataUrl }
  let inFlight = null; // { controller, userCancelled }

  function setLoading(on) {
    analyzeBtn.disabled = on;
    analyzeBtn.classList.toggle('loading', on);
    analyzeBtn.setAttribute('aria-busy', String(on));
    analyzeLabel.textContent = on ? 'Analysiere …' : 'Analysieren';
    analyzeText.readOnly = on;
  }

  function openAnalyze(mode) {
    setLoading(false);
    analyzeText.value = '';
    if (mode === 'photo' && pendingImage) {
      analyzeTitle.textContent = 'Foto analysieren';
      previewImg.src = pendingImage.dataUrl;
      previewWrap.hidden = false;
      analyzeText.rows = 2;
      analyzeText.placeholder = 'Optional: z.B. 2 Packungen, mit extra Öl...';
    } else {
      pendingImage = null;
      analyzeTitle.textContent = 'Mahlzeit beschreiben';
      previewImg.removeAttribute('src');
      previewWrap.hidden = true;
      analyzeText.rows = 3;
      analyzeText.placeholder = "z.B. 2 Cheeseburger von McDonald's";
    }
    if (!analyzeSheet.open) analyzeSheet.showModal();
    // Text: focus synchronously inside the tap gesture so iOS opens the keyboard.
    if (mode === 'text') analyzeText.focus();
    else analyzeBtn.focus({ focusVisible: false });
  }

  $('#textBtn').addEventListener('click', () => openAnalyze('text'));

  $('#photoBtn').addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      pendingImage = await compressImage(file);
      openAnalyze('photo');
    } catch (err) {
      console.error(err);
      pendingImage = null;
      toast('Foto konnte nicht verarbeitet werden. Bitte erneut versuchen.', { error: true });
    } finally {
      fileInput.value = '';
    }
  });

  /** Downscale (max width 1024px) and re-encode as JPEG (quality 0.75) via Canvas. */
  async function compressImage(file) {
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
      const scale = Math.min(1, IMG_MAX_W / w0, IMG_MAX_H / h0);
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000000'; // flatten transparency for JPEG on dark surface
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', IMG_QUALITY);
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      if (!base64) throw new Error('Kodierung fehlgeschlagen');
      canvas.width = canvas.height = 0; // free memory (iOS canvas limits)
      return { base64, mimeType: 'image/jpeg', dataUrl };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Enter submits (Shift+Enter = newline) for a fast flow.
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

  analyzeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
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

    const controller = new AbortController();
    const job = { controller, userCancelled: false, timedOut: false };
    inFlight = job;
    const timer = setTimeout(() => {
      job.timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    setLoading(true);

    try {
      const body = { text };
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
        ts: Date.now(),
        source: pendingImage ? 'photo' : 'text',
      };
      if ([entry.kcal, entry.protein, entry.carbs, entry.fat].some((v) => v === null)) {
        throw new Error('Ungültige Antwort vom Server.');
      }
      if (!addMeal(entry)) return;

      inFlight = null;
      pendingImage = null;
      analyzeSheet.close();
      if ($('#view-today').hidden) showView('view-today');
      else renderToday();
      toast(`${entry.name} · ${fmt(entry.kcal)} kcal hinzugefügt`);
    } catch (err) {
      if (job.userCancelled) return; // user closed the sheet on purpose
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
  });

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------
  function refreshIfNewDay() {
    if (dateKey() !== renderedDay) {
      renderToday();
      if (!$('#view-report').hidden) renderReport();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshIfNewDay();
  });
  setInterval(refreshIfNewDay, 60_000);

  // Sync across tabs / windows.
  window.addEventListener('storage', () => {
    renderToday();
    if (!$('#view-report').hidden) renderReport();
  });

  renderToday();

  // Offline app shell (never caches /api).
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('SW registration failed', err));
    });
  }
})();
