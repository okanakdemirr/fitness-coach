import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadVapid } from './push.js';
import { dirname, join } from 'node:path';

const { PUBLIC_URL, PORT = '8095', DB_FILE = 'data/fitcoach.db', APP_ORIGINS = '' } = process.env;
if (!PUBLIC_URL) throw new Error('PUBLIC_URL is required');

const { app, cleanup, notifier } = createApp(openDb(DB_FILE), PUBLIC_URL, {
  appOrigins: APP_ORIGINS.split(',').filter(Boolean),
  vapid: loadVapid(join(dirname(DB_FILE), 'vapid.json'))
});
cleanup();
notifier.resume();
setInterval(() => {
  try { notifier.remind(); } catch (e) { console.error('reminders failed:', e); }
}, 15000).unref();
setInterval(cleanup, 60 * 60 * 1000).unref();
app.listen(Number(PORT), '127.0.0.1', (err) => {
  if (err) throw err;
  console.log(`fitcoach-server on 127.0.0.1:${PORT}, public at ${PUBLIC_URL}`);
});
