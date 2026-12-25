// Assistant tools for health data, read-only except add_watch_workout. Only added for people who connected a watch.
// Every answer says when its data was measured and synced, and why a value is missing.
import { z } from 'zod';
import { CATEGORIES, SECTIONS } from './categories.js';
import { MIN_HISTORY, agreement, compare, median, performance, rankCorrelation, regularity, trend, usualRange } from './analysis.js';
import { addDays } from './health.js';
import { createImporter, heartByExercise, workoutFor } from './workouts.js';

export const HEALTH_INSTRUCTIONS = ' The user also connected a watch; the health tools read its data. Say how old the data is when it matters, using device_synced_at and measured_to. '
  + 'null means there is no value, never zero; the missing list says why. Never diagnose, and do not judge from one metric. Before saying whether to train or how hard, call get_recovery_status: it holds the coach notes, today\'s plan and a reading that needs at least two signals to agree. Coach notes about injuries come before every metric. '
  + 'For a weekly review combine get_health_trends (7 days), get_history and get_body. '
  + 'If the user describes a symptom such as chest pain or fainting, do not interpret metrics; tell them to see a doctor. Suggest changes to a plan and save them only after the user agrees.';

const SPARSE = 'Not measured every day; the watch estimates it only after some runs, walks or rides.';
// path, category, smallest meaningful step, and whether today's value is already final in the morning
const METRICS = {
  resting_heart_rate: { of: ['heart', 'resting_bpm'], unit: 'bpm', step: 2 },
  hrv: { of: ['hrv', 'night_avg_ms'], unit: 'ms', step: 4, overnight: true },
  sleep_duration: { of: ['sleep', 'asleep_min'], unit: 'min', step: 30, overnight: true },
  sleep_score: { of: ['sleep', 'score'], unit: 'of 100', step: 5, overnight: true },
  body_battery_high: { of: ['body_battery', 'max'], unit: 'of 100', step: 8 },
  stress: { of: ['stress', 'avg'], unit: 'of 100', step: 4 },
  steps: { of: ['activity', 'steps'], unit: 'steps', step: 1000 },
  active_calories: { of: ['activity', 'active_kcal'], unit: 'kcal', step: 75 },
  respiration: { of: ['respiration', 'avg_per_min'], unit: 'breaths/min', step: 1 },
  blood_oxygen: { of: ['oxygen', 'avg_pct'], unit: '%', step: 1 }
};
const FIELDS = {
  heart: ['resting_bpm', 'min_bpm', 'max_bpm'],
  hrv: ['night_avg_ms', 'week_avg_ms', 'night_high_ms', 'status', 'usual_low_ms', 'usual_high_ms'],
  sleep: ['from', 'to', 'asleep_min', 'deep_min', 'light_min', 'rem_min', 'awake_min', 'nap_min', 'times_awake', 'score', 'score_label', 'avg_bpm', 'avg_respiration_per_min', 'avg_oxygen_pct', 'avg_stress'],
  body_battery: ['min', 'max', 'latest', 'charged', 'drained'],
  stress: ['avg', 'max', 'rest_min', 'low_min', 'medium_min', 'high_min'],
  activity: ['steps', 'step_goal', 'distance_m', 'floors', 'active_kcal', 'resting_kcal', 'moderate_min', 'vigorous_min'],
  respiration: ['avg_per_min', 'min_per_min', 'max_per_min'],
  oxygen: ['avg_pct', 'min_pct'],
  vo2max: ['value']
};
const PROBLEMS = {
  rejected: 'The watch account refused the key. The user has to enter a new key in FitCoach, under Settings.',
  limited: 'The watch account is getting too many requests right now. Try again in a few minutes.',
  unavailable: 'The watch account cannot be reached right now.'
};

