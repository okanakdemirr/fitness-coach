// Turns Garmin's answers into FitCoach's own field names. The only other file that knows Garmin is client.js.
// Garmin sends zero or a negative number for "not measured"; those become missing values, never zeros.
const measured = (v) => (Number.isFinite(v) && v > 0 ? v : null);
const amount = (v) => (Number.isFinite(v) && v >= 0 ? v : null); // zero is a real answer: no steps, no minutes
const minutes = (seconds) => (amount(seconds) === null ? null : Math.round(seconds / 60));
const round = (v) => (v === null ? null : Math.round(v * 10) / 10);

// "2026-12-23T07:10:00.0" and "2026-12-23 07:10:00" are UTC without saying so; sleep times are milliseconds
export function utc(v) {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(`${String(v).replace(' ', 'T').replace(/(\.\d{1,3})\d*$/, '$1').replace(/Z$/, '')}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Drops missing values, and the whole section when nothing in it was measured
const section = (fields) => {
  const entries = Object.entries(fields).filter(([, v]) => v !== null && v !== undefined);
  return entries.length ? Object.fromEntries(entries) : null;
};

// Which day sections each of Garmin's answers fills
export const PARTS = { summaries: ['measured', 'heart', 'stress', 'body_battery', 'respiration', 'oxygen', 'activity'], hrv: ['hrv'], sleep: ['sleep'], vo2max: ['vo2max'] };

export function mapDays({ summaries = [], hrv = [], sleep = [], vo2max = [] }) {
  const days = new Map();
  const put = (date, sections) => {
    const found = Object.fromEntries(Object.entries(sections).filter(([, v]) => v));
    if (date && Object.keys(found).length) days.set(date, { ...days.get(date), ...found });
  };

  // Another app connected to Garmin can add its own row for a day: the watch wins
  for (const s of summaries.toSorted((a, b) => Number(a.source === 'garmin') - Number(b.source === 'garmin'))) {
    if (!s.includesWellnessData) continue;
    const { heartRate: hr = {}, stress = {}, bodyBattery: bb = {}, respiration: r = {}, pulseOx: o = {}, movement = {}, calories: c = {}, intensityMinutes: im = {} } = s;
    const min = (ms) => (Number.isFinite(ms) ? minutes(ms / 1000) : null);
    put(s.calendarDate, {
      measured: section({ from: utc(s.wellnessChronology?.startTimestampGmt), to: utc(s.wellnessChronology?.endTimestampGmt) }),
      heart: section({ resting_bpm: measured(hr.restingValue), min_bpm: measured(hr.minValue), max_bpm: measured(hr.maxValue) }),
      stress: measured(stress.avgLevel) && section({
        avg: stress.avgLevel, max: measured(stress.maxLevel), rest_min: min(stress.restDurationInMillis), low_min: min(stress.lowStressDurationInMillis),
        medium_min: min(stress.mediumStressDurationInMillis), high_min: min(stress.highStressDurationInMillis)
      }),
      body_battery: measured(bb.maxValue) && section({ min: measured(bb.minValue), max: bb.maxValue, latest: measured(bb.latestValue), charged: amount(bb.chargedValue), drained: amount(bb.drainedValue) }),
      respiration: section({ avg_per_min: measured(r.avgValue), min_per_min: measured(r.minValue), max_per_min: measured(r.maxValue) }),
      oxygen: section({ avg_pct: measured(o.avgValue), min_pct: measured(o.minValue) }),
      activity: section({
        steps: amount(movement.steps?.value), step_goal: measured(movement.steps?.goal), distance_m: round(amount(movement.steps?.distanceInMeters)),
        floors: amount(movement.floorsAscended?.value), active_kcal: amount(c.burnedActive), resting_kcal: measured(c.burnedResting),
        moderate_min: amount(im.moderate), vigorous_min: amount(im.vigorous)
      })
    });
  }

  for (const h of hrv) {
    put(h.calendarDate, { hrv: (measured(h.lastNightAvg) || measured(h.weeklyAvg)) && section({
      night_avg_ms: measured(h.lastNightAvg), week_avg_ms: measured(h.weeklyAvg), night_high_ms: measured(h.lastNight5MinHigh),
      status: h.status && h.status !== 'NONE' ? h.status.toLowerCase() : null,
      usual_low_ms: measured(h.baseline?.balancedLow), usual_high_ms: measured(h.baseline?.balancedUpper)
    }) });
  }

  for (const s of sleep.toSorted((a, b) => (a.sleepTimeSeconds ?? 0) - (b.sleepTimeSeconds ?? 0))) {
    if (!measured(s.sleepTimeSeconds)) continue;
    put(s.calendarDate, { sleep: section({
      from: utc(s.sleepStartTimestampGMT), to: utc(s.sleepEndTimestampGMT), asleep_min: minutes(s.sleepTimeSeconds),
      deep_min: minutes(s.deepSleepSeconds), light_min: minutes(s.lightSleepSeconds), rem_min: minutes(s.remSleepSeconds), awake_min: minutes(s.awakeSleepSeconds),
      nap_min: minutes(s.napTimeSeconds), times_awake: amount(s.awakeCount),
      score: measured(s.sleepScores?.overall?.value), score_label: s.sleepScores?.overall?.qualifierKey?.toLowerCase(),
      avg_bpm: measured(s.avgHeartRate), avg_respiration_per_min: round(measured(s.averageRespirationValue)), avg_oxygen_pct: round(measured(s.averageSpO2Value)), avg_stress: round(measured(s.avgSleepStress))
    }) });
  }

  for (const v of vo2max) {
    const best = v.generic ?? v.cycling;
    put(best?.calendarDate, { vo2max: section({ value: measured(best?.vo2MaxPreciseValue) ?? measured(best?.vo2MaxValue) }) });
  }
  return days;
}

export function mapActivity(a) {
  const zones = [1, 2, 3, 4, 5].map((n) => amount(a[`hrTimeInZone_${n}`]));
  return {
    id: String(a.activityId), started_at: utc(a.startTimeGMT),
    ...section({
      name: a.activityName, type: a.activityType?.typeKey, duration_s: Math.round(a.duration ?? 0), elapsed_s: Math.round(a.elapsedDuration ?? a.duration ?? 0),
      distance_m: round(measured(a.distance)), kcal: measured(a.calories) && Math.round(a.calories),
      avg_bpm: measured(a.averageHR), max_bpm: measured(a.maxHR), zone_seconds: zones.some((z) => z !== null) ? zones.map((z) => (z === null ? null : Math.round(z))) : null,
      training_load: round(measured(a.activityTrainingLoad)), aerobic_effect: round(measured(a.aerobicTrainingEffect)), anaerobic_effect: round(amount(a.anaerobicTrainingEffect)),
      body_battery_change: Number.isFinite(a.differenceBodyBattery) ? a.differenceBodyBattery : null, vo2max: measured(a.vO2MaxValue), has_sets: a.activityType?.typeKey === 'strength_training' || null
    })
  };
}

// Rows are arrays whose column order Garmin describes next to them. Gives [milliseconds, value] pairs.
export function mapSeries(rows, descriptors, indexKey, nameKey, valueName) {
  const column = (name) => descriptors?.find((d) => d[nameKey] === name)?.[indexKey];
  const t = column('timestamp') ?? 0;
  const v = column(valueName) ?? 1;
  return (rows ?? []).filter((r) => Number.isFinite(r?.[t]) && measured(r[v])).map((r) => [r[t], r[v]]);
}
