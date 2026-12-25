import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';

const TEXT = {
  tr: { start: 'Antrenmanı başlat', finish: 'Antrenmanı bitir', rest: 'Dinlen', go: 'Sıradaki set!', off: 'Bugün planlı antrenman yok.', done: 'Antrenman kaydedildi.', reps: 'tekrar', sec: 'sn ara', last: 'Son', next: (kg) => `Tüm setler üst sınıra ulaştı. Ağrın yoksa ${kg} kg dene.`, need: 'Tekrar sayısını gir.', loading: 'Yükleniyor…', failed: 'Kaydedilemedi, tekrar dene.', save: 'Seti kaydet', play: 'Başlat', pause: 'Duraklat', resume: 'Devam' },
  en: { start: 'Start workout', finish: 'Finish workout', rest: 'Rest', go: 'Next set!', off: 'No workout scheduled today.', done: 'Workout saved.', reps: 'reps', sec: 's rest', last: 'Last', next: (kg) => `All sets reached the top of the range. Try ${kg} kg if nothing hurts.`, need: 'Enter the reps.', loading: 'Loading…', failed: 'Could not save, try again.', save: 'Save set', play: 'Start', pause: 'Pause', resume: 'Resume' }
};
let t = TEXT[(navigator.language || '').startsWith('tr') ? 'tr' : 'en'];

const root = document.getElementById('root');
const app = new App({ name: 'fitcoach-workout', version: '0.1.0' });
let state = null, restEnds = 0, error = '', busy = false;
const timers = new Map(); // running or paused exercise timers, shared through the server: key -> { left, ends }
const drafts = new Map(); // typed but unsaved values, kept across re-renders

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k != null));
  return n;
};
const num = (s) => Number(String(s).replace(',', '.'));

const clock = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
const secondsTo = (ms) => Math.max(0, Math.ceil((ms - Date.now()) / 1000));
const timerLeft = (tm) => tm.ends ? secondsTo(tm.ends) : tm.left;

function accept(next) {
  state = next;
  restEnds = next.rest_remaining ? Date.now() + next.rest_remaining * 1000 : 0;
  const before = new Map(timers);
  timers.clear();
  for (const { exercise, set, running, left } of next.timers ?? []) {
    const key = `${exercise}|${set}`;
    const ends = running ? Date.now() + left * 1000 : 0;
    const known = before.get(key)?.ends;
    // Answers take a varying time to arrive; ignore that instead of making the clock jump
    timers.set(key, { left, ends: ends && known && Math.abs(known - ends) < 1500 ? known : ends });
  }
}
const running = () => [...timers].map(([key, tm]) => `${key}${tm.ends ? '+' : `-${tm.left}`}`).join();

async function call(name, args) {
  if (busy) return false;
  busy = true; error = ''; render();
  try {
    const r = await app.callServerTool({ name, arguments: args });
    if (r.isError || !r.structuredContent) throw new Error(r.content?.[0]?.text || t.failed);
    accept(r.structuredContent);
    return true;
  } catch (e) {
    error = e?.message || t.failed;
    return false;
  } finally { busy = false; render(); }
}

// The chat replays the result this card was created with, and another device may have
// moved on since, so ask the server for the current state.
let refreshing = false;
async function refresh() {
  if (busy || refreshing || document.hidden || !state || state.status === 'finished') return;
  refreshing = true;
  try {
    const r = await app.callServerTool({ name: 'show_workout', arguments: state.name ? { workout_name: state.name } : {} });
    if (busy || r.isError || !r.structuredContent) return;
    const same = ({ rest_remaining, timers: _, ...x }) => JSON.stringify(x);
    const changed = same(r.structuredContent) !== same(state);
    const hadRest = restEnds > 0, hadTimers = running();
    accept(r.structuredContent);
    if (changed || hadRest !== restEnds > 0 || hadTimers !== running()) render();
  } catch { /* offline: keep what is on screen, the next refresh retries */ } finally { refreshing = false; }
}

async function logSet(ex, i, values) {
  const key = `${ex.name}|${i}`;
  if (await call('log_set', { exercise: ex.name, set_number: i, ...values })) {
    drafts.delete(key); render();
  }
}

const checkButton = (logged, onclick) =>
  el('button', { className: logged ? 'check' : 'check ghost', disabled: busy, ariaLabel: t.save, onclick }, '✓');

function timedRow(ex, i) {
  const key = `${ex.name}|${i}`;
  const logged = ex.logged.find((s) => s.set === i);
  const tm = timers.get(key);
  const label = logged ? `${clock(logged.duration_seconds)} ✓` : '';
  const toggle = el('button', {
    className: 'ghost', disabled: busy || Boolean(logged),
    onclick: () => call('set_timer', { exercise: ex.name, set_number: i, action: timers.get(key)?.ends ? 'pause' : 'start' })
  }, label || `${tm ? (tm.ends ? t.pause : t.resume) : t.play} · `);
  if (!logged) toggle.append(el('span', { className: 'clock' }, clock(tm ? timerLeft(tm) : ex.duration_seconds ?? 0)));
  toggle.dataset.timer = key;
  // Marking it done early records the time actually spent; without the timer, the planned time
  const done = checkButton(logged, () => {
    if (logged) return;
    const cur = timers.get(key);
    logSet(ex, i, { duration_seconds: cur ? Math.max(1, ex.duration_seconds - timerLeft(cur)) : ex.duration_seconds });
  });
  return el('div', { className: 'set timed' }, el('span', { className: 'mute' }, String(i)), toggle, done);
}

