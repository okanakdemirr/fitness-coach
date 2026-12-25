import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { trainingStore } from './db.js';
import { reminder } from './api.js';
import { HEALTH_INSTRUCTIONS, registerHealthTools } from './health/tools.js';

const widgetHtml = readFileSync(new URL('../dist/widget.html', import.meta.url), 'utf8');
// Hosts cache by URI, so the URI changes whenever the widget does
const WIDGET_URI = `ui://fitcoach/workout-${createHash('sha256').update(widgetHtml).digest('hex').slice(0, 8)}.html`;
const widgetMeta = { ui: { resourceUri: WIDGET_URI }, 'ui/resourceUri': WIDGET_URI, 'openai/outputTemplate': WIDGET_URI, 'openai/widgetAccessible': true };

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const name = z.string().trim().min(1).max(100);
const exercise = z.object({
  name,
  type: z.enum(['reps', 'timed']).default('reps')
    .describe('"timed" for anything measured by duration instead of repetitions: warm-up, walking, cardio, plank, stretching'),
  sets: z.number().int().min(1).max(20).default(1),
  reps_min: z.number().int().min(1).max(200).optional().describe('Required for type "reps"'),
  reps_max: z.number().int().min(1).max(200).optional().describe('Required for type "reps"'),
  duration_seconds: z.number().int().min(5).max(14400).optional().describe('Required for type "timed": seconds per set'),
  uses_weight: z.boolean().optional().describe('Whether to ask for kg. Defaults to true for reps and false for timed; send false for bodyweight exercises'),
  rest_seconds: z.number().int().min(0).max(900).default(90).describe('0 for no rest timer'),
  category: z.enum(['chest', 'back', 'legs', 'shoulders', 'arms', 'core', 'cardio']).optional().describe('Main muscle group; cardio for warm-up and walking'),
  note: z.string().max(500).optional()
}).superRefine((e, ctx) => {
  const issue = (message) => ctx.addIssue({ code: 'custom', message });
  if (e.type === 'timed') {
    if (!e.duration_seconds) issue('duration_seconds is required for timed exercises');
  } else if (!e.reps_min || !e.reps_max) issue('reps_min and reps_max are required for reps exercises');
  else if (e.reps_max < e.reps_min) issue('reps_max must be >= reps_min');
});

// Fills in defaults, and drops fields that do not belong to the exercise's type
const normalize = ({ type = 'reps', reps_min, reps_max, duration_seconds, uses_weight, ...e }) => ({
  ...e, type, uses_weight: uses_weight ?? type === 'reps',
  ...(type === 'timed' ? { duration_seconds } : { reps_min, reps_max })
});

const annotations = (readOnlyHint, destructiveHint = false, idempotentHint = true) =>
  ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false });

const ok = (text, structuredContent) => ({ content: [{ type: 'text', text }], structuredContent });
const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });

export function createMcpServer(db, userId, onSessionChange, publicUrl, health) {
  const store = trainingStore(db, userId, onSessionChange);
  const watch = health?.reader(userId); // null unless this person connected a watch
  const server = new McpServer({
    name: 'fitcoach', title: 'FitCoach', version: '0.1.0',
    icons: [{ src: new URL('/icon.png', publicUrl).href, mimeType: 'image/png', sizes: ['512x512'] }]
  }, {
    instructions: 'FitCoach stores the signed-in user\'s own workout plans, training log, body weight, height, reminders and coach notes. Weights are kilograms. '
      + 'Before giving training advice or changing a plan, call get_coach_notes: it holds the user\'s injuries, limits, goals and preferences. '
      + 'When the user mentions their own current body weight or height, record it with log_body. '
      + 'Use show_workout to display a workout; its card lets the user start, enter weights and time rests without chatting. '
      + 'Only save plans the user asked for or approved.' + (watch ? HEALTH_INSTRUCTIONS : '')
  });

  // State the card renders: the active session, or a planned workout, or a rest day
  const view = (workout) => {
    const today = store.today();
    const session = store.activeSession();
    const current = session ?? workout;
    if (!current) return { status: 'rest', ...today, exercises: [], workouts: store.listWorkouts().map((w) => w.name) };
    // A session's own notes are what the user wrote about it; the advice belongs to the plan
    const planNotes = (session ? store.listWorkouts().find((w) => w.id === session.workout_id) : workout)?.notes;
    const last = store.lastSets(current.exercises.map((e) => e.name));
    const next = store.nextWeights(current);
    return {
      status: session ? 'active' : 'planned', ...today, name: current.name, notes: planNotes, started_at: session?.started_at,
      rest_remaining: Math.max(0, Math.round(((session?.rest_ends_at ?? 0) - Date.now()) / 1000)),
      timers: current.exercises.flatMap((e) => (e.timers ?? []).map((x) => ({
        exercise: e.name, set: x.set, running: Boolean(x.ends_at), left: x.ends_at ? Math.max(0, (x.ends_at - Date.now()) / 1000) : x.left ?? 0
      }))),
      exercises: current.exercises.map(({ timers, ...e }) => ({ ...normalize(e), logged: e.logged ?? [], last: last[e.name.toLowerCase()] ?? [],
        ...(next[e.name.toLowerCase()] && { suggested: next[e.name.toLowerCase()] }) }))
    };
  };
  // Plans repeat weekly on their weekdays; next_date is today unless the plan was already done today
  const scheduled = () => {
    const { date: today } = store.today();
    const history = store.history(200);
    return store.listWorkouts().map((w) => {
      const last = history.find((s) => s.workout_id === w.id)?.date ?? null;
      const start = Date.parse(today);
      const next = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => new Date(start + n * 864e5))
        .find((d) => w.weekdays.includes(WEEKDAYS[(d.getUTCDay() + 6) % 7]) && !(d.getTime() === start && last === today));
      return { ...w, next_date: next?.toISOString().slice(0, 10) ?? null, last_done: last };
    });
  };
  // Days the plan already had stay allowed: the app lets two plans share a day
  const clashing = (planName, weekdays) => {
    const own = store.getWorkout(planName)?.weekdays ?? [];
    return store.listWorkouts().find((w) => w.name.toLowerCase() !== planName.toLowerCase()
      && w.weekdays.some((d) => weekdays.includes(d) && !own.includes(d)));
  };
  const pick = (wanted) => wanted ? store.getWorkout(wanted) : store.listWorkouts().find((w) => w.weekdays.includes(store.today().weekday));
  const unknown = (n) => fail(`No workout named "${n}". Saved workouts: ${store.listWorkouts().map((w) => w.name).join(', ') || 'none'}.`);

  const readCard = async (uri) => ({
    contents: [{
      uri: uri.href, mimeType: 'text/html;profile=mcp-app', text: widgetHtml,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } }
    }]
  });
  const cardConfig = { mimeType: 'text/html;profile=mcp-app' };
  server.registerResource('workout-card', WIDGET_URI, cardConfig, readCard);
  // Assistants that cached an older tool list still ask for the previous URI
  server.registerResource('workout-card-previous', new ResourceTemplate('ui://fitcoach/{file}', { list: undefined }), cardConfig, readCard);

  server.registerTool('show_workout', {
    title: 'Show workout',
    description: 'Show an interactive card with the active workout, otherwise the named workout, otherwise the one scheduled today. Does not start it. '
      + 'An exercise has `suggested` when every set reached the top of its rep range, with the next weight to try. It knows nothing about pain: check the coach notes and ask how the user felt before recommending it. Without it, advise staying at the last weight.',
    inputSchema: { workout_name: name.optional() }, annotations: annotations(true), _meta: widgetMeta
  }, async ({ workout_name }) => {
    const workout = pick(workout_name);
    if (workout_name && !workout && !store.activeSession()) return unknown(workout_name);
    const v = view(workout);
    const text = { active: `"${v.name}" is in progress.`, planned: `"${v.name}" is ready to start.`, rest: 'Nothing is scheduled today.' }[v.status];
    return ok(text, v);
  });

  server.registerTool('start_workout', {
    title: 'Start workout',
    description: 'Start a session from a saved workout. Uses today\'s scheduled workout when no name is given. If one is already active, returns it unchanged.',
    inputSchema: { workout_name: name.optional() }, annotations: annotations(false), _meta: widgetMeta
  }, async ({ workout_name }) => {
    const active = store.activeSession();
    if (active) return ok(`"${active.name}" was already in progress; nothing new was started.`, view());
    const workout = pick(workout_name);
    if (!workout) return workout_name ? unknown(workout_name) : fail('Nothing is scheduled today. Pass workout_name to start a specific workout.');
    store.startSession(workout);
    return ok(`Started "${workout.name}".`, view());
  });

  server.registerTool('log_set', {
    title: 'Log set',
    description: 'Record one set in the active workout: reps (and weight_kg) for reps exercises, duration_seconds for timed ones. Logging the same set number again corrects it.',
    inputSchema: {
      exercise: name, set_number: z.number().int().min(1).max(30),
      weight_kg: z.number().min(0).max(1000).optional().describe('Omit for bodyweight'),
      reps: z.number().int().min(1).max(500).optional(), duration_seconds: z.number().int().min(1).max(14400).optional()
    }, annotations: annotations(false)
  }, async ({ exercise: exName, set_number, weight_kg = 0, reps, duration_seconds }) => {
    const session = store.activeSession();
    if (!session) return fail('No workout is in progress. Start one first.');
    const ex = session.exercises.find((e) => e.name.toLowerCase() === exName.toLowerCase());
    if (!ex) return fail(`"${exName}" is not in this workout. Exercises: ${session.exercises.map((e) => e.name).join(', ')}.`);
    const { type, uses_weight } = normalize(ex);
    if (type === 'timed' ? !duration_seconds : !reps) return fail(`"${ex.name}" needs ${type === 'timed' ? 'duration_seconds' : 'reps'}.`);
    const entry = { set: set_number, ...(uses_weight && { weight_kg }), ...(type === 'timed' ? { duration_seconds } : { reps }) };
    store.logSet(session, ex, entry);
    store.updateSession(session);
    const amount = type === 'timed' ? `${duration_seconds} s` : `${uses_weight ? `${weight_kg} kg × ` : ''}${reps} reps`;
    return ok(`${ex.name}, set ${set_number}: ${amount}.${ex.rest_seconds ? ` Rest ${ex.rest_seconds} s.` : ''}`, view());
  });

  server.registerTool('set_timer', {
    title: 'Start or pause a set timer',
    description: 'Start, resume or pause the countdown of a timed set (walking, warm-up, plank) in the active workout. All devices show the same countdown; when it ends the set is logged by itself and the phone gets a notification.',
    inputSchema: { exercise: name, set_number: z.number().int().min(1).max(30).default(1), action: z.enum(['start', 'pause']) },
    annotations: annotations(false)
  }, async ({ exercise: exName, set_number, action }) => {
    const session = store.activeSession();
    if (!session) return fail('No workout is in progress. Start one first.');
    const ex = session.exercises.find((e) => e.name.toLowerCase() === exName.toLowerCase());
    if (!ex) return fail(`"${exName}" is not in this workout. Exercises: ${session.exercises.map((e) => e.name).join(', ')}.`);
    if (ex.type !== 'timed' || !ex.duration_seconds) return fail(`"${ex.name}" is not a timed exercise.`);
    if (ex.logged.some((s) => s.set === set_number)) return fail(`${ex.name}, set ${set_number} is already logged.`);
    const now = Date.now();
    const cur = ex.timers?.find((x) => x.set === set_number);
    if (action === 'start' && !cur?.ends_at) store.setTimer(ex, set_number, { ends_at: now + (cur?.left ?? ex.duration_seconds) * 1000 });
    if (action === 'pause' && cur?.ends_at) store.setTimer(ex, set_number, { left: Math.max(0, Math.ceil((cur.ends_at - now) / 1000)) });
    store.updateSession(session);
    return ok(`${ex.name}, set ${set_number}: timer ${action === 'start' ? 'running' : 'paused'}.`, view());
  });

  server.registerTool('finish_workout', {
    title: 'Finish workout', description: 'Finish the active workout and save it to history.',
    inputSchema: { notes: z.string().max(2000).optional() }, annotations: annotations(false, false, false)
  }, async ({ notes }) => {
    const session = store.activeSession();
    if (!session) return fail('No workout is in progress.');
    if (notes) session.notes = notes;
    store.finishSession(session);
    const sets = session.exercises.reduce((n, e) => n + e.logged.length, 0);
    return ok(`Finished "${session.name}" with ${sets} sets.`, { status: 'finished', name: session.name, sets, exercises: [] });
  });

  server.registerTool('list_workouts', {
    title: 'List workouts', description: 'List all saved workout plans with exercises, sets, rep ranges or durations, rest times and notes. '
      + 'A plan repeats every week on its weekdays; next_date is when it is due next and last_done when it was last finished. For the weights used last time, call show_workout with its name.',
    inputSchema: {}, annotations: annotations(true)
  }, async () => {
    const list = { today: store.today(), workouts: scheduled() };
    return ok(JSON.stringify(list), list);
  });

  server.registerTool('schedule_workout', {
    title: 'Schedule workout',
    description: 'Change only the weekdays of a saved plan; its exercises stay as they are. The plan repeats every week on these days until changed.',
    inputSchema: { workout_name: name, weekdays: z.array(z.enum(WEEKDAYS)).max(7).describe('All days it should have, not only new ones; empty for no fixed day') },
    annotations: annotations(false, true)
  }, async ({ workout_name, weekdays }) => {
    const workout = store.getWorkout(workout_name);
    if (!workout) return unknown(workout_name);
    const clash = clashing(workout_name, weekdays);
    if (clash) return fail(`"${clash.name}" is already scheduled on one of those days. Change its days first.`);
    const { id, ...plan } = workout;
    store.saveWorkout({ ...plan, weekdays: WEEKDAYS.filter((d) => weekdays.includes(d)) });
    return ok(`"${workout_name}" now ${weekdays.length ? 'repeats every week on the chosen days' : 'has no fixed day'}.`, { workout: scheduled().find((w) => w.id === id) });
  });

  server.registerTool('save_workout', {
    title: 'Save workout plan',
    description: 'Create a workout plan, or replace the plan with the same name. When editing, call list_workouts first and send every exercise, not only the changed ones. To change only the days, use schedule_workout.',
    inputSchema: {
      name, weekdays: z.array(z.enum(WEEKDAYS)).max(7).default([]).describe('Days it repeats on every week; empty for unscheduled'),
      exercises: z.array(exercise).min(1).max(40),
      notes: z.string().max(2000).optional().describe('Advice for the whole workout, shown to the user while training. Omit to keep the current text; send an empty string to remove it. Advice for one exercise goes in that exercise\'s note')
    }, annotations: annotations(false, true)
  }, async (plan) => {
    const names = plan.exercises.map((e) => e.name.toLowerCase());
    if (new Set(names).size !== names.length) return fail('Each exercise name must appear only once in a workout.');
    const clash = clashing(plan.name, plan.weekdays);
    if (clash) return fail(`"${clash.name}" is already scheduled on one of those days.`);
    return ok(`Saved "${plan.name}".`, { workout: store.saveWorkout({
      ...plan, notes: plan.notes ?? store.getWorkout(plan.name)?.notes, exercises: plan.exercises.map(normalize)
    }) });
  });

  server.registerTool('delete_workout', {
    title: 'Delete workout plan', description: 'Permanently delete a saved plan. Training history is kept.',
    inputSchema: { workout_name: name }, annotations: annotations(false, true)
  }, async ({ workout_name }) => store.deleteWorkout(workout_name) ? ok(`Deleted "${workout_name}".`) : unknown(workout_name));

  server.registerTool('get_history', {
    title: 'Get training history', description: 'Finished workouts, newest first, with every logged set. start_time and end_time are in the user\'s own time zone; use them to see at what time of day they train.',
    inputSchema: { limit: z.number().int().min(1).max(100).default(10) }, annotations: annotations(true)
  }, async ({ limit }) => {
    const sessions = store.history(limit).map((s) => ({ ...s, start_time: store.localTime(s.started_at), end_time: store.localTime(s.ended_at) }));
    return ok(JSON.stringify(sessions), { sessions });
  });

  const body = (limit) => {
    const weights = store.listRecords('weight').slice(0, limit).map(({ id, data }) => ({ date: id.slice(7), weight_kg: data.weight_kg }));
    const height_cm = store.getRecord('profile')?.height_cm ?? null;
    const bmi = height_cm && weights.length ? Math.round(weights[0].weight_kg / (height_cm / 100) ** 2 * 10) / 10 : null;
    return { height_cm, bmi, weights };
  };

  server.registerTool('log_body', {
    title: 'Log body weight or height',
    description: 'Save the user\'s own body weight and/or height as they state it. One weight per day: logging the same date again corrects it.',
    inputSchema: {
      weight_kg: z.number().min(20).max(500).optional(), height_cm: z.number().min(50).max(272).optional(),
      date: z.iso.date().optional().describe('Day of the weight, YYYY-MM-DD; defaults to today')
    }, annotations: annotations(false)
  }, async ({ weight_kg, height_cm, date = store.today().date }) => {
    if (!weight_kg && !height_cm) return fail('Send weight_kg, height_cm or both.');
    if (date > store.today().date) return fail('The date is in the future.');
    if (weight_kg) store.saveRecord(`weight:${date}`, { weight_kg });
    if (height_cm) store.saveRecord('profile', { height_cm });
    return ok(`Saved ${[weight_kg && `${weight_kg} kg on ${date}`, height_cm && `height ${height_cm} cm`].filter(Boolean).join(', ')}.`, body(5));
  });

  server.registerTool('get_body', {
    title: 'Get body weight and height', description: 'Height, BMI and logged body weights, newest first.',
    inputSchema: { limit: z.number().int().min(1).max(1000).default(30) }, annotations: annotations(true)
  }, async ({ limit }) => {
    const b = body(limit);
    return ok(JSON.stringify(b), b);
  });

  const reminders = () => store.listRecords('reminder').map(({ id, data }) => ({ id: id.slice(9), ...data }))
    .sort((a, b) => a.time.localeCompare(b.time));

  server.registerTool('list_reminders', {
    title: 'List reminders', description: 'Daily or weekly phone notifications the user has set up, such as meals.',
    inputSchema: {}, annotations: annotations(true)
  }, async () => ok(JSON.stringify(reminders()), { reminders: reminders() }));

  server.registerTool('save_reminders', {
    title: 'Save reminders',
    description: 'Create phone notifications at a local time on given weekdays, e.g. meals with what to eat in the body. '
      + 'Send several at once; use one per weekday when the text differs by day. Pass an id from list_reminders to change that reminder. Only create what the user asked for.',
    inputSchema: { reminders: z.array(reminder.extend({ id: z.string().min(1).max(100).optional() })).min(1).max(60) }, annotations: annotations(false, true)
  }, async ({ reminders: list }) => {
    const known = new Set(reminders().map((r) => r.id));
    const missing = list.find((r) => r.id && !known.has(r.id));
    if (missing) return fail(`No reminder with id "${missing.id}". Call list_reminders for the ids.`);
    if (known.size + list.filter((r) => !r.id).length > 100) return fail('At most 100 reminders are allowed.');
    for (const { id = randomUUID(), ...data } of list) store.saveRecord(`reminder:${id}`, data);
    const devices = db.prepare('SELECT count(*) n FROM push_subs WHERE user_id = ?').get(userId).n;
    return ok(`Saved ${list.length} reminder(s).${devices ? '' : ' No device receives notifications yet: the user must turn them on in the FitCoach app under Settings.'}`, { reminders: reminders() });
  });

  server.registerTool('delete_reminders', {
    title: 'Delete reminders', description: 'Delete reminders by the ids from list_reminders.',
    inputSchema: { ids: z.array(z.string().max(100)).min(1).max(100) }, annotations: annotations(false, true)
  }, async ({ ids }) => {
    const n = ids.filter((id) => store.deleteRecord(`reminder:${id}`)).length;
    return n ? ok(`Deleted ${n} reminder(s).`, { reminders: reminders() }) : fail('No reminder has one of those ids.');
  });

  const coachNotes = () => store.listRecords('note').map(({ id, data }) => ({ id: id.slice(5), ...data }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  server.registerTool('get_coach_notes', {
    title: 'Get coach notes', description: 'Lasting facts and advice about the user: injuries, limits, goals, preferences and training rules, with the day each was last changed.',
    inputSchema: {}, annotations: annotations(true)
  }, async () => ok(JSON.stringify(coachNotes()), { notes: coachNotes() }));

  server.registerTool('save_coach_notes', {
    title: 'Save coach notes',
    description: 'Save lasting facts or advice that any later conversation should know, one topic per note. Only save what the user asked you to save or agreed to, above all about health. '
      + 'Call get_coach_notes first and pass an id to update a note instead of adding a similar one. Advice for one workout belongs in save_workout.',
    inputSchema: { notes: z.array(z.object({ id: z.string().min(1).max(100).optional(), text: z.string().trim().min(1).max(1000) })).min(1).max(50) },
    annotations: annotations(false, true)
  }, async ({ notes: list }) => {
    const known = new Set(coachNotes().map((n) => n.id));
    const missing = list.find((n) => n.id && !known.has(n.id));
    if (missing) return fail(`No note with id "${missing.id}". Call get_coach_notes for the ids.`);
    if (known.size + list.filter((n) => !n.id).length > 50) return fail('At most 50 notes are allowed. Update or delete existing ones.');
    for (const { id = randomUUID(), text } of list) store.saveRecord(`note:${id}`, { text, date: store.today().date });
    return ok(`Saved ${list.length} note(s).`, { notes: coachNotes() });
  });

  server.registerTool('delete_coach_notes', {
    title: 'Delete coach notes', description: 'Delete notes by the ids from get_coach_notes.',
    inputSchema: { ids: z.array(z.string().max(100)).min(1).max(50) }, annotations: annotations(false, true)
  }, async ({ ids }) => {
    const n = ids.filter((id) => store.deleteRecord(`note:${id}`)).length;
    return n ? ok(`Deleted ${n} note(s).`, { notes: coachNotes() }) : fail('No note has one of those ids.');
  });

  if (watch) registerHealthTools(server, watch, store, db.prepare('SELECT timezone FROM users WHERE id = ?').get(userId).timezone);
  return server;
}
