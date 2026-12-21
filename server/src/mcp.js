import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { trainingStore } from './db.js';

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

export function createMcpServer(db, userId, onSessionChange) {
  const store = trainingStore(db, userId, onSessionChange);
  const server = new McpServer({ name: 'fitcoach', version: '0.1.0' }, {
    instructions: 'FitCoach stores the signed-in user\'s own workout plans and training log. Weights are kilograms. '
      + 'Use show_workout to display a workout; its card lets the user start, enter weights and time rests without chatting. '
      + 'Only save plans the user asked for or approved.'
  });

  // State the card renders: the active session, or a planned workout, or a rest day
  const view = (workout) => {
    const today = store.today();
    const session = store.activeSession();
    const current = session ?? workout;
    if (!current) return { status: 'rest', ...today, exercises: [], workouts: store.listWorkouts().map((w) => w.name) };
    const last = store.lastSets(current.exercises.map((e) => e.name));
    return {
      status: session ? 'active' : 'planned', ...today, name: current.name, started_at: session?.started_at,
      rest_remaining: Math.max(0, Math.round(((session?.rest_ends_at ?? 0) - Date.now()) / 1000)),
      exercises: current.exercises.map((e) => ({ ...normalize(e), logged: e.logged ?? [], last: last[e.name.toLowerCase()] ?? [] }))
    };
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
    description: 'Show an interactive card with the active workout, otherwise the named workout, otherwise the one scheduled today. Does not start it.',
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
    const isNew = !ex.logged.some((s) => s.set === set_number);
    ex.logged = [...ex.logged.filter((s) => s.set !== set_number), entry].sort((a, b) => a.set - b.set);
    // Kept on the server so every open card shows the same rest countdown
    if (isNew) session.rest_ends_at = Date.now() + ex.rest_seconds * 1000;
    store.updateSession(session);
    const amount = type === 'timed' ? `${duration_seconds} s` : `${uses_weight ? `${weight_kg} kg × ` : ''}${reps} reps`;
    return ok(`${ex.name}, set ${set_number}: ${amount}.${ex.rest_seconds ? ` Rest ${ex.rest_seconds} s.` : ''}`, view());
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
    title: 'List workouts', description: 'List all saved workout plans with weekdays, exercises, sets, rep ranges or durations, and rest times.',
    inputSchema: {}, annotations: annotations(true)
  }, async () => {
    const workouts = store.listWorkouts();
    return ok(JSON.stringify(workouts), { workouts });
  });

  server.registerTool('save_workout', {
    title: 'Save workout plan',
    description: 'Create a workout plan, or replace the plan with the same name. When editing, call list_workouts first and send every exercise, not only the changed ones.',
    inputSchema: {
      name, weekdays: z.array(z.enum(WEEKDAYS)).max(7).default([]).describe('Days it is scheduled; empty for unscheduled'),
      exercises: z.array(exercise).min(1).max(40), notes: z.string().max(2000).optional()
    }, annotations: annotations(false, true)
  }, async (plan) => {
    const names = plan.exercises.map((e) => e.name.toLowerCase());
    if (new Set(names).size !== names.length) return fail('Each exercise name must appear only once in a workout.');
    const clash = store.listWorkouts().find((w) => w.name.toLowerCase() !== plan.name.toLowerCase() && w.weekdays.some((d) => plan.weekdays.includes(d)));
    if (clash) return fail(`"${clash.name}" is already scheduled on one of those days.`);
    return ok(`Saved "${plan.name}".`, { workout: store.saveWorkout({ ...plan, exercises: plan.exercises.map(normalize) }) });
  });

  server.registerTool('delete_workout', {
    title: 'Delete workout plan', description: 'Permanently delete a saved plan. Training history is kept.',
    inputSchema: { workout_name: name }, annotations: annotations(false, true)
  }, async ({ workout_name }) => store.deleteWorkout(workout_name) ? ok(`Deleted "${workout_name}".`) : unknown(workout_name));

  server.registerTool('get_history', {
    title: 'Get training history', description: 'Finished workouts, newest first, with every logged set.',
    inputSchema: { limit: z.number().int().min(1).max(100).default(10) }, annotations: annotations(true)
  }, async ({ limit }) => {
    const sessions = store.history(limit);
    return ok(JSON.stringify(sessions), { sessions });
  });

  return server;
}
