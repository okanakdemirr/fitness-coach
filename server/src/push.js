// Web Push: tells the user's devices when a rest is over, also while the phone is locked.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as webpush from 'web-push';
import { localTime, trainingStore } from './db.js';
import { WORKOUT_REMINDER } from './workoutReminder.js';

export function loadVapid(file) {
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
  return JSON.parse(readFileSync(file, 'utf8'));
}

// The server posts to this URL, so only accept the browsers' own push services
export function isPushEndpoint(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.username
    && /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(u.hostname);
}

const TEXT = {
  tr: {
    test: '🔔 Bildirimler açık', testBody: 'Set arası bitince böyle haber vereceğim.',
    next: (name) => `👉 Sırada: ${name}`, set: (name, n, of) => `💪 ${name}, set ${n}/${of}`, last: (name) => `🔥 Son set: ${name}`,
    timed: (name) => `✅ ${name} tamam`, rest: (s) => `${s} sn dinlen.`, then: (name) => `Sırada: ${name}.`,
    before: 'Geçen sefer', cheers: ['Hadi başla!', 'Yaparsın!', 'Güçlü kal!'],
    done: '🏁 Tüm setler tamam!', doneBody: 'Harika iş. Kaydetmek için antrenmanı bitir.',
    added: (name) => `⌚ ${name} geçmişe eklendi`, addedBody: (sets, open) => `Saatinden ${sets} set geldi.${open ? ` ${open} sette tekrar eksik, geçmişten tamamlayabilirsin.` : ''}`,
    today: (names) => `🏋️ Bugün: ${names.join(', ')}`, todayBody: (n) => `${n} hareket seni bekliyor.`
  },
  en: {
    test: '🔔 Notifications are on', testBody: 'You will hear from me like this when a rest ends.',
    next: (name) => `👉 Next up: ${name}`, set: (name, n, of) => `💪 ${name}, set ${n} of ${of}`, last: (name) => `🔥 Last set: ${name}`,
    timed: (name) => `✅ ${name} done`, rest: (s) => `Rest ${s} s.`, then: (name) => `Next up: ${name}.`,
    before: 'Last time', cheers: ["Let's go!", "You've got this!", 'Stay strong!'],
    done: '🏁 All sets done!', doneBody: 'Great work. Finish the workout to save it.',
    added: (name) => `⌚ ${name} added to your history`, addedBody: (sets, open) => `${sets} sets came from your watch.${open ? ` ${open} without reps, which you can fill in there.` : ''}`,
    today: (names) => `🏋️ Today: ${names.join(', ')}`, todayBody: (n) => n === 1 ? '1 exercise is waiting for you.' : `${n} exercises are waiting for you.`
  }
};

// The exercise to do now: the one already under way, else the first untouched one
function nextExercise(session) {
  const open = session.exercises.filter((e) => e.logged.length < (e.sets ?? 1));
  return open.find((e) => e.logged.length) ?? open[0];
}

function restOver(session, t, lastSets) {
  const ex = nextExercise(session);
  if (!ex) return { title: t.done, body: t.doneBody };
  const n = ex.logged.length + 1;
  const title = n === 1 ? t.next(ex.name) : n === ex.sets ? t.last(ex.name) : t.set(ex.name, n, ex.sets);
  const prev = lastSets.find((s) => s.set === n) ?? lastSets.at(-1);
  const hint = prev?.reps ? `${t.before} ${prev.weight_kg ? `${prev.weight_kg} kg × ` : ''}${prev.reps}. ` : '';
  const logged = session.exercises.reduce((sum, e) => sum + e.logged.length, 0);
  return { title, body: hint + t.cheers[logged % t.cheers.length] };
}

