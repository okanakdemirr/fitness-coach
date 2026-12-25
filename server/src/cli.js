// node src/cli.js add-user <username> [timezone]   prints the generated password once (time zone: TIMEZONE when left out)
// node src/cli.js reset-link [username]           prints a one-time link to set a new password (needs PUBLIC_URL)
import { randomBytes } from 'node:crypto';
import { createResetToken, createUser, openDb } from './db.js';

const [cmd, username, timezone] = process.argv.slice(2);
const { DB_FILE = 'data/fitcoach.db', PUBLIC_URL, TIMEZONE } = process.env;
if (cmd === 'add-user' && username) {
  const password = randomBytes(12).toString('base64url');
  createUser(openDb(DB_FILE), username, password, timezone || TIMEZONE || undefined);
  console.log(`username: ${username}\npassword: ${password}`);
} else if (cmd === 'reset-link' && PUBLIC_URL) {
  const url = new URL('/reset', PUBLIC_URL);
  url.searchParams.set('token', createResetToken(openDb(DB_FILE), username));
  console.log(url.href);
} else {
  console.error('Usage: node src/cli.js add-user <username> [timezone]\n       PUBLIC_URL=https://... node src/cli.js reset-link [username]');
  process.exit(1);
}
