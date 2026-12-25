// Compares a value with the same person's own recent history. Says "unknown" rather than guess.
export const MIN_HISTORY = 14;
const MIN_COVERAGE = 0.6;

export function median(values) {
  const v = values.toSorted((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length ? (v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) : null;
}
const round = (v) => Math.round(v * 10) / 10;

// The range most days fall in: median and median deviation, so one odd day does not shift it.
// `step` is the smallest difference that means anything for this metric.
export function usualRange(values, step) {
  if (values.length < MIN_HISTORY) return null;
  const middle = median(values);
  const spread = Math.max(step, 1.5 * 1.4826 * median(values.map((v) => Math.abs(v - middle))));
  return { median: round(middle), low: round(middle - spread), high: round(middle + spread), days: values.length };
}

export const compare = (value, range) => (value === null || !range ? 'unknown' : value < range.low ? 'lower_than_usual' : value > range.high ? 'higher_than_usual' : 'usual');

// Which signals point to strain, and whether enough of them agree. Sleep length and score are one signal.
// Body Battery is left out: the watch works it out from the others, so it would count them twice.
const STRAIN = {
  hrv: ['hrv', 'lower_than_usual'], resting_heart_rate: ['resting_heart_rate', 'higher_than_usual'],
  sleep_duration: ['sleep', 'lower_than_usual'], sleep_score: ['sleep', 'lower_than_usual'], training_load_7_days: ['training_load', 'higher_than_usual']
};
export function agreement(signals) {
  const known = new Set(), strained = new Set();
  for (const { signal, state } of signals) {
    if (!STRAIN[signal] || state === 'unknown') continue;
    const [group, bad] = STRAIN[signal];
    known.add(group);
    if (state === bad) strained.add(group);
  }
  return { result: strained.size >= 2 ? 'several_signs' : known.size < 2 ? 'not_enough_data' : strained.size ? 'one_sign' : 'as_usual', signs_of_strain: [...strained], signals_known: known.size };
}

// The heart rate of the same timed work over time, such as the walk after a workout; the one done last comes first.
// Speed and incline are not recorded, only written in the plan's note, so other numbers there start a new group.
// efforts: [{ date, exercise, minutes, avg_bpm }], oldest first
const MIN_TIMES = 6;
export function sameEffort(efforts, sessions, limit = 10) {
  const noteOf = ({ date, exercise }) => sessions.find((s) => s.date === date && s.exercises.some((e) => e.name === exercise))?.exercises.find((e) => e.name === exercise).note ?? '';
  const groups = new Map();
  for (const e of efforts) {
    const note = noteOf(e);
    const key = [e.exercise, e.minutes, ...(note.match(/\d+(?:[.,]\d+)?/g) ?? [])].join('|');
    const g = groups.get(key) ?? { exercise: e.exercise, minutes: e.minutes, list: [] };
    g.note = note;
    g.list.push({ date: e.date, avg_bpm: e.avg_bpm });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.list.at(-1).date.localeCompare(a.list.at(-1).date)).map(({ exercise, minutes, note, list }) => {
    const bpm = list.map((e) => e.avg_bpm);
    const change = list.length >= MIN_TIMES ? median(bpm.slice(-3)) - median(bpm.slice(0, 3)) : null;
    return {
      exercise, minutes, plan_note: note || null, times: list.length, heart_rate: list.slice(-limit), change_bpm: change,
      direction: change === null ? 'unknown' : Math.abs(change) < 4 ? 'steady' : change < 0 ? 'lower_heart_rate' : 'higher_heart_rate', ...(change === null && { reason: `needs ${MIN_TIMES} times` })
    };
  });
}
export const effortsOf = (days) => [...days].flatMap(([date, d]) => (d.efforts ?? []).map((e) => ({ date, ...e })));

// How much a time of day moves from night to night, in minutes around its median. Times are minutes after
// noon, so 23:30 and 00:30 are an hour apart. null with fewer than 7 nights.
export function regularity(minutes) {
  if (minutes.length < 7) return null;
  const middle = median(minutes);
  return { median: middle, usual_shift_min: Math.round(median(minutes.map((m) => Math.abs(m - middle)))) };
}

// Rank correlation, -1 to 1; null when one side never changes
export function rankCorrelation(pairs) {
  const ranks = (list) => list.map((v) => list.filter((x) => x < v).length + (list.filter((x) => x === v).length + 1) / 2);
  const a = ranks(pairs.map((p) => p[0])), b = ranks(pairs.map((p) => p[1]));
  const mean = (pairs.length + 1) / 2;
  const sum = (f) => a.reduce((t, _, i) => t + f(a[i] - mean, b[i] - mean), 0);
  const spread = Math.sqrt(sum((x) => x * x) * sum((_, y) => y * y));
  return spread ? Math.round(sum((x, y) => x * y) / spread * 100) / 100 : null;
}

// How a workout went against the same exercises in the three to five earlier times this plan was done, in percent.
// Weight and reps count together as an estimated one-repetition maximum. `sessions` are oldest first.
export function performance(sessions) {
  const past = new Map();
  return sessions.map((s) => {
    const changes = [];
    for (const e of s.exercises) {
      if (e.type === 'timed') continue;
      const best = Math.max(0, ...e.logged.filter((x) => x.reps).map((x) => (x.weight_kg > 0 ? x.weight_kg * (1 + x.reps / 30) : x.reps)));
      if (!best) continue;
      const key = `${s.name}|${e.name}`.toLowerCase();
      const before = past.get(key) ?? [];
      if (before.length >= 3) changes.push((best / median(before) - 1) * 100);
      past.set(key, [...before, best].slice(-5));
    }
    return { date: s.date, name: s.name, percent: changes.length ? round(median(changes)) : null };
  });
}

// `recent` and `earlier` hold one entry per day, null when there is no value
export function trend(recent, earlier, step) {
  const have = (list) => list.filter((v) => v !== null);
  const a = have(recent), b = have(earlier);
  const enough = (list, all) => list.length >= 4 && list.length >= all.length * MIN_COVERAGE;
  const now = median(a), before = median(b);
  const summary = {
    median: now === null ? null : round(now), min: a.length ? Math.min(...a) : null, max: a.length ? Math.max(...a) : null,
    days_with_data: a.length, earlier_median: before === null ? null : round(before), earlier_days_with_data: b.length
  };
  if (!enough(a, recent) || !enough(b, earlier)) return { ...summary, change: null, direction: 'unknown', reason: 'not_enough_days' };
  const change = round(now - before);
  return { ...summary, change, direction: Math.abs(change) < step ? 'steady' : change > 0 ? 'up' : 'down' };
}
