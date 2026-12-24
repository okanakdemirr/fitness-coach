// What the FitCoach app on a watch uses: it is linked with a short code and can then only read the plans.
import express from 'express';
import { randomInt } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { newToken, sha256, trainingStore } from './db.js';
import { planFile } from './garmin/plan.js';

const CODE_TTL = 10 * 60 * 1000;
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

// Plans in the order they are due, with what the watch shows below the name
export function duePlans(store) {
  const { date, weekday } = store.today();
  const today = DAYS.indexOf(weekday);
  const done = new Set(store.history(20).filter((s) => s.date === date).map((s) => s.workout_id));
  return store.listWorkouts().filter((w) => w.exercises.length).map((w) => {
    const next = [0, 1, 2, 3, 4, 5, 6, 7].find((n) => w.weekdays?.includes(DAYS[(today + n) % 7]) && !(n === 0 && done.has(w.id)));
    const day = next === undefined ? '' : next === 0 ? 'Today' : next === 1 ? 'Tomorrow' : DAYS[(today + next) % 7].replace(/^./, (c) => c.toUpperCase());
    return { next: next ?? 8, plan: { id: w.id, name: w.name, when: done.has(w.id) ? 'Done today' : day } };
  }).sort((a, b) => a.next - b.next).map((x) => x.plan);
}

// For the watch face, one line each: "done/goal" of this week, its Monday, then "date name" of the workouts to come.
// The dates let the face move on to the next day or week without asking again.
export function faceText(store) {
  const { date, weekday } = store.today();
  const today = DAYS.indexOf(weekday);
  const day = (n) => new Date(Date.parse(date) + n * 864e5).toISOString().slice(0, 10);
  const history = store.history(50);
  const done = new Set(history.filter((s) => s.date === date).map((s) => s.workout_id));
  const plans = store.listWorkouts().filter((w) => w.exercises.length);
  const next = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((n) => plans
    .filter((w) => w.weekdays?.includes(DAYS[(today + n) % 7]) && !(n === 0 && done.has(w.id)))
    .map((w) => `${day(n)} ${w.name.replace(/\s+/g, ' ').slice(0, 40)}`));
  const count = history.filter((s) => s.date >= day(-today)).length;
  return [`${count}/${store.getRecord('settings')?.weeklyGoal ?? 4}`, day(-today), ...next.slice(0, 7)].join('\n');
}

export function createWatch(db, auth) {
  const waiting = new Map(); // code -> { key, expires, token }: watches that show a code
  const tidy = () => { for (const [code, w] of waiting) if (w.expires < Date.now()) waiting.delete(code); };
  const limit = (max) => rateLimit({ windowMs: 15 * 60 * 1000, limit: max, message: { error: 'too_many' } });

  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.post('/pair', limit(30), (_req, res) => {
    tidy();
    if (waiting.size >= 500) return res.status(503).json({ error: 'busy' });
    let code;
    do code = String(randomInt(1e6)).padStart(6, '0'); while (waiting.has(code));
    const key = newToken();
    waiting.set(code, { key: sha256(key), expires: Date.now() + CODE_TTL });
    res.json({ code, key });
  });
  // Asked every few seconds while the code is on the watch. The token is handed out once.
  router.post('/token', limit(600), (req, res) => {
    tidy();
    const key = sha256(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    const [code, w] = [...waiting].find(([, x]) => x.key === key) ?? [];
    if (!w) return res.status(410).json({ error: 'expired' });
    if (!w.userId) return res.json({ linked: false });
    waiting.delete(code);
    res.json({ linked: true, token: auth.issueWatch(w.userId) });
  });
  const store = (req) => trainingStore(db, req.device.userId);
  router.get('/plans', auth.requireWatch, (req, res) => res.json({ plans: duePlans(store(req)).slice(0, 20), face: faceText(store(req)) }));
  router.get('/plan.fit', auth.requireWatch, (req, res) => {
    const plan = store(req).listWorkouts().find((w) => w.id === req.query.id && w.exercises.length);
    if (!plan) return res.status(404).json({ error: 'not_found' });
    res.type('application/vnd.ant.fit').send(planFile(plan, store(req).lastSets(plan.exercises.map((e) => e.name))));
  });

  // For the signed-in app
  const api = express.Router();
  const linked = (req) => ({ linked: [...waiting.values()].some((w) => w.userId === req.device.userId && w.expires > Date.now()) || db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE user_id = ? AND kind = 'watch' AND expires_at > ?").get(req.device.userId, Math.floor(Date.now() / 1000)).n > 0 });
  api.get('/watch', (req, res) => res.json(linked(req)));
  api.post('/watch/link', limit(20), express.json({ limit: '1kb' }), (req, res) => {
    tidy();
    const code = z.string().safeParse(req.body?.code).data?.replace(/\D/g, '');
    const w = waiting.get(code);
    if (!w || w.userId) return res.status(409).json({ error: 'That code is wrong or has expired. Check the code on your watch.' });
    w.userId = req.device.userId;
    res.json({ linked: true });
  });
  api.post('/watch/unlink', (req, res) => {
    for (const [code, w] of waiting) if (w.userId === req.device.userId) waiting.delete(code);
    db.prepare("DELETE FROM oauth_tokens WHERE user_id = ? AND kind = 'watch'").run(req.device.userId);
    res.json(linked(req));
  });
  return { router, api };
}
