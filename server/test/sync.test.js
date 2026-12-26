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

let notifier, http, db, users, store, sync, chat, pushed = [], realFetch = globalThis.fetch;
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
  const { app, notifier: created } = createApp(db, base, { appOrigins: ['https://app.test'], send: async (sub, payload) => pushed.push(JSON.parse(payload)) });
  notifier = created;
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
  assert.equal(await sync.startSession(await sync.signIn(user, `${user}-password`, 'https://fitcoach.test'), opts), true);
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
  assert.deepEqual(pushed.map((p) => p.title), ['🔥 Son set: Barbell Bench Press']);
  assert.match(pushed[0].body, /^Geçen sefer 50 kg × 8\. (Hadi başla|Yaparsın|Güçlü kal)!$/);
  store.set('restEndsAt', Date.now() + 700);
  await settle('phone2');
  store.set('restEndsAt', 0);
  await settle('phone2');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(pushed.length, 1);
});

test('a set timer runs on every device, and logs its set by itself when it ends', async () => {
  pushed.length = 0;
  await settle('phone2');
  const timers = () => chat.activeSession().exercises[0].timers;
  const inChat = (change) => { const s = chat.activeSession(); change(s, s.exercises[0]); chat.updateSession(s); };
  const inApp = (change) => { const w = store.getActiveWorkout(); change(w.exercises[0].sets[0]); store.setActiveWorkout(w); };

  const endsAt = Date.now() + 200000;
  inChat((_s, ex) => chat.setTimer(ex, 1, { ends_at: endsAt }));
  await settle('phone2');
  assert.equal(setOf(0, 0).timerEndsAt, endsAt);

  // Paused in the app while the chat logs another set
  inApp((set) => { delete set.timerEndsAt; set.timerLeft = 120; });
  inChat((s) => chat.logSet(s, s.exercises[1], { set: 2, weight_kg: 45, reps: 8 }));
  await settle('phone2');
  assert.deepEqual(timers(), [{ set: 1, left: 120 }]);
  assert.equal(chat.activeSession().exercises[1].logged.length, 2);
  assert.equal(setOf(1, 1).completed, true);

  inApp((set) => { delete set.timerLeft; set.timerEndsAt = Date.now() + 500; });
  await settle('phone2');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(timers(), undefined);
  assert.deepEqual(chat.activeSession().exercises[0].logged, [{ set: 1, duration_seconds: 300 }]);
  assert.deepEqual(pushed.map((p) => p.title), ['✅ Isınma tamam']);
  await settle('phone2');
  assert.deepEqual([setOf(0, 0).completed, setOf(0, 0).duration, setOf(0, 0).timerEndsAt], [true, 300, undefined]);

  // One that ran out long ago, such as while the phone was offline, is logged without a late alert
  inChat((_s, ex) => { ex.logged = []; chat.setTimer(ex, 1, { ends_at: Date.now() - 120000 }); });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chat.activeSession().exercises[0].logged.length, 1);
  assert.equal(pushed.length, 1);
});

test('only the app may call the API from a browser, and only signed in', async () => {
  const base = `http://127.0.0.1:${http.address().port}`;
  const pre = (origin) => realFetch(`${base}/api/sync`, { method: 'OPTIONS', headers: { origin } });
  assert.equal((await pre('https://app.test')).headers.get('access-control-allow-origin'), 'https://app.test');
  assert.equal((await pre('https://evil.test')).headers.get('access-control-allow-origin'), null);
  assert.equal((await realFetch(`${base}/api/sync`, { method: 'POST' })).status, 401);
});

