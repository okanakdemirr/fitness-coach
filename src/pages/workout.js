import { store } from '../store.js';
import {
  generateId, todayStr, showToast, showModal, formatTime, formatDurationMs, formatNumber,
  formatVolume, escapeHtml, parseDecimal, confirmDialog, promptDialog, capitalize,
  sounds, vibrate, formatDate, formatSet, plural
} from '../utils.js';
import { globalTimer } from '../globalTimer.js';
import { refreshFloatingTimer } from '../floatingTimer.js';
import { openExercisePicker, categoryChips } from '../exercisePicker.js';
import { showExerciseProgress } from '../exerciseProgress.js';
import { pickPlan } from '../syncFormat.js';
import { isPlannedToday, formatRepeat, dayChips, bindDayChips, DAYS } from '../schedule.js';
import { planLink } from './plan.js';
import {
  getLastPerformance, suggestWeight, countCompletedSets, workoutVolume, findNewPRs, defaultWorkoutName
} from '../analytics.js';

let activeWorkout = null;
let elapsedInterval = null;
let restTimerUnsubscribe = null;
let setTimerInterval = null;
// Previous-session sets per exercise name, cached per render
let previousCache = new Map();
// Weight suggestions per exercise name, worked out when the page opens
let suggestions = new Map();
// Exercise shown with its sets: an index, -1 for none, or null for the first unfinished one
let openExercise = null;

export function workoutPage(container) {
  activeWorkout = store.getActiveWorkout();
  openExercise = null;

  if (activeWorkout) {
    renderActiveWorkout(container);
    showRestTimerPopup();
  } else {
    renderWorkoutStart(container);
  }

  return () => {
    clearInterval(elapsedInterval);
    clearInterval(setTimerInterval);
    elapsedInterval = null;
    document.body.classList.remove('in-workout');
    dismissRestTimer();
  };
}

// The active workout was changed by ChatGPT, Claude or another device
function reloadActive(container) {
  const current = activeWorkout;
  activeWorkout = store.getActiveWorkout();
  if (!activeWorkout) {
    clearInterval(elapsedInterval);
    clearInterval(setTimerInterval);
    dismissRestTimer();
    renderWorkoutStart(container);
    return;
  }
  // Redrawing replaces the inputs, so put the cursor back where it was
  const focused = document.activeElement;
  const field = focused?.classList.contains('set-input') &&
    `.${focused.classList.contains('set-weight') ? 'set-weight' : 'set-reps'}[data-ex="${focused.dataset.ex}"][data-set="${focused.dataset.set}"]`;
  const typingNotes = focused?.id === 'workout-notes';
  if (current?.id !== activeWorkout.id) {
    renderActiveWorkout(container);
  } else {
    container.querySelector('#workout-name-text').textContent = activeWorkout.name || 'Workout';
    if (!typingNotes) container.querySelector('#workout-notes').value = activeWorkout.notes || '';
    renderPlanNote(container);
    renderExercises(container, store.getSettings());
    if (field) container.querySelector(field)?.focus({ preventScroll: true });
  }
  showRestTimerPopup();
}

const planOf = (ex) => ex.plan || {};
const isTimed = (ex) => planOf(ex).type === 'timed';
const usesWeight = (ex) => planOf(ex).uses_weight !== false;

// "3 × 8-10, 90s rest", as prescribed by the template
export function formatTarget(ex, withRest = true) {
  const { duration_seconds, rest_seconds } = planOf(ex);
  const amount = isTimed(ex) ? formatTime(duration_seconds || 0) : repRange(ex);
  const sets = ex.sets?.length || ex.targetSets;
  return [
    amount && (sets > 1 || !isTimed(ex) ? `${sets} × ${amount}` : amount),
    withRest && rest_seconds ? `${rest_seconds}s rest` : ''
  ].filter(Boolean).join(', ');
}

// "All sets reached 10 reps last time. Try 62.5 kg if nothing hurts."
export function suggestionLine(next, unit) {
  if (!next) return '';
  const when = next.sessions > 1 ? 'the last two times' : 'last time';
  return `<p class="weight-suggestion">All sets reached ${next.reps} reps ${when}. <strong>Try ${formatNumber(next.weight, 2)} ${escapeHtml(unit)}</strong> if nothing hurts.</p>`;
}

function repRange(ex) {
  const { reps_min, reps_max } = planOf(ex);
  if (!reps_min) return '';
  return reps_max && reps_max !== reps_min ? `${reps_min}-${reps_max}` : String(reps_min);
}

// Start a workout from anywhere (dashboard, history "repeat")
export function startWorkoutFrom({ name, exercises, templateId }) {
  const workouts = store.getWorkouts();
  const built = exercises.map(ex => {
    const prev = getLastPerformance(workouts, ex.name);
    const count = ex.targetSets || ex.sets?.length || prev?.length || 3;
    return {
      name: ex.name,
      category: ex.category,
      ...(ex.plan && { plan: pickPlan(ex.plan) }),
      sets: Array.from({ length: count }, (_, i) => ({
        weight: 0,
        // With a range like 8-10 there is no single number to fill in
        reps: repRange(ex).includes('-') ? 0 : ex.targetReps || ex.sets?.[i]?.reps || 0,
        completed: false
      }))
    };
  });
  startNewWorkout(built, name, templateId);
}

function saveActive() {
  store.setActiveWorkout(activeWorkout);
}

// ===== START SCREEN =====

