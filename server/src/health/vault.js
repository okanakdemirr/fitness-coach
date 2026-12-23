// Encrypts health data with one key per person, kept in files next to the database but outside it.
// The nightly copies hold only the database, so deleting a key also makes old copies unreadable.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createVault(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (userId) => {
    if (!/^[\w-]+$/.test(userId)) throw new Error('Bad user id');
    return join(dir, `${userId}.key`);
  };
  const keyOf = (userId) => readFileSync(file(userId));
  return {
    // Keeps the key a person already has
    prepare(userId) {
      try { writeFileSync(file(userId), randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    },
    // `label` ties a value to its place, so rows cannot be swapped
    seal(userId, label, value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keyOf(userId), iv).setAAD(Buffer.from(`${userId}|${label}`));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    unseal(userId, label, sealed) {
      const raw = Buffer.from(sealed, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', keyOf(userId), raw.subarray(0, 12)).setAAD(Buffer.from(`${userId}|${label}`)).setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    },
    destroy: (userId) => rmSync(file(userId), { force: true })
  };
}
