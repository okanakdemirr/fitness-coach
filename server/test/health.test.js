// The optional watch connection, against a fake Garmin server. Never touches a real account.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createUser, localTime, openDb, trainingStore } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp.js';
import { createGarmin } from '../src/garmin/client.js';
import { mapDays, utc } from '../src/garmin/map.js';
import { readSets } from '../src/garmin/fit.js';
import { planFile } from '../src/garmin/plan.js';
import { deflateRawSync } from 'node:zlib';
import { addDays } from '../src/health/health.js';
import { agreement, compare, median, performance, rankCorrelation, regularity, sameEffort, trend, usualRange } from '../src/health/analysis.js';

const KEY = `key-${'a'.repeat(40)}`;
const OTHER_KEY = `key-${'b'.repeat(40)}`;
const ALL = ['heart', 'sleep', 'activity', 'stress', 'oxygen'];
const TODAY = localTime('Europe/Istanbul').date;
const at = (date, time) => Date.parse(`${date}T${time}:00+03:00`);
const gmt = (ms) => new Date(ms).toISOString().replace('Z', '');

// ---------- a FIT file like the watch writes ----------
// [category, step, reps, kilograms, seconds]; null for what the watch did not record
// heart: [seconds after the first set, bpm]; every second one carries only the end of its time, as the format allows
function fitFile(sets, { type = 1, starts = [], heart = [] } = {}) {
  const fields = [[0, 4, 0x86], [3, 2, 0x84], [4, 2, 0x84], [5, 1, 0x02], [6, 4, 0x86], [7, 4, 0x84], [11, 2, 0x84]];
  const parts = [Buffer.from([0x40, 0, 0, 225, 0, fields.length, ...fields.flat()])];
  for (const [i, [category, step, reps, kg, seconds]] of sets.entries()) {
    const b = Buffer.alloc(20);
    b.writeUInt32LE((seconds ?? 0) * 1000, 1); b.writeUInt16LE(reps ?? 0xffff, 5); b.writeUInt16LE(kg === null ? 0xffff : kg * 16, 7); b[9] = type;
    b.writeUInt32LE(1100000000 + (starts[i] ?? 0), 10); b.writeUInt16LE(category ?? 0xffff, 14); b.writeUInt16LE(0xffff, 16); b.writeUInt16LE(step ?? 0xffff, 18);
    parts.push(b);
  }
  if (heart.length) parts.push(Buffer.from([0x41, 0, 0, 20, 0, 2, 253, 4, 0x86, 3, 1, 0x02]), Buffer.from([0x42, 0, 0, 20, 0, 1, 3, 1, 0x02]));
  heart.forEach(([after, bpm], i) => {
    const time = Buffer.alloc(4);
    time.writeUInt32LE(1100000000 + after);
    parts.push(i % 2 ? Buffer.from([0x80 | 2 << 5 | time[0] & 31, bpm]) : Buffer.concat([Buffer.from([1]), time, Buffer.from([bpm])]));
  });
  const data = Buffer.concat(parts);
  const head = Buffer.alloc(14);
  head[0] = 14; head.writeUInt32LE(data.length, 4); head.write('.FIT', 8, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(2)]);
}
function zip(name, content) {
  const packed = deflateRawSync(content), n = Buffer.from(name);
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt16LE(n.length, 26);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt16LE(n.length, 28);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(30 + n.length + packed.length, 16);
  return Buffer.concat([local, n, packed, central, n, end]);
}

