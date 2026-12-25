// Brings strength workouts that were only recorded on the watch into the training log: those that follow a FitCoach
// plan by themselves (createAutoImport), others when the user asks.
// Sets, reps and weights are training data and stay; heart rate and calories are never copied into a workout.

import { trainingStore } from '../db.js';

const plain = (s) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const sessionId = (a) => `watch-${a.id}`;
// After the last step of a plan the watch opens one more set, which ends when the activity is stopped
const leftover = (set, plan) => plan && !set.exercise.name && !set.reps && !set.weight_kg && !(set.seconds >= 30);
const failure = (message, more) => Object.assign(new Error(message), { status: 409, readable: true, ...more });

// The FitCoach workout that ran at the same time
export function workoutFor(a, sessions) {
  const from = Date.parse(a.started_at), to = from + a.elapsed_s * 1000;
  return sessions.map((s) => {
    const start = Date.parse(s.started_at), end = Date.parse(s.ended_at);
    return { s, shared: (Math.min(to, end) - Math.max(from, start)) / Math.max(1, Math.min(to - from, end - start)) };
  }).filter((x) => x.shared >= 0.5).sort((x, y) => y.shared - x.shared)[0]?.s;
}

// Same name, a known other name, or the only one the step's note on the watch mentions
function match(exercise, list) {
  const names = [exercise.name, ...exercise.also].map(plain).filter(Boolean);
  const found = list.find((e) => names.includes(plain(e.name)));
  if (found) return found;
  const noted = list.filter((e) => exercise.note && plain(exercise.note).includes(plain(e.name)));
  return noted.length === 1 ? noted[0] : null;
}

const LAG = 15000; // the heart answers a set a little late, so its peak may come just after it

// Heart rate during the sets of each exercise, under the names of the FitCoach workout when there is one.
// Read when asked and not stored. Empty when the watch did not measure it or the user did not allow it.
export async function heartByExercise(watch, a, session, date) {
  if (!a.has_sets || !watch.allows('activity') || !watch.allows('heart')) return [];
  const { sets, heart } = await watch.workout(a.id, date);
  const found = new Map();
  sets.forEach((set, i) => {
    const name = session ? match(set.exercise, session.exercises)?.name : set.exercise.name;
    if (!name || !set.started_at || !set.seconds) return;
    const from = Date.parse(set.started_at), to = from + set.seconds * 1000;
    const next = Date.parse(sets[i + 1]?.started_at ?? '') || Infinity;
    const during = heart.filter(([t]) => t >= from && t < to).map((p) => p[1]);
    if (during.length < 3) return;
    const after = heart.filter(([t]) => t >= to && t < Math.min(to + LAG, next)).map((p) => p[1]);
    const e = found.get(name) ?? { bpm: [], max: 0, sets: 0 };
    e.bpm.push(...during);
    e.max = Math.max(e.max, ...during, ...after);
    e.sets++;
    found.set(name, e);
  });
  return [...found].map(([name, e]) => ({ name, avg_bpm: Math.round(e.bpm.reduce((x, y) => x + y) / e.bpm.length), max_bpm: e.max, sets_measured: e.sets }));
}

