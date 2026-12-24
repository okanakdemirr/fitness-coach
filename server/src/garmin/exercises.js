// Garmin's exercise identifiers and what the same exercise is usually called in a plan. An exercise that is
// not listed keeps Garmin's own name; nothing is guessed. `also` is compared without case, spaces or dashes.
const CATEGORIES = ['bench press', 'calf raise', 'cardio', 'carry', 'chop', 'core', 'crunch', 'curl', 'deadlift', 'flye', 'hip raise', 'hip stability', 'hip swing', 'hyperextension',
  'lateral raise', 'leg curl', 'leg raise', 'lunge', 'olympic lift', 'plank', 'plyo', 'pull up', 'push up', 'row', 'shoulder press', 'shoulder stability', 'shrug', 'sit up', 'squat',
  'total body', 'triceps extension', 'warm up', 'run'];
const WALK = ['Walking', 'Treadmill walk', 'Incline walk', 'Incline treadmill walk', 'Yürüyüş', 'Eğimli yürüyüş'];
const ALSO = {
  'BENCH_PRESS/BARBELL_BENCH_PRESS': ['Bench press'],
  'BENCH_PRESS/INCLINE_DUMBBELL_BENCH_PRESS': ['Incline dumbbell press'],
  'CORE/CABLE_CORE_PRESS': ['Pallof press'],
  'CRUNCH/LEG_EXTENSIONS': ['Leg extension'],
  'DEADLIFT/BARBELL_DEADLIFT': ['Deadlift'],
  'HIP_RAISE/HIP_RAISE': ['Glute bridge'],
  'LATERAL_RAISE/SEATED_LATERAL_RAISE': ['Seated dumbbell lateral raise'],
  'LATERAL_RAISE/SEATED_REAR_LATERAL_RAISE': ['Reverse pec deck', 'Rear delt fly'],
  'LEG_CURL/LEG_CURL': ['Seated leg curl', 'Lying leg curl'],
  'ROW/CHEST_SUPPORTED_DUMBBELL_ROW': ['Chest supported row'],
  'SHOULDER_PRESS/OVERHEAD_BARBELL_PRESS': ['Overhead press'],
  'SQUAT/BARBELL_BACK_SQUAT': ['Barbell squat', 'Squat', 'Back squat'],
  'TRICEPS_EXTENSION/ROPE_PRESSDOWN': ['Rope triceps pushdown'],
  'TRICEPS_EXTENSION/TRICEPS_PRESSDOWN': ['Triceps pushdown'],
  'RUN/WALK': WALK, 'CARDIO/WALK': WALK, 'RUN/INDOOR_TRACK_RUN': ['Treadmill run']
};
export const WARM_UP = { name: 'Warm-up', also: ['Warmup', 'General warm-up', 'Isınma'] };

const words = (key) => { const w = key.toLowerCase().replaceAll('_', ' ').trim(); return w && w[0].toUpperCase() + w.slice(1); };
const known = (category, name) => ({ name: words(name || category), also: ALSO[`${category}/${name || category}`] ?? [] });

// The exercise of a set: from the planned step it belongs to, else from the activity's own summary when
// that has just one exercise of this category, else only the category
export function exerciseOf({ category, step }, steps, summary) {
  const label = CATEGORIES[category];
  const key = label?.toUpperCase().replaceAll(' ', '_');
  const planned = steps.find((s) => s.stepIndex === step);
  // The watch guesses an exercise from the movement, also while the plan is at its warm-up
  if (planned?.intensity === 'WARMUP' && !planned.exerciseCategory) return WARM_UP;
  if (planned?.exerciseCategory && (!key || planned.exerciseCategory === key)) return { ...known(planned.exerciseCategory, planned.exerciseName), note: planned.notes ?? '' };
  if (key === 'WARM_UP') return WARM_UP;
  if (!key) return { name: planned?.name?.trim() || null, also: [], note: planned?.notes ?? '' };
  const same = summary.filter((s) => s.category === key && s.subCategory);
  return same.length === 1 ? known(key, same[0].subCategory) : known(key);
}

// How many sets the plan on the watch asks for, per exercise. A repeat step names the step it goes back to.
export function plannedSets(steps) {
  return steps.filter((s) => s.exerciseCategory).map((s) => {
    const repeat = steps.find((r) => r.durationType === 'REPEAT_UNTIL_STEPS_CMPLT' && r.durationValue <= s.stepIndex && r.stepIndex > s.stepIndex);
    return { exercise: { ...known(s.exerciseCategory, s.exerciseName), note: s.notes ?? '' }, sets: repeat?.targetValue || 1 };
  });
}

