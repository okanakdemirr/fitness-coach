// Made-up training data for the demo (?demo). All dates are counted back from today.
import { pickPlan } from './syncFormat.js';
import { isDemo, storage } from './storage.js';
import { store, sortWorkouts } from './store.js';
import { addDays, toDateStr, todayStr } from './utils.js';
import { DAYS } from './schedule.js';

const WEEKS = 13;

const reps = (name, category, sets, reps_min, reps_max, start, rest_seconds, note) =>
  ({ name, category, sets, start, reps_min, reps_max, uses_weight: start > 0, rest_seconds, note });
const timed = (name, category, sets, duration_seconds, rest_seconds, note) =>
  ({ name, category, sets, type: 'timed', duration_seconds, rest_seconds, note });

// `day`: days after today, so one plan is always due today
const PLANS = [
  { id: 'demo-upper-a', name: 'Upper A', day: 0, minutes: 58, notes: 'Heavy pressing day. Keep one or two reps in reserve on every set.', exercises: [
    reps('Bench Press', 'chest', 3, 6, 8, 60, 150, 'Pause briefly on the chest'),
    reps('Barbell Row', 'back', 3, 8, 10, 50, 120),
    reps('Overhead Press', 'shoulders', 3, 6, 8, 32.5, 120, 'Stop if the right shoulder pinches'),
    reps('Lat Pulldown', 'back', 3, 10, 12, 45, 90),
    reps('Tricep Pushdown', 'arms', 2, 12, 15, 20, 60)
  ] },
  { id: 'demo-lower-a', name: 'Lower A', day: 2, minutes: 62, exercises: [
    reps('Squat', 'legs', 3, 6, 8, 75, 180, 'Belt from the second set'),
    reps('Romanian Deadlift', 'legs', 3, 8, 10, 60, 120),
    reps('Leg Curl', 'legs', 3, 10, 12, 35, 90),
    reps('Calf Raise', 'legs', 3, 12, 15, 40, 60),
    timed('Plank', 'core', 3, 45, 60)
  ] },
  { id: 'demo-upper-b', name: 'Upper B', day: 3, minutes: 54, exercises: [
    reps('Incline Dumbbell Press', 'chest', 3, 8, 10, 20, 120, 'Weight is per hand'),
    reps('Pull-Up', 'back', 3, 5, 10, 0, 120, 'Full hang at the bottom'),
    reps('Seated Row', 'back', 3, 10, 12, 45, 90),
    reps('Lateral Raise', 'shoulders', 3, 12, 15, 7.5, 60),
    reps('Dumbbell Curl', 'arms', 3, 10, 12, 10, 60)
  ] },
  { id: 'demo-lower-b', name: 'Lower B', day: 5, minutes: 60, exercises: [
    reps('Deadlift', 'legs', 3, 4, 6, 90, 180, 'Reset every rep'),
    reps('Leg Press', 'legs', 3, 10, 12, 110, 120),
    reps('Leg Extension', 'legs', 3, 12, 15, 35, 75),
    reps('Cable Crunch', 'core', 3, 12, 15, 25, 60),
    timed('Cycling', 'cardio', 1, 600, 0, 'Easy pace to cool down')
  ] }
];

// Days ago: a missed workout, or what the person wrote about one
const MISSED = new Set([72, 77]);
const NOTES = {
  7: 'Bench moved well, all sets clean.',
  16: 'Slept badly, kept it moderate.',
  30: 'New belt helps a lot on squats.',
  51: 'Gym was packed, swapped the order.'
};