export function createImporter(watch, store) {
  const { localDate } = store;

  // Newest first; not logged in FitCoach yet
  function open(days = 14) {
    if (!watch.allows('activity')) return [];
    const sessions = store.history(200);
    return watch.activities(new Date(Date.now() - days * 864e5).toISOString(), new Date(Date.now() + 864e5).toISOString())
      .filter((a) => a.has_sets && !workoutFor(a, sessions)).map((a) => ({ id: a.id, name: a.name ?? 'Workout', date: localDate(a.started_at), started_at: a.started_at, minutes: Math.round(a.elapsed_s / 60) }));
  }

  // What would be saved. Reads the sets from the watch account. `told` holds what the user says about sets
  // the watch did not record completely: [{ exercise, set, reps, weight_kg }].
  async function read(id, told = []) {
    if (!watch.allows('activity')) throw failure('The user did not allow recorded activities.');
    const a = watch.activity(id);
    if (!a) throw failure('No activity with that id.');
    const same = workoutFor(a, store.history(400));
    if (same) throw failure(`Already in FitCoach as "${same.name}" on ${same.date}. Nothing was added.`);
    const active = store.activeSession();
    if (active && Date.parse(active.started_at) < Date.parse(a.started_at) + a.elapsed_s * 1000) throw failure(`"${active.name}" is still in progress in FitCoach. Finish it first.`, { later: true });
    const recorded = await watch.workout(id, localDate(a.started_at));
    recorded.sets = recorded.sets.filter((s) => !leftover(s, recorded.plan));
    if (!recorded.sets.length) throw failure('The watch recorded no sets in this activity.');

    const name = recorded.plan?.name || a.name || 'Workout';
    const plan = store.listWorkouts().find((w) => plain(w.name) === plain(name));
    const exercises = [];
    const own = []; // exercises the plan does not have
    const times = []; // when timed sets ended, to find the heart rate during them
    for (const set of recorded.sets) {
      const planned = plan && match(set.exercise, plan.exercises);
      const title = planned?.name ?? set.exercise.name ?? 'Unknown exercise';
      let e = exercises.find((x) => x.name === title);
      if (!e) {
        const timed = !planned && !recorded.sets.some((s) => s.exercise.name === set.exercise.name && s.reps);
        e = { ...(planned ?? { name: title, type: timed ? 'timed' : 'reps', uses_weight: false }), logged: [], done: 0 };
        exercises.push(e);
        if (!planned) own.push(title);
      }
      e.done++;
      if (e.type === 'timed') {
        if (!set.seconds) continue;
        e.logged.push({ set: e.done, duration_seconds: set.seconds });
        if (set.started_at) times.push({ exercise: title, set: e.done, seconds: set.seconds, at: Date.parse(set.started_at) + set.seconds * 1000 });
      } else if (set.reps) {
        if (set.weight_kg && !planned) e.uses_weight = true;
        e.logged.push({ set: e.done, ...(set.weight_kg && { weight_kg: set.weight_kg }), reps: set.reps });
      } // else it stays an open set: a number the watch did not record is not made up
    }
    for (const { exercise, set, reps, weight_kg } of told) {
      const e = exercises.find((x) => plain(x.name) === plain(exercise) && x.type !== 'timed' && set <= x.done);
      if (!e) throw failure(`"${exercise}" has no set ${set} in this workout.`);
      const old = e.logged.find((x) => x.set === set);
      const entry = { set, ...((weight_kg ?? old?.weight_kg) && { weight_kg: weight_kg ?? old.weight_kg }), reps: reps ?? old?.reps };
      if (!entry.reps) throw failure(`Set ${set} of "${e.name}" needs reps.`);
      if (entry.weight_kg) e.uses_weight = true;
      e.logged = [...e.logged.filter((x) => x !== old), entry].sort((a, b) => a.set - b.set);
    }
    const withoutReps = exercises.reduce((n, e) => n + (e.type === 'timed' ? 0 : e.done - e.logged.length), 0);
    // Exercises of the plan that were not done stay in the workout, so it is visible that they were skipped
    const skipped = plan?.exercises.filter((p) => !exercises.some((e) => e.name === p.name)) ?? [];
    const differences = !plan || !recorded.plan ? [] : recorded.plan.exercises.flatMap((p) => {
      const planned = match(p.exercise, plan.exercises);
      return !planned ? [`${p.exercise.name}: only in the plan on the watch`] : planned.sets !== p.sets ? [`${planned.name}: ${p.sets} sets on the watch, ${planned.sets} in FitCoach`] : [];
    });
    return {
      times,
      session: {
        id: sessionId(a), name: plan?.name ?? name, date: localDate(a.started_at), started_at: a.started_at,
        ended_at: new Date(Date.parse(a.started_at) + a.elapsed_s * 1000).toISOString(), ...(plan && { workout_id: plan.id }),
        exercises: [...exercises, ...skipped.map((e) => ({ ...e, logged: [], done: 0 }))].map(({ done, ...e }) => ({ ...e, sets: Math.max(done, e.sets ?? 1) }))
      },
      report: {
        fitcoach_plan: plan?.name ?? null, not_in_plan: plan ? own : [], skipped: skipped.map((e) => e.name), sets_without_reps: withoutReps, plan_differences: differences
      }
    };
  }

  async function add(id, told) {
    const found = await read(id, told);
    store.addFinished(found.session, found.times);
    return found;
  }

  const recordingOf = (s) => {
    const from = Date.parse(s.started_at), to = Date.parse(s.ended_at);
    return watch.activities(new Date(from - 6 * 36e5).toISOString(), new Date(to).toISOString()).find((a) => workoutFor(a, [s]));
  };

  // The same for its single exercises; slower, as it needs the activity file
  async function exercises(id) {
    const s = store.history(400).find((x) => x.id === id);
    const a = s && watch.allows('activity') && recordingOf(s);
    return a ? heartByExercise(watch, a, s, localDate(a.started_at)) : [];
  }

  // What the watch measured during one FitCoach workout; read when asked, not stored with it
  async function during(id) {
    const s = store.history(400).find((x) => x.id === id);
    if (!s) return null;
    const from = Date.parse(s.started_at), to = Date.parse(s.ended_at);
    const a = watch.allows('activity') && recordingOf(s);
    if (a) {
      return { recorded: true, avg_bpm: a.avg_bpm ?? null, max_bpm: a.max_bpm ?? null, kcal: a.kcal ?? null, zone_minutes: a.zone_seconds?.map((v) => (v === null ? null : Math.round(v / 60))) ?? null };
    }
    if (!watch.allows('heart') || to - from < 5 * 60000 || to - from > 6 * 36e5) return null;
    const dates = [...new Set([localDate(s.started_at), localDate(s.ended_at)])];
    const bpm = (await Promise.all(dates.map((d) => watch.heartRate(d)))).flat().filter(([t]) => t >= from && t <= to).map((p) => p[1]);
    if (bpm.length < 5) return null;
    return { recorded: false, avg_bpm: Math.round(bpm.reduce((x, y) => x + y) / bpm.length), max_bpm: Math.max(...bpm), kcal: null, zone_minutes: null };
  }

  return { open, read, add, during, exercises };
}