function renderWorkoutStart(container) {
  document.body.classList.remove('in-workout');
  container.onDataChange = () => {
    if (store.getActiveWorkout()) reloadActive(container);
    else renderWorkoutStart(container);
  };
  // Today's plan first, otherwise in saved order
  const templates = store.getTemplates().sort((a, b) => isPlannedToday(b) - isPlannedToday(a));
  const workouts = store.getWorkouts();

  const lastDone = (tpl) => {
    const w = workouts.find(x => x.templateId === tpl.id);
    if (!w) return 'Not done yet';
    const d = formatDate(w.date);
    return `Last done ${d === 'Today' || d === 'Yesterday' ? d.toLowerCase() : d}`;
  };

  container.innerHTML = `
    <header class="page-header">
      <h1 class="page-title">Workout</h1>
    </header>

    <div class="section-header">
      <h2 class="section-title">Templates</h2>
      <button class="link-btn" id="create-template">New template</button>
    </div>

    ${templates.length > 0 ? `
      <div class="template-list">
        ${templates.map(t => `
          <div class="template-card" data-template="${escapeHtml(t.id)}">
            <a class="template-card-main" href="${planLink(escapeHtml(t.id))}">
              <div class="template-name">${escapeHtml(t.name)}${isPlannedToday(t) ? ' <span class="badge badge-accent">Today</span>' : ''}</div>
              <div class="template-meta">${formatRepeat(t) ? `${formatRepeat(t)}. ` : ''}${escapeHtml(lastDone(t))}</div>
              <div class="template-exercises">${t.exercises.map(e => escapeHtml(e.name)).join(', ')}</div>
            </a>
            <div class="template-actions">
              <button class="btn ${isPlannedToday(t) ? 'btn-primary' : 'btn-secondary'} btn-sm start-template" data-id="${escapeHtml(t.id)}">Start</button>
              <button class="icon-btn template-menu" data-id="${escapeHtml(t.id)}" aria-label="Options for ${escapeHtml(t.name)}">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    ` : `
      <div class="empty-state compact">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
        </div>
        <p class="empty-title">No templates yet</p>
        <p>Save routines like “Push Day” to start them in one tap.</p>
        <button class="btn btn-secondary mt-16" id="create-template-empty">Create template</button>
      </div>
    `}

    <button class="btn btn-secondary btn-lg btn-block mt-16" id="start-empty">Start empty workout</button>
  `;

  container.querySelector('#start-empty').addEventListener('click', () => {
    startNewWorkout([]);
    renderActiveWorkout(container);
  });

  const openCreator = () => showTemplateEditor(container);
  container.querySelector('#create-template').addEventListener('click', openCreator);
  container.querySelector('#create-template-empty')?.addEventListener('click', openCreator);

  container.querySelectorAll('.start-template').forEach(btn => {
    btn.addEventListener('click', () => {
      const tpl = templates.find(t => t.id === btn.dataset.id);
      if (!tpl) return;
      startWorkoutFrom({ name: tpl.name, exercises: tpl.exercises, templateId: tpl.id });
      renderActiveWorkout(container);
    });
  });

  container.querySelectorAll('.template-menu').forEach(btn => {
    btn.addEventListener('click', () => {
      const tpl = templates.find(t => t.id === btn.dataset.id);
      if (tpl) showTemplateMenu(container, tpl);
    });
  });
}

function showTemplateMenu(container, tpl) {
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">${escapeHtml(tpl.name)}</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <div class="action-list">
      <button class="action-item" id="template-edit">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
        Edit template
      </button>
      <button class="action-item danger" id="template-delete">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
        Delete template
      </button>
    </div>
  `;
  const close = showModal(el);

  el.querySelector('#template-edit').addEventListener('click', () => {
    close();
    showTemplateEditor(container, tpl);
  });

  el.querySelector('#template-delete').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete template?',
      message: `“${escapeHtml(tpl.name)}” will be deleted. Workouts you already logged are kept.`,
      confirmText: 'Delete',
      danger: true
    });
    if (!ok) return;
    store.deleteTemplate(tpl.id);
    renderWorkoutStart(container);
    showToast('Template deleted', 'success', {
      action: {
        label: 'Undo',
        onClick: () => {
          store.saveTemplate(tpl);
          renderWorkoutStart(container);
        }
      }
    });
  });
}

function startNewWorkout(exercises, name, templateId) {
  openExercise = null;
  activeWorkout = {
    id: generateId('w_'),
    name: name || defaultWorkoutName(),
    templateId: templateId || null,
    date: todayStr(),
    startTime: new Date().toISOString(),
    endTime: null,
    exercises,
    notes: ''
  };
  saveActive();
}

// ===== ACTIVE WORKOUT =====

