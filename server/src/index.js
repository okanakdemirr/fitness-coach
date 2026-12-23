import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadVapid } from './push.js';
import { createGarmin } from './garmin/client.js';
import { dirname, join } from 'node:path';

const { PUBLIC_URL, PORT = '8095', DB_FILE = 'data/fitcoach.db', APP_ORIGINS = '' } = process.env;
if (!PUBLIC_URL) throw new Error('PUBLIC_URL is required');

const { app, cleanup, notifier, health, importWorkouts } = createApp(openDb(DB_FILE), PUBLIC_URL, {
  appOrigins: APP_ORIGINS.split(',').filter(Boolean),
  vapid: loadVapid(join(dirname(DB_FILE), 'vapid.json')),
  health: { dir: join(dirname(DB_FILE), 'health-keys'), source: { name: 'garmin', title: 'Garmin', open: createGarmin() } }
});
cleanup();
notifier.resume();
setInterval(() => {
  try { notifier.remind(); } catch (e) { console.error('reminders failed:', e); }
}, 15000).unref();
// Waits for the previous round, however long it took. Does nothing while nobody has connected a watch.
const pollHealth = () => health.poll(importWorkouts).catch((e) => console.error('health sync failed:', e)).finally(() => setTimeout(pollHealth, health.pollMs).unref());
pollHealth();
setInterval(cleanup, 60 * 60 * 1000).unref();
app.listen(Number(PORT), '127.0.0.1', (err) => {
  if (err) throw err;
  console.log(`fitcoach-server on 127.0.0.1:${PORT}, public at ${PUBLIC_URL}`);
});
