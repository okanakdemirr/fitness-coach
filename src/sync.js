// Keeps everything the app stores (except this device's account and timers) in step with the FitCoach server.
// localStorage stays the source the app reads; it works offline and catches up later.
// Changes are found by comparing each record with a hash of what the server last had,
// so no other code has to report its edits.
import { isDemo } from './storage.js';
import { store, sortWorkouts, DEFAULT_SETTINGS } from './store.js';
import { globalTimer } from './globalTimer.js';
import {
  toServerPlan, fromServerPlan, toServerSession, fromServerSession, mergeSession, hash,
  RECORD_KINDS, toRecord, settingsRecord
} from './syncFormat.js';

const BUILT_IN = import.meta.env?.VITE_API_URL || '';
// Devices signed in before the app asked for an address used this server. Goes away with the move to the new web address.
const BEFORE_ADDRESSES = BUILT_IN || 'https://fitcoach.tail08d4b8.ts.net';
const SYNCED_KEYS = new Set(['workouts', 'templates', 'activeWorkout', 'restEndsAt', 'bodyStats', 'customExercises', 'reminders', 'workoutReminder', 'coachNotes', 'settings', 'height']);
const POLL_ACTIVE = 8000;
const POLL_IDLE = 60000;

let timer = null;
let running = null;
let failures = 0;
let applying = false;
let status = 'idle'; // idle | syncing | offline

export const account = () => store.get('account', null);
export const isSignedIn = () => Boolean(account()?.token);
export const syncStatus = () => status;
export const serverUrl = () => store.get('server', null) || BUILT_IN;

// What someone typed, as an origin such as https://fit.example.com, or null. Passwords only travel over https.
export function parseServer(text) {
  const typed = text.trim();
  const local = /^(https?:\/\/)?localhost(:|\/|$)/i.test(typed);
  const full = /^[a-z]+:\/\//i.test(typed) ? typed : `${local ? 'http' : 'https'}://${typed}`;
  if (!URL.canParse(full)) return null;
  const { protocol, origin, hostname, username } = new URL(full);
  return !username && (protocol === 'https:' || (protocol === 'http:' && hostname === 'localhost')) ? origin : null;
}

// Runs before the first page is drawn, since pages already ask the server for things
export function keepOldServer() {
  if (!store.get('server', null) && (account() || store.get('sync', null))) store.set('server', BEFORE_ADDRESSES);
}

const KINDS = Object.keys(RECORD_KINDS).join();
const emptyState = (userId) => ({ userId, kinds: KINDS, rev: -1, plans: {}, sessions: {}, records: {}, base: null });
const loadState = () => {
  const state = store.get('sync', null) || emptyState(account()?.user.id);
  if (state.kinds === KINDS) return state;
  // Synced by a version that did not know some kinds and skipped them: ask for everything once more
  const known = (state.kinds || 'weight,exercise,reminder').split(',');
  const records = Object.fromEntries(Object.entries(state.records || {}).filter(([id]) => {
    const kind = id.split(':')[0];
    return !RECORD_KINDS[kind] || known.includes(kind);
  }));
  return { ...state, kinds: KINDS, records, rev: -1 };
};

const emit = (detail) => window.dispatchEvent(new CustomEvent('fitcoach:sync', { detail }));

