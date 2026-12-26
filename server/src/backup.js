// Writes a consistent copy of the live database to data/backups and keeps the newest 30.
// --once-a-day: does nothing when today's copy exists
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const file = process.env.DB_FILE || 'data/fitcoach.db';
if (!existsSync(file)) throw new Error(`No database at ${file}`);
const dir = join(dirname(file), 'backups');
mkdirSync(dir, { recursive: true, mode: 0o700 });

const target = join(dir, `fitcoach-${new Date().toISOString().slice(0, 10)}.db`);
if (process.argv.includes('--once-a-day') && existsSync(target)) process.exit();
const part = `${target}.part`;
rmSync(part, { force: true });
const db = new DatabaseSync(file);
db.prepare('VACUUM INTO ?').run(part);
db.close();
chmodSync(part, 0o600);
const copy = new DatabaseSync(part, { readOnly: true });
const { integrity_check } = copy.prepare('PRAGMA integrity_check').get();
copy.close();
if (integrity_check !== 'ok') throw new Error(`Backup is damaged: ${integrity_check}`);
renameSync(part, target);

const old = readdirSync(dir).filter((f) => /^fitcoach-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -30);
for (const f of old) rmSync(join(dir, f));
console.log(`backup ok: ${target}`);
