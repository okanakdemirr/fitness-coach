import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { nextWeight } from './progression.js';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      salt TEXT NOT NULL, hash TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Europe/Istanbul', created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL,
      challenge TEXT, redirect_uri TEXT
    );
    CREATE TABLE IF NOT EXISTS workouts (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE, data TEXT NOT NULL, UNIQUE (user_id, name)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, date TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_session ON sessions(user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id, started_at);
  `);
  migrate(db);
  return db;
}

// v1: a per-user revision on every record, so devices can ask "what changed since N",
// and tombstones instead of deletes, so they learn about removals too.
function migrate(db) {
  const { user_version } = db.prepare('PRAGMA user_version').get();
  if (user_version < 1) {
    db.exec(`
      BEGIN;
      ALTER TABLE users ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE workouts ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE workouts ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE push_subs (
        endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, lang TEXT NOT NULL
      );
      PRAGMA user_version = 1;
      COMMIT;
    `);
  }
  // v2: small records (body weight, height, own exercises, reminders, settings) as "kind:key"
  if (user_version < 2) {
    db.exec(`
      BEGIN;
      CREATE TABLE records (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
        data TEXT NOT NULL, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, id)
      );
      CREATE TABLE reminders_sent (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY (user_id, id)
      );
      PRAGMA user_version = 2;
      COMMIT;
    `);
  }
  // v3: optional health data from a watch. "sealed" is encrypted with a key kept outside the database (health/vault.js)
  if (user_version < 3) {
    db.exec(`
      BEGIN;
      CREATE TABLE health_sources (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, source TEXT NOT NULL, connected INTEGER NOT NULL,
        sealed TEXT NOT NULL, categories TEXT NOT NULL, consent_at TEXT NOT NULL, key_expires TEXT,
        device_synced_at TEXT, checked_at TEXT, fetched_at TEXT, filled_from TEXT, error TEXT
      );
      CREATE TABLE health_days (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, date TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (user_id, date)
      );
      CREATE TABLE health_activities (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, started_at TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (user_id, id)
      );
      CREATE TABLE health_log (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, at TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL);
      CREATE INDEX health_log_by_user ON health_log(user_id, at);
      PRAGMA user_version = 3;
      COMMIT;
    `);
  }
  // v4: when timed sets ended, as the server saw it. Not part of a session's data, so devices neither see nor overwrite it.
  if (user_version < 4) {
    db.exec(`
      BEGIN;
      ALTER TABLE sessions ADD COLUMN set_times TEXT;
      PRAGMA user_version = 4;
      COMMIT;
    `);
  }
}

// ---------- users ----------

const hashPassword = (password, salt) => scryptSync(password, salt, 64);

export function createUser(db, username, password, timezone = 'Europe/Istanbul') {
  new Intl.DateTimeFormat('en', { timeZone: timezone }); // throws on an unknown zone
  const id = randomUUID();
  const salt = randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users (id, username, salt, hash, timezone, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, username, salt, hashPassword(password, salt).toString('hex'), timezone, new Date().toISOString());
  return id;
}

export function checkPassword(db, username, password) {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  // Hash even for unknown users so response time does not reveal who exists
  const actual = hashPassword(password, user?.salt ?? 'no-such-user');
  if (!user || !timingSafeEqual(actual, Buffer.from(user.hash, 'hex'))) return null;
  return user;
}

export function setPassword(db, userId, password) {
  const salt = randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hashPassword(password, salt).toString('hex'), userId);
}

// One-time tokens for pages opened with a link: 'reset' sets a new password, 'health' connects a watch.
// Asking for a new one cancels the previous.
export const LINK_TTL = 15 * 60;
export function createLinkToken(db, kind, userId) {
  const token = newToken();
  db.prepare('DELETE FROM oauth_tokens WHERE kind = ? AND user_id = ?').run(kind, userId);
  db.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, user_id, grant_id, scopes, expires_at) VALUES (?,?,?,?,?,'',?)")
    .run(sha256(token), kind, `fitcoach-${kind}`, userId, randomUUID(), Math.floor(Date.now() / 1000) + LINK_TTL);
  return token;
}
export function linkUser(db, kind, token) {
  return typeof token === 'string' ? db.prepare(`SELECT u.id, u.username FROM oauth_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.hash = ? AND t.kind = ? AND t.expires_at > ?`).get(sha256(token), kind, Math.floor(Date.now() / 1000)) : undefined;
}
export function createResetToken(db, username) {
  const users = username ? db.prepare('SELECT id FROM users WHERE username = ?').all(username) : db.prepare('SELECT id FROM users').all();
  if (users.length !== 1) throw new Error(username ? `No user named "${username}"` : 'Say which user: there is not exactly one');
  return createLinkToken(db, 'reset', users[0].id);
}

// ---------- training data (every query is scoped to one user) ----------

// onSessionChange runs after any write to a session, so rest notifications can be rescheduled
// Date, weekday and time of day where the user lives
export function localTime(timezone, at = new Date()) {
  const part = (locale, options) => new Intl.DateTimeFormat(locale, { timeZone: timezone, ...options }).format(at);
  return {
    date: part('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }),
    weekday: part('en', { weekday: 'long' }).toLowerCase(),
    time: part('en-GB', { hour: '2-digit', minute: '2-digit' })
  };
}

export function trainingStore(db, userId, onSessionChange = () => {}) {
  const { timezone } = db.prepare('SELECT timezone FROM users WHERE id = ?').get(userId);
  const nextRev = () => db.prepare('UPDATE users SET rev = rev + 1 WHERE id = ? RETURNING rev').get(userId).rev;
  const parse = (row) => row && { id: row.id, name: row.name, ...JSON.parse(row.data) };
  const parseSession = (row) => row && {
    id: row.id, name: row.name, date: row.date, started_at: row.started_at, ended_at: row.ended_at, ...JSON.parse(row.data)
  };
  const parseRecord = (row) => row && { id: row.id, data: JSON.parse(row.data) };
  const sessionData = ({ exercises, notes, rest_ends_at, workout_id }) => JSON.stringify({ exercises, notes, rest_ends_at, workout_id });

  // Remembers when each timed set ended. Call it before the new data is written. Several sets that arrive
  // at once come from a phone that was offline, so only those with a timer have a known end.
  function noteTimes({ id, exercises }) {
    const row = db.prepare('SELECT data, set_times FROM sessions WHERE id = ? AND user_id = ? AND ended_at IS NULL').get(id, userId);
    if (!row) return;
    const before = JSON.parse(row.data).exercises;
    const times = JSON.parse(row.set_times ?? '[]');
    const fresh = exercises.flatMap((e) => {
      const old = before.find((b) => b.name === e.name);
      return e.logged.filter((s) => !old?.logged.some((o) => o.set === s.set)).map((s) => ({ e, s, ends: old?.timers?.find((t) => t.set === s.set)?.ends_at }));
    });
    for (const { e, s, ends } of fresh) {
      if (e.type !== 'timed' || !s.duration_seconds || (!ends && fresh.length > 1)) continue;
      times.push({ exercise: e.name, set: s.set, seconds: s.duration_seconds, at: Math.min(ends ?? Infinity, Date.now()) });
    }
    if (times.length) db.prepare('UPDATE sessions SET set_times = ? WHERE id = ?').run(JSON.stringify(times), id);
  }

  const store = {
    today() {
      const { date, weekday } = localTime(timezone);
      return { date, weekday };
    },
    listWorkouts: () => db.prepare('SELECT * FROM workouts WHERE user_id = ? AND NOT deleted ORDER BY name').all(userId).map(parse),
    getWorkout: (name) => parse(db.prepare('SELECT * FROM workouts WHERE user_id = ? AND name = ? AND NOT deleted').get(userId, name)),
    saveWorkout({ name, ...data }) {
      db.prepare(`INSERT INTO workouts (id, user_id, name, data, rev) VALUES (?,?,?,?,?)
        ON CONFLICT (user_id, name) DO UPDATE SET data = excluded.data, rev = excluded.rev, deleted = 0`)
        .run(randomUUID(), userId, name, JSON.stringify(data), nextRev());
      return store.getWorkout(name);
    },
    deleteWorkout: (name) => db.prepare('UPDATE workouts SET deleted = 1, rev = ? WHERE user_id = ? AND name = ? AND NOT deleted')
      .run(nextRev(), userId, name).changes > 0,

    activeSession: () => parseSession(db.prepare('SELECT * FROM sessions WHERE user_id = ? AND ended_at IS NULL').get(userId)),
    startSession(workout) {
      const exercises = workout.exercises.map((e) => ({ ...e, logged: [] }));
      db.prepare('INSERT INTO sessions (id, user_id, name, date, started_at, data, rev) VALUES (?,?,?,?,?,?,?)')
        .run(randomUUID(), userId, workout.name, store.today().date, new Date().toISOString(), sessionData({ exercises, workout_id: workout.id }), nextRev());
      return store.activeSession();
    },
    updateSession(session) {
      noteTimes(session);
      db.prepare('UPDATE sessions SET data = ?, rev = ? WHERE id = ? AND user_id = ?').run(sessionData(session), nextRev(), session.id, userId);
      onSessionChange(userId);
    },
    finishSession(session) {
      db.prepare('UPDATE sessions SET data = ?, ended_at = ?, rev = ? WHERE id = ? AND user_id = ?')
        .run(sessionData({ ...session, rest_ends_at: 0, exercises: session.exercises.map(({ timers, ...e }) => e) }), new Date().toISOString(), nextRev(), session.id, userId);
      onSessionChange(userId);
    },
    // Timed sets with a known end, of finished workouts that started in this range
    timedSets: (from, to) => db.prepare('SELECT date, set_times FROM sessions WHERE user_id = ? AND ended_at IS NOT NULL AND NOT deleted AND set_times IS NOT NULL AND date BETWEEN ? AND ?')
      .all(userId, from, to).flatMap((r) => JSON.parse(r.set_times).map((t) => ({ date: r.date, ...t }))),
    // Records a set, or corrects it, and starts its rest from `at`. The caller saves the session.
    logSet(session, ex, entry, at = Date.now()) {
      const isNew = !ex.logged.some((s) => s.set === entry.set);
      ex.logged = [...ex.logged.filter((s) => s.set !== entry.set), entry].sort((a, b) => a.set - b.set);
      store.setTimer(ex, entry.set, null);
      // Kept on the server so every open card shows the same rest countdown
      if (isNew) session.rest_ends_at = at + (ex.rest_seconds ?? 0) * 1000;
    },
    setTimer(ex, set, timer) {
      const timers = [...(ex.timers ?? []).filter((t) => t.set !== set), ...(timer ? [{ set, ...timer }] : [])];
      if (timers.length) ex.timers = timers; else delete ex.timers;
    },
    localTime: (iso) => localTime(timezone, new Date(iso)).time,
    localDate: (iso) => localTime(timezone, new Date(iso)).date,
    // Also true for a deleted one
    knowsSession: (id) => Boolean(db.prepare('SELECT 1 FROM sessions WHERE user_id = ? AND id = ?').get(userId, id)),
    // A workout that was done elsewhere. Adding it again replaces it, also after it was deleted.
    // `times`: when its timed sets ended, as in noteTimes, if that is known.
    addFinished(session, times = []) {
      applySession(session, Infinity);
      if (times.length) db.prepare('UPDATE sessions SET set_times = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(times), session.id, userId);
    },
    history: (limit) => db.prepare('SELECT * FROM sessions WHERE user_id = ? AND ended_at IS NOT NULL AND NOT deleted ORDER BY started_at DESC LIMIT ?')
      .all(userId, limit).map(parseSession),
    // Sets from the most recent finished session containing each exercise
    lastSets(names) {
      const wanted = new Set(names.map((n) => n.toLowerCase()));
      const found = {};
      for (const s of store.history(50)) {
        for (const e of s.exercises) {
          const key = e.name.toLowerCase();
          if (wanted.has(key) && !found[key] && e.logged.length) found[key] = e.logged;
        }
      }
      return found;
    },

    // The next weight to try per exercise, by lower-case name; those that should stay are left out
    nextWeights({ name, exercises }) {
      const past = store.history(50);
      const found = {};
      for (const e of exercises) {
        if (e.type === 'timed' || e.uses_weight === false) continue;
        const key = e.name.toLowerCase();
        const sessions = past.flatMap((s) => {
          const sets = s.exercises.filter((x) => x.name.toLowerCase() === key).flatMap((x) => x.logged);
          return sets.length ? [{ name: s.name, date: s.date, sets: sets.map((x) => ({ weight: x.weight_kg, reps: x.reps })) }] : [];
        });
        const next = nextWeight({ exercise: e, plan: name, sessions, step: 2.5, today: store.today().date });
        if (next) found[key] = { weight_kg: next.weight, reps_reached: next.reps, workouts: next.sessions };
      }
      return found;
    },

    // ---------- small records ----------
    getRecord: (id) => parseRecord(db.prepare('SELECT * FROM records WHERE user_id = ? AND id = ? AND NOT deleted').get(userId, id))?.data,
    listRecords: (kind) => db.prepare("SELECT * FROM records WHERE user_id = ? AND id LIKE ? || ':%' AND NOT deleted ORDER BY id DESC").all(userId, kind).map(parseRecord),
    saveRecord: (id, data) => db.prepare(`INSERT INTO records (user_id, id, data, rev) VALUES (?,?,?,?)
      ON CONFLICT (user_id, id) DO UPDATE SET data = excluded.data, rev = excluded.rev, deleted = 0`)
      .run(userId, id, JSON.stringify(data), nextRev()),
    deleteRecord: (id) => db.prepare('UPDATE records SET deleted = 1, rev = ? WHERE user_id = ? AND id = ? AND NOT deleted')
      .run(nextRev(), userId, id).changes > 0,

    // ---------- device sync ----------
    // Applies a device's changes, then returns everything newer than what it has seen.
    // A record that changed here since then is not overwritten: the device gets the
    // current version back, merges, and sends again.
    sync({ since, workouts, sessions, records = [] }) {
      const conflicts = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const w of workouts) if (!applyWorkout(w, since)) conflicts.push(w.id);
        for (const s of sessions) if (!applySession(s, since)) conflicts.push(s.id);
        for (const r of records) if (!applyRecord(r, since)) conflicts.push(r.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      if (sessions.length) onSessionChange(userId);
      const changed = (table, read) => db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND rev > ?`).all(userId, since)
        .map((row) => row.deleted ? { id: row.id, deleted: true } : read(row));
      return {
        rev: db.prepare('SELECT rev FROM users WHERE id = ?').get(userId).rev,
        workouts: changed('workouts', parse), sessions: changed('sessions', parseSession),
        records: changed('records', parseRecord), conflicts
      };
    }
  };

  // Ids are chosen by devices, so an id that belongs to someone else must never match
  const owned = (table, id) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    if (row && row.user_id !== userId) throw Object.assign(new Error('Record belongs to another user'), { status: 409 });
    return row;
  };

  function applyRecord({ id, deleted, data }, since) {
    const row = db.prepare('SELECT rev FROM records WHERE user_id = ? AND id = ?').get(userId, id);
    if (row && row.rev > since) return false;
    if (deleted) store.deleteRecord(id); else store.saveRecord(id, data);
    return true;
  }

  function applyWorkout({ id, deleted, name, ...data }, since) {
    const row = owned('workouts', id);
    if (row && row.rev > since) return false;
    if (deleted) {
      if (row) db.prepare('UPDATE workouts SET deleted = 1, rev = ? WHERE id = ?').run(nextRev(), id);
      return true;
    }
    // Names are unique per user, also against deleted plans still in the table
    const taken = (n) => db.prepare('SELECT * FROM workouts WHERE user_id = ? AND name = ? AND id <> ?').get(userId, n, id);
    let free = name;
    for (let n = 2, other; (other = taken(free)); n++) {
      if (other.deleted) db.prepare('UPDATE workouts SET name = ? WHERE id = ?').run(`${other.name} #${other.id}`, other.id);
      else free = `${name} (${n})`;
    }
    db.prepare(`INSERT INTO workouts (id, user_id, name, data, rev) VALUES (?,?,?,?,?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, data = excluded.data, rev = excluded.rev, deleted = 0`)
      .run(id, userId, free, JSON.stringify(data), nextRev());
    return true;
  }

  function applySession(s, since) {
    const row = owned('sessions', s.id);
    if (row && row.rev > since) return false;
    if (s.deleted) {
      if (row) db.prepare('UPDATE sessions SET deleted = 1, ended_at = COALESCE(ended_at, ?), rev = ? WHERE id = ?').run(new Date().toISOString(), nextRev(), s.id);
      return true;
    }
    if (!s.ended_at) {
      // Only one workout can be active. Close the other one, keeping it if it has any sets.
      const other = store.activeSession();
      if (other && other.id !== s.id) {
        const empty = !other.exercises.some((e) => e.logged.length);
        db.prepare('UPDATE sessions SET ended_at = ?, deleted = ?, rev = ? WHERE id = ?').run(new Date().toISOString(), Number(empty), nextRev(), other.id);
      }
    }
    noteTimes(s);
    db.prepare(`INSERT INTO sessions (id, user_id, name, date, started_at, ended_at, data, rev) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, date = excluded.date, started_at = excluded.started_at,
        ended_at = excluded.ended_at, data = excluded.data, rev = excluded.rev, deleted = 0`)
      .run(s.id, userId, s.name, s.date, s.started_at, s.ended_at ?? null, sessionData(s), nextRev());
    return true;
  }

  return store;
}