function renderActiveWorkout(container) {
  document.body.classList.add('in-workout');
  container.onDataChange = () => reloadActive(container);
  const settings = store.getSettings();
  const workouts = store.getWorkouts();
  previousCache = new Map();
  suggestions = new Map();
  for (const ex of activeWorkout.exercises) {
    suggestions.set(ex.name.toLowerCase(), suggestWeight(workouts, ex, activeWorkout.name, settings.weightUnit));
    previousCache.set(ex.name.toLowerCase(), getLastPerformance(workouts, ex.name));
  }

  container.innerHTML = `
    <div class="workout-head">
      <div class="workout-head-info">
        <button class="workout-name" id="rename-workout" aria-label="Rename workout">
          <span id="workout-name-text">${escapeHtml(activeWorkout.name || 'Workout')}</span>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
        </button>
        <div class="workout-meta">
          <span class="live-dot" aria-hidden="true"></span>
          <span id="elapsed-time" class="tabular">00:00</span>
          <span class="meta-sep" aria-hidden="true">/</span>
          <span id="set-progress"></span>
        </div>
      </div>
      <button class="btn btn-primary" id="btn-finish">Finish</button>
    </div>
    <div class="progress-bar mb-16" aria-hidden="true"><div class="progress-fill" id="workout-progress"></div></div>

    <div id="plan-note"></div>
    <div id="exercises-list"></div>

    <button class="add-exercise-btn" id="btn-add-exercise">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      Add exercise
    </button>

    <div class="input-group mt-24">
      <label class="input-label" for="workout-notes">Notes</label>
      <textarea class="input" id="workout-notes" rows="2" placeholder="How did it feel? Anything to remember next time?">${escapeHtml(activeWorkout.notes || '')}</textarea>
    </div>

    <button class="btn btn-ghost-danger btn-block" id="btn-discard">Discard workout</button>
  `;

  renderPlanNote(container);
  renderExercises(container, settings);
  // Delegated once on the list container, which survives re-renders
  bindExerciseEvents(container, container.querySelector('#exercises-list'), settings);
  startElapsedTimer(container);
  startSetTimers(container, settings);

  container.querySelector('#btn-add-exercise').addEventListener('click', () => {
    openExercisePicker({
      exclude: activeWorkout.exercises.map(e => e.name),
      onPick: ({ name, category }) => addExerciseToWorkout(name, category, container, settings)
    });
  });

  container.querySelector('#rename-workout').addEventListener('click', async () => {
    const name = await promptDialog({
      title: 'Rename workout',
      value: activeWorkout.name || '',
      placeholder: 'e.g. Push Day'
    });
    if (!name) return;
    activeWorkout.name = name;
    saveActive();
    container.querySelector('#workout-name-text').textContent = name;
  });

  container.querySelector('#btn-finish').addEventListener('click', () => finishWorkout(container));

  container.querySelector('#btn-discard').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Discard workout?',
      message: 'All sets logged in this workout will be lost.',
      confirmText: 'Discard',
      danger: true
    });
    if (!ok) return;
    discardActive();
    showToast('Workout discarded');
    renderWorkoutStart(container);
  });

  container.querySelector('#workout-notes').addEventListener('input', (e) => {
    activeWorkout.notes = e.target.value;
    saveActive();
  });
}

// Advice for the whole workout, from its template. Long text is cut to a few lines until tapped.
function renderPlanNote(container) {
  const slot = container.querySelector('#plan-note');
  const text = store.getTemplates().find(t => t.id === activeWorkout.templateId)?.notes || '';
  const current = slot.querySelector('.plan-note');
  if ((current?.textContent || '') === text) return; // keep it expanded
  slot.innerHTML = text ? `<button class="plan-note" aria-expanded="false">${escapeHtml(text)}</button>` : '';
  const note = slot.querySelector('.plan-note');
  if (!note) return;
  if (note.scrollHeight <= note.clientHeight) note.disabled = true;
  note.addEventListener('click', () => note.setAttribute('aria-expanded', note.getAttribute('aria-expanded') !== 'true'));
}

function discardActive() {
  store.clearActiveWorkout();
  activeWorkout = null;
  clearInterval(elapsedInterval);
  clearInterval(setTimerInterval);
  dismissRestTimer();
  if (globalTimer.mode === 'rest') globalTimer.stop();
}

function formatPrev(set) {
  if (!set) return '—';
  if (set.weight || set.duration) return formatSet(set);
  return set.reps ? `${set.reps} reps` : '—';
}

function renderExercises(container, settings) {
  const list = container.querySelector('#exercises-list');
  if (!list) return;
  const unit = settings.weightUnit;

  if (activeWorkout.exercises.length === 0) {
    list.innerHTML = `
      <div class="empty-state compact">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6.5 6.5h11M6.5 17.5h11M6 12h12"/><rect x="2" y="5" width="4" height="14" rx="1.5"/><rect x="18" y="5" width="4" height="14" rx="1.5"/></svg>
        </div>
        <p class="empty-title">Let's get moving</p>
        <p>Add your first exercise to start logging sets.</p>
      </div>
    `;
    updateProgress(container);
    return;
  }

  const open = openIndex();
  list.innerHTML = activeWorkout.exercises.map((ex, exIdx) => {
    const prev = previousCache.get(ex.name.toLowerCase()) || null;
    const done = ex.sets.filter(s => s.completed).length;
    const timed = isTimed(ex);
    const weighted = usesWeight(ex);
    const target = ex.plan ? formatTarget(ex) : '';
    return `
    <section class="exercise-block ${done === ex.sets.length && done > 0 ? 'all-done' : ''} ${exIdx === open ? 'open' : ''}" data-exercise="${exIdx}">
      <div class="exercise-block-header">
        <button class="exercise-title-wrap" aria-expanded="${exIdx === open}">
          <span class="exercise-block-name">${escapeHtml(ex.name)}</span>
          <span class="exercise-block-category">${escapeHtml(target || capitalize(ex.category))}</span>
        </button>
        <span class="exercise-done-count" data-count="${exIdx}">${done}/${ex.sets.length}</span>
        <button class="icon-btn exercise-menu" data-ex="${exIdx}" aria-label="Options for ${escapeHtml(ex.name)}">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
        </button>
      </div>
      ${planOf(ex).note ? `<p class="exercise-note">${escapeHtml(planOf(ex).note)}</p>` : ''}
      ${suggestionLine(suggestions.get(ex.name.toLowerCase()), unit)}
      <div class="set-table${timed ? ' timed' : weighted ? '' : ' bodyweight'}" role="table" aria-label="${escapeHtml(ex.name)} sets">
        <div class="set-header" role="row">
          <span role="columnheader">Set</span>
          <span role="columnheader">Previous</span>
          ${timed ? '<span role="columnheader">Time</span>' : `
          ${weighted ? `<span role="columnheader">${escapeHtml(unit)}</span>` : ''}
          <span role="columnheader">Reps</span>`}
          <span role="columnheader"><span class="sr-only">Done</span>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          </span>
        </div>
        ${ex.sets.map((set, setIdx) => {
          const p = prev?.[setIdx] || null;
          return `
          <div class="set-row ${set.completed ? 'done' : ''}" role="row" data-row="${exIdx}-${setIdx}">
            <span class="set-number">${setIdx + 1}</span>
            <button class="set-prev" data-ex="${exIdx}" data-set="${setIdx}" ${p ? '' : 'disabled'}
              aria-label="${p ? `Use previous: ${formatPrev(p)}` : 'No previous set'}">${formatPrev(p)}</button>
            ${timed ? `
            <button class="btn btn-secondary btn-sm set-timer tabular" data-ex="${exIdx}" data-set="${setIdx}" ${set.completed ? 'disabled' : ''}>${setTimerLabel(ex, set)}</button>
            ` : `
            ${weighted ? `<input type="text" class="input set-input set-weight" data-ex="${exIdx}" data-set="${setIdx}"
              value="${set.weight || ''}" placeholder="${p?.weight ? formatNumber(p.weight) : '0'}"
              inputmode="decimal" autocomplete="off" aria-label="Set ${setIdx + 1} weight">` : ''}
            <input type="text" class="input set-input set-reps" data-ex="${exIdx}" data-set="${setIdx}"
              value="${set.reps || ''}" placeholder="${repRange(ex) || p?.reps || '0'}"
              inputmode="numeric" autocomplete="off" aria-label="Set ${setIdx + 1} reps">`}
            <button class="set-check ${set.completed ? 'checked' : ''}" data-ex="${exIdx}" data-set="${setIdx}"
              aria-pressed="${set.completed}" aria-label="Mark set ${setIdx + 1} done">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            </button>
          </div>`;
        }).join('')}
      </div>
      <div class="set-actions">
        <button class="add-set-btn" data-ex="${exIdx}">Add set</button>
        ${ex.sets.length > 1 ? `<button class="add-set-btn remove-last" data-ex="${exIdx}" data-set="${ex.sets.length - 1}">Remove last</button>` : ''}
      </div>
    </section>
  `;
  }).join('');

  updateProgress(container);
}