// The two numbers a workout file uses for an exercise, by the names FitCoach and its users give it. An
// exercise that is not here is sent under its own name only.
// https://developer.garmin.com/fit/ (Profile: exercise_category and the exercise names of each category)
const IDS = [
  [0, { 1: ['Bench press', 'Barbell bench press'], 4: ['Close-grip bench press'], 6: ['Dumbbell press', 'Dumbbell bench press'], 8: ['Incline bench press', 'Incline barbell bench press'], 9: ['Incline dumbbell press', 'Incline dumbbell bench press'] }],
  [1, { 6: ['Seated calf raise'], 18: ['Calf raise', 'Standing calf raise'] }],
  [2, { 6: ['Jump rope'], 22: ['Elliptical'] }],
  [3, { 7: ['Farmers carry', 'Farmer carry', 'Farmers walk'] }],
  [5, { 6: ['Pallof press', 'Cable core press'], 18: ['Ab wheel rollout'], 46: ['Russian twist'] }],
  [6, { 1: ['Cable crunch'], 33: ['Leg extension', 'Leg extensions'], 83: ['Crunch', 'Crunches'] }],
  [7, { 3: ['Barbell curl', 'Barbell biceps curl'], 8: ['Cable curl', 'Cable biceps curl'], 16: ['Hammer curl', 'Dumbbell hammer curl'], 18: ['Wrist curl'], 19: ['Preacher curl'], 33: ['Seated dumbbell biceps curl', 'Seated dumbbell curl'], 38: ['EZ-bar curl'], 46: ['Dumbbell curl', 'Dumbbell biceps curl'] }],
  [8, { 0: ['Deadlift', 'Barbell deadlift'], 23: ['Romanian deadlift'] }],
  [9, { 0: ['Cable crossover'], 2: ['Dumbbell fly', 'Dumbbell flye'] }],
  [10, { 1: ['Hip thrust', 'Barbell hip thrust'], 11: ['Glute bridge', 'Hip raise'], 23: ['Kettlebell swing'] }],
  [11, { 1: ['Dead bug'], 25: ['Hip adductor', 'Hip adduction'], 28: ['Hip abductor', 'Hip abduction'] }],
  [14, { 3: ['Reverse fly', 'Bent-over lateral raise'], 10: ['Front raise'], 14: ['Cable lateral raise'], 24: ['Seated lateral raise', 'Seated dumbbell lateral raise'], 25: ['Reverse pec deck', 'Rear delt fly', 'Seated rear lateral raise'], 34: ['Lateral raise', 'Dumbbell lateral raise'] }],
  [15, { 0: ['Leg curl', 'Seated leg curl', 'Lying leg curl'] }],
  [16, { 1: ['Hanging leg raise'], 8: ['Leg raise'] }],
  [17, { 18: ['Bulgarian split squat'], 32: ['Lunge', 'Lunges'], 78: ['Walking lunge', 'Walking lunges'] }],
  [19, { 34: ['Mountain climber', 'Mountain climbers'], 43: ['Plank'], 66: ['Side plank'] }],
  [21, { 13: ['Lat pulldown'], 20: ['Straight-arm pulldown'], 38: ['Pull-up'], 39: ['Chin-up'] }],
  [22, { 77: ['Push-up'] }],
  [23, { 2: ['Dumbbell row'], 5: ['Face pull'], 18: ['Seated row', 'Cable row', 'Seated cable row'], 28: ['T-bar row'], 40: ['Chest supported row', 'Chest supported dumbbell row'], 45: ['Barbell row'] }],
  [24, { 1: ['Arnold press'], 14: ['Overhead press', 'Overhead barbell press'], 24: ['Dumbbell shoulder press'] }],
  [26, { 1: ['Shrugs', 'Barbell shrug'], 24: ['Upright row'] }],
  [28, { 0: ['Leg press'], 6: ['Squat', 'Back squat', 'Barbell squat', 'Barbell back squat'], 8: ['Front squat'], 9: ['Hack squat'], 37: ['Goblet squat'], 66: ['Step-up'] }],
  [29, { 0: ['Burpee', 'Burpees'] }],
  [30, { 2: ['Dips'], 13: ['Skull crusher'], 15: ['Overhead tricep extension', 'Overhead triceps extension'], 19: ['Rope pushdown', 'Rope triceps pushdown', 'Rope pressdown'], 39: ['Tricep pushdown', 'Triceps pushdown'] }],
  [32, { 0: ['Running'], 1: WALK }],
  [33, { 0: ['Cycling'] }]
];
const plain = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const byName = new Map(IDS.flatMap(([category, list]) => Object.entries(list).flatMap(([id, names]) => names.map((n) => [plain(n), [category, Number(id)]]))));
export const idsOf = (name) => byName.get(plain(name)) ?? null;
