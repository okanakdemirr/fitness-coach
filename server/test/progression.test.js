import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextWeight } from '../src/progression.js';
import { createUser, openDb, trainingStore } from '../src/db.js';

const bench = { name: 'Bench Press', category: 'chest', sets: 3, reps_min: 8, reps_max: 10 };
const done = (weight, reps, date = '2026-01-10', name = 'A') => ({ name, date, sets: reps.map((r) => ({ weight, reps: r })) });
const next = (exercise, sessions, more) => nextWeight({ exercise, sessions, step: 2.5, today: '2026-01-12', ...more })?.weight ?? null;

test('more weight only when every planned set reached the top of the range', () => {
  assert.equal(next(bench, [done(60, [10, 10, 10])]), 62.5);
  assert.equal(next(bench, [done(60, [10, 11, 12])]), 62.5);
  assert.equal(next(bench, [done(60, [10, 10, 9])]), null);
  assert.equal(next(bench, [done(60, [10, 10])]), null); // a set was skipped
  assert.equal(next(bench, []), null);
  // Only the latest workout counts
  assert.equal(next(bench, [done(60, [8, 8, 8]), done(60, [10, 10, 10])]), null);
  const mixed = { ...done(60, [10, 10, 10]), sets: [5, 7.5, 10].map((weight) => ({ weight, reps: 10 })) };
  assert.equal(next(bench, [mixed]), null);
  const warmedUp = done(60, [10, 10, 10]);
  warmedUp.sets.unshift({ weight: 40, reps: 8 });
  assert.equal(next(bench, [warmedUp]), 62.5);
});

test('legs, fixed reps and big jumps need two workouts in a row', () => {
  const top = (w) => done(w, [15, 15, 15]);
  const range = { sets: 3, reps_min: 12, reps_max: 15 };
  for (const [e, w] of [
    [{ ...range, name: 'Machine X', category: 'legs' }, 40], [{ ...range, name: 'Seated Leg Curl' }, 40],
    [{ ...range, name: 'Pallof Press', category: 'core', reps_min: 15 }, 20], [{ ...range, name: 'Lateral Raise', category: 'shoulders' }, 7.5]
  ]) {
    assert.equal(next(e, [top(w)]), null, e.name);
    assert.equal(next(e, [top(w), top(w - 2.5)]), null, e.name);
    assert.equal(next(e, [top(w), top(w)]), w + 2.5, e.name);
  }
});

test('light plans get no advice and prove nothing; neither do old workouts', () => {
  assert.equal(next(bench, [done(60, [10, 10, 10])], { plan: 'Full Body (Hafif)' }), null);
  assert.equal(next(bench, [done(40, [10, 10, 10], '2026-01-11', 'Light day')]), null);
  assert.equal(next(bench, [done(40, [8, 8, 8], '2026-01-11', 'Light day'), done(60, [10, 10, 10])]), 62.5);
  assert.equal(next(bench, [done(60, [10, 10, 10], '2025-11-01')]), null);
});

test('app and server suggest the same from the same history', async () => {
  globalThis.window ??= new EventTarget(); // utils.js listens for the first tap
  globalThis.document ??= new EventTarget();
  const { suggestWeight } = await import('../../src/analytics.js');
  const db = openDb(':memory:');
  createUser(db, 'ana', 'ana-password');
  createUser(db, 'ben', 'ben-password');
  const [ana, ben] = db.prepare('SELECT id FROM users ORDER BY username').all().map((u) => trainingStore(db, u.id));
  const plan = ana.saveWorkout({ name: 'A', weekdays: [], exercises: [{ ...bench, type: 'reps', uses_weight: true }, { name: 'Walk', type: 'timed', duration_seconds: 60 }] });
  const session = ana.startSession(plan);
  for (const set of [1, 2, 3]) ana.logSet(session, session.exercises[0], { set, weight_kg: 60, reps: 10 });
  ana.finishSession(session);
  assert.deepEqual(ana.nextWeights(plan), { 'bench press': { weight_kg: 62.5, reps_reached: 10, workouts: 1 } });
  assert.deepEqual(ben.nextWeights(plan), {});
  const workouts = [{ name: 'A', date: ana.today().date, exercises: [{ name: 'bench press', sets: [1, 2, 3].map(() => ({ weight: 60, reps: 10, completed: true })) }] }];
  const ex = { name: 'Bench Press', category: 'chest', targetSets: 3, plan: { type: 'reps', uses_weight: true, reps_min: 8, reps_max: 10 } };
  assert.equal(suggestWeight(workouts, ex, 'A', 'kg').weight, 62.5);
  assert.equal(suggestWeight(workouts, ex, 'A', 'lbs').weight, 65);
});