function openIndex() {
  return openExercise ?? activeWorkout.exercises.findIndex(ex => ex.sets.some(s => !s.completed));
}

function showOpenExercise(container) {
  const open = openIndex();
  container.querySelectorAll('.exercise-block').forEach((block, i) => {
    block.classList.toggle('open', i === open);
    block.querySelector('.exercise-title-wrap').setAttribute('aria-expanded', i === open);
  });
  container.querySelector('.exercise-block.open')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function bindExerciseEvents(container, list, settings) {
  const getIdx = (el) => [parseInt(el.dataset.ex, 10), parseInt(el.dataset.set, 10)];

  // Save as the user types so nothing is lost if the app is closed
  list.addEventListener('input', (e) => {
    const input = e.target;
    if (!input.classList.contains('set-input')) return;
    const [ex, set] = getIdx(input);
    const target = activeWorkout.exercises[ex]?.sets[set];
    if (!target) return;
    if (input.classList.contains('set-weight')) {
      const val = parseDecimal(input.value);
      target.weight = Number.isFinite(val) ? Math.max(0, Math.min(val, 9999)) : 0;
    } else {
      input.value = input.value.replace(/[^\d]/g, '');
      target.reps = Math.max(0, Math.min(parseInt(input.value, 10) || 0, 9999));
    }
    saveActive();
  });

  // Normalise the displayed value once editing is done
  list.addEventListener('change', (e) => {
    const input = e.target;
    if (!input.classList.contains('set-input')) return;
    const [ex, set] = getIdx(input);
    const target = activeWorkout.exercises[ex]?.sets[set];
    if (!target) return;
    const val = input.classList.contains('set-weight') ? target.weight : target.reps;
    input.value = val ? formatNumber(val, 2).replace(/,/g, '') : '';
  });

  // Enter moves to the next field
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target.classList.contains('set-input')) return;
    e.preventDefault();
    const inputs = [...list.querySelectorAll('.open .set-input')];
    const next = inputs[inputs.indexOf(e.target) + 1];
    if (next) next.focus();
    else e.target.blur();
  });

  list.addEventListener('click', (e) => {
    const title = e.target.closest('.exercise-title-wrap');
    if (title) {
      const exIdx = parseInt(title.closest('.exercise-block').dataset.exercise, 10);
      openExercise = exIdx === openIndex() ? -1 : exIdx;
      showOpenExercise(container);
      return;
    }

    const check = e.target.closest('.set-check');
    if (check) {
      toggleSet(container, settings, ...getIdx(check));
      return;
    }

    const timerBtn = e.target.closest('.set-timer');
    if (timerBtn) {
      const [exIdx, setIdx] = getIdx(timerBtn);
      const exercise = activeWorkout.exercises[exIdx];
      const set = exercise.sets[setIdx];
      const left = setTimeLeft(exercise, set);
      if (set.timerEndsAt) {
        set.timerLeft = left;
        delete set.timerEndsAt;
      } else {
        set.timerEndsAt = Date.now() + left * 1000;
        delete set.timerLeft;
      }
      saveActive();
      timerBtn.textContent = setTimerLabel(exercise, set);
      return;
    }

    const prevBtn = e.target.closest('.set-prev');
    if (prevBtn) {
      const [ex, set] = getIdx(prevBtn);
      const exercise = activeWorkout.exercises[ex];
      const p = previousCache.get(exercise.name.toLowerCase())?.[set];
      if (!p || isTimed(exercise)) return;
      exercise.sets[set].weight = p.weight || 0;
      exercise.sets[set].reps = p.reps || 0;
      saveActive();
      const row = list.querySelector(`[data-row="${ex}-${set}"]`);
      const weightInput = row.querySelector('.set-weight');
      if (weightInput) weightInput.value = p.weight ? formatNumber(p.weight, 2).replace(/,/g, '') : '';
      row.querySelector('.set-reps').value = p.reps || '';
      return;
    }

    const addSet = e.target.closest('.add-set-btn:not(.remove-last)');
    if (addSet) {
      const exIdx = parseInt(addSet.dataset.ex, 10);
      const sets = activeWorkout.exercises[exIdx].sets;
      const last = sets.at(-1);
      openExercise = exIdx;
      sets.push({ reps: last?.reps || 0, weight: last?.weight || 0, completed: false });
      saveActive();
      renderExercises(container, settings);
      return;
    }

    const removeSet = e.target.closest('.remove-last');
    if (removeSet) {
      const [exIdx, setIdx] = getIdx(removeSet);
      const exercise = activeWorkout.exercises[exIdx];
      exercise.sets.splice(setIdx, 1);
      saveActive();
      renderExercises(container, settings);
      return;
    }

    const menu = e.target.closest('.exercise-menu');
    if (menu) {
      showExerciseMenu(container, settings, parseInt(menu.dataset.ex, 10));
    }
  });
}

