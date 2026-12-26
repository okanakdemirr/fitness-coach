// The morning reminder on days with a planned workout.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createUser, openDb, trainingStore } from '../src/db.js';
import { createNotifier } from '../src/push.js';

const MORNING = '2026-12-22T05:00:05Z'; // Tuesday, 08:00 in Istanbul
const ID = 'workoutReminder:daily';
const exercises = (n) => Array.from({ length: n }, (_, i) => ({ name: `Exercise ${i + 1}`, type: 'reps', sets: 3, note: 'secret note' }));
let db, ana, store, sent, notifier;

const start = () => createNotifier(db, { send: async (sub, payload, options) => { sent.push({ to: sub.endpoint, ...JSON.parse(payload), ttl: options.TTL }); } });
const subscribe = (userId, name, lang = 'en') => db.prepare('INSERT INTO push_subs (endpoint, user_id, p256dh, auth, lang) VALUES (?,?,?,?,?)')
  .run(`https://fcm.googleapis.com/${name}`, userId, 'k', 'a', lang);
const at = async (iso) => { notifier.remind(new Date(iso)); await new Promise((r) => setImmediate(r)); return sent.length; };
const plan = (name, weekdays = ['tuesday'], n = 6, to = store) => to.saveWorkout({ name, weekdays, notes: 'secret plan note', exercises: exercises(n) });
const finished = (workout, date, id = 's1') => store.addFinished({
  id, name: workout.name, date, started_at: `${date}T04:00:00.000Z`, ended_at: `${date}T04:40:00.000Z`, workout_id: workout.id, exercises: []
});

beforeEach(() => {
  db = openDb(':memory:');
  ana = createUser(db, 'ana', 'ana-password');
  store = trainingStore(db, ana);
  sent = [];
  subscribe(ana, 'ana');
  notifier = start();
});

test('a due plan is announced at 08:00 by default, in the language of the device', async () => {
  plan('Full Body A');
  subscribe(ana, 'ana-tr', 'tr');
  assert.equal(await at('2026-12-22T04:59:50Z'), 0);
  assert.equal(await at(MORNING), 2);
  assert.deepEqual(sent, [
    { to: 'https://fcm.googleapis.com/ana', title: '🏋️ Today: Full Body A', body: '6 exercises are waiting for you.', tag: 'workout-day', url: '#/', ttl: 14400 },
    { to: 'https://fcm.googleapis.com/ana-tr', title: '🏋️ Bugün: Full Body A', body: '6 hareket seni bekliyor.', tag: 'workout-day', url: '#/', ttl: 14400 }
  ]);
});

test('nothing is sent without a plan for that day, or for a deleted one', async () => {
  plan('Full Body A', ['wednesday']);
  plan('Any day', []);
  plan('Old plan');
  store.deleteWorkout('Old plan');
  assert.equal(await at(MORNING), 0);
});

test('several due plans share one notification, without those already done', async () => {
  const a = plan('A', ['tuesday'], 1);
  plan('B', ['tuesday'], 2);
  plan('C', ['tuesday', 'friday'], 3);
  finished(a, '2026-12-22');
  assert.equal(await at(MORNING), 1);
  assert.deepEqual([sent[0].title, sent[0].body], ['🏋️ Today: B, C', '5 exercises are waiting for you.']);
});

test('one exercise is written in the singular', async () => {
  plan('Plank', ['tuesday'], 1);
  await at(MORNING);
  assert.equal(sent[0].body, '1 exercise is waiting for you.');
});

test('nothing is sent when the plan was done today; yesterday or a deleted workout does not count', async () => {
  const a = plan('A');
  finished(a, '2026-12-22');
  assert.equal(await at(MORNING), 0);
  finished(a, '2026-12-21', 's2');
  db.prepare("UPDATE sessions SET deleted = 1 WHERE id = 's1'").run();
  assert.equal(await at(MORNING), 1);
});

test('nothing is sent during a workout, but one forgotten yesterday does not count', async () => {
  const a = plan('A');
  store.startSession(a);
  const startedAt = (iso) => db.prepare('UPDATE sessions SET started_at = ?').run(iso);
  startedAt('2026-12-22T04:50:00.000Z');
  assert.equal(await at(MORNING), 0);
  startedAt('2026-12-21T15:00:00.000Z');
  assert.equal(await at(MORNING), 1);
});

test('it can be switched off and moved to another time', async () => {
  plan('A');
  store.saveRecord(ID, { enabled: false, time: '08:00' });
  assert.equal(await at(MORNING), 0);
  store.saveRecord(ID, { enabled: true, time: '09:30' });
  assert.equal(await at(MORNING), 0);
  assert.equal(await at('2026-12-22T06:30:05Z'), 1);
});

test('it is sent once a day, also after a restart or a new time', async () => {
  plan('A', ['tuesday', 'wednesday']);
  await at(MORNING);
  await at('2026-12-22T05:00:20Z');
  notifier = start();
  assert.equal(await at('2026-12-22T05:01:30Z'), 1);
  store.saveRecord(ID, { enabled: true, time: '10:00' });
  assert.equal(await at('2026-12-22T07:00:05Z'), 1);
  assert.equal(await at('2026-12-23T07:00:05Z'), 2);
});

test('a restart just after the time still sends it, a later one does not', async () => {
  plan('A');
  assert.equal(await at('2026-12-22T05:03:05Z'), 0);
  assert.equal(await at('2026-12-22T05:02:05Z'), 1);
});

test('day and time are those where the user lives', async () => {
  const cem = createUser(db, 'cem', 'cem-password', 'America/Los_Angeles');
  subscribe(cem, 'cem');
  const his = trainingStore(db, cem);
  plan('Evening', ['monday'], 2, his);
  his.saveRecord(ID, { enabled: true, time: '23:59' });
  assert.equal(await at('2026-12-22T07:59:05Z'), 1); // still Monday there
  assert.equal(await at('2026-12-22T08:00:05Z'), 1); // the slack reaches back over midnight
  his.saveRecord(ID, { enabled: true, time: '08:00' });
  assert.equal(await at('2026-12-28T05:00:05Z'), 1); // 08:00 in Istanbul
  assert.equal(await at('2026-12-28T16:00:05Z'), 2);
});

test('each person gets their own plans, and unreadable data of one does not stop the others', async () => {
  const ben = createUser(db, 'ben', 'ben-password');
  const cem = createUser(db, 'cem', 'cem-password'); // no device
  subscribe(ben, 'ben');
  const his = trainingStore(db, ben);
  plan('A');
  plan('B', ['tuesday'], 2, his);
  plan('C', ['tuesday'], 2, trainingStore(db, cem));
  await at(MORNING);
  assert.deepEqual(sent.map((p) => [p.to.split('/').at(-1), p.title]).sort(), [['ana', '🏋️ Today: A'], ['ben', '🏋️ Today: B']]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM reminders_sent WHERE user_id = ?').get(cem).n, 0);

  sent = [];
  db.prepare("UPDATE workouts SET data = 'broken' WHERE user_id = ?").run(ana);
  store.saveRecord('reminder:bad', {});
  db.prepare("UPDATE records SET data = 'broken' WHERE id = 'reminder:bad'").run();
  his.saveRecord('reminder:meal', { title: 'Lunch', time: '08:00', weekdays: ['tuesday'], enabled: true });
  const { error } = console;
  const errors = [];
  console.error = (...a) => errors.push(a);
  try { await at('2026-12-29T05:00:05Z'); } finally { console.error = error; }
  assert.deepEqual(sent.map((p) => p.title), ['Lunch', '🏋️ Today: B']);
  assert.equal(errors.length, 2);
});
