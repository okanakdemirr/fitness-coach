// Reads the strength sets out of an activity file. Garmin's answers only sum sets up per exercise;
// the single sets are in the original FIT file, which arrives inside a zip.
// https://developer.garmin.com/fit/protocol/
import { inflateRawSync } from 'node:zlib';

const MAX_FILE = 30 * 1024 * 1024;
const FIT_EPOCH = 631065600; // seconds between 1970 and FIT's own start, 31 December 1989
const SET_MESSAGE = 225;
const SET_FIELDS = { 0: 'duration', 3: 'reps', 4: 'weight', 5: 'type', 6: 'start', 7: 'category', 11: 'step' };
const INVALID = { 1: 0xff, 2: 0xffff, 4: 0xffffffff };

// The first .fit file of a zip, or the bytes themselves when they are not a zip
export function unzipFit(bytes) {
  const b = Buffer.from(bytes);
  if (b.length < 4 || b.readUInt32LE(0) !== 0x04034b50) return b;
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not a zip file');
  for (let i = 0, at = b.readUInt32LE(end + 16); i < b.readUInt16LE(end + 10); i++) {
    if (b.readUInt32LE(at) !== 0x02014b50) break;
    const method = b.readUInt16LE(at + 10), size = b.readUInt32LE(at + 20), nameLength = b.readUInt16LE(at + 28), local = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + nameLength);
    if (/\.fit$/i.test(name)) {
      const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      const data = b.subarray(from, from + size);
      return method === 0 ? data : inflateRawSync(data, { maxOutputLength: MAX_FILE });
    }
    at += 46 + nameLength + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  throw new Error('No activity file in the zip');
}

// [{ started_at, seconds, reps, weight_kg, category, step }] of the active sets. What the watch did not
// record is null: a weight of zero means that none was entered.
export function readSets(bytes) {
  const b = unzipFit(bytes);
  if (b.length < 14 || b.toString('latin1', 8, 12) !== '.FIT') throw new Error('Not a FIT file');
  const end = Math.min(b.length, b[0] + b.readUInt32LE(4));
  const layouts = new Map();
  const sets = [];
  for (let at = b[0]; at < end;) {
    const header = b[at++];
    if (!(header & 0x80) && header & 0x40) { // describes the messages that follow
      const big = b[at + 1] === 1;
      const message = big ? b.readUInt16BE(at + 2) : b.readUInt16LE(at + 2);
      const count = b[at + 4];
      at += 5;
      const fields = Array.from({ length: count }, (_, i) => ({ id: b[at + i * 3], size: b[at + i * 3 + 1], unit: [1, 1, 1, 2, 2, 4, 4, 1, 4, 8, 1, 2, 4, 1, 8, 8, 8][b[at + i * 3 + 2] & 0x1f] ?? 1 }));
      at += count * 3;
      let extra = 0;
      if (header & 0x20) {
        const n = b[at++];
        for (let i = 0; i < n; i++) extra += b[at + i * 3 + 1];
        at += n * 3;
      }
      layouts.set(header & 0x0f, { big, message, fields, size: fields.reduce((t, f) => t + f.size, extra) });
      continue;
    }
    const layout = layouts.get(header & 0x80 ? (header >> 5) & 3 : header & 0x0f);
    if (!layout) throw new Error('Damaged FIT file');
    if (layout.message === SET_MESSAGE) {
      const raw = {};
      let pos = at;
      for (const { id, size, unit } of layout.fields) {
        const name = SET_FIELDS[id];
        if (name && unit <= 4) { // lists keep their first entry
          const v = layout.big ? b.readUIntBE(pos, unit) : b.readUIntLE(pos, unit);
          raw[name] = v === INVALID[unit] ? null : v;
        }
        pos += size;
      }
      if (raw.type === 1) {
        sets.push({
          started_at: raw.start ? new Date((raw.start + FIT_EPOCH) * 1000).toISOString() : null, seconds: raw.duration ? Math.round(raw.duration / 1000) : null,
          reps: raw.reps || null, weight_kg: raw.weight ? Math.round(raw.weight / 16 * 100) / 100 : null, category: raw.category ?? null, step: raw.step ?? null
        });
      }
    }
    at += layout.size;
  }
  return sets;
}
