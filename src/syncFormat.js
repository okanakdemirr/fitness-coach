// Pure conversions between this app's records and the server's, plus the merge
// used when two devices changed the same workout. The server stores kilograms.
import { exercises as builtIn } from './data/exercises.js';
import { LEGS } from '../server/src/progression.js';

const LBS_PER_KG = 2.20462;
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
const toKg = (w, unit) => round(unit === 'lbs' ? w / LBS_PER_KG : w, 3);
const fromKg = (kg, unit) => unit === 'lbs' ? round(kg * LBS_PER_KG, 1) : round(kg, 2);

// What a plan prescribes for an exercise, kept as `exercise.plan` in templates and workouts
export function pickPlan(e = {}) {
  const plan = {
    type: e.type === 'timed' ? 'timed' : 'reps',
    uses_weight: e.uses_weight ?? e.type !== 'timed'
  };
  const amount = plan.type === 'timed' ? ['duration_seconds'] : ['reps_min', 'reps_max'];
  for (const k of [...amount, 'rest_seconds', 'note']) {
    if (e[k] != null) plan[k] = e[k];
  }
  return plan;
}

const KEYWORDS = [
  ['cardio', /\b(run|walk|bike|cycl|row(ing)? machine|elliptical|stair|warm.?up|cardio|treadmill)|[ıi]s[ıi]n|yürü|koş|bisiklet/],
  ['core', /plank|dead bug|pallof|crunch|sit.?up|ab |abs|russian twist|leg raise|bird dog|karın/],
  ['legs', LEGS],
  ['shoulders', /shoulder|lateral raise|front raise|overhead|reverse (pec|fly)|rear delt|face pull|omuz/],
  ['arms', /curl|tricep|bicep|pushdown|skull|kol\b/],
  ['back', /row|pull.?down|pull.?up|chin.?up|lat |back|sırt/],
  ['chest', /bench|chest|press|push.?up|fly|pec|dip|göğüs/]
];

export function guessCategory(name, custom = []) {
  const n = name.toLowerCase();
  const known = [...custom, ...builtIn].find(e => e.name.toLowerCase() === n);
  return known?.category || KEYWORDS.find(([, re]) => re.test(n))?.[0] || 'core';
}

// ===== PLANS =====

export function toServerPlan(t) {
  return {
    id: t.id,
    name: t.name,
    weekdays: t.weekdays || [],
    ...(t.notes && { notes: t.notes }),
    exercises: t.exercises.map(e => ({
      name: e.name,
      ...(e.category && { category: e.category }),
      ...pickPlan(e.plan || { reps_min: e.targetReps || 10, reps_max: e.targetReps || 10 }),
      sets: e.targetSets || 1
    }))
  };
}

export function fromServerPlan(p, custom) {
  return {
    id: p.id,
    name: p.name,
    weekdays: p.weekdays || [],
    ...(p.notes && { notes: p.notes }),
    exercises: p.exercises.map(e => ({
      name: e.name,
      category: e.category || guessCategory(e.name, custom),
      targetSets: e.sets || 1,
      targetReps: e.reps_min || 0,
      plan: pickPlan(e)
    }))
  };
}

// ===== WORKOUTS =====

export function toServerSession(w, unit, restEndsAt = 0) {
  const startedAt = w.startTime || `${w.date}T12:00:00.000Z`;
  return {
    id: w.id,
    name: w.name || '',
    date: w.date,
    started_at: startedAt,
    ended_at: w.endTime || null,
    ...(w.templateId && { workout_id: w.templateId }),
    ...(w.notes && { notes: w.notes }),
    rest_ends_at: w.endTime ? 0 : restEndsAt,
    exercises: (w.exercises || []).map(e => {
      const plan = pickPlan(e.plan);
      return {
        name: e.name,
        ...(e.category && { category: e.category }),
        ...plan,
        sets: e.sets.length,
        logged: e.sets.flatMap((s, i) => s.completed ? [{
          set: i + 1,
          ...((plan.uses_weight || s.weight > 0) && { weight_kg: toKg(s.weight || 0, unit) }),
          ...(plan.type === 'timed' ? { duration_seconds: s.duration || 0 } : { reps: s.reps || 0 })
        }] : []),
        ...timersOf(w.endTime ? [] : e.sets)
      };
    })
  };
}