// `late`: seconds since the set's timer ran out, when the app was not open at that moment
function toggleSet(container, settings, exIdx, setIdx, late = 0) {
  const exercise = activeWorkout.exercises[exIdx];
  const set = exercise?.sets[setIdx];
  if (!set) return;
  const row = container.querySelector(`[data-row="${exIdx}-${setIdx}"]`);

  if (!set.completed && isTimed(exercise)) {
    // Checked off early: the time actually spent; without the timer: the planned time
    const planned = planOf(exercise).duration_seconds || 0;
    const started = set.timerEndsAt || set.timerLeft != null;
    set.duration = started ? Math.max(1, planned - setTimeLeft(exercise, set)) : planned;
    delete set.timerEndsAt;
    delete set.timerLeft;
  } else if (!set.completed) {
    // Fill empty fields from what the placeholders suggest (last session)
    const p = previousCache.get(exercise.name.toLowerCase())?.[setIdx];
    if (!set.weight && p?.weight && usesWeight(exercise)) {
      set.weight = p.weight;
      row.querySelector('.set-weight').value = formatNumber(p.weight, 2).replace(/,/g, '');
    }
    if (!set.reps && p?.reps) {
      set.reps = p.reps;
      row.querySelector('.set-reps').value = p.reps;
    }
    if (!set.reps && !set.weight) {
      showToast('Enter reps or weight first', 'error');
      row.querySelector('.set-reps').focus();
      return;
    }
  }

  const wasOpen = openIndex() === exIdx;
  set.completed = !set.completed;
  if (!set.completed) delete set.duration;
  saveActive();

  const timerBtn = row.querySelector('.set-timer');
  if (timerBtn) {
    timerBtn.disabled = set.completed;
    timerBtn.textContent = setTimerLabel(exercise, set);
  }

  row.classList.toggle('done', set.completed);
  const btn = row.querySelector('.set-check');
  btn.classList.toggle('checked', set.completed);
  btn.setAttribute('aria-pressed', set.completed);

  const done = exercise.sets.filter(s => s.completed).length;
  const countEl = container.querySelector(`[data-count="${exIdx}"]`);
  if (countEl) countEl.textContent = `${done}/${exercise.sets.length}`;
  container.querySelector(`[data-exercise="${exIdx}"]`)
    ?.classList.toggle('all-done', done === exercise.sets.length);
  updateProgress(container);

  // Move on once an exercise is finished; otherwise stay where the user is
  if (wasOpen) {
    openExercise = done === exercise.sets.length ? null : exIdx;
    showOpenExercise(container);
  }

  if (set.completed) {
    vibrate(15);
    const rest = (planOf(exercise).rest_seconds ?? (settings.defaultRestTime || 90)) - late;
    if (settings.autoRestTimer !== false && rest > 0) {
      globalTimer.startRest(rest);
      showRestTimerPopup();
    }
  }
}

// ===== TIMED SETS =====

function setTimeLeft(exercise, set) {
  if (set.timerEndsAt) return Math.max(0, Math.ceil((set.timerEndsAt - Date.now()) / 1000));
  return set.timerLeft ?? (planOf(exercise).duration_seconds || 0);
}

function setTimerLabel(exercise, set) {
  if (set.completed) return formatTime(set.duration || 0);
  const action = set.timerEndsAt ? 'Pause' : set.timerLeft != null ? 'Resume' : 'Start';
  return `${action} ${formatTime(setTimeLeft(exercise, set))}`;
}

function startSetTimers(container, settings) {
  clearInterval(setTimerInterval);
  setTimerInterval = setInterval(() => {
    activeWorkout?.exercises.forEach((exercise, exIdx) => exercise.sets.forEach((set, setIdx) => {
      if (!set.timerEndsAt || set.completed) return;
      if (setTimeLeft(exercise, set) === 0) {
        toggleSet(container, settings, exIdx, setIdx, Math.floor((Date.now() - set.timerEndsAt) / 1000));
        sounds.finish();
        return;
      }
      const btn = container.querySelector(`[data-row="${exIdx}-${setIdx}"] .set-timer`);
      if (btn) btn.textContent = setTimerLabel(exercise, set);
    }));
  }, 250);
}

function updateProgress(container) {
  const total = activeWorkout.exercises.reduce((a, e) => a + e.sets.length, 0);
  const done = countCompletedSets(activeWorkout);
  const progressEl = container.querySelector('#set-progress');
  if (progressEl) progressEl.textContent = `${done}/${total} sets`;
  const fill = container.querySelector('#workout-progress');
  if (fill) fill.style.width = `${total ? (done / total) * 100 : 0}%`;
}