function setRow(ex, i) {
  if (ex.type === 'timed') return timedRow(ex, i);
  const logged = ex.logged.find((s) => s.set === i);
  const hint = ex.last.find((s) => s.set === i) ?? ex.last.at(-1);
  const key = `${ex.name}|${i}`;
  const draft = drafts.get(key) ?? { w: logged?.weight_kg ?? hint?.weight_kg ?? '', r: logged?.reps ?? '' };
  const input = (f, placeholder, label) => {
    const n = el('input', {
      value: draft[f], placeholder, inputMode: f === 'w' ? 'decimal' : 'numeric', ariaLabel: `${ex.name} ${i} ${label}`,
      oninput: (e) => { draft[f] = e.target.value; drafts.set(key, draft); }
    });
    n.dataset.key = `${key}|${f}`;
    return n;
  };
  return el('div', { className: ex.uses_weight ? 'set' : 'set bodyweight' }, el('span', { className: 'mute' }, String(i)),
    ex.uses_weight ? input('w', 'kg', 'kg') : null, input('r', repRange(ex) || t.reps, t.reps),
    checkButton(logged, () => {
      const reps = num(draft.r), weight = num(draft.w || 0);
      if (!Number.isInteger(reps) || reps < 1 || !(weight >= 0)) { error = t.need; return render(); }
      logSet(ex, i, { reps, ...(ex.uses_weight && { weight_kg: weight }) });
    }));
}

const repRange = (ex) => !ex.reps_min ? '' : ex.reps_min === ex.reps_max ? String(ex.reps_min) : `${ex.reps_min}-${ex.reps_max}`;
const target = (ex) => {
  const amount = ex.type === 'timed' ? clock(ex.duration_seconds) : repRange(ex);
  return (ex.type === 'timed' && ex.sets === 1 ? amount : amount ? `${ex.sets} × ${amount}` : `${ex.sets} set`) + (ex.rest_seconds ? ` · ${ex.rest_seconds} ${t.sec}` : '');
};
const past = (s) => s.duration_seconds ? clock(s.duration_seconds) : s.weight_kg == null ? String(s.reps) : `${s.weight_kg}×${s.reps}`;

function tick() {
  if (restEnds && Date.now() > restEnds + 5000) { restEnds = 0; render(); }
  const n = document.getElementById('timer');
  if (n) n.textContent = secondsTo(restEnds) > 0 ? `${t.rest}  ${clock(secondsTo(restEnds))}` : t.go;
  for (const [key, tm] of timers) {
    if (!tm.ends) continue;
    const left = timerLeft(tm);
    const label = [...root.querySelectorAll('[data-timer]')].find((b) => b.dataset.timer === key)?.querySelector('.clock');
    if (label) label.textContent = clock(left);
    if (left === 0 && !busy) {
      const ex = state.exercises.find((e) => key.startsWith(`${e.name}|`));
      timers.set(key, { left: 0, ends: 0 }); // if saving fails, ✓ retries with the full time
      if (ex) logSet(ex, Number(key.slice(key.lastIndexOf('|') + 1)), { duration_seconds: ex.duration_seconds });
    }
  }
}

function render() {
  // Re-rendering replaces the inputs, so put the cursor back where it was
  const { dataset, selectionStart } = document.activeElement ?? {};
  draw();
  const again = dataset?.key && [...root.querySelectorAll('input')].find((n) => n.dataset.key === dataset.key);
  if (again) { again.focus({ preventScroll: true }); again.setSelectionRange(selectionStart, selectionStart); }
  tick();
}

function draw() {
  if (!state) return root.replaceChildren(el('p', { className: 'mute' }, t.loading));
  const err = error ? el('div', { className: 'err', role: 'alert' }, error) : null;
  if (state.status === 'rest' || state.status === 'finished') {
    return root.replaceChildren(el('h2', {}, state.status === 'rest' ? t.off : t.done), ...(err ? [err] : []));
  }
  const active = state.status === 'active';
  const kids = [el('h2', {}, state.name)];
  if (active && restEnds) kids.push(el('div', { id: 'timer', className: 'timer', role: 'timer' }));
  if (err) kids.push(err);
  if (state.notes) kids.push(el('p', { className: 'note' }, state.notes));
  for (const ex of state.exercises) {
    const rows = Math.max(ex.sets, ...ex.logged.map((s) => s.set));
    kids.push(el('section', {},
      el('div', { className: 'row' }, el('h3', {}, ex.name), el('span', { className: 'mute' }, target(ex))),
      ex.note ? el('div', { className: 'mute' }, ex.note) : null,
      ex.last.length ? el('div', { className: 'mute' }, `${t.last}: ${ex.last.map(past).join(', ')}`) : null,
      ex.suggested ? el('div', { className: 'next' }, t.next(ex.suggested.weight_kg)) : null,
      ...(active ? Array.from({ length: rows }, (_, i) => setRow(ex, i + 1)) : [])));
  }
  kids.push(el('button', {
    disabled: busy, onclick: () => active ? call('finish_workout', {}) : call('start_workout', { workout_name: state.name })
  }, active ? t.finish : t.start));
  root.replaceChildren(...kids);
}

function applyContext(c) {
  if (c?.theme) document.documentElement.dataset.theme = c.theme;
  if (c?.locale) { t = TEXT[c.locale.startsWith('tr') ? 'tr' : 'en']; render(); }
}
app.ontoolresult = (r) => {
  if (r.structuredContent) {
    state = r.structuredContent; // possibly old, so its rest_remaining is not trusted
    render();
    refresh();
  } else if (r.isError) root.replaceChildren(el('p', { className: 'err' }, r.content?.[0]?.text || t.failed));
};
app.onhostcontextchanged = applyContext;
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, 8000);
setInterval(tick, 250);
render();
app.connect().then(() => { applyContext(app.getHostContext()); refresh(); });
