import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadVapid } from './push.js';
import { createGarmin } from './garmin/client.js';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Every setting is explained in settings.conf.example
const { PUBLIC_URL, HOST = '127.0.0.1', PORT = '8095', DB_FILE = 'data/fitcoach.db', APP_ORIGINS = '', TRUST_PROXY = 'loopback', DAILY_BACKUP } = process.env;
if (!URL.canParse(PUBLIC_URL) || !(PUBLIC_URL.startsWith('https://') || new URL(PUBLIC_URL).hostname === 'localhost')) {
  console.error('Set PUBLIC_URL to the https:// address of this server, for example https://fit.example.com');
  process.exit(1);
}

const { app, cleanup, notifier, health, importWorkouts } = createApp(openDb(DB_FILE), PUBLIC_URL, {
  appOrigins: APP_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
  trustProxy: TRUST_PROXY,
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
if (DAILY_BACKUP === 'on') {
  // In its own process, so copying the database never holds up a request
  const backup = () => fork(fileURLToPath(new URL('backup.js', import.meta.url)), ['--once-a-day'])
    .on('error', (e) => console.error('backup failed:', e.message))
    .on('exit', (code) => { if (code) console.error('backup failed'); });
  backup();
  setInterval(backup, 60 * 60 * 1000).unref();
}
app.listen(Number(PORT), HOST, (err) => {
  if (err) throw err;
  console.log(`fitcoach-server on ${HOST}:${PORT}, public at ${PUBLIC_URL}`);
});
