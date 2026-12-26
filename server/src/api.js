// JSON API for the FitCoach app: device sync and push subscriptions.
import express from 'express';
import { z } from 'zod';
import { createLinkToken, trainingStore } from './db.js';
import { isPushEndpoint } from './push.js';
import { createImporter } from './health/workouts.js';
import { addDays } from './health/health.js';
import { effortsOf, sameEffort } from './health/analysis.js';

export const cors = (origins) => (req, res, next) => {
  const { origin } = req.headers;
  res.vary('Origin');
  if (origins.includes(origin)) {
    res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Max-Age': '86400' });
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
};

const id = z.string().min(1).max(100);
const text = (max) => z.string().max(max);
const count = (max) => z.number().int().min(0).max(max);
const exercise = z.object({
  name: text(200).min(1), category: text(30).optional(), type: z.enum(['reps', 'timed']).default('reps'), sets: count(200).default(1),
  reps_min: count(9999).optional(), reps_max: count(9999).optional(), duration_seconds: count(86400).optional(),
  uses_weight: z.boolean().optional(), rest_seconds: count(3600).optional(), note: text(2000).optional()
});
const logged = z.object({ set: count(200), weight_kg: z.number().min(0).max(10000).optional(), reps: count(9999).optional(), duration_seconds: count(86400).optional() });
// A running timer has the moment it ends (ms), a paused one the seconds left
const timer = z.object({ set: count(200), ends_at: z.number().int().min(1).optional(), left: count(86400).optional() });
const gone = z.object({ id, deleted: z.literal(true) });
const workout = z.union([gone, z.object({
  id, name: text(120).min(1), weekdays: z.array(text(9)).max(7).default([]), notes: text(5000).optional(), exercises: z.array(exercise).max(100)
})]);
const session = z.union([gone, z.object({
  id, name: text(200), date: z.string().regex(/^\d{4}-\d\d-\d\d$/), started_at: text(40), ended_at: text(40).nullish(),
  notes: text(5000).optional(), workout_id: id.nullish(), rest_ends_at: z.number().min(0).optional(),
  exercises: z.array(exercise.extend({ logged: z.array(logged).max(200).default([]), timers: z.array(timer).max(200).optional() })).max(100)
})]);
// "kind:key" records; the kind decides what the data must look like
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const reminder = z.object({
  title: text(100).min(1), body: text(500).optional(), time: clock,
  weekdays: z.array(z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'])).min(1).max(7), enabled: z.boolean().default(true)
});
export const coachNote = z.object({ text: text(1000).trim().min(1), date: z.string().regex(/^\d{4}-\d\d-\d\d$/) });
const KINDS = {
  weight: z.object({ weight_kg: z.number().min(1).max(1000), time: text(5).optional() }),
  exercise: z.object({ name: text(200).min(1), category: text(30) }),
  reminder,
  workoutReminder: z.object({ enabled: z.boolean(), time: clock }),
  note: coachNote,
  profile: z.object({ height_cm: z.number().min(50).max(300) }),
  settings: z.object({
    theme: text(10), defaultRestTime: count(3600), autoRestTimer: z.boolean(),
    soundEnabled: z.boolean(), vibrationEnabled: z.boolean(), weeklyGoal: count(7)
  }).partial()
};
const recordId = z.string().max(250).regex(/^(weight:\d{4}-\d\d-\d\d|exercise:.+|reminder:.+|workoutReminder:daily|note:.+|profile|settings)$/);
const record = z.union([z.object({ id: recordId, deleted: z.literal(true) }), z.object({ id: recordId, data: z.unknown() }).transform((r, ctx) => {
  const parsed = KINDS[r.id.split(':')[0]].safeParse(r.data);
  if (parsed.success) return { id: r.id, data: parsed.data };
  ctx.addIssue({ code: 'custom', message: 'Invalid data' });
  return z.NEVER;
})]);
const syncBody = z.object({ since: z.number().int().min(-1), workouts: z.array(z.unknown()).max(5000).default([]), sessions: z.array(z.unknown()).max(20000).default([]),
  records: z.array(z.unknown()).max(20000).default([]) });
const subscription = z.object({
  endpoint: text(1000).refine(isPushEndpoint), keys: z.object({ p256dh: text(200).min(1), auth: text(100).min(1) }), lang: z.enum(['tr', 'en']).default('en')
});

export function createApi(db, notifier, health, publicUrl, importWorkouts) {
  const api = express.Router();
  api.use(express.json({ limit: '10mb' }));
  const parse = (schema, req) => {
    const r = schema.safeParse(req.body);
    if (!r.success) throw Object.assign(new Error('Invalid request'), { status: 400 });
    return r.data;
  };

  api.post('/sync', (req, res) => {
    const body = parse(syncBody, req);
    // One malformed record must not block the rest of a device's data
    const rejected = [];
    const valid = (schema, list) => list.flatMap((item) => {
      const r = schema.safeParse(item);
      if (r.success) return [r.data];
      rejected.push(String(item?.id));
      return [];
    });
    const store = trainingStore(db, req.device.userId, notifier.schedule);
    const result = store.sync({ since: body.since, workouts: valid(workout, body.workouts), sessions: valid(session, body.sessions), records: valid(record, body.records) });
    if (rejected.length) console.warn('sync rejected', rejected.length, 'records');
    res.json({ ...result, rejected });
  });

  api.get('/push/key', (_req, res) => res.json({ key: notifier.publicKey }));
  api.post('/push/subscribe', (req, res) => {
    const s = parse(subscription, req);
    db.prepare(`INSERT INTO push_subs (endpoint, user_id, p256dh, auth, lang) VALUES (?,?,?,?,?)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang`)
      .run(s.endpoint, req.device.userId, s.keys.p256dh, s.keys.auth, s.lang);
    res.json({ ok: true });
  });
  api.post('/push/unsubscribe', (req, res) => {
    db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').run(String(req.body?.endpoint), req.device.userId);
    res.json({ ok: true });
  });
  // Delayed so the phone can be locked first
  api.post('/push/test', (req, res) => {
    setTimeout(() => notifier.test(req.device.userId).catch((e) => console.error('push failed:', e.message)), 5000).unref();
    res.json({ ok: true });
  });
  // Optional health data from a watch. The key itself is only ever entered on the server's own page.
  if (health) {
    api.get('/health', (req, res) => res.json(health.state(req.device.userId)));
    api.post('/health/link', (req, res) => {
      const url = new URL('/connect-health', publicUrl);
      url.searchParams.set('token', createLinkToken(db, 'health', req.device.userId));
      res.set('Cache-Control', 'no-store').json({ url: url.href });
    });
    api.post('/health/sync', (req, res) => {
      const { userId } = req.device;
      if (health.state(userId).connected) health.sync(userId).then(() => importWorkouts(userId)).catch((e) => console.error('watch import failed:', e.name, e.message));
      res.json(health.state(req.device.userId));
    });
    api.post('/health/disconnect', (req, res) => {
      const { delete_data } = parse(z.object({ delete_data: z.boolean() }), req);
      health.disconnect(req.device.userId, { deleteData: delete_data });
      res.json(health.state(req.device.userId));
    });
    // Workouts recorded only on the watch, and what the watch measured during a logged one
    const importer = (req) => {
      const watch = health.reader(req.device.userId);
      return watch && createImporter(watch, trainingStore(db, req.device.userId, notifier.schedule));
    };
    const readable = (work) => async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { res.json(await work(req)); } catch (e) {
        if (!e.readable && !['rejected', 'limited', 'unavailable'].includes(e.code)) throw e;
        res.status(e.readable ? 409 : 503).json({ error: e.readable ? e.message : e.code });
      }
    };
    api.get('/health/workouts', readable((req) => ({ workouts: importer(req)?.open() ?? [] })));
    api.post('/health/workouts', readable(async (req) => {
      const { activity_id, save } = parse(z.object({ activity_id: z.string().regex(/^[\w-]{1,40}$/), save: z.boolean() }), req);
      const from = importer(req);
      if (!from) throw Object.assign(new Error('No watch is connected.'), { readable: true });
      return from[save ? 'add' : 'read'](activity_id);
    }));
    // The heart rate of the same timed work over the last year, from what is already stored
    api.get('/health/efforts', readable((req) => {
      const watch = health.reader(req.device.userId);
      if (!watch?.allows('heart')) return { efforts: [] };
      const store = trainingStore(db, req.device.userId);
      const { date } = store.today();
      return { efforts: sameEffort(effortsOf(watch.days(addDays(date, -364), date)), store.history(1000), 30) };
    }));
    api.get('/health/during/:id/exercises', readable(async (req) => ({ exercises: await importer(req)?.exercises(req.params.id) ?? [] })));
    api.get('/health/during/:id', readable(async (req) => ({ watch: await importer(req)?.during(req.params.id) ?? null })));
  }
  api.post('/logout', (req, res) => { req.device.signOut(); res.json({ ok: true }); });
  api.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return api;
}
