# CLAUDE.md

## Project Overview

FitCoach is a progressive web app (PWA) for tracking workouts, managing timers, and monitoring fitness progress. It works offline and installs on any device. An optional server (`server/`) syncs devices, sends rest notifications and exposes the data to ChatGPT and Claude over MCP.

## Commands

```bash
npm install       # Install dependencies
npm run dev       # Start Vite dev server with hot reload
npm run build     # Production build (outputs to dist/)
npm run preview   # Preview the production build locally
```

The app has no tests, lint or format scripts of its own. The server's tests also cover the app's sync code:

```bash
cd server
npm install
npm test          # Builds the chat card, then runs node --test (also on GitHub, before publishing)
./deploy.sh       # Tests, copies to the MSI (systemd user service `fitcoach`) and restarts
./reset-password.sh [username]   # Opens a one-time page in the browser to set a new password
./test/docker.sh  # Sets the server up with Docker as in the README, in a temporary folder (also on GitHub)
```

## Tech Stack

- **Language:** Vanilla JavaScript (ES modules, `"type": "module"`)
- **Build:** Vite 7 (`vite.config.js`)
- **PWA:** vite-plugin-pwa with Workbox (auto-update service worker)
- **Storage:** LocalStorage (all keys prefixed with `fitcoach_`)
- **Styling:** Custom CSS with CSS variables for theming (dark/light)
- **Deployment:** GitHub Pages via GitHub Actions (`.github/workflows/deploy.yml`)
- **Server (optional):** Node 24+, Express, SQLite (`node:sqlite`), MCP SDK, web-push
- **No TypeScript, no UI framework**

## Project Structure

```
index.html                  # Single HTML entry point (inline critical CSS + pre-paint theme script)
vite.config.js              # Vite + PWA plugin config (base: /fitness-coach/), defines __APP_VERSION__
src/
  main.js                   # App init, theme, PWA install prompts, audio unlock
  router.js                 # Hash-based SPA router (closes modals, scrolls to top on navigation)
  storage.js                # Which browser storage is used: the device's, or this tab's for the demo
  demo.js                   # Demo (?demo): made-up data with dates counted back from today
  store.js                  # LocalStorage data layer (settings defaults, unit conversion, backup/restore)
  utils.js                  # Dates (local time), formatting, toasts, modals/dialogs, sound, vibration, wake lock
  sync.js                   # Account + two-way sync with the server (offline-first)
  syncFormat.js             # Pure app <-> server conversions and the three-way merge
  push.js                   # Web Push subscription for this device
  healthConnection.js       # Settings section for the optional watch connection
  watchWorkouts.js          # History: workouts only on the watch, heart rate during a workout
  analytics.js              # Derived stats: streaks, volume, PRs, e1RM, exercise history
  theme.js                  # dark / light / system theme handling
  charts.js                 # Dependency-free SVG line and bar charts
  exercisePicker.js         # Shared exercise picker sheet (search, filters, recent, custom exercises)
  exerciseProgress.js       # Per-exercise progress sheet (chart, bests, history)
  globalTimer.js            # Global timer state (persists across reloads)
  floatingTimer.js          # Floating timer widget
  schedule.js               # Weekly schedule of plans: weekdays, next day, day chips
  stopwatch.js              # Stopwatch with laps, shown on the Timer page
  muscleMap.js              # SVG muscle map visualization (front/back body views)
  data/
    exercises.js            # Built-in exercise database (81 exercises, 7 categories)
  pages/
    dashboard.js            # Home — start/resume, weekly goal, stats, muscle map, recent workouts
    workout.js              # Workout session, templates (create/edit), rest timer popup
    plan.js                 # One workout plan in detail (#/plan?id=): schedule, note, exercises
    timer.js                # Countdown, rest, interval timers, stopwatch
    history.js              # Workout history + calendar heatmap (Progress tab)
    stats.js                # Analytics and charts (Progress tab)
    weight.js               # Body weight tracking + chart (Progress tab)
    settings.js             # App configuration + data management
    notes.js                # Coach notes (injuries, limits, goals), also read by assistants
    reminders.js            # Meal and other reminders, sent by the server as notifications
  styles/
    main.css                # Design tokens (CSS variables), layout, reset, modal/toast
    components.css          # Reusable UI components
    pages.css               # Page-specific styles
public/                     # Static assets (icons, favicons), push-sw.js (push handlers for the service worker)
server/
  src/db.js                 # Schema, migrations, per-user training store, device sync
  src/auth.js               # OAuth for assistants, password sign-in for the app
  src/mcp.js                # MCP tools
  src/api.js, push.js       # JSON API for the app; rest-end and reminder notifications
  src/garmin/               # Garmin Personal API: requests (client.js), field names (map.js), exercise names (exercises.js), activity files (fit.js), workout files for the watch (plan.js, workoutFile.js)
  src/progression.js        # When to suggest more weight; pure, also imported by the app
  src/workoutReminder.js    # Default of the morning reminder on workout days; also imported by the app
  src/watch.js              # What the watch app uses: linking with a code, plans, workout files
  src/health/               # Optional health data: consent, encryption, sync, MCP tools; knows no provider
  widget/                   # Workout card shown inside ChatGPT/Claude
  src/backup.js             # Nightly database copy (fitcoach-backup.timer)
  test/                     # node --test
watch/                      # Garmin watch app (Monkey C, Connect IQ)
watchface/                  # Garmin watch face: time, health values, next workout, weekly goal
```

