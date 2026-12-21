// Runs the app's real sync code as several devices against a real server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createUser, openDb, trainingStore } from '../src/db.js';
import { createApp } from '../src/app.js';

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'hidden', getElementById: () => null });
globalThis.localStorage = memory();

let http, db, users, store, sync, chat, pushed = [], realFetch = globalThis.fetch;
const events = [];
const plan = { name: 'Full Body A', weekdays: ['tuesday'], exercises: [
  { name: 'Isınma', type: 'timed', duration_seconds: 300, uses_weight: false, sets: 1, rest_seconds: 0 },
  { name: 'Barbell Bench Press', type: 'reps', reps_min: 8, reps_max: 10, uses_weight: true, sets: 3, rest_seconds: 90, note: 'Yavaş' }] };

before(async () => {
  db = openDb(':memory:');
  users = { ana: createUser(db, 'ana', 'ana-password'), ben: createUser(db, 'ben', 'ben-password') };
  http = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => http.once('listening', r));
  const base = `http://127.0.0.1:${http.address().port}`;
  const { app, notifier } = createApp(db, base, { appOrigins: ['https://app.test'], send: async (sub, payload) => pushed.push(JSON.parse(payload)) });
  http.on('request', app);
  chat = trainingStore(db, users.ana, notifier.schedule); // what the ChatGPT tools use
  globalThis.fetch = (url, o) => realFetch(String(url).replace(/^https:\/\/fitcoach[^/]+/, base), o);
  ({ store } = await import('../../src/store.js'));
  sync = await import('../../src/sync.js');
  window.addEventListener('fitcoach:sync', (e) => events.push(e.detail));
});
after(() => { http.close(); http.closeAllConnections(); globalThis.fetch = realFetch; });

const devices = {};
const on = (name) => { globalThis.localStorage = devices[name] ??= memory(); };
const login = async (name, user = 'ana', opts) => {
  on(name);
  assert.equal(await sync.startSession(await sync.signIn(user, `${user}-password`), opts), true);
};
const settle = async (name) => { on(name); for (let i = 0; i < 3; i++) assert.equal(await sync.syncNow(), true); };
const setOf = (ex, i) => store.getActiveWorkout().exercises[ex].sets[i];
const log = (ex, i, values) => {
  const w = store.getActiveWorkout();
  Object.assign(w.exercises[ex].sets[i], values, { completed: true });
  store.setActiveWorkout(w);
};

test('a plan saved in chat appears in the app; an edit in the app reaches chat', async () => {
  chat.saveWorkout(plan);
  await login('phone');
  const [t] = store.getTemplates();
  assert.equal(t.name, 'Full Body A');
  assert.deepEqual(t.exercises.map((e) => e.category), ['cardio', 'chest']);
  store.saveTemplate({ ...t, exercises: t.exercises.map((e, i) => i ? { ...e, targetSets: 2 } : e) });
  await settle('phone');
  assert.equal(chat.getWorkout('full body a').exercises[1].sets, 2);
  assert.equal(chat.getWorkout('full body a').exercises[1].note, 'Yavaş');
  assert.equal(chat.getWorkout('full body a').exercises[0].duration_seconds, 300);
});

test('chat and phone log different sets at the same time and both survive', async () => {
  chat.startSession(chat.getWorkout('Full Body A'));
  await settle('phone');
  assert.equal(store.getActiveWorkout().exercises[1].sets.length, 2);
  const draft = store.getActiveWorkout();
  draft.exercises[1].sets[1].weight = 42.5; // typed, not checked off
  store.setActiveWorkout(draft);
  log(1, 0, { weight: 40, reps: 9 });
  const s = chat.activeSession();
  s.exercises[0].logged = [{ set: 1, duration_seconds: 280 }];
  chat.updateSession(s);
  await settle('phone');
  assert.deepEqual(chat.activeSession().exercises.map((e) => e.logged),
    [[{ set: 1, duration_seconds: 280 }], [{ set: 1, weight_kg: 40, reps: 9 }]]);
  assert.equal(setOf(0, 0).duration, 280);
  assert.equal(setOf(1, 1).weight, 42.5);
  assert.equal(setOf(1, 1).completed, false);
});

test('unchecking a set removes it everywhere', async () => {
  on('phone');
  const w = store.getActiveWorkout();
  w.exercises[1].sets[0].completed = false;
  store.setActiveWorkout(w);
  await settle('phone');
  assert.deepEqual(chat.activeSession().exercises[1].logged, []);
  log(1, 0, { weight: 40, reps: 9 });
  await settle('phone');
});

test('finishing in chat moves the workout to history on the phone, with a set logged offline', async () => {
  on('phone');
  log(1, 1, { weight: 42.5, reps: 8 });
  chat.finishSession(chat.activeSession());
  await settle('phone');
  assert.equal(store.getActiveWorkout(), null);
  assert.equal(store.getWorkouts().length, 1);
  assert.equal(events.some((e) => e.finishedElsewhere), true);
  assert.equal(chat.activeSession(), undefined);
  assert.equal(chat.history(5)[0].exercises[1].logged.length, 2);
});