test('weight, height, reminders, own exercises and settings reach every device and chat', async () => {
  await login('home');
  store.set('bodyStats', []);
  store.addBodyStat({ date: '2026-12-20', time: '08:00', weight: 80.4, unit: 'kg' });
  store.set('height', 178);
  store.saveCustomExercise({ name: 'Sled Push', category: 'legs' });
  store.saveReminder({ id: 'r1', title: 'Öğle', body: 'Tavuk', time: '13:30', weekdays: ['monday'], enabled: true });
  store.updateSettings({ weeklyGoal: 5 });
  await settle('home');
  assert.equal(chat.getRecord('weight:2026-12-20').weight_kg, 80.4);
  assert.equal(chat.getRecord('profile').height_cm, 178);

  chat.saveRecord('weight:2026-12-21', { weight_kg: 80.1 });
  on('fresh'); // reinstalled: only default settings, no history
  store.updateSettings({ weeklyGoal: 4 });
  await login('fresh');
  await settle('fresh');
  assert.deepEqual(store.getBodyStats().map((s) => [s.date, s.weight]), [['2026-12-21', 80.1], ['2026-12-20', 80.4]]);
  assert.equal(store.get('height'), 178);
  assert.equal(store.getSettings().weeklyGoal, 5);
  assert.equal(store.getReminders()[0].title, 'Öğle');
  assert.equal(store.getCustomExercises()[0].name, 'Sled Push');

  store.deleteBodyStat('2026-12-20');
  store.saveReminder({ ...store.getReminders()[0], enabled: false });
  await settle('fresh');
  await settle('home');
  assert.deepEqual(store.getBodyStats().map((s) => s.date), ['2026-12-21']);
  assert.equal(store.getReminders()[0].enabled, false);

  const rev = () => db.prepare('SELECT rev FROM users WHERE id = ?').get(users.ana).rev;
  const before = rev();
  await settle('fresh');
  await settle('home');
  assert.equal(rev(), before);
});

test('a device in pounds keeps its unit and changes no stored weight', async () => {
  on('pounds');
  store.updateSettings({ weightUnit: 'lbs' });
  await login('pounds');
  await settle('pounds');
  assert.deepEqual([store.getBodyStats()[0].weight, store.getBodyStats()[0].unit], [176.6, 'lbs']);
  await settle('home');
  assert.equal(store.getSettings().weightUnit, 'kg');
  assert.equal(chat.getRecord('weight:2026-12-21').weight_kg, 80.1);
});

test('a device synced by the previous app version receives records it has skipped', async () => {
  await login('old');
  await settle('old');
  const { records, kinds, ...state } = store.get('sync');
  store.set('sync', state);
  store.remove('bodyStats');
  await settle('old');
  assert.equal(store.getBodyStats()[0].weight, 80.1);
});

test('a reminder is sent once, at its local time, on its days', async () => {
  pushed.length = 0;
  const at = (iso) => { notifier.remind(new Date(iso)); return new Promise((r) => setTimeout(r, 20)); };
  chat.saveRecord('reminder:r1', { title: 'Öğle', body: 'Tavuk', time: '13:30', weekdays: ['monday'], enabled: true });
  await at('2026-12-21T10:29:50Z');
  assert.equal(pushed.length, 0);
  await at('2026-12-21T10:30:05Z'); // 13:30 in Istanbul
  await at('2026-12-21T10:31:05Z');
  assert.deepEqual(pushed.map((p) => [p.title, p.body]), [['Öğle', 'Tavuk']]);
  await at('2026-12-22T10:30:05Z'); // Tuesday
  assert.equal(pushed.length, 1);
  await at('2026-12-28T10:30:05Z');
  assert.equal(pushed.length, 2);
});

test('the workout-day reminder syncs, and neither an older app nor an invalid value changes it', async () => {
  await login('home');
  await settle('home');
  assert.deepEqual(store.getWorkoutReminder(), { enabled: true, time: '08:00' });
  assert.equal(chat.getRecord('workoutReminder:daily'), undefined); // the server uses the same default
  store.updateWorkoutReminder({ enabled: false, time: '07:15' });
  await settle('home');
  assert.deepEqual(chat.getRecord('workoutReminder:daily'), { enabled: false, time: '07:15' });

  // The previous app version saw the record but could not store it, then was updated
  await login('updated');
  await settle('updated');
  const state = store.get('sync');
  store.set('sync', { ...state, kinds: 'weight,exercise,reminder,note', records: { ...state.records, 'workoutReminder:daily': 'unknown' } });
  store.remove('workoutReminder');
  store.updateSettings({ weeklyGoal: 3 });
  await settle('updated');
  assert.deepEqual(store.getWorkoutReminder(), { enabled: false, time: '07:15' });
  assert.deepEqual(chat.getRecord('workoutReminder:daily'), { enabled: false, time: '07:15' });

  store.updateWorkoutReminder({ enabled: true, time: '7:15' }); // refused by the server
  await settle('updated');
  assert.equal(chat.getRecord('workoutReminder:daily').enabled, false);
  store.updateWorkoutReminder({ time: '06:45' });
  await settle('updated');
  await settle('home');
  assert.deepEqual(store.getWorkoutReminder(), { enabled: true, time: '06:45' });

  // A backup holds it, and clearing the data brings the default back
  const backup = store.exportData();
  store.set('workoutReminder', []);
  await settle('home');
  assert.equal(chat.getRecord('workoutReminder:daily'), undefined);
  store.importData({ ...backup, workouts: store.getWorkouts() });
  assert.deepEqual(store.getWorkoutReminder(), { enabled: true, time: '06:45' });
});

