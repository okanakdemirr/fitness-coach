// Optional health data from a watch account: consent, encrypted storage and reading it in on a schedule.
// Nothing here runs for people who have not connected one, and a failing source never touches the training data.
// `source` = { name, title, open(key) }; the only one is garmin/client.js.
import { localTime, trainingStore } from '../db.js';
import { createVault } from './vault.js';
import { CATEGORIES, permittedActivity, permittedDay } from './categories.js';

const DAY = 864e5;
const BACKFILL_DAYS = 90;
const REREAD_DAYS = 3; // a day can still change after it: a late sync, a corrected night
const CHUNK_DAYS = 28;
const KEEP_DAYS = 400;
const MAX_WAIT = 6 * 60 * 60 * 1000;

export const addDays = (date, n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

export function createHealth(db, { dir, source, now = () => new Date(), pollMs = 15 * 60 * 1000 }) {
  const vault = createVault(dir);
  const connections = new Map(); // user -> opened source
  const running = new Map(); // user -> sync under way
  const waits = new Map(); // user -> { failures, until }

  const row = (userId) => db.prepare('SELECT * FROM health_sources WHERE user_id = ?').get(userId);
  const today = (userId) => localTime(db.prepare('SELECT timezone FROM users WHERE id = ?').get(userId).timezone, now()).date;
  const allowed = (src) => { const list = JSON.parse(src.categories); return (c) => list.includes(c); };
  // Never values, keys or tokens
  const log = (userId, action, result = 'ok') =>
    db.prepare('INSERT INTO health_log (user_id, at, action, result) VALUES (?,?,?,?)').run(userId, now().toISOString(), action, result);
  const transaction = (work) => {
    db.exec('BEGIN IMMEDIATE');
    try { work(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // { key, account }; null when the encryption key is gone, for example after restoring a copy of the database
  const secret = (userId, src) => { try { return vault.unseal(userId, 'source', src.sealed); } catch { return null; } };
  function open(userId, src) {
    if (!connections.has(userId)) connections.set(userId, source.open(secret(userId, src)?.key));
    return connections.get(userId);
  }

  const readDay = (userId, date) => {
    const found = db.prepare('SELECT sealed FROM health_days WHERE user_id = ? AND date = ?').get(userId, date);
    return found && vault.unseal(userId, `day|${date}`, found.sealed);
  };
  const saveDay = (userId, date, day) => db.prepare(`INSERT INTO health_days (user_id, date, sealed) VALUES (?,?,?)
    ON CONFLICT (user_id, date) DO UPDATE SET sealed = excluded.sealed`).run(userId, date, vault.seal(userId, `day|${date}`, day));
  const saveActivity = (userId, a) => db.prepare(`INSERT INTO health_activities (user_id, id, started_at, sealed) VALUES (?,?,?,?)
    ON CONFLICT (user_id, id) DO UPDATE SET started_at = excluded.started_at, sealed = excluded.sealed`).run(userId, a.id, a.started_at, vault.seal(userId, `activity|${a.id}`, a));
  const readActivity = (userId, r) => vault.unseal(userId, `activity|${r.id}`, r.sealed);

  function eraseRows(userId) {
    db.prepare('DELETE FROM health_days WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM health_activities WHERE user_id = ?').run(userId);
  }

  // ---------- reading the source ----------

  // True while the connection a sync started with is still the current one
  const same = (userId, src) => { const s = row(userId); return Boolean(s?.connected) && s.consent_at === src.consent_at; };

  // Heart rate at the end of timed sets, such as the walk after a workout: the same work at a lower
  // heart rate is a sign of better fitness. Only the average is kept. null when it could not be read.
  async function measureEfforts(userId, connection, from, to, allows) {
    const found = new Map();
    if (!allows('heart')) return found;
    const sets = trainingStore(db, userId).timedSets(from, to).filter((s) => s.seconds >= 6 * 60);
    for (const date of new Set(sets.map((s) => s.date))) {
      let points;
      try { points = await connection.heartRate(date); } catch (e) {
        if (e.code !== 'unavailable') throw e;
        return null;
      }
      const list = sets.filter((s) => s.date === date).flatMap(({ exercise, seconds, at }) => {
        // The second half, when the heart rate has settled
        const bpm = points.filter(([t]) => t > at - seconds * 500 && t <= at).map((p) => p[1]);
        return bpm.length >= 2 ? [{ exercise, minutes: Math.round(seconds / 60), avg_bpm: Math.round(bpm.reduce((a, b) => a + b) / bpm.length) }] : [];
      });
      if (list.length) found.set(date, list);
    }
    return found;
  }

  // Reads one range and stores it. Safe to repeat. Returns false when part of the answer was missing.
  async function copy(userId, src, from, to) {
    const allows = allowed(src);
    const connection = open(userId, src);
    const { days, missing } = await connection.days(from, to, allows);
    let activities = [];
    const efforts = await measureEfforts(userId, connection, from, to, allows);
    if (!efforts) missing.push('efforts');
    for (const [date, list] of efforts ?? []) if (days.has(date)) days.get(date).efforts = list;
    let failed = missing.length > 0;
    if (allows('activity')) {
      try { activities = await connection.activities(from, to); } catch (e) {
        if (e.code !== 'unavailable') throw e;
        failed = true;
      }
    }
    if (!same(userId, src)) return null; // disconnected or changed meanwhile
    transaction(() => {
      for (const [date, day] of days) {
        // A part that could not be read keeps what was stored before
        const old = missing.length ? readDay(userId, date) ?? {} : {};
        const kept = Object.fromEntries(Object.entries(old).filter(([name]) => missing.includes(name)));
        saveDay(userId, date, permittedDay({ ...kept, ...day }, allows));
      }
      for (const a of activities) saveActivity(userId, permittedActivity(a, allows));
    });
    return !failed;
  }

  async function read(userId) {
    const src = row(userId);
    if (!src?.connected) return;
    const date = today(userId);
    const connection = open(userId, src);
    // Just after midnight the new day has no summary yet
    const status = await connection.status(date);
    const syncedAt = status.synced_at ?? (await connection.status(addDays(date, -1))).synced_at;
    if (!same(userId, src)) return;
    const oldest = addDays(date, 1 - BACKFILL_DAYS);
    const caughtUp = src.fetched_at && !src.error && src.filled_from;
    if (!(caughtUp && syncedAt && syncedAt === src.device_synced_at)) {
      // Everything since the last complete read, newest first, then the history of a new connection
      const last = src.fetched_at ? localTime(db.prepare('SELECT timezone FROM users WHERE id = ?').get(userId).timezone, new Date(src.fetched_at)).date : date;
      let from = src.filled_from ? addDays(last < date ? last : date, 1 - REREAD_DAYS) : oldest;
      if (from < oldest) from = oldest;
      let complete = true;
      for (let to = date; to >= from; to = addDays(to, -CHUNK_DAYS)) {
        const start = addDays(to, 1 - CHUNK_DAYS);
        const result = await copy(userId, src, start > from ? start : from, to);
        if (result === null) return;
        complete &&= result;
      }
      if (!complete) {
        // The watch time is not stored, so the next round reads these days again
        throw Object.assign(new Error('Some health data could not be read'), { code: 'partial' });
      }
      db.prepare('UPDATE health_sources SET device_synced_at = ?, fetched_at = ?, filled_from = COALESCE(filled_from, ?) WHERE user_id = ?')
        .run(syncedAt, now().toISOString(), from, userId);
      log(userId, 'sync');
    }
    db.prepare('UPDATE health_sources SET checked_at = ?, error = NULL WHERE user_id = ?').run(now().toISOString(), userId);
  }

  async function sync(userId) {
    const src = row(userId);
    try {
      await read(userId);
      waits.delete(userId);
    } catch (e) {
      const code = ['rejected', 'limited', 'unavailable', 'partial'].includes(e.code) ? e.code : 'failed';
      if (code === 'failed') console.error('health sync failed:', e.name, e.message);
      if (!src || !same(userId, src)) return;
      const failures = (waits.get(userId)?.failures ?? 0) + 1;
      waits.set(userId, { failures, until: now().getTime() + Math.min(MAX_WAIT, pollMs * 2 ** (failures - 1)) });
      db.prepare('UPDATE health_sources SET error = ? WHERE user_id = ?').run(code, userId);
      log(userId, 'sync', code);
    }
  }

  // One sync per person at a time. After a new connection the old one is waited for.
  function start(userId, { again = false } = {}) {
    const current = running.get(userId);
    if (current && !again) return current;
    const next = (current ?? Promise.resolve()).then(() => sync(userId)).finally(() => { if (running.get(userId) === next) running.delete(userId); });
    running.set(userId, next);
    return next;
  }

  // ---------- connecting ----------

  // Without a key the current one stays and only the choices change. Throws the source's error if the key does not work.
  async function connect(userId, { key, categories, keyExpires }) {
    const before = row(userId);
    const old = before && secret(userId, before);
    const useKey = key || (before?.connected && old?.key);
    if (!useKey) throw Object.assign(new Error('A key is needed'), { code: 'no_key' });
    const connection = source.open(useKey);
    const date = today(userId);
    const account = (await connection.status(date)).account ?? (await connection.status(addDays(date, -1))).account ?? old?.account ?? null;
    const list = Object.keys(CATEGORIES).filter((c) => categories.includes(c));
    const other = Boolean(before) && (!old || Boolean(old.account && account && old.account !== account)); // never mix two people's data
    const added = !before || other || list.some((c) => !JSON.parse(before.categories).includes(c));
    vault.prepare(userId);
    transaction(() => {
      if (other) eraseRows(userId);
      const allows = (c) => list.includes(c);
      for (const r of db.prepare('SELECT date FROM health_days WHERE user_id = ?').all(userId)) saveDay(userId, r.date, permittedDay(readDay(userId, r.date), allows));
      if (!allows('activity')) db.prepare('DELETE FROM health_activities WHERE user_id = ?').run(userId);
      for (const r of db.prepare('SELECT * FROM health_activities WHERE user_id = ?').all(userId)) saveActivity(userId, permittedActivity(readActivity(userId, r), allows));
      db.prepare(`INSERT INTO health_sources (user_id, source, connected, sealed, categories, consent_at, key_expires, filled_from) VALUES (?,?,1,?,?,?,?,NULL)
        ON CONFLICT (user_id) DO UPDATE SET source = excluded.source, connected = 1, sealed = excluded.sealed, categories = excluded.categories,
          consent_at = excluded.consent_at, key_expires = excluded.key_expires, error = NULL, device_synced_at = NULL,
          filled_from = CASE WHEN ? THEN NULL ELSE filled_from END`)
        .run(userId, source.name, vault.seal(userId, 'source', { key: useKey, account }), JSON.stringify(list), now().toISOString(), keyExpires ?? null, Number(added));
      log(userId, before?.connected ? 'change' : 'connect');
    });
    connections.set(userId, connection);
    waits.delete(userId);
    start(userId, { again: true }).catch(() => {});
  }

  function disconnect(userId, { deleteData = false } = {}) {
    const src = row(userId);
    if (!src) return;
    connections.delete(userId);
    waits.delete(userId);
    if (deleteData) {
      transaction(() => {
        eraseRows(userId);
        db.prepare('DELETE FROM health_sources WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM health_log WHERE user_id = ?').run(userId);
        log(userId, 'delete');
      });
      vault.destroy(userId);
      return;
    }
    const account = secret(userId, src)?.account;
    vault.prepare(userId);
    db.prepare('UPDATE health_sources SET connected = 0, sealed = ?, error = NULL, key_expires = NULL WHERE user_id = ?').run(vault.seal(userId, 'source', { account }), userId);
    log(userId, 'disconnect');
  }

  // What the app's settings show
  function state(userId) {
    const src = row(userId);
    if (!src) return { source: source.title, connected: false, days: 0 };
    return {
      source: source.title, connected: Boolean(src.connected), categories: JSON.parse(src.categories), key_expires: src.key_expires,
      device_synced_at: src.device_synced_at, fetched_at: src.fetched_at, error: src.error, syncing: running.has(userId),
      days: db.prepare('SELECT COUNT(*) n FROM health_days WHERE user_id = ?').get(userId).n
    };
  }

  // ---------- for the assistant tools ----------

  // null unless a watch is connected right now
  function reader(userId) {
    const src = row(userId);
    if (!src?.connected) return null;
    const live = (name) => async (...args) => {
      const fresh = row(userId);
      if (!fresh?.connected) throw Object.assign(new Error('Disconnected'), { code: 'rejected' });
      return open(userId, fresh)[name](...args);
    };
    return {
      ...state(userId), name: src.source, allows: allowed(src), filled_from: src.filled_from,
      days(from, to) {
        return new Map(db.prepare('SELECT date, sealed FROM health_days WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date').all(userId, from, to)
          .map((r) => [r.date, vault.unseal(userId, `day|${r.date}`, r.sealed)]));
      },
      // Newest first; `from` and `to` are moments in time
      activities: (from, to) => db.prepare('SELECT * FROM health_activities WHERE user_id = ? AND started_at >= ? AND started_at < ? ORDER BY started_at DESC').all(userId, from, to).map((r) => readActivity(userId, r)),
      activity(id) {
        const r = db.prepare('SELECT * FROM health_activities WHERE user_id = ? AND id = ?').get(userId, id);
        return r && readActivity(userId, r);
      },
      heartRate: live('heartRate'), bodyBattery: live('bodyBattery'), zones: live('zones'), workout: live('workout'),
      log: (tool, result) => log(userId, `read ${tool}`, result)
    };
  }

  // Called every few minutes; one person after the other, to stay gentle with the source
  async function poll(then = async () => {}) {
    const users = db.prepare('SELECT user_id FROM health_sources WHERE connected = 1').all();
    for (const { user_id } of users) {
      if ((waits.get(user_id)?.until ?? 0) <= now().getTime()) {
        await start(user_id);
        await then(user_id).catch((e) => console.error('watch import failed:', e.name, e.message));
      }
    }
  }

  function cleanup() {
    const users = db.prepare('SELECT user_id FROM health_sources').all();
    for (const { user_id } of users) {
      const oldest = addDays(today(user_id), -KEEP_DAYS);
      db.prepare('DELETE FROM health_days WHERE user_id = ? AND date < ?').run(user_id, oldest);
      db.prepare('DELETE FROM health_activities WHERE user_id = ? AND started_at < ?').run(user_id, oldest);
    }
    db.prepare('DELETE FROM health_log WHERE at < ?').run(addDays(now().toISOString().slice(0, 10), -KEEP_DAYS));
  }

  return { connect, disconnect, state, reader, sync: start, poll, cleanup, pollMs, idle: () => Promise.all(running.values()) };
}