// ---------- fake Garmin ----------
const garmin = { requests: [], fail: {}, synced: '', tokens: 0, accounts: { [KEY]: 111, [OTHER_KEY]: 222 }, skip: new Set(), hold: null };
// As on a real watch: the warm-up is taken for push-ups, and a short set without a step follows the last one
garmin.sets = [[22, 0, 8, 60, 300], [0, 1, 10, 22.5, 40], [0, 1, null, null, 40], [3, 4, 12, null, 30], [21, null, 8, null, 30], [65534, null, null, null, 9]];
const between = (from, to) => Array.from({ length: (Date.parse(to) - Date.parse(from)) / 864e5 + 1 }, (_, i) => addDays(from, i)).filter((d) => d <= TODAY && !garmin.skip.has(d));
const answers = [
  [/usersummary\/daily$/, (q) => ({ userProfileId: garmin.account, lastSyncTimestampGMT: garmin.synced, calendarDate: q.get('calendarDate') })],
  [/dailysummaries$/, (q) => ({ data: between(q.get('startDate'), q.get('endDate')).map((d) => ({
    calendarDate: d, source: 'garmin', includesWellnessData: true, wellnessChronology: { startTimestampGmt: gmt(at(d, '00:00')), endTimestampGmt: gmt(at(d, '12:00')) },
    movement: { steps: { value: 0, goal: 8000, distanceInMeters: 0 } }, calories: { burnedActive: 300, burnedResting: 1700 }, intensityMinutes: { moderate: 0, vigorous: 0 },
    heartRate: { minValue: 50, maxValue: 120, restingValue: d === TODAY ? 70 : 55 }, stress: { avgLevel: -1 }, bodyBattery: { minValue: 20, maxValue: 90, chargedValue: 60, drainedValue: 55, latestValue: 40 },
    respiration: { avgValue: 14 }, pulseOx: { avgValue: 0 } })) })],
  [/hrv\/daily\/([\d-]+)\/([\d-]+)$/, (_q, m) => ({ hrvSummaries: between(m[1], m[2]).map((d) => ({ calendarDate: d, lastNightAvg: d === TODAY ? 30 : 50, weeklyAvg: 49, status: 'BALANCED', baseline: { balancedLow: 45, balancedUpper: 60 } })) })],
  [/dailySleepSummariesByDate$/, (q) => between(q.get('startDate'), q.get('endDate')).map((d) => ({
    calendarDate: d, sleepTimeSeconds: 27000, deepSleepSeconds: 5400, lightSleepSeconds: 16200, remSleepSeconds: 5400, awakeSleepSeconds: 0, avgHeartRate: 52, averageSpO2Value: 96, avgSleepStress: 14,
    sleepStartTimestampGMT: at(addDays(d, -1), '23:30'), sleepEndTimestampGMT: at(d, '07:00'), sleepScores: { overall: { value: 82, qualifierKey: 'GOOD' } } }))],
  [/maxmet\/daily/, () => []],
  [/search\/activities$/, (q) => (q.get('endDate') === TODAY && q.get('start') === '0' ? [{
    activityId: 987, activityName: 'Strength', activityType: { typeKey: 'strength_training' }, startTimeGMT: new Date(at(TODAY, '10:00')).toISOString().slice(0, 19).replace('T', ' '),
    duration: 3000, elapsedDuration: 3600, averageHR: 110, maxHR: 150, calories: 300, activityTrainingLoad: 60, differenceBodyBattery: -12, hrTimeInZone_1: 600, hrTimeInZone_2: 900, hrTimeInZone_3: 0, hrTimeInZone_4: 0, hrTimeInZone_5: 0 }] : [])],
  [/dailyHeartRate$/, (q) => ({ heartRateValueDescriptors: [{ index: 1, key: 'timestamp' }, { index: 0, key: 'heartrate' }],
    heartRateValues: [[60, at(q.get('date'), '10:00')], [80, at(q.get('date'), '10:02')], [null, at(q.get('date'), '10:04')], [100, at(q.get('date'), '11:30')]] })],
  [/activity\/987\/workouts$/, () => garmin.file ? [] : [{ workoutName: 'Full Body', steps: [
    { stepIndex: 0, intensity: 'WARMUP', durationType: 'TIME' },
    { stepIndex: 1, intensity: 'ACTIVE', durationType: 'REPS', exerciseCategory: 'BENCH_PRESS', exerciseName: 'INCLINE_DUMBBELL_BENCH_PRESS' }, { stepIndex: 2, intensity: 'REST', durationType: 'TIME' },
    { stepIndex: 3, durationType: 'REPEAT_UNTIL_STEPS_CMPLT', durationValue: 1, targetValue: 2 },
    { stepIndex: 4, intensity: 'ACTIVE', durationType: 'REPS', exerciseCategory: 'CARRY', exerciseName: 'FARMERS_CARRY', notes: 'Suitcase walk, slow' }] }]],
  [/files\/activity\/987$/, () => zip('987_ACTIVITY.fit', garmin.file ?? fitFile(garmin.sets))],
  [/heartRateZones\/v2$/, () => [{ sport: 'DEFAULT', zone1Floor: 95, zone2Floor: 114, zone3Floor: 133, zone4Floor: 152, zone5Floor: 171 }]]
];
const jwt = () => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url')}.secret-token-${++garmin.tokens}`;
const fake = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  garmin.requests.push(url.pathname);
  const { authorization: auth = '' } = req.headers;
  if (url.pathname.endsWith('/token')) {
    garmin.account = garmin.accounts[auth.replace('ApiKey ', '')];
    if (!garmin.account) return res.writeHead(401).end();
    return res.end(garmin.token = jwt());
  }
  if (auth !== `Bearer ${garmin.token}`) return res.writeHead(401).end();
  if (garmin.hold) await garmin.hold;
  const failing = Object.keys(garmin.fail).find((k) => url.pathname.includes(k));
  if (failing) return res.writeHead(garmin.fail[failing]).end();
  for (const [path, answer] of answers) {
    const m = path.exec(url.pathname);
    if (m) { const r = answer(url.searchParams, m); return res.end(Buffer.isBuffer(r) ? r : JSON.stringify(r)); }
  }
  res.writeHead(404).end();
});

// ---------- FitCoach ----------
let dir, db, http, base, health, importWorkouts, logs = [], pushed = [];
const users = {};
const listen = async (server) => { server.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); return `http://127.0.0.1:${server.address().port}`; };
const original = { log: console.log, error: console.error };

before(async () => {
  console.log = console.error = (...a) => logs.push(a.join(' '));
  dir = mkdtempSync(join(tmpdir(), 'fitcoach-health-'));
  const url = await listen(fake);
  db = openDb(':memory:');
  http = createServer();
  base = await listen(http);
  const created = createApp(db, base, { send: async (_sub, payload) => { pushed.push(JSON.parse(payload)); }, health: { dir: join(dir, 'keys'), source: { name: 'garmin', title: 'Garmin', open: createGarmin({ baseUrl: url, retryDelays: [1, 1] }) } } });
  ({ health, importWorkouts } = created);
  http.on('request', created.app);
  for (const name of ['ana', 'ben']) users[name] = createUser(db, name, `${name}-password`);
});
after(() => { Object.assign(console, original); for (const s of [http, fake]) { s.close(); s.closeAllConnections(); } rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  for (const u of Object.values(users)) health.disconnect(u, { deleteData: true });
  Object.assign(garmin, { requests: [], fail: {}, synced: gmt(at(TODAY, '08:00')), skip: new Set(), hold: null });
});

