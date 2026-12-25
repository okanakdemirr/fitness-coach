// When it is time for more weight. Pure, and used by the app as well as the server, so both always say the same.

export const LEGS = /leg|squat|lunge|calf|glute|hip|deadlift|hamstring|quad|bacak|kalça/;
// A plan that is meant to stay light says so in its name; it gets no advice and proves nothing for the others
const LIGHT = /\b(light|easy|deload|hafif)\b/i;
const MAX_AGE_DAYS = 28;

// `exercise`: { name, category, sets, reps_min, reps_max } as planned, `sessions`: { name, date, sets: [{ weight, reps }] }
// of this exercise, newest first, in the same unit as `step`. Returns { weight, reps, sessions } or null to stay.
// Every planned set must reach the top of the range at the same weight. Twice in a row for legs, for a fixed number
// of reps (reaching it is only doing as planned), and where the smallest step is a big jump.
export function nextWeight({ exercise, plan = '', sessions, step, today }) {
  const { reps_min, reps_max, sets = 1 } = exercise;
  if (!reps_max || LIGHT.test(plan)) return null;
  const recent = sessions.filter((s) => !LIGHT.test(s.name || '') && (Date.parse(today) - Date.parse(s.date)) / 864e5 <= MAX_AGE_DAYS);
  // The heaviest weight counts, so lighter sets before it do no harm
  const reached = (s) => {
    const weight = Math.max(0, ...s.sets.map((x) => x.weight || 0));
    const top = s.sets.filter((x) => x.weight === weight);
    return weight && top.length >= sets && top.every((x) => x.reps >= reps_max) ? weight : 0;
  };
  const weight = recent.length ? reached(recent[0]) : 0;
  if (!weight) return null;
  const legs = exercise.category ? exercise.category === 'legs' : LEGS.test(exercise.name.toLowerCase());
  const needed = legs || reps_min === reps_max || step / weight > 0.15 ? 2 : 1;
  if (needed === 2 && !(recent[1] && reached(recent[1]) >= weight)) return null;
  return { weight: Math.round((weight + step) * 100) / 100, reps: reps_max, sessions: needed };
}