test('nothing is sent when nothing changed', async () => {
  const rev = () => db.prepare('SELECT rev FROM users WHERE id = ?').get(users.ana).rev;
  const start = rev();
  await settle('phone');
  assert.equal(rev(), start);
});

test('existing history on a new device is uploaded and both devices end up equal', async () => {
  on('tablet');
  store.updateSettings({ weightUnit: 'lbs' });
  store.saveWorkout({ id: 'w_old', name: 'Old', date: '2026-11-01', startTime: '2026-11-01T10:00:00.000Z', endTime: '2026-11-01T11:00:00.000Z', notes: '',
    exercises: [{ name: 'Squat', category: 'legs', sets: [{ weight: 225, reps: 5, completed: true }] }] });
  await login('tablet');
  await settle('phone');
  assert.deepEqual(store.getWorkouts().map((w) => w.name), ['Full Body A', 'Old']);
  assert.ok(Math.abs(store.getWorkouts()[1].exercises[0].sets[0].weight - 102.06) < 0.02);
  await settle('tablet');
  assert.equal(store.getWorkouts()[1].exercises[0].sets[0].weight, 225);
});

test('deleting on one device deletes on the other; a corrupt list deletes nothing', async () => {
  on('phone');
  localStorage.setItem('fitcoach_workouts', '{broken');
  await settle('phone');
  assert.equal(chat.history(9).length, 2);
  await settle('tablet');
  store.deleteWorkout('w_old');
  await settle('tablet');
  assert.equal(chat.history(9).length, 1);
});

test('starting offline while another workout is open keeps the logged one', async () => {
  const s = chat.startSession(chat.getWorkout('Full Body A'));
  s.exercises[1].logged = [{ set: 1, weight_kg: 50, reps: 8 }];
  chat.updateSession(s);
  on('tablet');
  store.setActiveWorkout({ id: 'w_new', name: 'New', date: '2026-12-21', startTime: new Date().toISOString(), endTime: null, notes: '',
    exercises: [{ name: 'Row', category: 'back', sets: [{ weight: 0, reps: 0, completed: false }] }] });
  await settle('tablet');
  assert.equal(chat.activeSession().id, 'w_new');
  assert.equal(chat.history(9)[0].id, s.id);
  assert.equal(store.getActiveWorkout().id, 'w_new');
  store.clearActiveWorkout();
  await settle('tablet');
  assert.equal(chat.activeSession(), undefined);
});

test('accounts cannot see or overwrite each other', async () => {
  await login('ben-phone', 'ben');
  assert.deepEqual([store.getTemplates(), store.getWorkouts()], [[], []]);
  store.saveTemplate({ id: chat.listWorkouts()[0].id, name: 'Steal', exercises: [] });
  assert.equal(await sync.syncNow(), false);
  assert.equal(chat.listWorkouts()[0].name, 'Full Body A');
  on('phone');
  assert.equal(sync.belongsToOther({ id: users.ben }), true);
  await assert.rejects(sync.signIn('ana', 'wrong'), { status: 401 });
});

test('the end of a rest is pushed once, and a skipped rest is not', async () => {
  await login('phone2');
  await sync.api('/push/subscribe', { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'k', auth: 'a' }, lang: 'tr' });
  await assert.rejects(sync.api('/push/subscribe', { endpoint: 'http://127.0.0.1:8090/', keys: { p256dh: 'k', auth: 'a' } }), { status: 400 });
  chat.startSession(chat.getWorkout('Full Body A'));
  await settle('phone2');
  log(1, 0, { weight: 40, reps: 9 });
  store.set('restEndsAt', Date.now() + 700);
  await settle('phone2');
  await new Promise((r) => setTimeout(r, 900));
  assert.deepEqual(pushed.map((p) => p.title), ['Dinlenme bitti']);
  assert.match(pushed[0].body, /^Barbell Bench Press · set 2\/2 · geçen sefer 50 kg × 8$/);
  store.set('restEndsAt', Date.now() + 700);
  await settle('phone2');
  store.set('restEndsAt', 0);
  await settle('phone2');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(pushed.length, 1);
});

test('only the app may call the API from a browser, and only signed in', async () => {
  const base = `http://127.0.0.1:${http.address().port}`;
  const pre = (origin) => realFetch(`${base}/api/sync`, { method: 'OPTIONS', headers: { origin } });
  assert.equal((await pre('https://app.test')).headers.get('access-control-allow-origin'), 'https://app.test');
  assert.equal((await pre('https://evil.test')).headers.get('access-control-allow-origin'), null);
  assert.equal((await realFetch(`${base}/api/sync`, { method: 'POST' })).status, 401);
});
