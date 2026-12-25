import { store } from '../store.js';
import { isDemo } from '../storage.js';
import { isSignedIn } from '../sync.js';
import {
  formatDate, formatDuration, escapeHtml, todayStr, toDateStr, addDays, startOfWeek,
  formatVolume, formatNumber, plural
} from '../utils.js';
import { renderMuscleMap } from '../muscleMap.js';
import {
  calcWeekStreak, thisWeekWorkouts, totalVolume, countCompletedSets, workoutTitle
} from '../analytics.js';
import { DAYS, isPlannedToday } from '../schedule.js';
import { startWorkoutFrom, formatTarget } from './workout.js';
import { planLink } from './plan.js';

let elapsedInterval = null;

export function dashboardPage(container) {
  const settings = store.getSettings();
  const workouts = store.getWorkouts();
  const activeWorkout = store.getActiveWorkout();
  const templates = store.getTemplates().sort((a, b) => isPlannedToday(b) - isPlannedToday(a));
  const planned = templates.find(t => isPlannedToday(t) && !workouts.some(w => w.date === todayStr() && w.templateId === t.id));
  const others = templates.filter(t => t !== planned);
  const goal = settings.weeklyGoal || 4;
  const unit = settings.weightUnit;

  const weekWorkouts = thisWeekWorkouts(workouts);
  const weekStreak = calcWeekStreak(workouts, goal);
  const weekVolume = totalVolume(weekWorkouts);
  const latestWeight = store.getBodyStats()[0] || null;
  const now = new Date();

  container.innerHTML = `
    <header class="dash-header">
      <h1 class="dash-greeting">Today</h1>
      <p class="dash-date">${now.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</p>
    </header>

    ${activeWorkout ? `
      <a href="#/workout" class="hero-card active-hero mb-16">
        <div class="hero-card-top">
          <span class="live-pill"><span class="live-dot"></span>In progress</span>
          <span class="hero-elapsed tabular" id="active-elapsed"></span>
        </div>
        <div class="hero-title">${escapeHtml(activeWorkout.name || 'Workout')}</div>
        <div class="hero-sub">${plural((activeWorkout.exercises || []).length, 'exercise')}, ${countCompletedSets(activeWorkout)} sets done</div>
        <span class="btn btn-primary btn-block mt-16">Resume workout</span>
      </a>
    ` : `
      <div class="hero-card mb-16">
        ${planned ? `<a href="${planLink(escapeHtml(planned.id))}" class="hero-plan">` : ''}
        <div class="hero-title">${planned ? escapeHtml(planned.name) : weekWorkouts.length >= goal ? 'Weekly goal reached' : 'Ready to train?'}</div>
        <div class="hero-sub">${planned ? `Planned for today, ${plural(planned.exercises.length, 'exercise')}` : weekWorkouts.length >= goal
          ? 'Anything you add now is extra.'
          : `${plural(goal - weekWorkouts.length, 'workout')} left to hit your weekly goal.`}</div>
        ${planned ? `
          <ul class="plan-lines">
            ${planned.exercises.map(ex => `<li>${escapeHtml(ex.name)}<span>${escapeHtml(formatTarget(ex, false))}</span></li>`).join('')}
          </ul>
          </a>
        ` : ''}
        <a href="#/workout" class="btn btn-primary btn-lg btn-block mt-16" id="dash-start">
          Start workout
        </a>
        ${others.length ? `
          <div class="hero-templates">
            ${others.slice(0, 4).map(t => `
              <a class="chip" href="${planLink(escapeHtml(t.id))}">${escapeHtml(t.name)}</a>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `}

    ${renderWeekCard(workouts, weekWorkouts.length, goal, templates)}

    <div class="stat-grid">
      <a href="#/stats" class="stat-card">
        <span class="stat-value">${weekStreak}</span>
        <span class="stat-label">Weeks on goal</span>
      </a>
      <a href="#/stats" class="stat-card">
        <span class="stat-value">${formatVolume(weekVolume)} <small>${escapeHtml(unit)}</small></span>
        <span class="stat-label">Lifted this week</span>
      </a>
      <a href="#/weight" class="stat-card">
        <span class="stat-value">${latestWeight ? `${formatNumber(latestWeight.weight)} <small>${escapeHtml(latestWeight.unit || unit)}</small>` : '—'}</span>
        <span class="stat-label">${latestWeight ? 'Body weight' : 'Log body weight'}</span>
      </a>
    </div>

    ${renderRecent(workouts, unit, templates)}

    <div id="muscle-map-container" class="mt-24"></div>
  `;

  if (planned) {
    container.querySelector('#dash-start')?.addEventListener('click', () => {
      startWorkoutFrom({ name: planned.name, exercises: planned.exercises, templateId: planned.id });
    });
  }

  // Live elapsed time on the resume card
  clearInterval(elapsedInterval);
  const elapsedEl = container.querySelector('#active-elapsed');
  if (elapsedEl && activeWorkout) {
    const start = new Date(activeWorkout.startTime).getTime();
    const update = () => {
      const mins = Math.floor((Date.now() - start) / 60000);
      elapsedEl.textContent = mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
    };
    update();
    elapsedInterval = setInterval(update, 30000);
  }

  const muscleMapEl = container.querySelector('#muscle-map-container');
  if (muscleMapEl) renderMuscleMap(muscleMapEl);

  container.onDataChange = () => dashboardPage(container);

  return () => clearInterval(elapsedInterval);
}

function renderWeekCard(workouts, done, goal, templates) {
  const today = todayStr();
  const monday = startOfWeek();
  const dates = new Set(workouts.map(w => w.date));
  const letters = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

  return `
    <div class="card mb-16">
      <a href="#/history" class="week-link">
      <div class="week-title">This week <span>${done} of ${plural(goal, 'workout')}</span></div>
      <div class="week-days">
        ${letters.map((l, i) => {
          const date = addDays(monday, i);
          const d = toDateStr(date);
          const cls = `${dates.has(d) ? 'done' : ''} ${d === today ? 'today' : ''}`;
          return `<span class="week-day ${cls}">${l}<b>${date.getDate()}</b>${dates.has(d) ? '<span class="sr-only">trained</span>' : ''}</span>`;
        }).join('')}
      </div>
      </a>
      ${renderSchedule(monday, today, dates, templates)}
    </div>
  `;
}

// Which workout is planned on which day
function renderSchedule(monday, today, dates, templates) {
  const rows = DAYS.flatMap((day, i) => {
    const date = addDays(monday, i);
    const d = toDateStr(date);
    const note = dates.has(d) ? 'Done' : d === today ? 'Today' : '';
    return templates.filter(t => (t.weekdays || []).includes(day)).map(t => `
      <li class="${d === today ? 'today' : d < today ? 'past' : ''}">
        <a href="${planLink(escapeHtml(t.id))}">
        <span class="week-plan-day">${date.toLocaleDateString('en-US', { weekday: 'short' })}</span>
        <span class="week-plan-name">${escapeHtml(t.name)}</span>
        ${note ? `<span>${note}</span>` : ''}
        <svg class="chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>
        </a>
      </li>`);
  });
  return rows.length ? `<ul class="week-plan">${rows.join('')}</ul>` : '';
}

function renderRecent(workouts, unit, templates) {
  const recent = workouts.slice(0, 3);
  if (recent.length === 0) {
    return `
      <div class="empty-state compact">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>
        </div>
        <p class="empty-title">Your journey starts here</p>
        <p>Finish your first workout and your progress will show up on this screen.</p>
        ${templates.length || isDemo || isSignedIn() ? '' : '<a href="?demo" class="btn btn-secondary mt-16">Try it with sample data</a>'}
      </div>
    `;
  }

  return `
    <div class="section-header">
      <h2 class="section-title">Recent workouts</h2>
      <a href="#/history" class="link-btn">See all</a>
    </div>
    <div class="workout-list">
    ${recent.map(w => `
      <a href="#/history?w=${encodeURIComponent(w.id)}" class="workout-summary-card">
        <div class="workout-summary-header">
          <span class="workout-summary-title">${escapeHtml(workoutTitle(w))}</span>
          <span class="workout-summary-date">${escapeHtml(formatDate(w.date))}</span>
        </div>
        <div class="workout-summary-meta">
          <span>${formatDuration(w.startTime, w.endTime)}</span>
          <span>${countCompletedSets(w)} sets</span>
          <span>${formatVolume(totalVolume([w]))} ${escapeHtml(unit)}</span>
        </div>
        <div class="workout-summary-exercises">${(w.exercises || []).map(ex => escapeHtml(ex.name)).join(', ')}</div>
      </a>
    `).join('')}
    </div>
  `;
}