test('coach notes sync both ways, and reach a device whose old version skipped them', async () => {
  await login('home');
  await settle('home');
  chat.saveRecord('note:n1', { text: 'Bel: ağır deadlift yok', date: '2026-12-21' });
  // What the previous version left behind: the record is marked as seen, but the note was never stored
  const { kinds, ...state } = store.get('sync');
  await settle('home');
  store.set('sync', { ...state, rev: store.get('sync').rev, records: { ...state.records, 'note:n1': 'unknown' } });
  store.remove('coachNotes');
  store.saveCoachNote({ id: 'n2', text: 'Goal: 80 kg bench', date: '2026-12-21' });
  await settle('home');
  assert.deepEqual(store.getCoachNotes().map((n) => n.id).sort(), ['n1', 'n2']);
  assert.equal(chat.getRecord('note:n1').text, 'Bel: ağır deadlift yok');
  assert.equal(chat.getRecord('note:n2').text, 'Goal: 80 kg bench');
  store.deleteCoachNote('n1');
  await settle('home');
  assert.equal(chat.getRecord('note:n1'), undefined);
});

test('a workout note set in chat reaches the app, and an edit there reaches chat', async () => {
  const p = chat.getWorkout('Full Body A') ?? chat.saveWorkout(plan);
  chat.saveWorkout({ ...p, notes: 'Slow and clean' });
  await settle('home');
  const t = store.getTemplates().find((x) => x.name === p.name);
  assert.equal(t.notes, 'Slow and clean');
  store.saveTemplate({ ...t, notes: '' });
  await settle('home');
  assert.ok(!chat.getWorkout(p.name).notes);
});

test('each device talks to the server it signed in to', async () => {
  for (const [typed, origin] of [
    ['fit.example.com', 'https://fit.example.com'], [' https://Fit.example.com/mcp ', 'https://fit.example.com'],
    ['fit.example.com:8443', 'https://fit.example.com:8443'], ['localhost:8095', 'http://localhost:8095'],
    ['http://fit.example.com', null], ['http://localhost.evil.example', null], ['https://me:secret@fit.example.com', null], ['javascript:alert(1)', null], ['', null]
  ]) assert.equal(sync.parseServer(typed), origin, typed);

  on('new visitor');
  sync.keepOldServer();
  assert.equal(sync.serverUrl(), '');

  // Signed in before the app knew about addresses
  on('old phone');
  store.set('account', { token: 'secret', user: { id: 'x', username: 'ana' } });
  sync.keepOldServer();
  const old = sync.serverUrl();
  assert.match(old, /^https:/);

  const seen = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => { seen.push([url, o.headers.authorization]); return Response.json({ hello: 1 }); };
  try {
    await sync.api('/sync');
    await assert.rejects(sync.signIn('ana', 'x', 'https://other.example'), { status: 404 });
  } finally { globalThis.fetch = fetch; }
  assert.deepEqual(seen, [[`${old}/api/sync`, 'Bearer secret'], ['https://other.example/api/login', undefined]]);
  assert.equal(sync.serverUrl(), old); // a failed sign-in changes nothing

  await login('own server');
  assert.equal(sync.serverUrl(), 'https://fitcoach.test');
});
