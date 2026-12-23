// Writes a FIT workout file, which the FitCoach app on the watch hands to the watch's own strength activity.
// https://developer.garmin.com/fit/file-types/workout/
const FIT_EPOCH = 631065600;
const TYPES = { enum: [0x00, 1, 0xff], u16: [0x84, 2, 0xffff], u32: [0x86, 4, 0xffffffff], u32z: [0x8c, 4, 0] };
const DURATION = { time: 0, open: 5, repeat: 6, reps: 29 };
const INTENSITY = { active: 0, rest: 1, warmup: 2 };

export function crc(bytes) {
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0xa001 : c >> 1;
  }
  return c;
}

// One message with its own layout: [field number, type or text length, value]
function message(number, fields) {
  const layout = Buffer.alloc(6 + fields.length * 3);
  layout[0] = 0x40; layout.writeUInt16LE(number, 3); layout[5] = fields.length;
  const values = fields.map(([id, type, value], i) => {
    const text = typeof type === 'number';
    const [base, size, invalid] = text ? [0x07, type] : TYPES[type];
    layout.set([id, size, base], 6 + i * 3);
    const v = Buffer.alloc(size);
    if (text) v.write(value ?? '', 0, size - 1); // write() never splits a character
    else v.writeUIntLE(value ?? invalid, 0, size);
    return v;
  });
  return Buffer.concat([layout, Buffer.from([0]), ...values]);
}

// steps: { name, notes, kind: 'active' | 'rest' | 'warmup', reps | seconds | (neither: until the lap button),
// category, exercise, weight_kg } or { repeat_from, times }
export function workoutFile({ name, id, steps, now = Date.now() }) {
  // The watch takes an exercise's name from a title message, not from its step
  const titles = [...new Map(steps.filter((s) => s.exercise != null).map((s) => [`${s.category}/${s.exercise}`, s])).values()];
  const data = Buffer.concat([
    message(0, [[0, 'enum', 5], [1, 'u16', 255], [2, 'u16', 0], [3, 'u32z', id], [4, 'u32', Math.floor(now / 1000) - FIT_EPOCH]]),
    message(26, [[4, 'enum', 10], [11, 'enum', 20], [5, 'u32z', 32], [6, 'u16', steps.length], [8, 40, name]]),
    ...steps.map((s, i) => {
      const repeat = s.repeat_from != null;
      const by = repeat ? 'repeat' : s.reps ? 'reps' : s.seconds ? 'time' : 'open';
      return message(27, [
        [254, 'u16', i], ...(s.name ? [[0, 40, s.name]] : []), [1, 'enum', DURATION[by]],
        [2, 'u32', { repeat: s.repeat_from, reps: s.reps, time: s.seconds * 1000, open: null }[by]],
        [3, 'enum', repeat ? null : 2], [4, 'u32', repeat ? s.times : 0],
        [7, 'enum', repeat ? null : INTENSITY[s.kind ?? 'active']], ...(s.notes ? [[8, 80, s.notes]] : []),
        [10, 'u16', s.category], [11, 'u16', s.exercise],
        [12, 'u16', s.weight_kg ? Math.round(s.weight_kg * 100) : null], [13, 'u16', s.weight_kg ? 1 : null]
      ]);
    }),
    ...titles.map((s, i) => message(264, [[254, 'u16', i], [0, 'u16', s.category], [1, 'u16', s.exercise], [2, 40, s.name]]))
  ]);
  const head = Buffer.alloc(14);
  head[0] = 14; head[1] = 0x10; head.writeUInt16LE(2100, 2); head.writeUInt32LE(data.length, 4); head.write('.FIT', 8, 'latin1');
  head.writeUInt16LE(crc(head.subarray(0, 12)), 12);
  const body = Buffer.concat([head, data]);
  const end = Buffer.alloc(2);
  end.writeUInt16LE(crc(body));
  return Buffer.concat([body, end]);
}
