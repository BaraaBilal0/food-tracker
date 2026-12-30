# food-tracker
A food tracking application.

Minimalistische, mobile-first PWA zur KI-gestützten Kalorien- und Makro-Erfassung (Deutsch, Dark Mode).
Vanilla HTML/CSS/JS + eine Vercel Serverless Function – kein Build-Schritt, keine Abhängigkeiten.

## Deployment (Vercel)

1. Repository in Vercel importieren (Framework Preset: **Other**, kein Build Command nötig).
2. Environment Variable setzen: `GEMINI_API_KEY` (optional: `GEMINI_MODEL`, Standard `gemini-3.8-flash`).
3. Deploy – fertig. Auf dem iPhone in Safari öffnen → Teilen → „Zum Home-Bildschirm“.

## Struktur

| Datei | Zweck |
| --- | --- |
| `index.html` | App-Shell, iOS-PWA-Meta-Tags |
| `style.css` | Apple-Style Dark Mode, Safe-Area-Handling |
| `app.js` | UI-Logik, `localStorage` (ein Key pro Tag `YYYY-MM-DD`), Bildkompression |
| `api/analyze.js` | `POST /api/analyze` → Gemini REST API (JSON-Antwort) |
| `sw.js` | Offline-App-Shell (API wird nie gecacht) |
| `manifest.json`, `icons/` | PWA-Manifest und App-Icons |

Daten bleiben ausschließlich lokal im Browser gespeichert. 
