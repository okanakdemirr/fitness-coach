import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createResetToken, createUser, openDb, trainingStore } from '../src/db.js';
import { createApp } from '../src/app.js';
import { redirectAllowed } from '../src/auth.js';

const REDIRECT = 'https://chatgpt.com/connector/oauth/abc_123';
let base, http, db;
const form = (o) => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });

before(async () => {
  db = openDb(':memory:');
  createUser(db, 'ana', 'ana-password');
  createUser(db, 'ben', 'ben-password');
  http = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => http.once('listening', r));
  base = `http://127.0.0.1:${http.address().port}`;
  http.on('request', createApp(db, base).app);
});
after(() => http.close());

async function signIn(username, password) {
  const reg = await (await fetch(`${base}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
  })).json();
  const verifier = randomBytes(32).toString('base64url');
  const q = new URLSearchParams({
    client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', state: 's1', scope: 'training', resource: `${base}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  });
  const page = await (await fetch(`${base}/authorize?${q}`)).text();
  const request = page.match(/name="request" value="([^"]+)"/)[1];
  const res = await fetch(`${base}/login`, form({ request, username, password }));
  if (res.status !== 302) return { status: res.status };
  const to = new URL(res.headers.get('location'));
  assert.equal(to.searchParams.get('state'), 's1');
  const exchange = (v = verifier) => fetch(`${base}/token`, form({
    grant_type: 'authorization_code', client_id: reg.client_id, code: to.searchParams.get('code'), code_verifier: v, redirect_uri: REDIRECT, resource: `${base}/mcp`
  }));
  return { client_id: reg.client_id, exchange };
}
async function connect(user) {
  const s = await signIn(user, `${user}-password`);
  const tokens = await (await s.exchange()).json();
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } } }));
  return { client, tokens, ...s, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

test('unauthenticated calls get a 401 that points to the metadata', async () => {
  const res = await fetch(`${base}/mcp`, { method: 'POST' });
  assert.equal(res.status, 401);
  const url = res.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  assert.equal((await (await fetch(url)).json()).resource, `${base}/mcp`);
});

test('only known assistants can register', async () => {
  for (const bad of ['https://evil.com/cb', 'https://chatgpt.com.evil.com/connector/oauth/x', 'https://chatgpt.com/other', 'javascript:alert(1)']) assert.equal(redirectAllowed(bad), false, bad);
  for (const good of [REDIRECT, 'https://claude.ai/api/mcp/auth_callback', 'http://localhost:5123/callback']) assert.equal(redirectAllowed(good), true, good);
  const res = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.com/cb'] }) });
  assert.equal(res.status, 400);
});

test('wrong password and wrong PKCE verifier are refused; codes and refresh tokens work once', async () => {
  assert.equal((await signIn('ana', 'nope')).status, 401);
  const s = await signIn('ana', 'ana-password');
  assert.equal((await s.exchange('x'.repeat(43))).status, 400);
  const first = await s.exchange();
  assert.equal(first.status, 200);
  const { refresh_token } = await first.json();
  assert.equal((await s.exchange()).status, 400);
  const refresh = () => fetch(`${base}/token`, form({ grant_type: 'refresh_token', client_id: s.client_id, refresh_token }));
  assert.equal((await refresh()).status, 200);
  assert.equal((await refresh()).status, 400);
});

test('plan, start, log, correct, finish; users stay separate', async () => {
  const ana = await connect('ana');
  const ben = await connect('ben');
  const plan = { name: 'Push', weekdays: [], exercises: [{ name: 'Bench Press', sets: 3, reps_min: 8, reps_max: 10, rest_seconds: 90 }] };
  assert.ok(!(await ana.call('save_workout', plan)).isError);
  assert.deepEqual((await ben.call('list_workouts')).structuredContent.workouts, []);
  assert.equal((await ben.call('start_workout', { workout_name: 'Push' })).isError, true);
  assert.equal((await ana.call('show_workout')).structuredContent.status, 'rest');
  assert.equal((await ana.call('show_workout', { workout_name: 'push' })).structuredContent.status, 'planned');
  assert.equal((await ana.call('start_workout', { workout_name: 'Push' })).structuredContent.status, 'active');
  await ana.call('log_set', { exercise: 'bench press', set_number: 1, weight_kg: 40, reps: 8 });
  const v = (await ana.call('log_set', { exercise: 'Bench Press', set_number: 1, weight_kg: 42.5, reps: 9 })).structuredContent;
  assert.deepEqual(v.exercises[0].logged, [{ set: 1, weight_kg: 42.5, reps: 9 }]);
  assert.equal((await ben.call('log_set', { exercise: 'Bench Press', set_number: 1, weight_kg: 1, reps: 1 })).isError, true);
  assert.equal((await ana.call('finish_workout')).structuredContent.sets, 1);
  assert.equal((await ana.call('get_history')).structuredContent.sessions.length, 1);
  assert.deepEqual((await ben.call('get_history')).structuredContent.sessions, []);
  assert.equal((await ana.call('show_workout', { workout_name: 'Push' })).structuredContent.exercises[0].last[0].weight_kg, 42.5);
});

test('an exercise done at the top of its range comes with a suggested weight', async () => {
  createUser(db, 'gul', 'gul-password');
  const { call } = await connect('gul');
  await call('save_workout', { name: 'Push', exercises: [{ name: 'Bench Press', sets: 1, reps_min: 8, reps_max: 10 }, { name: 'Row', sets: 1, reps_min: 8, reps_max: 10 }] });
  await call('start_workout', { workout_name: 'Push' });
  await call('log_set', { exercise: 'Bench Press', set_number: 1, weight_kg: 60, reps: 10 });
  await call('log_set', { exercise: 'Row', set_number: 1, weight_kg: 40, reps: 9 });
  await call('finish_workout');
  const [bench, row] = (await call('show_workout', { workout_name: 'Push' })).structuredContent.exercises;
  assert.deepEqual(bench.suggested, { weight_kg: 62.5, reps_reached: 10, workouts: 1 });
  assert.equal('suggested' in row, false);
});

test('the card resource is served and linked from the tool', async () => {
  const { client } = await connect('ana');
  const tool = (await client.listTools()).tools.find((x) => x.name === 'show_workout');
  const { contents } = await client.readResource({ uri: tool._meta.ui.resourceUri });
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(contents[0].text, /id="root"/);
});

test('timed and bodyweight exercises; a second device sees the same session and rest', async () => {
  const mac = await connect('ben');
  const phone = await connect('ben');
  const bad = await mac.call('save_workout', { name: 'Bad', exercises: [{ name: 'Plank', type: 'timed' }] });
  assert.equal(bad.isError, true);
  await mac.call('save_workout', { name: 'Core', exercises: [
    { name: 'Warm-up', type: 'timed', duration_seconds: 300, rest_seconds: 0 },
    { name: 'Dead Bug', sets: 2, reps_min: 8, reps_max: 8, uses_weight: false, rest_seconds: 45 }] });
  await mac.call('start_workout', { workout_name: 'Core' });
  assert.equal((await mac.call('log_set', { exercise: 'Warm-up', set_number: 1, reps: 1 })).isError, true);
  await mac.call('log_set', { exercise: 'Warm-up', set_number: 1, duration_seconds: 290 });
  assert.equal((await phone.call('show_workout', { workout_name: 'Core' })).structuredContent.rest_remaining, 0);
  await mac.call('log_set', { exercise: 'Dead Bug', set_number: 1, reps: 8 });
  const v = (await phone.call('show_workout', { workout_name: 'Core' })).structuredContent;
  assert.equal(v.status, 'active');
  assert.deepEqual(v.exercises.map((e) => e.logged), [[{ set: 1, duration_seconds: 290 }], [{ set: 1, reps: 8 }]]);
  assert.ok(v.rest_remaining > 40 && v.rest_remaining <= 45);
});

test('a set timer starts, pauses and resumes for every assistant; history tells the local time', async () => {
  createUser(db, 'can', 'can-password');
  const { call } = await connect('can');
  const other = await connect('can');
  await call('save_workout', { name: 'Walk', exercises: [{ name: 'Walk', type: 'timed', duration_seconds: 600 }, { name: 'Row', reps_min: 8, reps_max: 8 }] });
  assert.equal((await call('set_timer', { exercise: 'Walk', action: 'start' })).isError, true); // no workout yet
  await call('start_workout', { workout_name: 'Walk' });
  assert.equal((await call('set_timer', { exercise: 'Row', action: 'start' })).isError, true);
  await call('set_timer', { exercise: 'walk', action: 'start' });
  const seen = async () => (await other.call('show_workout')).structuredContent.timers;
  const [running] = await seen();
  assert.ok(running.running && running.left > 595 && running.left <= 600);
  await other.call('set_timer', { exercise: 'Walk', action: 'pause' });
  const [paused] = await seen();
  assert.ok(!paused.running && paused.left > 595);
  await call('set_timer', { exercise: 'Walk', action: 'start' });
  const v = (await call('log_set', { exercise: 'Walk', set_number: 1, duration_seconds: 300 })).structuredContent;
  assert.deepEqual(v.timers, []);
  assert.equal((await call('set_timer', { exercise: 'Walk', action: 'start' })).isError, true);
  await call('finish_workout');
  const [s] = (await call('get_history')).structuredContent.sessions;
  assert.equal(s.start_time, new Date(s.started_at).toLocaleTimeString('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' }));
});