const day = z.string().regex(/^\d{4}-\d\d-\d\d$/).refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), 'Not a real date');
const oneDay = { date: day.optional().describe('YYYY-MM-DD in the user\'s time zone; today when left out') };
const range = {
  from: day.optional().describe('First day, YYYY-MM-DD; six days before "to" when left out'),
  to: day.optional().describe('Last day, YYYY-MM-DD; today when left out')
};
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerHealthTools(server, health, store, timezone) {
  const today = () => store.today().date;
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' });
  const local = (at) => {
    if (!at) return null;
    const p = Object.fromEntries(format.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}${p.timeZoneName.replace(/^GMT|^UTC/, '').replace('−', '-') || '+00:00'}`;
  };
  const dates = (from, to) => Array.from({ length: Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1 }, (_, i) => addDays(from, i));

  // Why a day has no such section
  function reason(section, date) {
    if (SECTIONS[section] && !health.allows(SECTIONS[section])) return 'not_permitted';
    if (!health.filled_from || date < health.filled_from) return 'not_fetched';
    if (!health.device_synced_at || date >= local(health.device_synced_at).slice(0, 10)) return 'not_synced';
    return 'not_measured';
  }
  // All fields of a section, null where nothing was measured
  const filled = (section, d) => Object.fromEntries(FIELDS[section].map((f) => [f, ['from', 'to'].includes(f) ? local(d?.[section]?.[f]) : d?.[section]?.[f] ?? null]));

  function envelope(data, { from, to, days, section, sections = [section] }) {
    const list = dates(from, to);
    const span = (d) => (sections.length === 1 && section === 'sleep' ? d.sleep : d.measured) ?? {};
    const present = list.filter((d) => sections.some((s) => days.get(d)?.[s]));
    const spans = present.map((d) => span(days.get(d)));
    return {
      source: health.name, measured_from: local(spans.map((s) => s.from).filter(Boolean).sort()[0]), measured_to: local(spans.map((s) => s.to).filter(Boolean).sort().at(-1)),
      device_synced_at: local(health.device_synced_at), fetched_at: local(health.fetched_at),
      ...(health.error && { problem: PROBLEMS[health.error] ?? 'The last read of the watch account was incomplete. Newer data may be missing.' }),
      coverage: { days_expected: list.length, days_with_data: present.length },
      missing: sections.flatMap((s) => {
        const gone = list.filter((d) => !days.get(d)?.[s]);
        return Object.entries(Object.groupBy(gone, (d) => reason(s, d))).map(([why, on]) => ({ what: s, reason: why, ...(list.length > 1 && { days: on.length > 31 ? `${on.length} days` : on }) }));
      }),
      data
    };
  }

  const answer = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
  function tool(name, title, description, inputSchema, run, annotations = readOnly) {
    server.registerTool(name, { title, description, inputSchema, annotations }, async (input) => {
      let result, outcome = 'ok';
      try { result = await run(input); } catch (e) {
        if (e.readable) return fail(e.message);
        if (!PROBLEMS[e.code]) throw e;
        outcome = e.code;
        result = fail(`${PROBLEMS[e.code]} Daily values that were already read are still available.`);
      }
      health.log(name, outcome);
      return result;
    });
  }

  const check = (from, to) => (to > today() ? 'That day has not happened yet.' : from > to ? '"from" is after "to".' : dates(from, to).length > 90 ? 'At most 90 days at once.' : null);
  // A tool that lists one section day by day
  const daily = (name, title, description, section, extra = (rows) => ({ days: rows })) => tool(name, title, description, range, ({ to = today(), from = addDays(to, -6) }) => {
    const problem = check(from, to);
    if (problem) return fail(problem);
    const days = health.days(from, to);
    const rows = dates(from, to).filter((d) => days.get(d)?.[section]).map((d) => ({ date: d, ...filled(section, days.get(d)) }));
    return answer(envelope(extra(rows, days), { from, to, days, section }));
  });

  const clock = (ms) => local(ms).slice(11, 16);
  // Hour by hour in local time, or every point
  function series(points, resolution) {
    if (resolution === 'detailed') return { points: points.map(([t, v]) => [clock(t), v]), columns: ['time', 'value'] };
    const hours = Object.groupBy(points, ([t]) => local(t).slice(0, 13));
    return { hours: Object.entries(hours).map(([h, list]) => {
      const v = list.map((p) => p[1]);
      return { hour: `${h.slice(11)}:00`, avg: Math.round(v.reduce((a, b) => a + b) / v.length), min: Math.min(...v), max: Math.max(...v) };
    }) };
  }
  const resolution = z.enum(['summary', 'hourly', 'detailed']).default('summary').describe('"hourly" and "detailed" (every few minutes) are read live from the watch account; only ask when the course of the day matters');

  const oneDaySeries = (name, title, description, section, read) => tool(name, title, description, { ...oneDay, resolution }, async ({ date = today(), resolution: how }) => {
    const problem = check(date, date);
    if (problem) return fail(problem);
    const days = health.days(date, date);
    const data = { date, ...filled(section, days.get(date)) };
    const allowed = health.allows(SECTIONS[section]);
    if (how !== 'summary') Object.assign(data, allowed ? series(await read(date), how) : {});
    return answer(envelope(data, { from: date, to: date, days, section }));
  });

  tool('get_health_summary', 'Get health summary', 'Everything the watch measured on one day: heart rate, HRV, sleep, stress, Body Battery, activity, breathing and blood oxygen. The best first call for "how am I today?".', oneDay, ({ date = today() }) => {
    const problem = check(date, date);
    if (problem) return fail(problem);
    const days = health.days(date, date);
    const sections = Object.keys(FIELDS).filter((s) => s !== 'vo2max');
    const data = { date, day_in_progress: date === today(), ...Object.fromEntries(sections.map((s) => [s, days.get(date)?.[s] ? filled(s, days.get(date)) : null])) };
    return answer(envelope(data, { from: date, to: date, days, sections }));
  });
  oneDaySeries('get_heart_rate', 'Get heart rate', 'Resting, lowest and highest heart rate of one day, optionally hour by hour or every two minutes.', 'heart', health.heartRate);
  daily('get_hrv', 'Get HRV', 'Overnight heart rate variability per day: average, weekly average, the watch\'s own status and the range it considers usual for this person. The date is the morning after the night.', 'hrv');
  daily('get_sleep', 'Get sleep', 'Sleep per night: bedtime, wake time, duration, stages, score. The date is the morning the user woke up, so "last night" is today. With 7 or more nights it also tells how regular bedtime and wake time are. There is no minute-by-minute stage timeline.', 'sleep', (rows) => {
    const times = (key) => rows.filter((r) => r[key]).map((r) => (Number(r[key].slice(11, 13)) * 60 + Number(r[key].slice(14, 16)) + 720) % 1440);
    const show = (key) => {
      const r = regularity(times(key));
      const m = r && (Math.round(r.median) + 720) % 1440;
      return r && { median_time: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, usual_shift_min: r.usual_shift_min };
    };
    return { days: rows, regularity: rows.length < 7 ? null : { nights: rows.length, bedtime: show('from'), wake_time: show('to') } };
  });
  oneDaySeries('get_body_battery', 'Get Body Battery', 'Garmin\'s energy estimate (5 to 100) for one day: lowest, highest, latest, charged and drained, optionally hour by hour.', 'body_battery', health.bodyBattery);
  daily('get_stress', 'Get stress', 'Stress per day (0 to 100, from heart rate variability while awake) and minutes at each level. Only daily values exist; the source gives no values within a day.', 'stress');
  daily('get_daily_activity', 'Get daily activity', 'Steps, distance, floors, calories and intensity minutes per day, plus the newest VO2 max estimate. Today is still in progress.', 'activity', (rows) => {
    if (!health.allows('activity')) return { days: rows, vo2max: null };
    const known = [...health.days(addDays(today(), -400), today())].filter(([, d]) => d.vo2max).at(-1);
    return { days: rows, vo2max: known ? { value: known[1].vo2max.value, measured_on: known[0] } : null, vo2max_note: SPARSE };
  });

  const value = (days, date, { of: [section, field] }) => days.get(date)?.[section]?.[field] ?? null;
  const permitted = (m) => health.allows(SECTIONS[m.of[0]]);

  tool('get_health_trends', 'Get health trends',
    'How metrics changed over 7, 14, 30 or 90 days, compared with the period before (90 days: second half against first half). Says "unknown" when too few days have data. A change that appears together with training is not proof that one caused the other.',
    { metrics: z.array(z.enum(Object.keys(METRICS))).min(1).max(10).default(['resting_heart_rate', 'hrv', 'sleep_duration', 'stress']), days: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]).default(30) },
    ({ metrics, days: length }) => {
      const span = length === 90 ? 45 : length;
      const all = health.days(addDays(today(), -91), today());
      const names = [...new Set(metrics)];
      const results = names.map((name) => {
        const m = METRICS[name];
        if (!permitted(m)) return { metric: name, direction: 'unknown', reason: 'not_permitted' };
        // Day totals are only complete the next day
        const end = m.overnight && value(all, today(), m) !== null ? today() : addDays(today(), -1);
        const period = (to) => ({ from: addDays(to, 1 - span), to });
        const recent = period(end), earlier = period(addDays(end, -span));
        const read = (p) => dates(p.from, p.to).map((d) => value(all, d, m));
        return { metric: name, unit: m.unit, period: recent, compared_with: earlier, ...trend(read(recent), read(earlier), m.step) };
      });
      const sections = [...new Set(names.map((n) => METRICS[n].of[0]))];
      const { missing, ...rest } = envelope({ days: length, metrics: results }, { from: addDays(today(), 1 - length), to: today(), days: all, sections });
      return answer(rest);
    });

  tool('get_recovery_status', 'Get recovery status',
    'The first call for "am I ready to train?" and "should I go lighter?". Recovery signals for one day, each compared with this person\'s own last 28 days: HRV, resting heart rate, sleep, Body Battery and training load. There is no score on purpose; reading says how many independent signals agree. Only several_signs is a reason to suggest a lighter session, one_sign is not. Also returns the coach notes and the plans of that weekday: an injury note comes before every metric.',
    oneDay, ({ date = today() }) => {
      const problem = check(date, date);
      if (problem) return fail(problem);
      const days = health.days(addDays(date, -28), date);
      const before = dates(addDays(date, -28), addDays(date, -1));
      const signals = ['hrv', 'resting_heart_rate', 'sleep_duration', 'sleep_score', 'body_battery_high'].map((name) => {
        const m = METRICS[name];
        const now = value(days, date, m);
        const usual = usualRange(before.map((d) => value(days, d, m)).filter((v) => v !== null), m.step);
        const state = compare(now, usual);
        return {
          signal: name, value: now, unit: m.unit, usual, state,
          ...(state === 'unknown' && { reason: now === null ? (days.get(date)?.[m.of[0]] ? 'not_measured' : reason(m.of[0], date)) : `needs ${MIN_HISTORY} earlier days with data` }),
          ...(name === 'hrv' && now !== null && { watch_status: days.get(date).hrv.status ?? null })
        };
      });
      signals.push(load(date));
      const weekday = new Date(date).toLocaleDateString('en', { weekday: 'long', timeZone: 'UTC' }).toLowerCase();
      return answer(envelope({
        date, reading: agreement(signals), signals,
        coach_notes: store.listRecords('note').map(({ data }) => data.text),
        planned: store.listWorkouts().filter((w) => w.weekdays.includes(weekday)).map((w) => ({ name: w.name, notes: w.notes ?? null, done: store.history(20).some((s) => s.workout_id === w.id && s.date === date) })),
        recorded_on_watch: !health.allows('activity') ? null : health.activities(addDays(date, -1), addDays(date, 2)).filter((a) => local(a.started_at).slice(0, 10) === date).map((a) => ({ name: a.name ?? null, started_at: local(a.started_at) }))
      }, { from: date, to: date, days, sections: ['hrv', 'heart', 'sleep', 'body_battery'] }));
    });

  // The last 7 days against the 4 weeks before them. Workouts recorded only in FitCoach carry no load.
  function load(date) {
    const base = { signal: 'training_load_7_days', unit: 'load points' };
    if (!health.allows('activity')) return { ...base, value: null, usual: null, state: 'unknown', reason: 'not_permitted' };
    const list = health.activities(addDays(date, -36), addDays(date, 2)).filter((a) => a.training_load);
    const split = addDays(date, -7);
    const on = (a) => local(a.started_at).slice(0, 10);
    const sum = (part) => Math.round(part.reduce((t, a) => t + a.training_load, 0));
    const recent = list.filter((a) => on(a) > split && on(a) <= date);
    const earlier = list.filter((a) => on(a) <= split && on(a) > addDays(date, -35));
    const weekly = Math.round(sum(earlier) / 4);
    const enough = earlier.length >= 6;
    return {
      ...base, value: sum(recent), activities: recent.length, usual: enough ? { weekly_average: weekly } : null,
      state: !enough ? 'unknown' : sum(recent) > weekly * 1.5 ? 'higher_than_usual' : sum(recent) < weekly * 0.5 ? 'lower_than_usual' : 'usual',
      ...(!enough && { reason: 'needs 6 recorded activities in the 4 weeks before' }),
      note: 'Only counts activities recorded on the watch.'
    };
  }

  tool('get_activity_metrics', 'Get activity metrics',
    'Activities recorded on the watch, newest first: heart rate, minutes in heart rate zones, training load and effect, calories, and the FitCoach workout done at the same time. Pass activity_id for one activity with its heart rate over time and, for a strength workout, during each exercise. Sets and weights are in get_history.',
    { ...range, activity_id: z.string().regex(/^[\w-]{1,40}$/).optional() }, async ({ activity_id, to = today(), from = addDays(to, -29) }) => {
      if (!health.allows('activity')) return fail(`The user did not allow "${CATEGORIES.activity}".`);
      const sessions = store.history(400);
      const show = ({ zone_seconds, elapsed_s, has_sets, ...a }) => {
        const s = workoutFor({ elapsed_s, ...a }, sessions);
        return {
          ...a, started_at: local(a.started_at), avg_bpm: a.avg_bpm ?? null, max_bpm: a.max_bpm ?? null,
          zone_minutes: zone_seconds?.map((v) => (v === null ? null : Math.round(v / 6) / 10)) ?? null, fitcoach_workout: s ? { name: s.name, date: s.date } : null, ...(has_sets && !s && { can_be_added: true })
        };
      };
      const wrap = (data, list) => ({
        source: health.name, measured_from: local(list.at(-1)?.started_at), measured_to: list.length ? local(Date.parse(list[0].started_at) + list[0].elapsed_s * 1000) : null,
        device_synced_at: local(health.device_synced_at), fetched_at: local(health.fetched_at), ...(health.error && { problem: PROBLEMS[health.error] ?? 'The last read was incomplete.' }), data
      });
      if (activity_id) {
        const a = health.activity(activity_id);
        if (!a) return fail('No activity with that id. Call get_activity_metrics without an id for the list.');
        const data = show(a);
        if (health.allows('heart')) {
          const start = Date.parse(a.started_at), end = start + a.elapsed_s * 1000;
          const [zones, ...parts] = await Promise.all([health.zones(), ...dates(local(start).slice(0, 10), local(end).slice(0, 10)).map((d) => health.heartRate(d))]);
          data.zone_lower_limits_bpm = zones; // the limits of today, which may have changed since
          data.heart_rate = { columns: ['minute', 'bpm'], points: parts.flat().filter(([t]) => t >= start && t <= end).map(([t, v]) => [Math.round((t - start) / 60000), v]) };
        }
        if (a.has_sets && health.allows('heart')) {
          try {
            data.heart_rate_by_exercise = await heartByExercise(health, a, workoutFor(a, sessions), local(a.started_at).slice(0, 10));
            data.heart_rate_by_exercise_note = 'Measured at the wrist during the sets, so rough for lifting: grip disturbs it and the heart answers a short set late. It says nothing about muscle or strength; compare timed work such as the same walk instead.';
          } catch (e) {
            if (e.code !== 'unavailable') throw e;
            data.heart_rate_by_exercise = null; // the activity file could not be read this time
          }
        }
        return answer(wrap(data, [a]));
      }
      const problem = check(from, to);
      if (problem) return fail(problem);
      const list = health.activities(addDays(from, -1), addDays(to, 2)).filter((a) => { const d = local(a.started_at).slice(0, 10); return d >= from && d <= to; });
      return answer(wrap({ from, to, activities: list.slice(0, 50).map(show), total: list.length, note: 'A workout done without starting an activity on the watch does not appear here.' }, list));
    });

  tool('add_watch_workout', 'Add watch workout',
    'Copy a strength workout that was recorded only on the watch (can_be_added in get_activity_metrics) into the FitCoach training history, with its real sets, reps and weights. First call it with save false and show the user what would be added; save only after they agree. Never adds the same workout twice and changes nothing on the watch account. A set without reps was not counted by the watch: ask the user, do not guess, and pass the answer in told_by_user.',
    { activity_id: z.string().regex(/^[\w-]{1,40}$/), save: z.boolean().default(false),
      told_by_user: z.array(z.object({ exercise: z.string().min(1).max(200), set: z.number().int().min(1).max(30), reps: z.number().int().min(1).max(500).optional(), weight_kg: z.number().positive().max(1000).optional() })).max(100).default([])
        .describe('Only what the user says about sets the watch recorded incompletely or wrong') }, async ({ activity_id, save, told_by_user }) => {
      const { session, report } = await createImporter(health, store)[save ? 'add' : 'read'](activity_id, told_by_user);
      return answer({
        saved: save, name: session.name, date: session.date, started_at: local(session.started_at), ended_at: local(session.ended_at),
        exercises: session.exercises.map((e) => ({ name: e.name, sets: e.sets, logged: e.logged })), ...report
      });
    }, { ...readOnly, readOnlyHint: false });

  const AROUND = ['hrv', 'resting_heart_rate', 'sleep_duration'];
  const MIN_NIGHTS = 5;
  const MIN_WORKOUTS = 12;

  // The night and morning after a workout against the ones before it, next to the same comparison on days without training
  function aroundTraining(days, from, sessions) {
    const trained = new Set(sessions.map((s) => s.date));
    if (health.allows('activity')) for (const a of health.activities(addDays(from, -1), addDays(today(), 2))) if (a.duration_s >= 1200) trained.add(local(a.started_at).slice(0, 10));
    const list = dates(from, addDays(today(), -1));
    return AROUND.map((name) => {
      const m = METRICS[name];
      if (!permitted(m)) return { metric: name, reason: 'not_permitted' };
      const change = (d) => { const a = value(days, d, m), b = value(days, addDays(d, 1), m); return a === null || b === null ? null : b - a; };
      const of = (wanted) => {
        const v = list.filter((d) => trained.has(d) === wanted).map(change).filter((x) => x !== null);
        return { days: v.length, median_change: v.length >= MIN_NIGHTS ? median(v) : null };
      };
      const last = sessions.at(-1)?.date;
      const after = of(true);
      return {
        metric: name, unit: m.unit, after_training_days: after, after_other_days: of(false),
        last_workout: last ? { date: last, before: value(days, last, m), after: value(days, addDays(last, 1), m) } : null,
        ...(after.days < MIN_NIGHTS && { reason: `needs ${MIN_NIGHTS} training days with data on both sides` })
      };
    });
  }

  function recoveryAndPerformance(days, from, sessions) {
    const scored = performance(sessions).filter((p) => p.percent !== null && p.date >= from);
    return {
      performance: 'percent against the previous 3 to 5 times the same exercises were done in the same plan', workouts: scored.slice(-10),
      relations: AROUND.map((name) => {
        const m = METRICS[name];
        if (!permitted(m)) return { metric: name, relation: 'unknown', reason: 'not_permitted' };
        const pairs = scored.map((p) => [value(days, p.date, m), p.percent]).filter(([v]) => v !== null);
        if (pairs.length < MIN_WORKOUTS) return { metric: name, workouts: pairs.length, relation: 'unknown', reason: `needs ${MIN_WORKOUTS} comparable workouts` };
        const r = rankCorrelation(pairs);
        return { metric: name, workouts: pairs.length, rank_correlation: r, relation: r === null || Math.abs(r) < 0.5 ? 'none_seen' : r > 0 ? 'higher_together_with_better_workouts' : 'lower_together_with_better_workouts' };
      }),
      note: 'Seen together, not proof of a cause.'
    };
  }

  function fitness(days, from) {
    const recent = [...days].filter(([d]) => d >= from);
    const estimates = recent.filter(([, d]) => d.vo2max).map(([date, d]) => ({ date, value: d.vo2max.value }));
    const efforts = recent.flatMap(([date, d]) => (d.efforts ?? []).map((e) => ({ date, ...e })));
    const groups = Object.values(Object.groupBy(efforts, (e) => `${e.exercise}|${e.minutes}`));
    return {
      vo2max: { allowed: health.allows('activity'), first: estimates[0] ?? null, latest: estimates.at(-1) ?? null, note: SPARSE },
      same_effort: groups.map((g) => {
        const bpm = g.map((e) => e.avg_bpm);
        const change = g.length >= 6 ? median(bpm.slice(-3)) - median(bpm.slice(0, 3)) : null;
        return {
          exercise: g[0].exercise, minutes: g[0].minutes, times: g.length, heart_rate: g.slice(-10).map(({ date, avg_bpm }) => ({ date, avg_bpm })), change_bpm: change,
          direction: change === null ? 'unknown' : Math.abs(change) < 4 ? 'steady' : change < 0 ? 'lower_heart_rate' : 'higher_heart_rate', ...(change === null && { reason: 'needs 6 times' })
        };
      }),
      note: 'same_effort is the average heart rate in the second half of a timed set such as the walk after a workout. A lower one at the same speed and incline suggests better fitness; FitCoach does not know whether speed and incline were the same. Heat, caffeine and tiredness also change it.'
    };
  }

  tool('get_training_insights', 'Get training insights',
    'How training and recovery go together over a longer time: HRV, resting heart rate and sleep in the night after training compared with the night before; whether workouts went better after certain nights; and fitness signs (VO2 max, heart rate at the same effort). Each part says when there is not enough data yet. Everything is an observation about this one person: say "seen together", never "caused by".',
    { days: z.union([z.literal(30), z.literal(90), z.literal(180), z.literal(365)]).default(90) }, ({ days: length }) => {
      const from = addDays(today(), 1 - length);
      const days = health.days(from, today());
      const all = store.history(1000).reverse(); // older ones are needed to compare with
      const sessions = all.filter((s) => s.date >= from);
      const { missing, coverage, ...rest } = envelope({
        days: length, days_with_data: days.size, workouts: sessions.length,
        around_training: aroundTraining(days, from, sessions), performance_and_recovery: recoveryAndPerformance(days, from, all), fitness: fitness(days, from)
      }, { from, to: today(), days, sections: ['heart', 'sleep', 'activity'] });
      return answer(rest);
    });

  tool('get_health_data_freshness', 'Get health data freshness', 'When the watch last synced, when FitCoach last read it, the newest day of every metric, what the user allowed, and when the key expires.', {}, () => {
    const days = health.days(addDays(today(), -400), today());
    const list = [...days].reverse();
    return answer({
      source: health.name, device_synced_at: local(health.device_synced_at), fetched_at: local(health.fetched_at), now: local(Date.now()),
      problem: health.error ? PROBLEMS[health.error] ?? 'The last read was incomplete.' : null, first_day: days.keys().next().value ?? null, days_stored: days.size, key_expires: health.key_expires,
      newest: Object.fromEntries(Object.keys(FIELDS).map((s) => [s, list.find(([, d]) => d[s])?.[0] ?? null])),
      not_permitted: Object.keys(CATEGORIES).filter((c) => !health.allows(c)),
      not_available_from_source: ['training readiness', 'recovery time', 'stress within a day', 'sleep stage timeline']
    });
  });
}