function removeExercise(container, settings, exIdx) {
  const [removed] = activeWorkout.exercises.splice(exIdx, 1);
  openExercise = null;
  saveActive();
  renderExercises(container, settings);
  showToast(`${removed.name} removed`, 'success', {
    action: {
      label: 'Undo',
      onClick: () => {
        if (!activeWorkout) return;
        activeWorkout.exercises.splice(exIdx, 0, removed);
        saveActive();
        renderExercises(container, settings);
      }
    }
  });
}

function showExerciseMenu(container, settings, exIdx) {
  const ex = activeWorkout.exercises[exIdx];
  const last = activeWorkout.exercises.length - 1;
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">${escapeHtml(ex.name)}</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <div class="action-list">
      <button class="action-item" data-act="progress">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 17 9 11 13 15 21 7"/><polyline points="15 7 21 7 21 13"/></svg>
        View progress
      </button>
      <button class="action-item" data-act="up" ${exIdx === 0 ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
        Move up
      </button>
      <button class="action-item" data-act="down" ${exIdx === last ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12l7 7 7-7"/></svg>
        Move down
      </button>
      <button class="action-item" data-act="category">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/></svg>
        Change muscle group
      </button>
      <button class="action-item danger" data-act="remove">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
        Remove exercise
      </button>
    </div>
  `;
  const close = showModal(el);

  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'progress') {
      showExerciseProgress(ex.name);
      return;
    }
    if (act === 'category') {
      showCategoryPicker(exIdx, container, settings);
      return;
    }
    close();
    if (act === 'remove') {
      removeExercise(container, settings, exIdx);
    } else if (act === 'up' || act === 'down') {
      const to = act === 'up' ? exIdx - 1 : exIdx + 1;
      const list = activeWorkout.exercises;
      [list[exIdx], list[to]] = [list[to], list[exIdx]];
      openExercise = null;
      saveActive();
      renderExercises(container, settings);
    }
  });
}

function showCategoryPicker(exIdx, container, settings) {
  const ex = activeWorkout.exercises[exIdx];
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">Muscle group</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <p class="modal-text">Applies to <strong>${escapeHtml(ex.name)}</strong> everywhere, including past workouts.</p>
    <div class="chip-group">${categoryChips(ex.category)}</div>
  `;
  const close = showModal(el);

  el.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-pick-cat]');
    if (!chip) return;
    const category = chip.dataset.pickCat;
    activeWorkout.exercises.forEach(x => {
      if (x.name.toLowerCase() === ex.name.toLowerCase()) x.category = category;
    });
    saveActive();
    store.updateCustomExercise({ name: ex.name, category });
    renderExercises(container, settings);
    close();
    showToast(`Moved to ${capitalize(category)}`);
  });
}