// Running (`ends_at`) or paused (`left`, seconds) timers of timed sets; absent when there are none
function timersOf(sets) {
  const timers = sets.flatMap((s, i) => s.completed || !(s.timerEndsAt || s.timerLeft != null) ? []
    : [{ set: i + 1, ...(s.timerEndsAt ? { ends_at: s.timerEndsAt } : { left: s.timerLeft }) }]);
  return timers.length ? { timers } : {};
}

const exerciseKeys = (list) => {
  const seen = {};
  return list.map(e => {
    const n = e.name.toLowerCase();
    seen[n] = (seen[n] || 0) + 1;
    return `${n}#${seen[n]}`;
  });
};

const emptySet = (plan) => ({
  weight: 0,
  reps: plan.reps_min && plan.reps_min === plan.reps_max ? plan.reps_min : 0,
  completed: false
});

// `local` is this device's copy: values typed but not yet checked off only exist there
export function fromServerSession(s, unit, { local = null, custom = [] } = {}) {
  const localKeys = exerciseKeys(local?.exercises || []);
  const keys = exerciseKeys(s.exercises);
  return {
    id: s.id,
    name: s.name,
    templateId: s.workout_id || null,
    date: s.date,
    startTime: s.started_at,
    endTime: s.ended_at || null,
    notes: s.notes || '',
    exercises: s.exercises.flatMap((e, i) => {
      const plan = pickPlan(e);
      const logged = (e.logged || []).map(l => ({
        n: l.set,
        set: {
          weight: fromKg(l.weight_kg || 0, unit),
          reps: l.reps || 0,
          ...(l.duration_seconds && { duration: l.duration_seconds }),
          completed: true
        }
      }));
      let sets;
      if (s.ended_at) {
        sets = logged.map(l => l.set);
        if (!sets.length) return [];
      } else {
        const drafts = local?.exercises?.[localKeys.indexOf(keys[i])]?.sets || [];
        const count = Math.max(e.sets || 1, ...logged.map(l => l.n));
        sets = Array.from({ length: count }, (_, n) => {
          const done = logged.find(l => l.n === n + 1)?.set;
          if (done) return done;
          const { timerEndsAt: _e, timerLeft: _l, ...draft } = drafts[n] || emptySet(plan);
          const timer = e.timers?.find(x => x.set === n + 1);
          return {
            ...draft,
            completed: false,
            ...(timer && (timer.ends_at ? { timerEndsAt: timer.ends_at } : { timerLeft: timer.left || 0 }))
          };
        });
      }
      return [{ name: e.name, category: e.category || guessCategory(e.name, custom), plan, sets }];
    })
  };
}

// ===== SMALL RECORDS =====
// Everything else the app stores, as { id: 'kind:key', data }. `list` is the store key.