test('a card URI cached by an assistant before an update still loads', async () => {
  const { client } = await connect('ana');
  const uri = 'ui://fitcoach/workout-00000000.html';
  assert.equal((await client.readResource({ uri })).contents[0].uri, uri);
});

test('the app icon is public and offered to assistants', async () => {
  for (const path of ['/icon.png', '/favicon.ico']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
  }
  const { client } = await connect('ana');
  assert.equal(client.getServerVersion().icons[0].src, `${base}/icon.png`);
});

test('chat logs weight and height, and manages reminders', async () => {
  const { call } = await connect('ben');
  assert.equal((await call('log_body', {})).isError, true);
  await call('log_body', { weight_kg: 80, date: '2026-01-02' });
  const saved = (await call('log_body', { weight_kg: 81, height_cm: 180 })).structuredContent;
  assert.deepEqual([saved.height_cm, saved.bmi, saved.weights.length], [180, 25, 2]);
  assert.equal((await call('log_body', { weight_kg: 80, date: '2999-01-01' })).isError, true);

  const { reminders } = (await call('save_reminders', { reminders: [
    { title: 'Akşam', time: '19:30', weekdays: ['monday'] }, { title: 'Öğle', body: 'Tavuk', time: '13:30', weekdays: ['monday'] }] })).structuredContent;
  assert.deepEqual(reminders.map((r) => r.title), ['Öğle', 'Akşam']);
  const changed = (await call('save_reminders', { reminders: [{ ...reminders[0], time: '14:00' }] })).structuredContent.reminders;
  assert.deepEqual([changed.length, changed[0].time], [2, '14:00']);
  assert.equal((await call('save_reminders', { reminders: [{ id: 'nope', title: 'x', time: '10:00', weekdays: ['monday'] }] })).isError, true);
  assert.equal((await call('delete_reminders', { ids: changed.map((r) => r.id) })).structuredContent.reminders.length, 0);
  const ana = await connect('ana');
  assert.equal((await ana.call('get_body')).structuredContent.height_cm, null);
});

