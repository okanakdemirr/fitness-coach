// node src/cli.js add-user <username> [timezone]   prints the generated password once
import { randomBytes } from 'node:crypto';
import { createUser, openDb } from './db.js';

const [cmd, username, timezone] = process.argv.slice(2);
if (cmd !== 'add-user' || !username) {
  console.error('Usage: node src/cli.js add-user <username> [timezone]');
  process.exit(1);
}
const password = randomBytes(12).toString('base64url');
createUser(openDb(process.env.DB_FILE ?? 'data/fitcoach.db'), username, password, timezone);
console.log(`username: ${username}\npassword: ${password}`);
