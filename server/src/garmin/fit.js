// Reads the strength sets, the workout they followed and the heart rate out of an activity file. Garmin's answers only sum sets up per exercise;
// the single sets are in the original FIT file, which arrives inside a zip.
// https://developer.garmin.com/fit/protocol/
import { inflateRawSync } from 'node:zlib';

const MAX_FILE = 30 * 1024 * 1024;
const FIT_EPOCH = 631065600; // seconds between 1970 and FIT's own start, 31 December 1989
const MESSAGES = {
  20: { kind: 'record', fields: { 3: 'bpm' } },
  225: { kind: 'set', fields: { 0: 'duration', 3: 'reps', 4: 'weight', 5: 'type', 6: 'start', 7: 'category', 11: 'step' } },
  26: { kind: 'workout', fields: { 8: 'name' } },
  27: { kind: 'step', fields: { 254: 'index', 0: 'name', 1: 'by', 2: 'value', 4: 'times', 7: 'intensity', 8: 'note', 10: 'category', 11: 'exercise' } },
  264: { kind: 'title', fields: { 0: 'category', 1: 'exercise', 2: 'name' } }
};
const TEXT = 7;
const REPEAT = 6;
const WARM_UP = 2;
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

// The messages listed above: [{ kind, ...fields }]
function readMessages(bytes) {
  const b = unzipFit(bytes);
  if (b.length < 14 || b.toString('latin1', 8, 12) !== '.FIT') throw new Error('Not a FIT file');
  const end = Math.min(b.length, b[0] + b.readUInt32LE(4));
  const layouts = new Map();
  const found = [];
  let clock = 0; // the time of the last message; some only carry its lowest five bits
  for (let at = b[0]; at < end;) {
    const header = b[at++];
    if (!(header & 0x80) && header & 0x40) { // describes the messages that follow
      const big = b[at + 1] === 1;
      const message = big ? b.readUInt16BE(at + 2) : b.readUInt16LE(at + 2);
      const count = b[at + 4];
      at += 5;
      const fields = Array.from({ length: count }, (_, i) => ({ id: b[at + i * 3], size: b[at + i * 3 + 1], text: (b[at + i * 3 + 2] & 0x1f) === TEXT, unit: [1, 1, 1, 2, 2, 4, 4, 1, 4, 8, 1, 2, 4, 1, 8, 8, 8][b[at + i * 3 + 2] & 0x1f] ?? 1 }));
      at += count * 3;
      let extra = 0;
      if (header & 0x20) {
        const n = b[at++];
        for (let i = 0; i < n; i++) extra += b[at + i * 3 + 1];
        at += n * 3;
      }
      layouts.set(header & 0x0f, { big, message, fields, size: fields.reduce((t, f) => t + f.size, extra), clockAt: fields.some((f) => f.id === 253) ? fields.slice(0, fields.findIndex((f) => f.id === 253)).reduce((t, f) => t + f.size, 0) : -1 });
      continue;
    }
    const layout = layouts.get(header & 0x80 ? (header >> 5) & 3 : header & 0x0f);
    if (!layout) throw new Error('Damaged FIT file');
    if (header & 0x80) clock += ((header & 31) - clock) & 31;
    else if (layout.clockAt >= 0) clock = layout.big ? b.readUInt32BE(at + layout.clockAt) : b.readUInt32LE(at + layout.clockAt);
    const wanted = MESSAGES[layout.message];
    if (wanted) {
      const raw = { kind: wanted.kind, at: clock };
      let pos = at;
      for (const { id, size, unit, text } of layout.fields) {
        const name = wanted.fields[id];
        if (name && text) raw[name] = b.toString('utf8', pos, pos + size).split('\0')[0].trim();
        else if (name && unit <= 4) { // lists keep their first entry
          const v = layout.big ? b.readUIntBE(pos, unit) : b.readUIntLE(pos, unit);
          raw[name] = v === INVALID[unit] ? null : v;
        }
        pos += size;
      }
      found.push(raw);
    }
    at += layout.size;
  }
  return found;
}

// sets: [{ started_at, seconds, reps, weight_kg, category, step }] of the active sets. What the watch did not
// record is null: a weight of zero means that none was entered.
// heart: [[milliseconds, bpm]] over the whole activity
// plan: the workout the activity followed, { name, steps: [{ index, name, note, warm_up, sets }] }, or null
export function readActivity(bytes) {
  const all = readMessages(bytes);
  const of = (kind) => all.filter((m) => m.kind === kind);
  const sets = of('set').filter((s) => s.type === 1).map((s) => ({
    started_at: s.start ? new Date((s.start + FIT_EPOCH) * 1000).toISOString() : null, seconds: s.duration ? Math.round(s.duration / 1000) : null,
    reps: s.reps || null, weight_kg: s.weight ? Math.round(s.weight / 16 * 100) / 100 : null, category: s.category ?? null, step: s.step ?? null
  }));
  const [workout] = of('workout'), steps = of('step'), titles = of('title');
  return {
    sets,
    heart: of('record').filter((r) => r.at && r.bpm).map((r) => [(r.at + FIT_EPOCH) * 1000, r.bpm]),
    plan: workout ? {
      name: workout.name || null,
      steps: steps.filter((s) => s.by !== REPEAT && (s.category != null || s.intensity === WARM_UP)).map((s) => ({
        index: s.index, note: s.note ?? '', warm_up: s.intensity === WARM_UP,
        name: titles.find((t) => t.category === s.category && t.exercise === s.exercise)?.name || s.name || null,
        sets: steps.find((r) => r.by === REPEAT && r.value <= s.index && r.index > s.index)?.times || 1
      }))
    } : null
  };
}
export const readSets = (bytes) => readActivity(bytes).sets;