## Architecture

### Router
Hash-based SPA router (`src/router.js`). Routes are registered in `main.js` via `route(path, handler)`. Each page handler is a function that receives the content container element and optionally returns a cleanup function called on navigation away.

### Data Layer
`src/store.js` exports a `store` object wrapping LocalStorage with JSON serialization. All keys use the `fitcoach_` prefix. Domain methods: `getWorkouts()`, `saveWorkout()`, `getTemplates()`, `getSettings()`, `getActiveWorkout()`, etc.

### Demo
`?demo` opens the app with sample data. `storage()` in `src/storage.js` then returns `sessionStorage`, so the real data on the device is neither read nor changed; sync and the API are off. Always go through `store` or `storage()`, never `localStorage` directly, or the demo leaks into real data. `demo.js` holds only made-up values, built around today so that one plan is always due.

### Pages
Each page module in `src/pages/` exports a single function (e.g., `dashboardPage`, `workoutPage`). The function receives a container DOM element, builds the UI via `innerHTML` and DOM APIs, attaches event listeners, and returns a cleanup function if needed.

### Sync
`localStorage` is what the app reads; `sync.js` compares each template/workout with a hash of what the server last had, so code that edits data does not report changes. The active workout is merged set by set (`mergeSession`). When data changes remotely, the current page's `content.onDataChange` runs; pages set it if they can redraw safely. Prescribed values (type, rep range, duration, rest, note) live in `exercise.plan` with the server's field names; use `pickPlan()` to build one. The timer of a timed set is shared too (`exercise.timers` on the server: `ends_at` while running, `left` while paused); when it runs out the server logs the set and sends a notification (`push.js`), and an open app or card logs the same set itself. The server stores kilograms. Body weight, height, own exercises, reminders, the workout-day reminder, coach notes and settings sync as small `kind:key` records (`RECORD_KINDS` in `syncFormat.js`, `KINDS` in `server/src/api.js`); the weight unit stays per device. When adding a kind, deploy the server before the app; devices then fetch everything once more by themselves (`kinds` in the sync state). A template's `weekdays` repeat every week; nothing is created ahead, each page works out what is due from them (`schedule.js`). On those days the server sends a morning reminder (`remindWorkout` in `push.js`), on at 08:00 local time unless the user's `workoutReminder:daily` record says otherwise; it names plans and counts exercises only, since it shows on the lock screen. A template's `notes` is advice shown while training; a workout's `notes` is what the user wrote about it.

### Running the server
Settings come from the environment and are explained in `settings.conf.example`; defaults in the code suit a server without Docker behind a proxy on the same machine. `Dockerfile` sets the others, and `docker-entrypoint.sh` (the `coach` command in the container) works as the owner of the data folder. Everything that must survive an update is in the folder of `DB_FILE`. The app has no fixed server: the address is typed when signing in and kept per device (`server`, not synced or exported). `keepOldServer` gives devices that signed in before that the address they already used; remove it when the app moves to a new web address.

### Weight suggestions
`nextWeight` in `server/src/progression.js` is the only place with the rule; the app (`suggestWeight` in `analytics.js`) and the server (`nextWeights` in `db.js`) both use it. More weight is suggested when every planned set reached the top of the rep range at the same weight, for legs, fixed reps and big jumps only after two workouts in a row. Plans with "light" or "hafif" in their name are left out. It is only a line of text: nothing changes a weight by itself, and the watch keeps showing the last one.

