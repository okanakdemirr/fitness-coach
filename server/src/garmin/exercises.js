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
const WARM_UP = { name: 'Warm-up', also: ['Warmup', 'General warm-up', 'Isınma'] };

const words = (key) => { const w = key.toLowerCase().replaceAll('_', ' ').trim(); return w && w[0].toUpperCase() + w.slice(1); };
const known = (category, name) => ({ name: words(name || category), also: ALSO[`${category}/${name || category}`] ?? [] });

// The exercise of a set: from the planned step it belongs to, else from the activity's own summary when
// that has just one exercise of this category, else only the category
export function exerciseOf({ category, step }, steps, summary) {
  const label = CATEGORIES[category];
  const key = label?.toUpperCase().replaceAll(' ', '_');
  const planned = steps.find((s) => s.stepIndex === step);
  if (planned?.exerciseCategory && (!key || planned.exerciseCategory === key)) return { ...known(planned.exerciseCategory, planned.exerciseName), note: planned.notes ?? '' };
  if (key === 'WARM_UP' || (!key && planned?.intensity === 'WARMUP')) return WARM_UP;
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