export function createNotifier(db, { vapid, contact, send }) {
  if (vapid) webpush.setVapidDetails(contact, vapid.publicKey, vapid.privateKey);
  const post = send ?? ((sub, payload, options) => webpush.sendNotification(sub, payload, options));
  const timers = new Map();

  // `ttl`: how many seconds a phone that is offline may still receive it
  async function notify(userId, build, ttl = 60) {
    const subs = db.prepare('SELECT * FROM push_subs WHERE user_id = ?').all(userId);
    const results = await Promise.all(subs.map(async (s) => {
      try {
        await post({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(build(TEXT[s.lang] ?? TEXT.en)), { TTL: ttl, urgency: 'high' });
        return true;
      } catch (e) {
        // 404/410: the app was removed or permission withdrawn
        if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(s.endpoint);
        else console.error('push failed:', new URL(s.endpoint).hostname, e.statusCode ?? e.message);
        return false;
      }
    }));
    return results.filter(Boolean).length;
  }

  const active = (userId) => {
    const row = db.prepare('SELECT id, data FROM sessions WHERE user_id = ? AND ended_at IS NULL').get(userId);
    return row && { id: row.id, ...JSON.parse(row.data) };
  };
  const lastSets = (userId, name) => {
    const rows = db.prepare('SELECT data FROM sessions WHERE user_id = ? AND ended_at IS NOT NULL AND NOT deleted ORDER BY started_at DESC LIMIT 20').all(userId);
    for (const r of rows) {
      const ex = JSON.parse(r.data).exercises.find((e) => e.name.toLowerCase() === name?.toLowerCase());
      if (ex?.logged.length) return ex.logged;
    }
    return [];
  };

  const alert = (userId, build) => notify(userId, (t) => ({ ...build(t), tag: 'rest', url: '#/workout' }))
    .catch((e) => console.error('push failed:', e.message));

  // Called after every session write: replaces what was pending with the end of the current rest
  // and of the first set timer to run out, if any
  function schedule(userId) {
    timers.get(userId)?.forEach(clearTimeout);
    timers.delete(userId);
    const session = active(userId);
    if (!session) return;
    const pending = [];
    const restEndsAt = session.rest_ends_at;
    const wait = restEndsAt - Date.now();
    if (wait > 0 && wait <= 60 * 60 * 1000) pending.push(setTimeout(() => restEnded(userId, restEndsAt), wait).unref());
    const ends = session.exercises.flatMap((e) => e.timers ?? []).map((x) => x.ends_at).filter(Boolean);
    // Also one that ran out while the server was down or the phone offline
    if (ends.length) {
      const left = Math.min(...ends) - Date.now();
      if (left <= 24 * 60 * 60 * 1000) pending.push(setTimeout(() => setTimersEnded(userId), Math.max(0, left)).unref());
    }
    if (pending.length) timers.set(userId, pending);
  }

  function restEnded(userId, endsAt) {
    const session = active(userId);
    if (session?.rest_ends_at !== endsAt) return;
    const last = lastSets(userId, nextExercise(session)?.name);
    alert(userId, (t) => restOver(session, t, last));
  }

  // Logs the sets whose time is up, so this works without the app or the chat being open
  function setTimersEnded(userId) {
    const store = trainingStore(db, userId, schedule);
    const session = store.activeSession();
    if (!session) return;
    const now = Date.now();
    const done = [];
    for (const ex of session.exercises) {
      for (const x of (ex.timers ?? []).filter((x) => x.ends_at && x.ends_at <= now + 5)) { // setTimeout can be a moment early
        if (ex.logged.some((s) => s.set === x.set)) { store.setTimer(ex, x.set, null); continue; }
        store.logSet(session, ex, { set: x.set, duration_seconds: ex.duration_seconds ?? 0 }, x.ends_at);
        done.push({ ex, at: x.ends_at });
      }
    }
    store.updateSession(session); // also schedules the next timer
    const latest = done.at(-1);
    if (!latest || now - latest.at > 60000) return;
    const next = nextExercise(session);
    const rest = latest.ex.rest_seconds;
    alert(userId, (t) => ({
      title: t.timed(latest.ex.name),
      body: next ? `${rest ? `${t.rest(rest)} ` : ''}${t.then(next.name)}` : t.doneBody
    }));
  }

  // The local minute that matches `time`, if it was reached just now; the two minutes of slack cover a restart at the wrong moment
  const reached = (timezone, time, now) => [0, 1, 2].map((m) => localTime(timezone, new Date(now - m * 60000))).find((t) => t.time === time);
  // True the first time only. A slot is remembered in the database, so a restart never repeats one.
  const claim = (userId, id, slot) => db.prepare(`INSERT INTO reminders_sent (user_id, id, slot) VALUES (?,?,?)
    ON CONFLICT (user_id, id) DO UPDATE SET slot = excluded.slot WHERE slot <> excluded.slot`).run(userId, id, slot).changes > 0;

  // One person's unreadable data must not stop the reminders of others
  function eachSafely(rows, work) {
    for (const row of rows) {
      try { work(row); } catch (e) { console.error('reminder failed:', e.message); }
    }
  }

  function remind(now = new Date()) {
    // Meal and other daily reminders
    const rows = db.prepare(`SELECT r.user_id, r.id, r.data, u.timezone FROM records r JOIN users u ON u.id = r.user_id
      WHERE r.id LIKE 'reminder:%' AND NOT r.deleted`).all();
    eachSafely(rows, (row) => {
      const { title, body, time, weekdays, enabled } = JSON.parse(row.data);
      if (!enabled) return;
      const due = reached(row.timezone, time, now);
      if (!due || !weekdays.includes(due.weekday)) return;
      if (claim(row.user_id, row.id, `${due.date} ${time}`)) notify(row.user_id, () => ({ title, body, tag: row.id, url: '#/' }), 1800).catch((e) => console.error('push failed:', e.message));
    });
    // Only people with a device to notify
    eachSafely(db.prepare('SELECT id, timezone FROM users WHERE id IN (SELECT user_id FROM push_subs)').all(), (user) => remindWorkout(user, now));
  }

  // The morning of a day with a planned workout. Shown on the lock screen, so only names and a count.
  function remindWorkout({ id: userId, timezone }, now) {
    const id = 'workoutReminder:daily';
    const store = trainingStore(db, userId);
    const { enabled, time } = { ...WORKOUT_REMINDER, ...store.getRecord(id) };
    const today = enabled && reached(timezone, time, now);
    if (!today) return;
    // One left open for half a day was forgotten, not in progress
    const session = store.activeSession();
    if (session && now - Date.parse(session.started_at) < 12 * 3600 * 1000) return;
    const done = new Set(store.history(20).filter((s) => s.date === today.date).map((s) => s.workout_id));
    const due = store.listWorkouts().filter((w) => w.weekdays?.includes(today.weekday) && !done.has(w.id));
    // The slot is the day alone, so another time chosen later that day does not send a second one
    if (!due.length || !claim(userId, id, today.date)) return;
    const count = due.reduce((sum, w) => sum + w.exercises.length, 0);
    notify(userId, (t) => ({ title: t.today(due.map((w) => w.name)), body: count ? t.todayBody(count) : '', tag: 'workout-day', url: '#/' }), 4 * 3600)
      .catch((e) => console.error('push failed:', e.message));
  }

  return {
    schedule,
    remind,
    publicKey: vapid?.publicKey,
    test: (userId) => notify(userId, (t) => ({ title: t.test, body: t.testBody, tag: 'test', url: '#/settings' })),
    // A workout done on the watch is in the history now
    added: (userId, name, sets, open) => notify(userId, (t) => ({ title: t.added(name), body: t.addedBody(sets, open), tag: 'watch', url: '#/history' }), 12 * 3600)
      .catch((e) => console.error('push failed:', e.message)),
    // Timers live in memory, so pick up running rests after a restart
    resume: () => db.prepare('SELECT user_id FROM sessions WHERE ended_at IS NULL').all().forEach((r) => schedule(r.user_id)),
    stop: () => { timers.forEach((list) => list.forEach(clearTimeout)); timers.clear(); }
  };
}
