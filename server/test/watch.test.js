// The FitCoach app on a watch: linking, plans, and reading the workout back from the activity file
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createUser, localTime, openDb, trainingStore } from '../src/db.js';
import { createApp } from '../src/app.js';
import { readActivity } from '../src/garmin/fit.js';
import { faceText } from '../src/watch.js';
import { planFile } from '../src/garmin/plan.js';
import { crc } from '../src/garmin/workoutFile.js';

let db, http, base;
const users = {};
before(async () => {
  db = openDb(':memory:');
  for (const n of ['ana', 'ben']) users[n] = createUser(db, n, `${n}-password`);
  http = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => http.once('listening', r));
  base = `http://127.0.0.1:${http.address().port}`;
  http.on('request', createApp(db, base).app);
});
after(() => http.close());

const send = async (path, { token, body, method = body ? 'POST' : 'GET' } = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }) });
  return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()), get json() { return JSON.parse(this.bytes); } };
};
const signIn = async (n) => (await send('/api/login', { body: { username: n, password: `${n}-password` } })).json.token;
async function link(n) {
  const app = await signIn(n);
  const { code, key } = (await send('/watch/pair', { body: {} })).json;
  assert.match(code, /^\d{6}$/);
  assert.deepEqual((await send('/watch/token', { token: key, body: {} })).json, { linked: false });
  assert.equal((await send('/api/watch/link', { token: app, body: { code: `${code.slice(0, 3)} ${code.slice(3)}` } })).status, 200);
  assert.equal((await send('/api/watch/link', { token: app, body: { code } })).status, 409);
  const { token } = (await send('/watch/token', { token: key, body: {} })).json;
  assert.equal((await send('/watch/token', { token: key, body: {} })).status, 410); // handed out once
  return { app, watch: token };
}
const reps = (name, sets, min, max, extra) => ({ name, type: 'reps', uses_weight: true, sets, reps_min: min, reps_max: max, rest_seconds: 60, ...extra });

test('a watch is linked with a code, sees only its own plans, and can do nothing else', async () => {
  const today = localTime('Europe/Istanbul').weekday;
  const store = trainingStore(db, users.ana);
  store.saveWorkout({ name: 'Any day', weekdays: [], exercises: [reps('Squat', 3, 5, 5)] });
  store.saveWorkout({ name: 'Due', weekdays: [today], exercises: [reps('Bench Press', 3, 8, 10)] });
  store.saveWorkout({ name: 'Empty', weekdays: [today], exercises: [] });
  trainingStore(db, users.ben).saveWorkout({ name: 'Private', weekdays: [], exercises: [reps('Squat', 1, 5, 5)] });
  const ana = await link('ana'), ben = await link('ben');

  const { plans } = (await send('/watch/plans', { token: ana.watch })).json;
  assert.deepEqual(plans.map((p) => [p.name, p.when]), [['Due', 'Today'], ['Any day', '']]);
  const file = await send(`/watch/plan.fit?id=${plans[0].id}`, { token: ana.watch });
  assert.deepEqual([file.status, file.type, file.bytes.toString('latin1', 8, 12), crc(file.bytes)], [200, 'application/vnd.ant.fit', '.FIT', 0]);

  assert.equal((await send(`/watch/plan.fit?id=${plans[0].id}`, { token: ben.watch })).status, 404);
  assert.equal((await send('/watch/plans')).status, 401);
  assert.equal((await send('/watch/plans', { token: ana.app })).status, 401);
  for (const path of ['/api/sync', '/mcp', '/api/watch/unlink']) assert.equal((await send(path, { token: ana.watch, body: {} })).status, 401);

  store.startSession(store.getWorkout('Due'));
  store.finishSession(store.activeSession());
  assert.deepEqual((await send('/watch/plans', { token: ana.watch })).json.plans[0].when, 'Done today');

  assert.deepEqual((await send('/api/watch', { token: ana.app })).json, { linked: true });
  assert.deepEqual((await send('/api/watch/unlink', { token: ana.app, body: {} })).json, { linked: false });
  assert.equal((await send('/watch/plans', { token: ana.watch })).status, 401);
  assert.equal((await send('/watch/plans', { token: ben.watch })).status, 200);
  assert.equal((await send('/api/watch/link', { token: ana.app, body: { code: '000' } })).status, 409);
});

