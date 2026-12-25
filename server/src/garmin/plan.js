// A FitCoach plan as a workout file for the watch: every set with its rest, reps and the weight used last time.
import { randomBytes } from 'node:crypto';
import { idsOf } from './exercises.js';
import { workoutFile } from './workoutFile.js';

const UNKNOWN = 65534; // Garmin's category for exercises it does not know
const isWarmUp = (e) => e.type === 'timed' && /warm.?up|[ıi]s[ıi]nma/i.test(e.name);

// last: { "exercise name": [sets of the most recent workout] }
export function planFile(plan, last = {}) {
  const steps = [];
  const names = new Map(); // The watch finds a name by its two numbers, so two exercises must not share them
  plan.exercises.forEach((e, n) => {
    const at = steps.length;
    const timed = e.type === 'timed';
    const warmup = isWarmUp(e);
    let ids = warmup ? null : idsOf(e.name) ?? [UNKNOWN, n];
    if (ids && (names.get(ids.join()) ?? e.name) !== e.name) ids = [UNKNOWN, n];
    if (ids) names.set(ids.join(), e.name);
    const weight = e.uses_weight ? last[e.name.toLowerCase()]?.findLast((s) => s.weight_kg)?.weight_kg : undefined;
    const range = !timed && e.reps_max > e.reps_min ? `${e.reps_min}-${e.reps_max} reps` : '';
    steps.push({
      name: e.name, kind: warmup ? 'warmup' : 'active', category: ids?.[0], exercise: ids?.[1], weight_kg: weight,
      ...(timed ? { seconds: e.duration_seconds } : { reps: e.reps_min || e.reps_max }), notes: [range, e.note].filter(Boolean).join('. ')
    });
    if (e.rest_seconds) steps.push({ name: 'Rest', kind: 'rest', seconds: e.rest_seconds });
    if (e.sets > 1) steps.push({ repeat_from: at, times: e.sets });
    // Without a break the watch starts the next set as soon as the warm-up ends, and then the two get mixed up.
    // This rest has no time: it lasts until the button is pressed.
    if (warmup && !e.rest_seconds && n < plan.exercises.length - 1) steps.push({ name: 'Rest', kind: 'rest' });
  });
  return workoutFile({ name: plan.name, id: randomBytes(4).readUInt32LE() || 1, steps });
}
