// What a person can allow separately. Nothing outside the allowed categories is stored or shown.
export const CATEGORIES = {
  heart: 'Heart rate, HRV and breathing',
  sleep: 'Sleep',
  activity: 'Steps, calories and recorded activities',
  stress: 'Stress and Body Battery',
  oxygen: 'Blood oxygen (SpO2)'
};

// The category of each section of a day. `measured` is only the time range, so it always stays.
export const SECTIONS = {
  measured: null, heart: 'heart', hrv: 'heart', respiration: 'heart', sleep: 'sleep',
  activity: 'activity', vo2max: 'activity', efforts: 'heart', stress: 'stress', body_battery: 'stress', oxygen: 'oxygen'
};
// Fields that sit in one section but tell about another category
const BORROWED = { avg_bpm: 'heart', max_bpm: 'heart', zone_seconds: 'heart', avg_respiration_per_min: 'heart', avg_oxygen_pct: 'oxygen', avg_stress: 'stress', body_battery_change: 'stress' };

const without = (fields, allows) => Object.fromEntries(Object.entries(fields).filter(([k]) => !BORROWED[k] || allows(BORROWED[k])));

export const permittedDay = (day, allows) => Object.fromEntries(Object.entries(day)
  .filter(([name]) => name in SECTIONS && (SECTIONS[name] === null || allows(SECTIONS[name])))
  .map(([name, fields]) => [name, name === 'sleep' ? without(fields, allows) : fields]));
export const permittedActivity = without;