test('workout notes show on the card and survive an edit that leaves them out', async () => {
  const { call } = await connect('ana');
  const plan = { name: 'Noted', exercises: [{ name: 'Row', reps_min: 8, reps_max: 10 }] };
  const shown = async () => (await call('show_workout', { workout_name: 'Noted' })).structuredContent.notes;
  await call('save_workout', { ...plan, notes: 'Leave 2 reps in reserve' });
  await call('save_workout', plan);
  assert.equal(await shown(), 'Leave 2 reps in reserve');
  const started = (await call('start_workout', { workout_name: 'Noted' })).structuredContent;
  assert.deepEqual([started.status, started.notes], ['active', 'Leave 2 reps in reserve']);
  await call('finish_workout', { notes: 'Felt easy' });
  assert.equal(await shown(), 'Leave 2 reps in reserve');
  await call('save_workout', { ...plan, notes: '' });
  assert.ok(!await shown());
});

test('coach notes are saved, updated and deleted for one user only', async () => {
  const ana = await connect('ana');
  const ben = await connect('ben');
  const { notes } = (await ana.call('save_coach_notes', { notes: [{ text: 'Knee: no deep squats' }, { text: 'Goal: 80 kg bench' }] })).structuredContent;
  assert.equal(notes.length, 2);
  const knee = notes.find((n) => n.text.startsWith('Knee'));
  await ana.call('save_coach_notes', { notes: [{ id: knee.id, text: 'Knee is fine again' }] });
  const texts = (await ana.call('get_coach_notes')).structuredContent.notes.map((n) => n.text).sort();
  assert.deepEqual(texts, ['Goal: 80 kg bench', 'Knee is fine again']);
  assert.deepEqual((await ben.call('get_coach_notes')).structuredContent.notes, []);
  assert.equal((await ben.call('save_coach_notes', { notes: [{ id: knee.id, text: 'x' }] })).isError, true);
  assert.equal((await ben.call('delete_coach_notes', { ids: [knee.id] })).isError, true);
  assert.equal((await ana.call('save_coach_notes', { notes: Array.from({ length: 49 }, (_, i) => ({ text: `n${i}` })) })).isError, true);
  assert.equal((await ana.call('delete_coach_notes', { ids: notes.map((n) => n.id) })).structuredContent.notes.length, 0);
});