test('the workout file keeps every name, set count and note, also of exercises Garmin does not know', () => {
  const file = planFile({ name: 'Güç A', exercises: [
    { name: 'Isınma', type: 'timed', sets: 1, duration_seconds: 300 }, reps('Bench Press', 3, 8, 10, { note: 'Yavaş in' }),
    reps('Özel hareket', 1, 12, 12), reps('Rope Triceps Pushdown', 2, 12, 15), reps('Rope Pushdown', 2, 12, 12),
    { name: 'Eğimli yürüyüş', type: 'timed', sets: 1, duration_seconds: 600, note: 'Hız 5' }
  ] }, { 'bench press': [{ set: 1, reps: 8, weight_kg: 40 }, { set: 2, reps: 8, weight_kg: 42.5 }, { set: 3, reps: 8 }] });
  assert.equal(crc(file), 0);
  const { plan, sets } = readActivity(file);
  assert.deepEqual(sets, []);
  assert.equal(plan.name, 'Güç A');
  assert.deepEqual(plan.steps.map((s) => [s.name, s.sets, s.note, s.warm_up]), [
    ['Isınma', 1, '', true], ['Bench Press', 3, '8-10 reps. Yavaş in', false], ['Özel hareket', 1, '', false],
    ['Rope Triceps Pushdown', 2, '12-15 reps', false], ['Rope Pushdown', 2, '', false], ['Eğimli yürüyüş', 1, 'Hız 5', false]
  ]);
  // Between the warm-up and the first set: a rest until the button is pressed (5), without a time
  assert.deepEqual(plan.steps.slice(0, 2).map((s) => s.index), [0, 2]);
  assert.ok(file.includes(Buffer.concat([Buffer.from('Rest'.padEnd(40, '\0')), Buffer.from([5, 0xff, 0xff, 0xff, 0xff])])));
  const weight = Buffer.alloc(2); weight.writeUInt16LE(4250);
  assert.ok(file.includes(weight)); // the weight of last time
});

test('the watch face gets the weekly goal and the dates of the workouts to come', () => {
  const store = trainingStore(db, createUser(db, 'cem', 'cem-password'));
  const at = (date, weekday) => faceText({ ...store, today: () => ({ date, weekday }) }).split('\n');
  assert.deepEqual(at('2026-12-24', 'thursday'), ['0/4', '2026-12-21']);

  for (const [name, weekdays] of [['Full\nBody A', ['friday']], ['Full Body B', ['tuesday', 'thursday']]]) store.saveWorkout({ name, weekdays, exercises: [reps('Squat', 3, 5, 5)] });
  store.saveWorkout({ name: 'Empty', weekdays: ['friday'], exercises: [] });
  store.saveRecord('settings', { weeklyGoal: 2 });
  const add = (id, date, workout) => store.addFinished({ id, name: 'x', date, started_at: `${date}T10:00:00.000Z`, ended_at: `${date}T11:00:00.000Z`, workout_id: workout, exercises: [] });
  add('00000000-0000-4000-8000-000000000001', '2026-12-20');
  add('00000000-0000-4000-8000-000000000002', '2026-12-21');
  assert.deepEqual(at('2026-12-24', 'thursday'), ['1/2', '2026-12-21', '2026-12-24 Full Body B', '2026-12-25 Full Body A', '2026-12-29 Full Body B', '2026-12-31 Full Body B']);
  add('00000000-0000-4000-8000-000000000003', '2026-12-24', store.getWorkout('Full Body B').id);
  assert.deepEqual(at('2026-12-24', 'thursday').slice(0, 3), ['2/2', '2026-12-21', '2026-12-25 Full Body A']);
  assert.deepEqual(at('2026-12-27', 'sunday').slice(0, 2), ['2/2', '2026-12-21']);
  assert.deepEqual(at('2026-12-28', 'monday').slice(0, 3), ['0/2', '2026-12-28', '2026-12-29 Full Body B']);
});
