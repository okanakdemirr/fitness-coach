// Optional extras on the History page for people who connected a watch: workouts that were only recorded there,
// and what the watch measured during a workout. Read from the server each time and never stored on the device.
import { api, isSignedIn, syncNow } from './sync.js';
import { store } from './store.js';
import { lineChart } from './charts.js';
import { escapeHtml, formatDate, formatDateFull, formatDurationMs, formatSet, formatShortDate, plural, showModal, showToast } from './utils.js';
import { fromServerSession } from './syncFormat.js';

const read = (path) => api(path, null, { method: 'GET' });
const problem = (e) => (e.message.startsWith('HTTP') ? 'Couldn\'t read the watch data. Try again later.' : e.message);

// Fills `section`, which stays empty without a watch, offline, or when everything is logged
export async function renderWatchWorkouts(section, onAdded) {
  if (!isSignedIn()) return;
  let workouts;
  try { ({ workouts } = await read('/health/workouts')); } catch { return; }
  if (!section.isConnected || !workouts.length) return;
  section.innerHTML = `
    <div class="section-header"><h2 class="section-title">Only on your watch</h2></div>
    <div class="workout-list mb-24">
      ${workouts.map((w) => `
        <button class="workout-summary-card" data-watch-id="${escapeHtml(w.id)}">
          <div class="workout-summary-header">
            <span class="workout-summary-title">${escapeHtml(w.name)}</span>
            <span class="workout-summary-date">${escapeHtml(formatDate(w.date))}</span>
          </div>
          <div class="workout-summary-meta"><span>${formatDurationMs(w.minutes * 60000)}</span><span>Tap to add it to your history</span></div>
        </button>`).join('')}
    </div>
  `;
  section.querySelectorAll('[data-watch-id]').forEach((card) => card.addEventListener('click', async () => {
    card.disabled = true;
    try { showFound(card.dataset.watchId, await api('/health/workouts', { activity_id: card.dataset.watchId, save: false }), onAdded); } catch (e) {
      showToast(problem(e), 'error');
    }
    card.disabled = false;
  }));
}

function showFound(id, { session, report }, onAdded) {
  const unit = store.getSettings().weightUnit;
  const workout = fromServerSession(session, unit);
  const notes = [
    report.sets_without_reps && `The watch didn't count the reps of ${plural(report.sets_without_reps, 'set')}. You can add them with Edit afterwards.`,
    report.skipped.length && `Not done: ${report.skipped.join(', ')}.`,
    report.plan_differences.length && `Your watch has a different plan. ${report.plan_differences.join('. ')}.`
  ].filter(Boolean);
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <div>
        <h3 class="modal-title">${escapeHtml(session.name)}</h3>
        <p class="modal-subtitle">${escapeHtml(formatDateFull(session.date))}</p>
      </div>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    ${notes.length ? `<div class="note-box mb-16">${escapeHtml(notes.join('\n'))}</div>` : ''}
    ${workout.exercises.filter((e) => e.sets.some((s) => s.completed)).map((e) => `
      <div class="detail-exercise">
        <div class="detail-exercise-head"><span class="detail-exercise-name">${escapeHtml(e.name)}</span></div>
        <div class="session-sets">${e.sets.map((s, i) => (s.completed ? `<span class="set-pill"><b>${i + 1}</b> ${escapeHtml(formatSet(s, { separator: ' × ', unit }))}</span>` : '')).join('')}</div>
      </div>`).join('')}
    <div class="modal-actions stacked mt-16"><button class="btn btn-primary btn-block" id="watch-add">Add to history</button></div>
  `;
  const close = showModal(el);
  const button = el.querySelector('#watch-add');
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api('/health/workouts', { activity_id: id, save: true });
      await syncNow();
      close();
      showToast('Workout added');
      onAdded();
    } catch (e) {
      showToast(problem(e), 'error');
      button.disabled = false;
    }
  });
}

// Heart rate next to each exercise of a finished workout. `sheet` holds an empty [data-bpm] line per exercise.
export async function renderExerciseHeart(sheet, workoutId) {
  if (!isSignedIn()) return;
  let exercises;
  try { ({ exercises } = await read(`/health/during/${encodeURIComponent(workoutId)}/exercises`)); } catch { return; }
  if (!sheet.isConnected) return;
  sheet.querySelectorAll('[data-bpm]').forEach((line) => {
    const e = exercises.find((x) => x.name === line.dataset.bpm);
    if (e) line.textContent = `Heart rate ${e.avg_bpm} average, ${e.max_bpm} highest`;
  });
}

// The heart rate of the same timed work over time, such as the walk after a workout. Shows the one done last.
const DIRECTIONS = {
  lower_heart_rate: (n) => `${n} bpm lower than at the start. Your heart works less for the same effort.`,
  higher_heart_rate: (n) => `${n} bpm higher than at the start. Heat, poor sleep, caffeine or tiredness can do this too.`,
  steady: () => 'About the same as at the start.'
};
export async function renderEffortTrend(section) {
  if (!isSignedIn()) return;
  let e;
  try { ({ efforts: [e] } = await read('/health/efforts')); } catch { return; }
  if (!section.isConnected || !e) return;
  const text = DIRECTIONS[e.direction]?.(Math.abs(Math.round(e.change_bpm)))
    ?? `A lower heart rate at the same speed and incline means better fitness. The direction shows after 6 times, ${6 - e.times} to go.`;
  section.innerHTML = `
    <section class="card mb-16">
      <div class="card-head">
        <span class="card-title">Heart rate trend</span>
        <span class="section-meta">${escapeHtml(e.exercise)}, ${e.minutes} min</span>
      </div>
      <div class="card-big-number">${e.heart_rate.at(-1).avg_bpm} <small>bpm last time</small></div>
      ${lineChart(e.heart_rate.map((x) => ({ label: formatShortDate(x.date), value: x.avg_bpm })), { unit: 'bpm', height: 130, decimals: 0, minRange: 12 })}
      <p class="card-text">${text}</p>
    </section>`;
}

// Heart rate and calories under the numbers of a finished workout
export async function renderDuring(section, workoutId) {
  if (!isSignedIn()) return;
  let watch;
  try { ({ watch } = await read(`/health/during/${encodeURIComponent(workoutId)}`)); } catch { return; }
  if (!section.isConnected || !watch) return;
  const stats = [[watch.avg_bpm, 'Average bpm'], [watch.max_bpm, 'Highest bpm'], [watch.kcal, 'Calories']].filter(([v]) => v !== null);
  if (!stats.length) return;
  section.innerHTML = `<div class="summary-stats watch-stats mb-16">${stats.map(([v, label]) => `<div><span class="summary-value">${Math.round(v)}</span><span class="summary-label">${label}</span></div>`).join('')}</div>`;
}