export async function api(path, body, { keepalive = false, method = 'POST', server = serverUrl() } = {}) {
  if (isDemo) throw new Error('The demo never contacts a server');
  const token = server === serverUrl() && account()?.token;
  const res = await fetch(`${server}/api${path}`, {
    method,
    keepalive,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    ...(method === 'POST' && { body: JSON.stringify(body || {}) }),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) {
    // 409 comes with a sentence for the user
    const text = res.status === 409 ? (await res.json().catch(() => null))?.error : null;
    throw Object.assign(new Error(text || `HTTP ${res.status}`), { status: res.status });
  }
  return res.json();
}

// ===== ACCOUNT =====

export async function signIn(username, password, server = serverUrl()) {
  const { token, user } = await api('/login', { username, password }, { server });
  if (!token || !user?.id) throw Object.assign(new Error('Not a FitCoach server'), { status: 404 });
  return { token, user, server };
}

// True when this device holds data that was synced with a different account
export const belongsToOther = (user) => {
  const owner = store.get('sync', null)?.userId;
  return Boolean(owner && owner !== user.id);
};

export function startSession({ token, user, server }, { replaceData = false } = {}) {
  applying = true;
  if (replaceData) store.clearAll();
  if (replaceData || !store.get('sync', null)) store.set('sync', emptyState(user.id));
  store.set('server', server);
  store.set('account', { token, user });
  applying = false;
  failures = 0;
  return syncNow();
}

export async function signOut() {
  try { await api('/logout'); } catch { /* offline: the token is dropped here anyway */ }
  store.remove('account');
  clearTimeout(timer);
  status = 'idle';
}

// ===== SYNC =====

const readable = (key) => Array.isArray(store.get(key, null));

function localRecords() {
  const unit = store.getSettings().weightUnit;
  const records = Object.entries(RECORD_KINDS).flatMap(([kind, { list }]) =>
    (readable(list) ? store.get(list) : []).map(item => toRecord(kind, item, unit)));
  const height = store.get('height');
  if (height) records.push({ id: 'profile', data: { height_cm: height } });
  if (store.get('settings')) records.push(settingsRecord(store.getSettings(), DEFAULT_SETTINGS));
  return new Map(records.map(r => [r.id, r]));
}

function collect(state) {
  const unit = store.getSettings().weightUnit;
  const active = store.getActiveWorkout();
  const plans = new Map(store.getTemplates().map(t => [t.id, toServerPlan(t)]));
  const sessions = new Map(store.getWorkouts().map(w => [w.id, toServerSession(w, unit)]));
  if (active) sessions.set(active.id, toServerSession(active, unit, store.get('restEndsAt', 0)));

  // A missing or unreadable list must never look like "the user deleted everything"
  const diff = (current, known, canDelete) => {
    const changed = [...current.values()].filter(r => known[r.id] !== hash(r));
    const deleted = canDelete ? Object.keys(known).filter(id => !current.has(id) && (canDelete === true || canDelete(id))).map(id => ({ id, deleted: true })) : [];
    return [...changed, ...deleted];
  };
  return {
    plans: diff(plans, state.plans, readable('templates')),
    sessions: diff(sessions, state.sessions, readable('workouts')),
    records: diff(localRecords(), state.records, (id) => {
      const kind = RECORD_KINDS[id.split(':')[0]];
      return kind ? readable(kind.list) : id === 'profile';
    })
  };
}

// Applies weights, own exercises, reminders, coach notes, height and settings from the server
function applyRecords(state, incoming, firstSync) {
  const local = localRecords();
  const changedKinds = new Set();
  for (const r of incoming) {
    const [kind] = r.id.split(':');
    const key = r.id.slice(kind.length + 1);
    const mine = local.get(r.id);
    const known = state.records[r.id];
    // On the first sync of a device, what is already on the account wins
    const dirty = mine ? (known ? known !== hash(mine) : !firstSync) : Boolean(known);
    if (r.deleted) {
      delete state.records[r.id];
      if (mine && !dirty) { local.delete(r.id); changedKinds.add(kind); }
      continue;
    }
    // Through the app's own format and back, so the hash matches what this device will compute
    const spec = RECORD_KINDS[kind];
    const unit = store.getSettings().weightUnit;
    const next = spec ? toRecord(kind, spec.fromServer(r.data, key, unit), unit)
      : kind === 'settings' ? settingsRecord(r.data, DEFAULT_SETTINGS)
      : { id: r.id, data: { height_cm: r.data.height_cm } };
    state.records[r.id] = hash(next);
    if (dirty || (mine && hash(mine) === hash(next))) continue;
    local.set(r.id, next);
    changedKinds.add(kind);
  }

  if (changedKinds.has('settings')) {
    store.set('settings', { ...store.getSettings(), ...local.get('settings').data });
  }
  if (changedKinds.has('profile')) store.set('height', local.get('profile')?.data.height_cm ?? null);
  const unit = store.getSettings().weightUnit;
  for (const [kind, { list, fromServer }] of Object.entries(RECORD_KINDS)) {
    if (!changedKinds.has(kind)) continue;
    const items = [...local.values()].filter(r => r.id.startsWith(`${kind}:`))
      .map(r => fromServer(r.data, r.id.slice(kind.length + 1), unit));
    if (kind === 'weight') items.sort((a, b) => b.date.localeCompare(a.date));
    store.set(list, items);
  }
  return changedKinds.size > 0;
}

function apply(res, sent, firstSync) {
  const state = loadState();
  applying = true;
  const failed = new Set(res.conflicts);
  const before = { active: store.getActiveWorkout(), rest: store.get('restEndsAt', 0) };
  let changed = false;

  // What the server accepted (or can never accept) counts as known from now on
  const confirm = (known, records) => {
    for (const r of records) {
      if (failed.has(r.id)) continue;
      if (r.deleted) delete known[r.id]; else known[r.id] = hash(r);
    }
  };
  confirm(state.plans, sent.plans);
  confirm(state.sessions, sent.sessions);
  confirm(state.records, sent.records);
  const recordsChanged = applyRecords(state, res.records || [], firstSync);
  // Read after the records, which can change the own exercises
  const unit = store.getSettings().weightUnit;
  const custom = store.getCustomExercises();
  const sentActive = sent.sessions.find(s => !s.deleted && !s.ended_at && !failed.has(s.id));
  if (sentActive) state.base = sentActive;

  // --- Templates ---
  const templates = new Map(store.getTemplates().map(t => [t.id, t]));
  for (const p of res.workouts) {
    const local = templates.get(p.id);
    const known = state.plans[p.id];
    const dirty = local ? known !== hash(toServerPlan(local)) : Boolean(known);
    if (p.deleted) {
      if (local && !dirty) { templates.delete(p.id); changed = true; }
      delete state.plans[p.id];
      continue;
    }
    const incoming = fromServerPlan(p, custom);
    const incomingHash = hash(toServerPlan(incoming));
    state.plans[p.id] = incomingHash;
    if (dirty) continue; // this device's edit wins and is sent next
    if (!local || hash(toServerPlan(local)) !== incomingHash) {
      templates.set(p.id, incoming);
      changed = true;
    }
  }

  // --- Workouts: ended ones first, so a new active one finds the slot free ---
  const workouts = new Map(store.getWorkouts().map(w => [w.id, w]));
  let active = before.active;
  let rest = before.rest;
  const incoming = [...res.sessions].sort((a, b) => Number(!a.deleted && !a.ended_at) - Number(!b.deleted && !b.ended_at));
  for (const s of incoming) {
    const isActive = active?.id === s.id;
    const local = isActive ? active : workouts.get(s.id);
    const known = state.sessions[s.id];
    const localRecord = local && toServerSession(local, unit, isActive ? rest : 0);
    const dirty = local ? known !== hash(localRecord) : Boolean(known);

    if (s.deleted) {
      if (isActive) { active = null; rest = 0; changed = true; }
      else if (local && !dirty) { workouts.delete(s.id); changed = true; }
      delete state.sessions[s.id];
      continue;
    }

    const restEndsAt = s.rest_ends_at || 0;
    const remote = toServerSession(fromServerSession(s, unit, { local, custom }), unit, restEndsAt);
    let result = remote;
    if (dirty) {
      state.sessions[s.id] = hash(remote);
      if (!local) continue; // deleted here, sent next
      if (state.base?.id !== s.id) continue; // edited here, sent next
      result = mergeSession(state.base, localRecord, remote);
    } else if (local && hash(localRecord) === hash(remote)) {
      if (isActive) state.base = remote;
      continue;
    }

    if (!result.ended_at && active && !isActive) continue; // one was just started here; the server will close the other
    const next = fromServerSession(result, unit, { local, custom });
    state.sessions[s.id] = hash(remote);
    changed = true;
    if (result.ended_at) {
      workouts.set(s.id, next);
      if (isActive) { active = null; rest = 0; }
      if (!dirty) state.sessions[s.id] = hash(toServerSession(next, unit));
    } else {
      active = next;
      rest = result.rest_ends_at;
      state.base = remote;
    }
  }
  if (state.base && state.base.id !== active?.id && !collectable(state, workouts, unit)) state.base = null;

  state.rev = res.rev;
  store.set('sync', state);
  if (changed) {
    store.set('templates', [...templates.values()]);
    store.set('workouts', sortWorkouts([...workouts.values()]));
    if (active) store.setActiveWorkout(active); else store.clearActiveWorkout();
    store.set('restEndsAt', rest);
  }
  if (changed && Math.abs(rest - before.rest) > 1500) {
    const left = Math.ceil((rest - Date.now()) / 1000);
    if (left > 0) globalTimer.startRest(left, { silent: true });
    else if (globalTimer.isActive && globalTimer.mode === 'rest') globalTimer.stop();
  }
  applying = false;

  if (changed || recordsChanged) {
    emit({
      changed: true,
      finishedElsewhere: Boolean(before.active && !active && workouts.has(before.active.id)),
      removedElsewhere: Boolean(before.active && !active && !workouts.has(before.active.id))
    });
  }
}

// The base is still needed while a workout finished here has not reached the server
function collectable(state, workouts, unit) {
  const w = workouts.get(state.base.id);
  return Boolean(w) && state.sessions[w.id] !== hash(toServerSession(w, unit));
}

function pending() {
  const left = collect(loadState());
  return left.plans.length + left.sessions.length + left.records.length > 0;
}

async function run(keepalive) {
  const state = loadState();
  const sent = collect(state);
  const body = { since: state.rev, workouts: sent.plans, sessions: sent.sessions, records: sent.records };
  // Browsers refuse keepalive bodies over 64 KB
  const small = keepalive && JSON.stringify(body).length < 50000;
  const res = await api('/sync', body, { keepalive: small });
  try {
    apply(res, sent, state.rev === -1);
  } finally {
    applying = false;
  }
  return pending();
}

export function syncNow({ keepalive = false } = {}) {
  if (!isSignedIn()) return Promise.resolve(false);
  if (running) return running.then(() => syncNow({ keepalive }));
  clearTimeout(timer);
  status = 'syncing';
  running = run(keepalive).then((more) => {
    failures = 0;
    status = 'idle';
    schedule(more ? 200 : undefined);
    return true;
  }).catch((err) => {
    failures++;
    status = 'offline';
    if (err.status === 401) {
      store.set('account', { ...account(), token: null });
      emit({ signedOut: true });
    } else {
      if (err.status) console.error('Sync failed:', err);
      schedule(Math.min(60000, 3000 * 2 ** Math.min(failures, 5)));
    }
    return false;
  }).finally(() => { running = null; emit({ status }); });
  return running;
}

function schedule(delay = store.getActiveWorkout() ? POLL_ACTIVE : POLL_IDLE) {
  clearTimeout(timer);
  if (!isSignedIn()) return;
  timer = setTimeout(() => {
    if (document.visibilityState === 'visible') syncNow();
  }, delay);
}

// ===== REST TIMER =====
// The end of the current rest is shared, so every device counts down together and
// the server knows when to send the notification.
function trackRest(state) {
  if (applying || !store.getActiveWorkout()) return;
  const known = store.get('restEndsAt', 0);
  if (state.mode === 'rest' && state.isRunning && state.timeLeft > 0) {
    const endsAt = Date.now() + state.timeLeft * 1000;
    if (Math.abs(endsAt - known) > 1500) store.set('restEndsAt', endsAt);
  } else if (known > Date.now() + 1500) {
    store.set('restEndsAt', 0); // skipped or paused
  }
}

export function initSync() {
  if (isDemo) return;
  globalTimer.subscribe(trackRest);
  store.onChange((key) => {
    if (applying || !SYNCED_KEYS.has(key) || !isSignedIn()) return;
    schedule(300);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { failures = 0; syncNow(); return; }
    // The phone is about to be locked: get the last set out so its rest alert is sent
    if (!isSignedIn()) return;
    if (pending()) syncNow({ keepalive: true });
  });
  window.addEventListener('online', () => syncNow());
  syncNow();
}
