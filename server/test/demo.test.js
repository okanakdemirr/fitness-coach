import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= new EventTarget();
globalThis.document ??= new EventTarget();
const memory = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k), data };
};

test('the demo has believable data whatever day it is opened', async () => {
  const { demoData } = await import('../../src/demo.js');
  const { exercises } = await import('../../src/data/exercises.js');
  const { toDateStr, addDays } = await import('../../src/utils.js');
  const { DAYS } = await import('../../src/schedule.js');
  for (let i = 0; i < 7; i++) {
    const now = addDays(new Date(2027, 2, 24, 9), i);
    const { workouts, templates, bodyStats } = demoData(now);
    const today = toDateStr(now);
    assert.ok(workouts.length >= 48);
    assert.equal(new Set(workouts.map(w => w.id)).size, workouts.length);
    for (const w of workouts) {
      assert.ok(w.date < today && w.endTime > w.startTime);
      const plan = templates.find(t => t.id === w.templateId);
      assert.equal(DAYS[(new Date(w.startTime).getDay() + 6) % 7], plan.weekdays[0]);
    }
    assert.ok(bodyStats.every(s => s.date < today && s.weight > 70 && s.weight < 85));
    assert.equal(templates.filter(t => t.weekdays[0] === DAYS[(now.getDay() + 6) % 7]).length, 1);
    for (const e of templates.flatMap(t => t.exercises)) assert.ok(exercises.some(x => x.name === e.name), e.name);
  }
});

test('the demo keeps its data apart from the data on the device', async () => {
  const saved = { location: globalThis.location, local: globalThis.localStorage, session: globalThis.sessionStorage };
  Object.assign(globalThis, { location: { search: '?demo' }, localStorage: memory(), sessionStorage: memory() });
  globalThis.localStorage.setItem('fitcoach_account', '{"token":"x","user":{"id":1}}');
  try {
    // A query makes Node load the module again, this time as the demo
    const { isDemo, storage } = await import('../../src/storage.js?demo');
    assert.equal(isDemo, true);
    storage().setItem('fitcoach_workouts', '[]');
    assert.deepEqual([...globalThis.localStorage.data.keys()], ['fitcoach_account']);
    assert.equal(globalThis.sessionStorage.data.size, 1);
  } finally {
    Object.assign(globalThis, { location: saved.location, localStorage: saved.local, sessionStorage: saved.session });
  }
});