### Health data
Optional and per person. Without a connection there are no Garmin requests and the MCP tool list is unchanged; keep it that way. Only `src/garmin/` knows Garmin's fields, `src/health/` works with FitCoach's own names. The key is entered on the server's one-time page (`/connect-health`), never in the app. Daily summaries are sealed with one key file per user outside the database (`vault.js`); values within a day are read live and not stored. Everything is filtered by the categories the person allowed (`categories.js`). A missing value is `null` with a reason, never zero. The server notes when timed sets end (`sessions.set_times`, not synced) to find the heart rate during them. An imported watch workout gets them from the activity file. `sameEffort` groups them by exercise, minutes and the numbers in the plan's note (speed, incline). Comparisons live in `analysis.js` and answer "unknown" when there is too little data. `get_recovery_status` carries the coach notes and a `reading` that needs two independent signs (`agreement`). `workouts.js` copies a workout that exists only on the watch into the history: after each poll by itself when it follows a FitCoach plan (with a notification), otherwise only when the user asks; never twice, not again after a delete, and without heart rate; what the watch did not record stays empty. `heartByExercise` matches the heart rate in the activity file with the sets and is read each time someone looks, not stored. Never log values, keys or tokens, and never put health data in sessions or `localStorage`. Tests use a fake Garmin server.

### Watch app
`watch/` lists the plans, downloads the chosen one as a FIT workout and opens it in the watch's own strength activity, where sets are entered. The result comes back through Garmin's activity file (`readActivity` in `fit.js`) and the "Only on your watch" import. The watch finds an exercise's name by its two numbers in a title message, so `plan.js` never gives two exercises the same pair; `IDS` in `exercises.js` holds the numbers. A linked watch has its own token kind that can only read plans. Build with the Connect IQ SDK, signed with the key outside the repository (`~/.config/fitcoach/`); the same key is needed for every update:

```bash
monkeyc -f watch/monkey.jungle -d venu441mm -y ~/.config/fitcoach/watch-signing-key.der -o FitCoach.prg -r -l 2
```

Copy `FitCoach.prg` to `GARMIN/Apps` on the watch over USB (MTP). Debug builds use `http://localhost:5196`; the simulator needs "Use Device HTTPS Requirements" off, and it refuses strength workouts although real watches accept them.

### Watch face
`watchface/` is a separate Connect IQ app and never uses the network. The watch app asks for `/watch/plans` when it opens and every half hour in the background, and publishes its `face` text (`faceText` in `watch.js`) as a private complication, which only apps signed with the same key can read. The text holds dates, so the face moves on to the next day or week by itself. Holding the workout strip opens the watch app; watch faces get no short taps. Build it like the watch app with `-f watchface/monkey.jungle`. After a change to the always-on view, run the simulator's Screen Heat Map: lines must move by more than their width every minute.

### Updates
The opening screen (inline in `index.html`) looks for a new service worker before the app is shown, reloads once if there is one, and opens anyway when offline or slow. After that the page never reloads by itself: `main.js` offers a found update with a toast, and not during a workout.

### Theming
Dark/light themes controlled by `data-theme` on `<html>` (`theme.js`; the "system" setting follows `prefers-color-scheme`). Design tokens live in `src/styles/main.css` and are mirrored in the inline critical CSS in `index.html` — keep them in sync. Use `--accent` for filled surfaces (with `--on-accent` text) and `--accent-ink` for accent-colored text, strokes and charts, since the light theme needs a darker ink for contrast.

### Dates
Workout and body-weight dates are local-time `YYYY-MM-DD` strings. Always use `todayStr()` / `toDateStr()` from `utils.js` — never `toISOString()`, which converts to UTC and shifts the day.

### Modals
`showModal(content, { onClose })` opens a bottom sheet and returns a `close` function. Elements with `data-close` close it automatically. Use `confirmDialog()` / `promptDialog()` (Promise-based) instead of `confirm()` / `prompt()`.

## Code Conventions

- ES module imports/exports (`import`/`export`)
- camelCase for variables, functions, and file names
- Use `escapeHtml()` from `src/utils.js` when interpolating user-provided strings into HTML
- Use `generateId(prefix)` from `src/utils.js` for unique IDs
- UI built with template literals and `innerHTML`, with event listeners attached via `querySelector`/`addEventListener`
- No classes — functional style with plain objects and module-level state
- Prefer `const`; use `let` only when reassignment is needed
- CSS class naming: lowercase with hyphens (e.g., `btn-primary`, `page-title`, `nav-item`)
- The `base` path in `vite.config.js` is `/fitness-coach/` for GitHub Pages deployment
