// Weekly schedule of workout plans: a plan with weekdays repeats on those days every week
import { addDays, capitalize, formatDate, toDateStr, todayStr } from './utils.js';

export const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const dayOf = (date) => DAYS[(date.getDay() + 6) % 7];

export const formatDays = (days) => days.length === 7 ? 'Every day'
  : DAYS.filter(d => days.includes(d)).map(d => capitalize(d.slice(0, 3))).join(', ');

export function isPlannedToday(template) {
  return (template.weekdays || []).includes(dayOf(new Date()));
}

// "Every Tue, Fri", or '' when the plan has no fixed day
export function formatRepeat(template) {
  const days = template.weekdays || [];
  return days.length === 7 ? 'Every day' : days.length ? `Every ${formatDays(days)}` : '';
}

// The next day the plan is due, today included unless it was already done today
export function nextPlanned(template, workouts) {
  const days = template.weekdays || [];
  const doneToday = workouts.some(w => w.templateId === template.id && w.date === todayStr());
  for (let i = doneToday ? 1 : 0; i <= 7; i++) {
    const date = addDays(new Date(), i);
    if (days.includes(dayOf(date))) return i === 1 ? 'Tomorrow' : formatDate(toDateStr(date));
  }
  return '';
}

export function dayChips(selected) {
  return `
    <div class="chip-group" role="group" aria-label="Days">
      ${DAYS.map(d => `<button type="button" class="chip ${selected.has(d) ? 'active' : ''}" data-day="${d}" aria-pressed="${selected.has(d)}">${capitalize(d.slice(0, 3))}</button>`).join('')}
    </div>
  `;
}

// Keeps the `selected` set in step with the chips drawn by dayChips()
export function bindDayChips(el, selected) {
  el.querySelectorAll('[data-day]').forEach(chip => chip.addEventListener('click', () => {
    const on = !selected.has(chip.dataset.day);
    if (on) selected.add(chip.dataset.day); else selected.delete(chip.dataset.day);
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', on);
  }));
}