// The same numbers on every visit
function randomFrom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One exercise over the weeks: reps climb to the top of the range, then the weight goes up
function trainer(ex, random) {
  let weight = ex.start || 0;
  let level = ex.reps_min;
  const heavier = () => {
    if (!weight || level < ex.reps_max) return;
    weight += 2.5;
    level = ex.reps_min;
  };
  return (best) => {
    if (ex.type === 'timed') return Array.from({ length: ex.sets }, () => ({ weight: 0, reps: 0, duration: ex.duration_seconds, completed: true }));
    if (best) level = ex.reps_max;
    const tired = level < ex.reps_max && random() < 0.6;
    const sets = Array.from({ length: ex.sets }, (_, i) => ({
      weight, reps: tired && i === ex.sets - 1 ? Math.max(1, level - 1) : level, completed: true
    }));
    heavier();
    // Heavier weights take longer to get used to
    if (level < ex.reps_max && random() < (ex.sets * weight > 150 ? 0.6 : 0.45)) level++;
    return sets;
  };
}

export function demoData(now = new Date()) {
  const random = randomFrom(20);
  const dayName = (days) => DAYS[(addDays(now, days).getDay() + 6) % 7];
  const templates = PLANS.map(p => ({
    id: p.id,
    name: p.name,
    weekdays: [dayName(p.day)],
    ...(p.notes && { notes: p.notes }),
    exercises: p.exercises.map(e => ({
      name: e.name, category: e.category, targetSets: e.sets, targetReps: e.reps_min || 0, plan: pickPlan(e)
    }))
  }));

  const workouts = [];
  for (const p of PLANS) {
    const train = p.exercises.map(e => trainer(e, random));
    for (let ago = WEEKS * 7 - p.day; ago > 0; ago -= 7) {
      if (MISSED.has(ago)) continue;
      const day = addDays(now, -ago);
      const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 18, Math.floor(random() * 40));
      const end = new Date(start.getTime() + (p.minutes - 5 + Math.floor(random() * 11)) * 60000);
      workouts.push({
        id: `demo-${ago}`,
        name: p.name,
        templateId: p.id,
        date: toDateStr(day),
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        notes: NOTES[ago] || '',
        exercises: p.exercises.map((e, i) => ({
          // The last bench press reached the top of its range, so today's plan suggests more weight
          name: e.name, category: e.category, plan: pickPlan(e), sets: train[i](ago === 7 && e.name === 'Bench Press')
        }))
      });
    }
  }

  const bodyStats = [];
  for (let ago = 1; ago <= WEEKS * 7; ago += 2 + Math.floor(random() * 3)) {
    bodyStats.push({
      date: toDateStr(addDays(now, -ago)),
      time: '07:30',
      weight: Math.round((76.2 + 3.6 * ago / (WEEKS * 7) + (random() - 0.5) * 0.5) * 10) / 10,
      unit: 'kg'
    });
  }

  return {
    workouts: sortWorkouts(workouts),
    templates,
    bodyStats,
    height: 179,
    coachNotes: [
      { id: 'demo-note-1', text: 'Goal: bench press 80 kg for 5 reps while losing weight slowly.', date: toDateStr(addDays(now, -88)) },
      { id: 'demo-note-2', text: 'Old right shoulder strain. Skip overhead work on days it pinches.', date: toDateStr(addDays(now, -61)) }
    ]
  };
}

// Fills the demo when it is opened, and again when its dates are no longer from today
export function initDemo() {
  if (!isDemo) return;
  if (store.get('demoDate') !== todayStr()) {
    clearDemo();
    for (const [key, value] of Object.entries(demoData())) store.set(key, value);
    store.set('demoDate', todayStr());
  }
  document.documentElement.classList.add('demo');
  const bar = document.createElement('div');
  bar.id = 'demo-bar';
  bar.innerHTML = '<span>Demo with sample data</span><button type="button">Exit demo</button>';
  bar.querySelector('button').addEventListener('click', () => {
    clearDemo();
    location.href = `${location.pathname}#/`;
  });
  document.getElementById('app').prepend(bar);
}

function clearDemo() {
  Object.keys(storage()).filter(k => k.startsWith('fitcoach_')).forEach(k => storage().removeItem(k));
}
