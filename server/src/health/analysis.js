// Compares a value with the same person's own recent history. Says "unknown" rather than guess.
export const MIN_HISTORY = 14;
const MIN_COVERAGE = 0.6;

export function median(values) {
  const v = values.toSorted((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length ? (v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) : null;
}
const round = (v) => Math.round(v * 10) / 10;

// The range most days fall in: median and median deviation, so one odd day does not shift it.
// `step` is the smallest difference that means anything for this metric.
export function usualRange(values, step) {
  if (values.length < MIN_HISTORY) return null;
  const middle = median(values);
  const spread = Math.max(step, 1.5 * 1.4826 * median(values.map((v) => Math.abs(v - middle))));
  return { median: round(middle), low: round(middle - spread), high: round(middle + spread), days: values.length };
}

export const compare = (value, range) => (value === null || !range ? 'unknown' : value < range.low ? 'lower_than_usual' : value > range.high ? 'higher_than_usual' : 'usual');

// `recent` and `earlier` hold one entry per day, null when there is no value
export function trend(recent, earlier, step) {
  const have = (list) => list.filter((v) => v !== null);
  const a = have(recent), b = have(earlier);
  const enough = (list, all) => list.length >= 4 && list.length >= all.length * MIN_COVERAGE;
  const now = median(a), before = median(b);
  const summary = {
    median: now === null ? null : round(now), min: a.length ? Math.min(...a) : null, max: a.length ? Math.max(...a) : null,
    days_with_data: a.length, earlier_median: before === null ? null : round(before), earlier_days_with_data: b.length
  };
  if (!enough(a, recent) || !enough(b, earlier)) return { ...summary, change: null, direction: 'unknown', reason: 'not_enough_days' };
  const change = round(now - before);
  return { ...summary, change, direction: Math.abs(change) < step ? 'steady' : change > 0 ? 'up' : 'down' };
}