function addExerciseToWorkout(name, category, container, settings) {
  const prev = getLastPerformance(store.getWorkouts(), name);
  previousCache.set(name.toLowerCase(), prev);
  const count = prev?.length || 3;
  activeWorkout.exercises.push({
    name,
    category,
    sets: Array.from({ length: count }, () => ({ reps: 0, weight: 0, completed: false }))
  });
  openExercise = activeWorkout.exercises.length - 1;
  saveActive();
  renderExercises(container, settings);
  // Bring the new exercise into view
  const blocks = container.querySelectorAll('.exercise-block');
  blocks[blocks.length - 1]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ===== FINISH =====

async function finishWorkout(container) {
  const total = activeWorkout.exercises.reduce((a, e) => a + e.sets.length, 0);
  const done = countCompletedSets(activeWorkout);

  if (done === 0) {
    const ok = await confirmDialog({
      title: 'No sets completed',
      message: 'Check off at least one set to save this workout. Discard it instead?',
      confirmText: 'Discard workout',
      cancelText: 'Keep going',
      danger: true
    });
    if (ok && activeWorkout) {
      discardActive();
      showToast('Workout discarded');
      renderWorkoutStart(container);
    }
    return;
  }

  if (done < total) {
    const ok = await confirmDialog({
      title: 'Finish workout?',
      message: `${plural(total - done, 'set')} ${total - done === 1 ? 'isn’t' : 'aren’t'} checked off and won’t be saved.`,
      confirmText: 'Finish',
      cancelText: 'Keep going'
    });
    // It may have been finished on another device while the question was open
    if (!ok || !activeWorkout) return;
  }

  const previous = store.getWorkouts();
  const workout = {
    ...activeWorkout,
    endTime: new Date().toISOString(),
    exercises: activeWorkout.exercises
      .map(ex => ({ ...ex, sets: ex.sets.filter(s => s.completed) }))
      .filter(ex => ex.sets.length > 0)
  };
  store.saveWorkout(workout);
  discardActive();
  sounds.success();
  vibrate([30, 60, 30]);

  const prs = findNewPRs(workout, previous);
  const volume = workoutVolume(workout);
  const unit = store.getSettings().weightUnit;
  const duration = formatDurationMs(new Date(workout.endTime) - new Date(workout.startTime));

  renderWorkoutStart(container);

  const el = document.createElement('div');
  el.innerHTML = `
    <div class="finish-summary">
      <div class="finish-badge" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/></svg>
      </div>
      <h3 class="modal-title">Workout complete</h3>
      <p class="text-muted mb-16">${escapeHtml(workout.name || '')}</p>
      <div class="summary-stats">
        <div><span class="summary-value">${duration}</span><span class="summary-label">Duration</span></div>
        <div><span class="summary-value">${done}</span><span class="summary-label">Sets</span></div>
        <div><span class="summary-value">${formatVolume(volume)}</span><span class="summary-label">Volume (${escapeHtml(unit)})</span></div>
      </div>
      ${prs.length ? `
        <div class="pr-list">
          <p class="section-title">New personal records</p>
          ${prs.map(pr => `
            <div class="pr-item">
              <span class="pr-icon" aria-hidden="true">★</span>
              <span class="pr-name">${escapeHtml(pr.name)}</span>
              <span class="pr-value">${formatNumber(pr.weight)} ${escapeHtml(unit)}</span>
              <span class="pr-prev">was ${formatNumber(pr.previous)}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
      <div class="modal-actions">
        ${workout.templateId ? '' : '<button class="btn btn-secondary btn-block" id="finish-save-template">Save as template</button>'}
        <button class="btn btn-primary btn-block" data-close>Done</button>
      </div>
    </div>
  `;
  showModal(el);

  el.querySelector('#finish-save-template')?.addEventListener('click', async () => {
    const name = await promptDialog({
      title: 'Save as template',
      label: 'Template name',
      value: workout.name || '',
      placeholder: 'e.g. Push Day'
    });
    if (!name) return;
    store.saveTemplate({
      id: generateId('t_'),
      name,
      exercises: workout.exercises.map(ex => ({
        name: ex.name,
        category: ex.category,
        targetSets: ex.sets.length,
        targetReps: ex.sets[0]?.reps || 10,
        ...(ex.plan && { plan: ex.plan })
      }))
    });
    showToast('Template saved');
    renderWorkoutStart(container);
  });
}

function startElapsedTimer(container) {
  clearInterval(elapsedInterval);
  const el = container.querySelector('#elapsed-time');
  if (!el) return;
  const start = new Date(activeWorkout.startTime).getTime();
  const update = () => { el.textContent = formatTime((Date.now() - start) / 1000); };
  update();
  elapsedInterval = setInterval(update, 1000);
}

// ===== TEMPLATE EDITOR =====

// `onDone` draws the page to return to
export function showTemplateEditor(container, existing = null, onDone = () => renderWorkoutStart(container)) {
  container.onDataChange = null;
  let name = existing?.name || '';
  let notes = existing?.notes || '';
  const days = new Set(existing?.weekdays);
  const toItem = (ex) => {
    const reps = ex.targetReps || 10;
    return {
      name: ex.name,
      category: ex.category,
      targetSets: ex.targetSets || 3,
      plan: pickPlan({
        reps_min: reps, reps_max: reps, rest_seconds: store.getSettings().defaultRestTime, ...ex.plan
      })
    };
  };
  const items = (existing?.exercises || []).map(toItem);

  function render() {
    container.innerHTML = `
      <header class="page-header">
        <button class="icon-btn" id="tpl-cancel" aria-label="Back">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <h1 class="page-title">${existing ? 'Edit Template' : 'New Template'}</h1>
      </header>

      <div class="input-group">
        <label class="input-label" for="tpl-name">Template name</label>
        <input type="text" class="input" id="tpl-name" placeholder="e.g. Push Day" maxlength="100" value="${escapeHtml(name)}" autocomplete="off">
      </div>

      <div class="input-group">
        <span class="input-label">Repeats every week on</span>
        ${dayChips(days)}
      </div>

      <div class="input-group">
        <label class="input-label" for="tpl-notes">Workout note</label>
        <textarea class="input" id="tpl-notes" rows="3" maxlength="2000" placeholder="Shown at the top while you train">${escapeHtml(notes)}</textarea>
      </div>

      <div id="tpl-exercises-list">
        ${items.map((ex, i) => `
          <div class="tpl-item">
            <div class="tpl-item-main">
              <div class="tpl-item-head">
                <div>
                  <div class="exercise-block-name">${escapeHtml(ex.name)}</div>
                  <div class="exercise-block-category">${escapeHtml(capitalize(ex.category))}</div>
                </div>
                <div class="tpl-item-tools">
                  <button class="icon-btn sm" data-move="up" data-i="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 15l-6-6-6 6"/></svg>
                  </button>
                  <button class="icon-btn sm" data-move="down" data-i="${i}" ${i === items.length - 1 ? 'disabled' : ''} aria-label="Move down">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 9l6 6 6-6"/></svg>
                  </button>
                  <button class="icon-btn sm danger" data-remove="${i}" aria-label="Remove ${escapeHtml(ex.name)}">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                  </button>
                </div>
              </div>
              <div class="tpl-steppers">
                ${stepper('Sets', 'targetSets', i, ex)}
                ${isTimed(ex)
                  ? stepper('Time', 'duration_seconds', i, ex.plan)
                  : stepper('Reps from', 'reps_min', i, ex.plan) + stepper('to', 'reps_max', i, ex.plan)}
                ${stepper('Rest', 'rest_seconds', i, ex.plan)}
              </div>
            </div>
          </div>
        `).join('')}
      </div>

      <button class="add-exercise-btn mb-16" id="tpl-add-exercise">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        Add Exercise
      </button>

      <button class="btn btn-primary btn-lg btn-block" id="tpl-save" ${items.length ? '' : 'disabled'}>
        ${existing ? 'Save Changes' : 'Save Template'}
      </button>
    `;

    const nameInput = container.querySelector('#tpl-name');
    nameInput.addEventListener('input', () => { name = nameInput.value; });
    container.querySelector('#tpl-notes').addEventListener('input', (e) => { notes = e.target.value; });

    bindDayChips(container, days);

    container.querySelector('#tpl-cancel').addEventListener('click', onDone);

    container.querySelector('#tpl-add-exercise').addEventListener('click', () => {
      openExercisePicker({
        exclude: items.map(e => e.name),
        onPick: (ex) => {
          const prev = getLastPerformance(store.getWorkouts(), ex.name);
          items.push(toItem({ ...ex, targetSets: prev?.length, targetReps: prev?.[0]?.reps }));
          render();
        }
      });
    });

    container.querySelectorAll('[data-step]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = parseInt(btn.dataset.i, 10);
        const field = btn.dataset.field;
        const { plan } = items[i];
        const target = field === 'targetSets' ? items[i] : plan;
        const { min, max, step } = STEPPERS[field];
        target[field] = Math.max(min, Math.min(max, (target[field] || 0) + step * parseInt(btn.dataset.step, 10)));
        // Keep the range valid by moving the other end along
        if (field === 'reps_min') plan.reps_max = Math.max(plan.reps_max, plan.reps_min);
        if (field === 'reps_max') plan.reps_min = Math.min(plan.reps_min, plan.reps_max);
        btn.closest('.tpl-steppers').querySelectorAll('[data-value]').forEach(el => {
          const f = el.dataset.value;
          el.textContent = STEPPERS[f].format((f === 'targetSets' ? items[i] : plan)[f] || 0);
        });
      });
    });

    container.querySelectorAll('[data-move]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = parseInt(btn.dataset.i, 10);
        const to = btn.dataset.move === 'up' ? i - 1 : i + 1;
        [items[i], items[to]] = [items[to], items[i]];
        render();
      });
    });

    container.querySelectorAll('[data-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        items.splice(parseInt(btn.dataset.remove, 10), 1);
        render();
      });
    });

    container.querySelector('#tpl-save').addEventListener('click', () => {
      const finalName = name.trim().slice(0, 100);
      if (!finalName) {
        showToast('Give your template a name', 'error');
        nameInput.focus();
        return;
      }
      store.saveTemplate({
        ...existing,
        id: existing?.id || generateId('t_'),
        name: finalName,
        notes: notes.trim(),
        weekdays: DAYS.filter(d => days.has(d)),
        exercises: items.map(ex => ({
          name: ex.name,
          category: ex.category,
          targetSets: ex.targetSets,
          targetReps: ex.plan.reps_min || 0,
          plan: ex.plan
        }))
      });
      showToast(existing ? 'Template updated' : 'Template saved');
      onDone();
    });
  }

  render();
}