export const RECORD_KINDS = {
  weight: {
    list: 'bodyStats',
    key: s => s.date,
    toServer: (s, unit) => ({ weight_kg: toKg(s.weight, s.unit || unit), ...(s.time && { time: s.time }) }),
    fromServer: (d, date, unit) => ({ date, time: d.time || '', weight: fromKg(d.weight_kg, unit), unit })
  },
  exercise: {
    list: 'customExercises',
    key: e => e.name.toLowerCase(),
    toServer: e => ({ name: e.name, category: e.category }),
    fromServer: d => ({ name: d.name, category: d.category })
  },
  reminder: {
    list: 'reminders',
    key: r => r.id,
    toServer: r => ({ title: r.title, ...(r.body && { body: r.body }), time: r.time, weekdays: r.weekdays, enabled: r.enabled !== false }),
    fromServer: (d, id) => ({ id, title: d.title, body: d.body || '', time: d.time, weekdays: d.weekdays, enabled: d.enabled !== false })
  },
  // The morning reminder on workout days: a list of at most one, empty until it is changed.
  // Not part of the settings record, which an older app version would send back without it.
  workoutReminder: {
    list: 'workoutReminder',
    key: () => 'daily',
    toServer: r => ({ enabled: r.enabled, time: r.time }),
    fromServer: d => ({ enabled: d.enabled, time: d.time })
  },
  note: {
    list: 'coachNotes',
    key: n => n.id,
    toServer: n => ({ text: n.text, date: n.date }),
    fromServer: (d, id) => ({ id, text: d.text, date: d.date })
  }
};

export function toRecord(kind, item, unit) {
  const { key, toServer } = RECORD_KINDS[kind];
  return { id: `${kind}:${key(item)}`, data: toServer(item, unit) };
}

// Fixed key order, so equal settings always have an equal hash. The weight unit stays per device:
// adopting another one would convert, and round, every stored weight.
export const settingsRecord = (settings, defaults) => ({
  id: 'settings',
  data: Object.fromEntries(Object.keys(defaults).filter(k => k !== 'weightUnit').map(k => [k, settings[k] ?? defaults[k]]))
});

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pick3 = (base, local, remote) => same(local, base) ? remote : local;

// Three-way merge, set by set: whatever this device changed since `base` wins,
// everything else comes from the server. All three are in server format.
export function mergeSession(base, local, remote) {
  const index = (s) => {
    const keys = exerciseKeys(s.exercises);
    return { keys, get: (k) => s.exercises[keys.indexOf(k)] };
  };
  const [b, l, r] = [index(base), index(local), index(remote)];

  const order = same(l.keys, b.keys) ? r.keys : [
    ...l.keys.filter(k => r.get(k) || !b.get(k)),
    // Keep what another device added, or logged into an exercise removed here
    ...r.keys.filter(k => !l.get(k) && !same(r.get(k), b.get(k)))
  ];

  const exercises = order.map(k => {
    const [be, le, re] = [b.get(k), l.get(k), r.get(k)];
    if (!le || !re) return le || re;
    const setOf = (e, n) => e?.logged.find(x => x.set === n);
    const numbers = [...new Set([...le.logged, ...re.logged].map(x => x.set))].sort((x, y) => x - y);
    const logged = numbers.map(n => pick3(setOf(be, n), setOf(le, n), setOf(re, n))).filter(Boolean);
    const timerOf = (e, n) => e?.timers?.find(x => x.set === n);
    const timers = [...new Set([...(le.timers || []), ...(re.timers || [])].map(x => x.set))]
      .filter(n => !logged.some(x => x.set === n)).sort((x, y) => x - y)
      .map(n => pick3(timerOf(be, n), timerOf(le, n), timerOf(re, n))).filter(Boolean);
    const { logged: _l, timers: _lt, ...localRest } = le;
    const { logged: _r, timers: _rt, ...remoteRest } = re;
    const { logged: _b, timers: _bt, ...baseRest } = be || {};
    return { ...pick3(baseRest, localRest, remoteRest), logged, ...(timers.length && { timers }) };
  });

  const merged = { ...remote, exercises };
  for (const k of ['name', 'date', 'notes', 'rest_ends_at']) {
    const v = pick3(base[k], local[k], remote[k]);
    if (v === undefined) delete merged[k]; else merged[k] = v;
  }
  merged.ended_at = remote.ended_at || local.ended_at;
  if (merged.ended_at) merged.rest_ends_at = 0;
  return merged;
}

// Small string hash (cyrb53): remembers what the server has without storing a second copy
export function hash(value) {
  const str = JSON.stringify(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