const connect = async (name = 'ana', categories = ALL, key = KEY) => {
  await health.connect(users[name], { key, categories, keyExpires: '2030-01-01' });
  await health.idle();
};
async function assistant(name = 'ana') {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([createMcpServer(db, users[name], () => {}, base, health).connect(a), client.connect(b)]);
  return { client, tools: async () => (await client.listTools()).tools.map((t) => t.name), call: async (tool, args = {}) => { const r = await client.callTool({ name: tool, arguments: args }); return r.isError ? { error: r.content[0].text } : r.structuredContent; } };
}
async function app(name = 'ana') {
  const { token } = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: name, password: `${name}-password` }) })).json();
  return async (path, body) => (await fetch(`${base}/api${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) })).json();
}

test('without a watch nothing changes: same tools, same instructions, no request to Garmin', async () => {
  const { client, tools } = await assistant();
  const plain = createMcpServer(db, users.ana, () => {}, base);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const old = new Client({ name: 'test', version: '1' });
  await Promise.all([plain.connect(a), old.connect(b)]);
  assert.deepEqual(await client.listTools(), await old.listTools());
  assert.equal(client.getInstructions(), old.getInstructions());
  assert.equal((await tools()).some((t) => /health|sleep|hrv/.test(t)), false);
  await health.poll();
  const api = await app();
  assert.deepEqual(await api('/health'), { source: 'Garmin', connected: false, days: 0 });
  assert.equal((await api('/health/sync', {})).connected, false);
  assert.equal(garmin.requests.length, 0);
});

test('the one-time page checks the key, connects, and works only once', async () => {
  const api = await app();
  const { url } = await api('/health/link', {});
  const token = new URL(url).searchParams.get('token');
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await page.text(), /OpenAI or Anthropic/);
  const send = (fields) => fetch(`${base}/connect-health`, { method: 'POST', body: new URLSearchParams([['token', token], ['expires', '2030-01-01'], ...fields]) });
  assert.equal((await send([['key', KEY]])).status, 400); // nothing chosen
  const refused = await send([['key', `wrong-${'c'.repeat(40)}`], ['categories', 'sleep']]);
  assert.equal(refused.status, 400);
  const text = await refused.text();
  assert.match(text, /did not accept/);
  assert.equal(text.includes('cccc'), false); // the key is not sent back
  assert.equal((await api('/health')).connected, false);
  assert.equal((await send([['key', KEY], ['categories', 'sleep'], ['categories', 'heart']])).status, 200);
  await health.idle();
  const state = await api('/health');
  assert.deepEqual([state.connected, state.categories, state.days, state.error], [true, ['heart', 'sleep'], 90, null]);
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await send([['key', KEY], ['categories', 'sleep']])).status, 400);
});

test('keys, tokens and values are nowhere in the database, answers or logs; the key file is private', async () => {
  await connect();
  const { call } = await assistant();
  const seen = JSON.stringify([await call('get_health_summary'), await call('get_health_data_freshness'), await (await app())('/health')]);
  const stored = JSON.stringify(['health_sources', 'health_days', 'health_activities', 'health_log'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
  for (const text of [seen, stored, logs.join('\n')]) for (const secret of [KEY, 'secret-token']) assert.equal(text.includes(secret), false);
  assert.equal(/resting_bpm|asleep_min/.test(stored + logs.join('\n')), false);
  const [file] = readdirSync(join(dir, 'keys'));
  assert.equal(statSync(join(dir, 'keys', file)).mode & 0o777, 0o600);
});

test('reads again only when the watch synced, and repeating a sync adds nothing twice', async () => {
  await connect();
  const count = () => db.prepare('SELECT (SELECT COUNT(*) FROM health_days) d, (SELECT COUNT(*) FROM health_activities) a').get();
  assert.deepEqual({ ...count() }, { d: 90, a: 1 });
  garmin.requests = [];
  await health.poll();
  assert.deepEqual(garmin.requests, ['/usersummary-service/usersummary/daily']);
  garmin.synced = gmt(at(TODAY, '09:00'));
  garmin.requests = [];
  await health.poll();
  assert.equal(garmin.requests.filter((p) => p.endsWith('dailysummaries')).length, 1); // the last days, not the history
  assert.deepEqual({ ...count() }, { d: 90, a: 1 });
});

test('missing is null with a reason, never zero; a real zero stays', async () => {
  garmin.skip.add(addDays(TODAY, -2));
  await connect('ana', ['activity', 'stress', 'heart']);
  const { call } = await assistant();
  const day = await call('get_health_summary', { date: addDays(TODAY, -1) });
  assert.equal(day.data.activity.steps, 0);
  assert.equal(day.data.stress, null);
  assert.equal(day.data.sleep, null);
  assert.deepEqual(day.missing.map((m) => [m.what, m.reason]), [['sleep', 'not_permitted'], ['stress', 'not_measured'], ['oxygen', 'not_permitted']]);
  const week = await call('get_hrv');
  assert.deepEqual(week.coverage, { days_expected: 7, days_with_data: 6 });
  assert.deepEqual(week.missing, [{ what: 'hrv', reason: 'not_measured', days: [addDays(TODAY, -2)] }]);
  assert.equal((await call('get_hrv', { from: addDays(TODAY, -95), to: addDays(TODAY, -95) })).missing[0].reason, 'not_fetched');
  assert.ok((await call('get_sleep', { from: TODAY, to: addDays(TODAY, 1) })).error);
  assert.ok((await call('get_sleep', { from: '2020-01-01' })).error);
});

test('a watch that has not synced today says so', async () => {
  garmin.skip.add(TODAY);
  garmin.synced = gmt(at(addDays(TODAY, -1), '22:00'));
  await connect();
  const { call } = await assistant();
  const r = await call('get_sleep', { from: TODAY });
  assert.deepEqual([r.missing[0].reason, r.device_synced_at], ['not_synced', `${addDays(TODAY, -1)}T22:00+03:00`]);
});

test('what was not allowed is never asked for or stored', async () => {
  await connect('ana', ['sleep']);
  assert.equal(garmin.requests.some((p) => /hrv|activities|maxmet/.test(p)), false);
  const { call } = await assistant();
  const { data } = await call('get_sleep', { from: TODAY });
  assert.deepEqual([data.days[0].asleep_min, data.days[0].awake_min, data.days[0].avg_bpm, data.days[0].avg_oxygen_pct], [450, 0, null, null]);
  assert.deepEqual([data.days[0].from, data.days[0].to], [`${addDays(TODAY, -1)}T23:30+03:00`, `${TODAY}T07:00+03:00`]);
  garmin.requests = [];
  const heart = await call('get_heart_rate', { resolution: 'hourly' });
  assert.deepEqual([heart.data.resting_bpm, heart.missing[0].reason, garmin.requests.length], [null, 'not_permitted', 0]);
  assert.ok((await call('get_activity_metrics')).error);
});

test('taking back a category removes its data at once; adding one reads the history again', async () => {
  await connect();
  await health.connect(users.ana, { categories: ['sleep'], keyExpires: '2030-01-01' });
  assert.deepEqual([...health.reader(users.ana).days(TODAY, TODAY).get(TODAY) ? Object.keys(health.reader(users.ana).days(TODAY, TODAY).get(TODAY)) : []].sort(), ['measured', 'sleep']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM health_activities').get().n, 0);
  await health.idle();
  await health.connect(users.ana, { categories: ['sleep', 'heart'], keyExpires: '2030-01-01' });
  await health.idle();
  assert.equal(health.reader(users.ana).days(addDays(TODAY, -89), TODAY).get(addDays(TODAY, -89)).heart.resting_bpm, 55);
});

test('one failing answer keeps the rest, and the gap is filled later', async () => {
  garmin.fail = { 'sleep-service': 500 };
  await connect();
  const { call } = await assistant();
  assert.equal(health.state(users.ana).error, 'partial');
  const s = await call('get_health_summary');
  assert.deepEqual([s.data.heart.resting_bpm, s.data.sleep], [70, null]);
  assert.match(s.problem, /incomplete/);
  garmin.fail = {};
  await health.sync(users.ana);
  assert.deepEqual([health.state(users.ana).error, (await call('get_sleep')).coverage.days_with_data], [null, 7]);
  // A later failure does not erase what is already there
  garmin.fail = { 'sleep-service': 500 };
  garmin.synced = gmt(at(TODAY, '11:00'));
  await health.sync(users.ana);
  assert.equal((await call('get_sleep')).coverage.days_with_data, 7);
});

test('an outage, a full stop or a deleted key: stored data stays, training is not affected, retries slow down', async () => {
  await connect();
  for (const [fail, code] of [[{ usersummary: 503 }, 'unavailable'], [{ usersummary: 429 }, 'limited']]) {
    garmin.fail = fail;
    await health.sync(users.ana);
    assert.equal(health.state(users.ana).error, code);
  }
  garmin.requests = [];
  await health.poll(); // waits before the next try
  assert.equal(garmin.requests.length, 0);
  const { call } = await assistant();
  assert.equal((await call('get_heart_rate')).data.resting_bpm, 70);
  const store = trainingStore(db, users.ana);
  store.saveWorkout({ name: 'Push', weekdays: [], exercises: [{ name: 'Bench', sets: 1, reps_min: 5, reps_max: 5 }] });
  assert.ok(!(await call('start_workout', { workout_name: 'Push' })).error);
  assert.ok(!(await call('finish_workout')).error);
  garmin.fail = {};
  garmin.token = 'expired';
  await health.sync(users.ana); // a new access token is fetched without help
  assert.equal(health.state(users.ana).error, null);
  delete garmin.accounts[KEY];
  garmin.token = 'expired';
  await health.sync(users.ana);
  assert.equal(health.state(users.ana).error, 'rejected');
  assert.match((await call('get_heart_rate', { resolution: 'hourly' })).error, /new key/);
  garmin.accounts[KEY] = 111;
});

test('disconnecting keeps or deletes; deleted data cannot be read even from an old copy', async () => {
  await connect();
  const copy = db.prepare('SELECT date, sealed FROM health_days LIMIT 1').get();
  const api = await app();
  assert.deepEqual((({ connected, days }) => [connected, days])(await api('/health/disconnect', { delete_data: false })), [false, 90]);
  assert.equal((await (await assistant()).tools()).includes('get_sleep'), false);
  garmin.requests = [];
  await health.poll();
  assert.equal(garmin.requests.length, 0);
  await assert.rejects(health.connect(users.ana, { categories: ALL }), { code: 'no_key' });
  assert.equal((await api('/health/disconnect', { delete_data: true })).days, 0);
  assert.deepEqual(readdirSync(join(dir, 'keys')), []);
  await connect(); // a new encryption key
  db.prepare('UPDATE health_days SET sealed = ? WHERE date = ?').run(copy.sealed, copy.date);
  assert.throws(() => health.reader(users.ana).days(copy.date, copy.date));
});

test('disconnecting during a sync stores nothing afterwards', async () => {
  let release;
  await connect();
  garmin.synced = gmt(at(TODAY, '10:00'));
  garmin.hold = new Promise((r) => { release = r; });
  const under = health.sync(users.ana);
  await new Promise((r) => setTimeout(r, 30));
  health.disconnect(users.ana, { deleteData: true });
  release();
  await under;
  assert.equal(db.prepare('SELECT COUNT(*) n FROM health_days').get().n, 0);
  assert.deepEqual(health.state(users.ana), { source: 'Garmin', connected: false, days: 0 });
});

test('people stay separate, and another account never mixes with the old one', async () => {
  await connect('ana');
  assert.equal((await (await assistant('ben')).tools()).includes('get_sleep'), false);
  assert.equal((await (await app('ben'))('/health')).days, 0);
  health.disconnect(users.ana);
  garmin.skip = new Set(between(addDays(TODAY, -89), addDays(TODAY, -10)));
  await connect('ana', ALL, OTHER_KEY);
  assert.equal(health.state(users.ana).days, 10);
});

test('activities: zones, the heart rate during it, and the FitCoach workout at the same time', async () => {
  await connect();
  trainingStore(db, users.ana).sync({ since: 0, workouts: [], sessions: [{ id: 's1', name: 'Full Body', date: TODAY, started_at: new Date(at(TODAY, '10:05')).toISOString(), ended_at: new Date(at(TODAY, '10:55')).toISOString(), exercises: [] }] });
  const { call } = await assistant();
  const { data } = await call('get_activity_metrics');
  assert.equal(data.total, 1);
  const [a] = data.activities;
  assert.deepEqual([a.id, a.zone_minutes, a.fitcoach_workout?.name, a.started_at], ['987', [10, 15, 0, 0, 0], 'Full Body', `${TODAY}T10:00+03:00`]);
  const one = (await call('get_activity_metrics', { activity_id: '987' })).data;
  assert.deepEqual(one.heart_rate.points, [[0, 60], [2, 80]]);
  assert.equal(one.zone_lower_limits_bpm[0], 95);
  assert.deepEqual((await call('get_heart_rate', { resolution: 'hourly' })).data.hours, [{ hour: '10:00', avg: 70, min: 60, max: 80 }, { hour: '11:00', avg: 100, min: 100, max: 100 }]);
});

test('recovery compares with the person\'s own days and gives no score; every tool answers', async () => {
  await connect();
  const { call, tools } = await assistant();
  const { data } = await call('get_recovery_status');
  const state = Object.fromEntries(data.signals.map((s) => [s.signal, s.state]));
  assert.deepEqual(state, { hrv: 'lower_than_usual', resting_heart_rate: 'higher_than_usual', sleep_duration: 'usual', sleep_score: 'usual', body_battery_high: 'usual', training_load_7_days: 'unknown' });
  const trends = (await call('get_health_trends', { days: 90, metrics: ['steps', 'stress', 'hrv'] })).data.metrics;
  assert.deepEqual(trends.map((m) => m.direction), ['steady', 'unknown', 'steady']);
  const added = (await tools()).filter((t) => /^get_(health|heart|hrv|sleep|body_battery|stress|daily|recovery|activity|training)/.test(t));
  assert.equal(added.length, 12);
  assert.deepEqual(data.reading, { result: 'several_signs', signs_of_strain: ['hrv', 'resting_heart_rate'], signals_known: 3 });
  assert.deepEqual(data.recorded_on_watch.map((a) => a.name), ['Strength']);
  for (const t of added) assert.ok(!(await call(t)).error, t);
});

test('insights: nights around training, workouts against sleep, heart rate at the same effort', async () => {
  const id = users.ana;
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  const store = trainingStore(db, id);
  const session = (n, extra) => ({ id: `i${n}`, name: 'A', date: addDays(TODAY, -2 * n), started_at: new Date(at(addDays(TODAY, -2 * n), '09:30')).toISOString(), ended_at: new Date(at(addDays(TODAY, -2 * n), '10:20')).toISOString(),
    exercises: [{ name: 'Bench', type: 'reps', logged: [{ set: 1, weight_kg: 40, reps: 10 }] }], ...extra });
  store.sync({ since: 0, workouts: [], sessions: Array.from({ length: 16 }, (_, i) => session(i + 1)) });
  // The end of a timed set, as the fake heart rate has points at 10:00 and 10:02
  for (let n = 1; n <= 6; n++) db.prepare('UPDATE sessions SET set_times = ? WHERE id = ?').run(JSON.stringify([{ exercise: 'Walk', set: 1, seconds: 600, at: at(addDays(TODAY, -2 * n), '10:03') }]), `i${n}`);
  await connect();
  const { call } = await assistant();
  const { data } = await call('get_training_insights');
  assert.equal(data.workouts, 16);
  assert.deepEqual(data.around_training.map((m) => [m.metric, m.after_training_days.median_change]), [['hrv', 0], ['resting_heart_rate', 0], ['sleep_duration', 0]]);
  assert.deepEqual(data.performance_and_recovery.relations.map((r) => [r.workouts, r.relation]), [[13, 'none_seen'], [13, 'none_seen'], [13, 'none_seen']]);
  const [walk] = data.fitness.same_effort;
  assert.deepEqual([walk.times, walk.heart_rate[0].avg_bpm, walk.direction], [6, 70, 'steady']);
  assert.deepEqual((await (await app())('/health/efforts')).efforts, data.fitness.same_effort);
  assert.deepEqual((await (await app('ben'))('/health/efforts')).efforts, []);
  assert.deepEqual((await call('get_sleep')).data.regularity, { nights: 7, bedtime: { median_time: '23:30', usual_shift_min: 0 }, wake_time: { median_time: '07:00', usual_shift_min: 0 } });
  // Without the heart category nothing is measured or kept
  await health.connect(id, { categories: ['sleep'], keyExpires: '2030-01-01' });
  await health.idle();
  const less = (await (await assistant()).call('get_training_insights')).data;
  assert.deepEqual([less.fitness.same_effort, less.around_training[0].reason], [[], 'not_permitted']);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
});

test('a workout recorded only on the watch is added once, with the sets as they were', async () => {
  const id = users.ana;
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  const store = trainingStore(db, id);
  const plan = (name, sets) => ({ name, type: 'reps', uses_weight: true, sets, reps_min: 8, reps_max: 10, rest_seconds: 60 });
  store.saveWorkout({ name: 'Full body', weekdays: [], exercises: [{ name: 'Isınma', type: 'timed', sets: 1, duration_seconds: 300 }, plan('Incline Dumbbell Press', 3), plan('Suitcase Walk', 1), plan('Leg Press', 2)] });
  await connect();
  const { call } = await assistant();
  assert.equal((await call('get_activity_metrics')).data.activities[0].can_be_added, true);
  const api = await app();
  assert.deepEqual((await api('/health/workouts')).workouts.map((w) => [w.id, w.date, w.minutes]), [['987', TODAY, 60]]);

  const shown = await call('add_watch_workout', { activity_id: '987' });
  assert.deepEqual([shown.saved, store.history(5).length], [false, 0]);
  assert.deepEqual(shown.exercises, [
    { name: 'Isınma', sets: 1, logged: [{ set: 1, duration_seconds: 300 }] },
    { name: 'Incline Dumbbell Press', sets: 3, logged: [{ set: 1, weight_kg: 22.5, reps: 10 }] }, // the second set had no reps
    { name: 'Suitcase Walk', sets: 1, logged: [{ set: 1, reps: 12 }] },
    { name: 'Pull up', sets: 1, logged: [{ set: 1, reps: 8 }] },
    { name: 'Leg Press', sets: 2, logged: [] }
  ]);
  assert.deepEqual([shown.not_in_plan, shown.skipped, shown.sets_without_reps, shown.plan_differences], [['Pull up'], ['Leg Press'], 1, ['Incline Dumbbell Press: 2 sets on the watch, 3 in FitCoach']]);

  // The user knows what the watch missed
  const told = await call('add_watch_workout', { activity_id: '987', told_by_user: [{ exercise: 'incline dumbbell press', set: 2, reps: 9, weight_kg: 20 }] });
  assert.deepEqual([told.exercises[1].logged[1], told.sets_without_reps], [{ set: 2, weight_kg: 20, reps: 9 }, 0]);
  assert.match((await call('add_watch_workout', { activity_id: '987', told_by_user: [{ exercise: 'Leg Press', set: 1, reps: 9 }] })).error, /has no set 1/);

  // While the same workout is still open in FitCoach nothing is added
  store.startSession(store.getWorkout('Full body'));
  db.prepare('UPDATE sessions SET started_at = ? WHERE user_id = ?').run(new Date(at(TODAY, '10:00')).toISOString(), id);
  assert.match((await call('add_watch_workout', { activity_id: '987', save: true })).error, /still in progress/);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);

  assert.equal((await api('/health/workouts', { activity_id: '987', save: true })).session.name, 'Full body');
  const [saved] = store.history(5);
  assert.deepEqual([saved.date, saved.workout_id, store.history(5).length], [TODAY, store.getWorkout('Full body').id, 1]);
  assert.equal(/bpm|kcal/.test(JSON.stringify(saved)), false);
  assert.match((await call('add_watch_workout', { activity_id: '987', save: true })).error, /Already in FitCoach/);
  assert.deepEqual((await api('/health/workouts')).workouts, []);
  assert.deepEqual((await api(`/health/during/${saved.id}`)).watch, { recorded: true, avg_bpm: 110, max_bpm: 150, kcal: 300, zone_minutes: [10, 15, 0, 0, 0] });

  // Someone else sees and changes nothing
  const other = await app('ben');
  assert.deepEqual([(await other('/health/workouts')).workouts, (await other(`/health/during/${saved.id}`)).watch], [[], null]);
  assert.equal((await other('/health/workouts', { activity_id: '987', save: true })).session, undefined);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  garmin.fail = { 'download-service': 503 };
  assert.match((await call('add_watch_workout', { activity_id: '987' })).error, /cannot be reached/);
});

test('the heart rate during each exercise, only for its owner and with permission', async () => {
  const id = users.ana;
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  const store = trainingStore(db, id);
  const e = (name, type = 'reps') => ({ name, type, sets: 1, uses_weight: false, logged: [] });
  const time = (t) => new Date(at(TODAY, t)).toISOString();
  store.addFinished({ id: 'hr1', name: 'Mine', date: TODAY, started_at: time('10:00'), ended_at: time('11:00'), exercises: [e('Isınma', 'timed'), e('Bench Press'), e('Pull Up'), e('Squat')] });
  const range = (from, to, bpm) => Array.from({ length: (to - from) / 5 }, (_, i) => [from + i * 5, bpm]);
  // Two bench sets, the first with a late peak; the pull-ups follow at once and the heart rate is missing there
  garmin.file = fitFile([[31, 0, null, null, 100], [0, 1, 10, 20, 40], [0, 1, 10, 20, 40], [21, null, 8, null, 30]], {
    starts: [0, 100, 200, 240], heart: [...range(0, 100, 90), ...range(100, 140, 100), [140, 130], [170, 170], ...range(200, 240, 120), [240, 180]]
  });
  try {
    await connect();
    const mine = await app();
    // What follows the warm-up at once belongs to the next exercise
    const expected = [{ name: 'Isınma', avg_bpm: 90, max_bpm: 90, sets_measured: 1 }, { name: 'Bench Press', avg_bpm: 110, max_bpm: 130, sets_measured: 2 }];
    assert.deepEqual((await mine('/health/during/hr1/exercises')).exercises, expected);
    assert.deepEqual((await (await app('ben'))('/health/during/hr1/exercises')).exercises, []);
    assert.deepEqual((await mine('/health/during/none/exercises')).exercises, []);
    const { call } = await assistant();
    assert.deepEqual((await call('get_activity_metrics', { activity_id: '987' })).data.heart_rate_by_exercise, expected);
    assert.equal(/bpm/.test(JSON.stringify(store.history(5))), false);

    garmin.fail = { 'download-service': 404 };
    assert.deepEqual((await mine('/health/during/hr1/exercises')).exercises, []);
    garmin.fail = {};
    await health.connect(id, { categories: ['activity'], keyExpires: '2030-01-01' });
    await health.idle();
    const before = importedFiles();
    assert.deepEqual((await mine('/health/during/hr1/exercises')).exercises, []);
    assert.equal(importedFiles(), before);
  } finally {
    garmin.file = null;
    garmin.fail = {};
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
});

test('the same timed work is compared until its numbers in the plan change', () => {
  const session = (date, note) => ({ date, exercises: [{ name: 'Walk', note }] });
  const bpm = [150, 148, 146, 140, 139, 138];
  const efforts = [{ date: '2030-01-01', exercise: 'Walk', minutes: 10, avg_bpm: 120 }, ...bpm.map((b, i) => ({ date: `2030-01-0${i + 2}`, exercise: 'Walk', minutes: 10, avg_bpm: b }))];
  const [now, before] = sameEffort(efforts, [session('2030-01-01', '4% at 5 km/h'), ...bpm.map((_, i) => session(`2030-01-0${i + 2}`, i ? '6%, 5 km/h' : 'Walk at 6% and 5 km/h'))]);
  assert.deepEqual([now.times, now.change_bpm, now.direction], [6, -9, 'lower_heart_rate']);
  assert.deepEqual([before.times, before.direction], [1, 'unknown']);
});

const importedFiles = () => garmin.requests.filter((r) => r.includes('download-service')).length;
test('a workout started from the FitCoach app on the watch comes back under its own names', async () => {
  const id = users.ana;
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  const store = trainingStore(db, id);
  const e = (name, sets) => ({ name, type: 'reps', uses_weight: true, sets, reps_min: 8, reps_max: 10, rest_seconds: 60 });
  store.saveWorkout({ name: 'From FitCoach', weekdays: [], exercises: [{ name: 'Isınma', type: 'timed', sets: 1, duration_seconds: 300 }, e('Rope Triceps Pushdown', 2), e('Özel hareket', 1), { name: 'Eğimli yürüyüş', type: 'timed', sets: 1, duration_seconds: 600 }] });
  // The watch writes the workout it followed and the sets into one file; steps 0, 2, 5 and 7 are exercises
  const plan = planFile(store.getWorkout('From FitCoach')), sets = fitFile([[null, 0, null, null, 300], [30, 2, 10, 20, 40], [30, 2, 9, 20, 40], [65534, 5, 12, null, 30], [32, 7, null, null, 600]]);
  const body = Buffer.concat([plan.subarray(14, -2), sets.subarray(14, -2)]), head = Buffer.from(plan.subarray(0, 14));
  head.writeUInt32LE(body.length, 4);
  garmin.file = Buffer.concat([head, body, Buffer.alloc(2)]);
  try {
    await connect();
    const { call } = await assistant();
    const shown = await call('add_watch_workout', { activity_id: '987' });
    assert.deepEqual([shown.fitcoach_plan, shown.not_in_plan, shown.skipped, shown.plan_differences], ['From FitCoach', [], [], []]);
    assert.deepEqual(shown.exercises.map((x) => [x.name, x.logged]), [
      ['Isınma', [{ set: 1, duration_seconds: 300 }]], ['Rope Triceps Pushdown', [{ set: 1, weight_kg: 20, reps: 10 }, { set: 2, weight_kg: 20, reps: 9 }]],
      ['Özel hareket', [{ set: 1, reps: 12 }]], ['Eğimli yürüyüş', [{ set: 1, duration_seconds: 600 }]]
    ]);

    // It follows a FitCoach plan, so the next round adds it and tells the phone, once
    pushed = [];
    db.prepare("INSERT INTO push_subs (endpoint, user_id, p256dh, auth, lang) VALUES ('https://web.push.apple.com/x', ?, 'a', 'b', 'tr')").run(id);
    store.startSession(store.getWorkout('From FitCoach'));
    db.prepare('UPDATE sessions SET started_at = ? WHERE user_id = ?').run(new Date(at(TODAY, '10:30')).toISOString(), id);
    await health.poll(importWorkouts);
    assert.equal(pushed.length, 0); // the same workout is still open in FitCoach
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    await health.poll(importWorkouts);
    await health.poll(importWorkouts);
    assert.deepEqual(store.history(5).map((s) => [s.id, s.name]), [['watch-987', 'From FitCoach']]);
    // The end of the timed sets is kept, to follow the heart rate of the walk
    assert.deepEqual(store.timedSets(TODAY, TODAY).map((t) => [t.exercise, t.seconds, t.at]), [['Isınma', 300, (631065600 + 1100000000 + 300) * 1000], ['Eğimli yürüyüş', 600, (631065600 + 1100000000 + 600) * 1000]]);
    assert.deepEqual(pushed.map((p) => [p.title, p.body]), [['⌚ From FitCoach geçmişe eklendi', 'Saatinden 5 set geldi.']]);

    // Deleted by the user: it does not come back by itself
    store.sync({ since: 1e9, workouts: [], sessions: [{ id: 'watch-987', deleted: true }] });
    await health.poll(importWorkouts);
    assert.deepEqual([store.history(5).length, pushed.length], [0, 1]);

    // Not one of the plans: it waits for the user, and its file is read only once
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    store.deleteWorkout('From FitCoach');
    garmin.requests = [];
    await health.poll(importWorkouts);
    await health.poll(importWorkouts);
    assert.deepEqual([store.history(5).length, importedFiles()], [0, 1]);
    assert.equal((await (await app())('/health/workouts')).workouts.length, 1);
  } finally {
    garmin.file = null;
    db.prepare('DELETE FROM push_subs WHERE user_id = ?').run(id);
  }
});

test('reading activity files: single sets, rests left out, damaged files refused', () => {
  const file = fitFile([[0, 1, 10, 22.5, 40], [0, 1, null, null, 40]]);
  assert.deepEqual(readSets(file).map((s) => [s.category, s.step, s.reps, s.weight_kg, s.seconds]), [[0, 1, 10, 22.5, 40], [0, 1, null, null, 40]]);
  assert.deepEqual(readSets(zip('a.fit', file)), readSets(file));
  assert.deepEqual(readSets(fitFile([[0, 1, 10, 20, 40]], { type: 0 })), []);
  assert.throws(() => readSets(Buffer.from('not an activity file')));
  assert.throws(() => readSets(zip('a.txt', file)));
});

test('one sign of strain is not enough, and sleep counts once', () => {
  const s = (signal, state) => ({ signal, state });
  const result = (...list) => agreement(list).result;
  assert.equal(result(s('hrv', 'lower_than_usual'), s('resting_heart_rate', 'usual')), 'one_sign');
  assert.equal(result(s('sleep_duration', 'lower_than_usual'), s('sleep_score', 'lower_than_usual'), s('hrv', 'usual')), 'one_sign');
  assert.equal(result(s('sleep_score', 'lower_than_usual'), s('hrv', 'unknown'), s('body_battery_high', 'lower_than_usual')), 'not_enough_data');
  assert.equal(result(s('sleep_score', 'lower_than_usual'), s('training_load_7_days', 'higher_than_usual')), 'several_signs');
  assert.equal(result(s('sleep_score', 'usual'), s('hrv', 'higher_than_usual')), 'as_usual');
});

test('the server remembers when a timed set ended, without showing it to devices', () => {
  const id = createUser(db, 'eve', 'eve-password');
  const store = trainingStore(db, id);
  const walk = { name: 'Walk', type: 'timed', sets: 1, duration_seconds: 600 };
  store.saveWorkout({ name: 'W', weekdays: [], exercises: [walk, { ...walk, name: 'Bike' }] });
  const timed = () => store.timedSets(TODAY, TODAY).map((t) => t.exercise);
  const s = store.startSession(store.getWorkout('W'));
  const ends = Date.now() - 60000;
  store.setTimer(s.exercises[0], 1, { ends_at: ends });
  store.updateSession(s);
  // A phone sends the logged set later: the timer still tells when it ended
  const rev = store.sync({ since: 0, workouts: [], sessions: [] }).rev;
  const { timers, ...first } = s.exercises[0];
  const done = { ...s, exercises: [{ ...first, logged: [{ set: 1, duration_seconds: 600 }] }, s.exercises[1]] };
  const answer = store.sync({ since: rev, workouts: [], sessions: [done] });
  assert.equal(JSON.stringify(answer).includes('set_times'), false);
  store.finishSession(store.activeSession());
  assert.deepEqual(timed(), ['Walk']);
  assert.equal(store.timedSets(TODAY, TODAY)[0].at, ends);
  // Everything at once and no timers: the end is unknown
  const t = store.startSession(store.getWorkout('W'));
  store.updateSession({ ...t, exercises: t.exercises.map((e) => ({ ...e, logged: [{ set: 1, duration_seconds: 600 }] })) });
  store.finishSession(store.activeSession());
  assert.equal(timed().length, 1);
});

test('old days are deleted after 400 days', async () => {
  await connect();
  db.prepare('UPDATE health_days SET date = ? WHERE date = ?').run(addDays(TODAY, -401), addDays(TODAY, -89));
  health.cleanup();
  assert.equal(health.state(users.ana).days, 89);
});

test('calculations: medians, odd days, too little history', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(usualRange(Array(13).fill(50), 2), null);
  const usual = usualRange([...Array(13).fill(50), 200], 2);
  assert.deepEqual([usual.low, usual.high], [48, 52]);
  assert.deepEqual([compare(null, usual), compare(50, null), compare(47, usual)], ['unknown', 'unknown', 'lower_than_usual']);
  assert.equal(trend([1, null, null, null, 5, 6, 7], Array(7).fill(1), 1).direction, 'unknown');
  assert.equal(regularity(Array(6).fill(700)), null);
  assert.deepEqual(regularity([690, 690, 690, 700, 720, 750, 750]), { median: 700, usual_shift_min: 10 });
  assert.equal(rankCorrelation([[1, 10], [2, 20], [3, 30]]), 1);
  assert.equal(rankCorrelation([[1, 5], [2, 5]]), null);
  const workout = (name, kg) => ({ name, date: 'd', exercises: [{ name: 'Bench', logged: [{ set: 1, weight_kg: kg, reps: 0 }, { set: 2, weight_kg: kg, reps: 10 }] }] });
  // A light plan is never compared with a heavy one
  assert.deepEqual(performance([...Array(3).fill(workout('A', 40)), workout('Light', 20), workout('A', 44)]).map((p) => p.percent), [null, null, null, null, 10]);
  assert.equal(trend(Array(7).fill(10), Array(7).fill(5), 2).direction, 'up');
});

test('reading Garmin\'s formats', () => {
  assert.equal(utc('2026-12-23 07:10:00'), '2026-12-23T07:10:00.000Z');
  assert.equal(utc('2026-12-23T07:10:00.0'), '2026-12-23T07:10:00.000Z');
  assert.equal(utc(null), null);
  const days = mapDays({ sleep: [{ calendarDate: '2026-01-01', sleepTimeSeconds: 0 }], hrv: [{ calendarDate: '2026-01-01', status: 'NONE' }] });
  assert.equal(days.size, 0);
});