// Adds what was done after a FitCoach plan without asking, and tells the phone. Never twice, and not again
// after the user deleted it. The rest stays in the app's "Only on your watch" list.
export function createAutoImport(db, health, notifier) {
  const settled = new Set(); // read before and nothing to add, so the file is not fetched every few minutes
  return async function run(userId) {
    const watch = health.reader(userId);
    if (!watch) return;
    const store = trainingStore(db, userId, notifier.schedule);
    const importer = createImporter(watch, store);
    const waiting = () => importer.open(2).filter((a) => !store.knowsSession(sessionId(a)));
    for (const { id } of waiting()) {
      const key = `${userId}|${id}`;
      if (settled.has(key)) continue;
      let found;
      try { found = await importer.read(id); } catch (e) {
        if (!e.readable) return; // the source cannot be reached: next round
        if (!e.later) settled.add(key);
        continue;
      }
      const sets = found.session.exercises.reduce((n, e) => n + e.logged.length, 0);
      if (!found.report.fitcoach_plan || !sets) { settled.add(key); continue; }
      if (!health.reader(userId) || !waiting().some((a) => a.id === id)) continue; // changed while the file was read
      store.addFinished(found.session, found.times);
      notifier.added(userId, found.session.name, sets, found.report.sets_without_reps);
    }
  };
}