test('a plan repeats weekly, reports its next date, and its days change without touching the exercises', async () => {
  createUser(db, 'eda', 'eda-password');
  const { call } = await connect('eda');
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const plan = (name, weekdays) => ({ name, weekdays, notes: 'Easy', exercises: [{ name: 'Squat', sets: 3, reps_min: 5, reps_max: 5 }] });
  const { today } = (await call('list_workouts')).structuredContent;
  const at = (n) => new Date(Date.parse(today.date) + n * 864e5).toISOString().slice(0, 10);
  const day = (n) => days[(days.indexOf(today.weekday) + n) % 7];
  const get = async (name) => (await call('list_workouts')).structuredContent.workouts.find((w) => w.name === name);

  await call('save_workout', plan('A', [today.weekday]));
  await call('save_workout', plan('B', [day(2)]));
  assert.equal((await get('A')).next_date, today.date);
  assert.equal((await get('B')).next_date, at(2));
  await call('start_workout', { workout_name: 'A' });
  await call('finish_workout');
  assert.deepEqual([(await get('A')).next_date, (await get('A')).last_done], [at(7), today.date]);

  const before = await get('B');
  assert.equal((await call('schedule_workout', { workout_name: 'B', weekdays: [day(1), day(3)] })).structuredContent.workout.next_date, at(1));
  const after = await get('B');
  assert.deepEqual([after.id, after.exercises, after.notes], [before.id, before.exercises, before.notes]);
  assert.equal((await call('schedule_workout', { workout_name: 'B', weekdays: [today.weekday] })).isError, true);
  assert.equal((await call('schedule_workout', { workout_name: 'C', weekdays: [] })).isError, true);

  // Two plans put on one day in the app must stay editable in chat
  const user = db.prepare('SELECT id FROM users WHERE username = ?').get('eda').id;
  const { id: _, ...b } = after;
  trainingStore(db, user).saveWorkout({ ...b, next_date: undefined, last_done: undefined, weekdays: [today.weekday] });
  assert.ok(!(await call('save_workout', plan('B', [today.weekday]))).isError);
  await call('schedule_workout', { workout_name: 'B', weekdays: [] });
  assert.equal((await get('B')).next_date, null);
});

test('a one-time link sets a new password, and can sign out every device', async () => {
  const id = createUser(db, 'cem', 'cem-password');
  const appLogin = (password) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'cem', password }) });
  const reset = (o) => fetch(`${base}/reset`, form(o));
  const signedIn = async (token) => (await fetch(`${base}/api/push/key`, { headers: { authorization: `Bearer ${token}` } })).status === 200;
  const { token: device } = await (await appLogin('cem-password')).json();
  const { token: anas } = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ana', password: 'ana-password' }) })).json();

  assert.throws(() => createResetToken(db, 'nobody'));
  assert.throws(() => createResetToken(db)); // more than one user
  assert.equal((await fetch(`${base}/reset?token=wrong`)).status, 400);
  assert.equal((await reset({ token: device, password: 'long-enough-1', again: 'long-enough-1' })).status, 400); // other tokens do not count

  const old = createResetToken(db, 'cem');
  const token = createResetToken(db, 'cem');
  assert.equal((await fetch(`${base}/reset?token=${old}`)).status, 400);
  assert.equal(await signedIn(token), false);
  const page = await fetch(`${base}/reset?token=${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /value="cem" readonly/);
  assert.equal((await reset({ token, password: 'short', again: 'short' })).status, 400);
  assert.equal((await reset({ token, password: 'long-enough-1', again: 'long-enough-2' })).status, 400);
  assert.equal((await reset({ token, password: 'long-enough-1', again: 'long-enough-1' })).status, 200);
  assert.equal((await reset({ token, password: 'long-enough-3', again: 'long-enough-3' })).status, 400);
  assert.equal((await appLogin('cem-password')).status, 401);
  assert.equal((await appLogin('long-enough-1')).status, 200);
  assert.equal(await signedIn(device), true);

  db.prepare("INSERT INTO push_subs (endpoint, user_id, p256dh, auth, lang) VALUES ('https://web.push.apple.com/cem', ?, 'k', 'a', 'en')").run(id);
  assert.equal((await reset({ token: createResetToken(db, 'cem'), password: 'long-enough-4', again: 'long-enough-4', everywhere: '1' })).status, 200);
  assert.equal(await signedIn(device), false);
  assert.equal(await signedIn(anas), true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_subs WHERE user_id = ?').get(id).n, 0);

  const late = createResetToken(db, 'cem');
  db.prepare("UPDATE oauth_tokens SET expires_at = 1 WHERE kind = 'reset'").run();
  assert.equal((await fetch(`${base}/reset?token=${late}`)).status, 400);
});