const STEPPERS = {
  targetSets: { min: 1, max: 20, step: 1, format: String },
  reps_min: { min: 1, max: 100, step: 1, format: String },
  reps_max: { min: 1, max: 100, step: 1, format: String },
  duration_seconds: { min: 15, max: 7200, step: 15, format: formatTime },
  rest_seconds: { min: 0, max: 600, step: 15, format: (s) => s ? formatTime(s) : 'Off' }
};

function stepper(label, field, i, source) {
  return `
    <div class="stepper">
      <span class="stepper-label">${label}</span>
      <button class="stepper-btn" data-step="-1" data-field="${field}" data-i="${i}" aria-label="Decrease ${label.toLowerCase()}">−</button>
      <span class="stepper-value" data-value="${field}">${STEPPERS[field].format(source[field] || 0)}</span>
      <button class="stepper-btn" data-step="1" data-field="${field}" data-i="${i}" aria-label="Increase ${label.toLowerCase()}">+</button>
    </div>
  `;
}

// ===== REST TIMER POPUP =====

// Shows the running rest, wherever it was started
function showRestTimerPopup() {
  if (!globalTimer.isActive || globalTimer.mode !== 'rest') return;
  dismissRestTimer(true);

  const popup = document.createElement('div');
  popup.id = 'rest-timer-popup';
  popup.className = 'rest-timer-popup';
  popup.setAttribute('role', 'timer');
  popup.setAttribute('aria-label', 'Rest timer');
  popup.innerHTML = `
    <div class="rest-timer-bar"><div class="rest-timer-fill" id="rest-fill"></div></div>
    <div class="rest-timer-body">
      <button class="rest-adjust" data-adjust="-15" aria-label="Subtract 15 seconds">−15</button>
      <div class="rest-timer-center">
        <span class="rest-timer-title">Rest</span>
        <span class="rest-timer-time" id="rest-time">${formatTime(globalTimer.timeLeft)}</span>
      </div>
      <button class="rest-adjust" data-adjust="15" aria-label="Add 15 seconds">+15</button>
      <button class="btn btn-primary btn-sm" id="rest-skip">Skip</button>
      <button class="icon-btn sm" id="rest-dismiss" aria-label="Hide rest timer">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>
  `;
  document.body.appendChild(popup);
  document.body.classList.add('has-floating-timer');
  requestAnimationFrame(() => popup.classList.add('visible'));
  refreshFloatingTimer();

  const timeEl = popup.querySelector('#rest-time');
  const fillEl = popup.querySelector('#rest-fill');

  restTimerUnsubscribe = globalTimer.subscribe((state) => {
    if (!state.isActive || state.mode !== 'rest') {
      dismissRestTimer();
      return;
    }
    timeEl.textContent = formatTime(state.timeLeft);
    fillEl.style.transform = `scaleX(${Math.max(0, state.progress)})`;
    popup.classList.toggle('urgent', state.timeLeft <= 5);
  });

  popup.querySelector('#rest-dismiss').addEventListener('click', () => dismissRestTimer());
  popup.querySelector('#rest-skip').addEventListener('click', () => {
    globalTimer.stop();
  });
  popup.querySelectorAll('[data-adjust]').forEach(btn => {
    btn.addEventListener('click', () => {
      globalTimer.addTime(parseInt(btn.dataset.adjust, 10));
    });
  });
}

// `replacing` skips the floating-timer refresh while a new popup is coming
function dismissRestTimer(replacing = false) {
  if (restTimerUnsubscribe) {
    restTimerUnsubscribe();
    restTimerUnsubscribe = null;
  }
  const popup = document.getElementById('rest-timer-popup');
  if (popup) {
    popup.removeAttribute('id');
    popup.classList.remove('visible');
    setTimeout(() => popup.remove(), 250);
  }
  if (!replacing) {
    document.body.classList.remove('has-floating-timer');
    refreshFloatingTimer();
  }
}
