// Reads one person's data from the Garmin Connect Personal API with the key they created. It only ever reads.
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
import { setTimeout as sleep } from 'node:timers/promises';
import { PARTS, mapActivity, mapDays, mapSeries, utc } from './map.js';
import { exerciseOf, plannedSets, WARM_UP } from './exercises.js';
import { readActivity } from './fit.js';

const BASE = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const PAGE = 99;

// `code`: rejected (the key no longer works), limited (too many requests) or unavailable.
// Messages never carry the key, a token or an answer, so they are safe to log.
export class SourceError extends Error {
  constructor(code, detail) { super(`Garmin ${code}${detail ? ` (${detail})` : ''}`); this.code = code; }
}

const expiry = (jwt) => {
  try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).exp * 1000 || 0; } catch { return 0; }
};

export function createGarmin({ baseUrl = BASE, retryDelays = [2000, 8000] } = {}) {
  async function send(path, options) {
    for (let attempt = 0; ; attempt++) {
      let res, reason;
      try {
        res = await fetch(baseUrl + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (res.status !== 429 && res.status < 500) return res;
        await res.body?.cancel();
        reason = `HTTP ${res.status}`;
      } catch (e) { reason = e.name === 'TimeoutError' ? 'timeout' : 'network'; }
      const asked = Number(res?.headers.get('retry-after')) * 1000 || 0;
      if (attempt >= retryDelays.length || asked > 30000) throw new SourceError(res?.status === 429 ? 'limited' : 'unavailable', reason);
      await sleep(Math.max(asked, retryDelays[attempt] * (1 + Math.random() / 4)));
    }
  }

  // One connection per person; the 24-hour access token stays in memory
  return function open(key) {
    let token = null; // { value, expires }
    let exchange = null; // shared, so parallel requests ask for one token
    async function newToken() {
      const res = await send(TOKEN_PATH, { method: 'POST', headers: { authorization: `ApiKey ${key}` } });
      if (!res.ok) throw new SourceError(res.status === 401 || res.status === 403 ? 'rejected' : 'unavailable', `HTTP ${res.status}`);
      const value = (await res.text()).trim();
      if (!value) throw new SourceError('unavailable', 'empty token');
      return { value, expires: expiry(value) || Date.now() + 60 * 60 * 1000 };
    }
    async function accessToken() {
      if (token && token.expires > Date.now() + 60000) return token.value;
      exchange ??= newToken().finally(() => { exchange = null; });
      token = await exchange;
      return token.value;
    }
    // null when there is nothing at that address
    async function get(url, accept) {
      for (let again = false; ; again = true) {
        const used = await accessToken();
        const res = await send(url, { headers: { authorization: `Bearer ${used}`, accept } });
        if (res.status === 200) return res;
        await res.body?.cancel();
        if (res.status === 204 || res.status === 404) return null;
        if (res.status !== 401 || again) throw new SourceError(res.status === 401 ? 'rejected' : 'unavailable', `HTTP ${res.status}`);
        if (token?.value === used) token = null;
      }
    }
    async function json(path, query) {
      const res = await get(query ? `${path}?${new URLSearchParams(query)}` : path, 'application/json');
      if (!res) return null;
      try { const text = await res.text(); return text ? JSON.parse(text) : null; } catch { throw new SourceError('unavailable', 'unreadable answer'); }
    }
    const list = (v) => (Array.isArray(v) ? v : []);

    return {
      // Cheap question asked often: whose account is it, and when did the watch last sync?
      async status(date) {
        const s = await json('/usersummary-service/usersummary/daily', { calendarDate: date });
        return { account: s?.userProfileId ? String(s.userProfileId) : null, synced_at: utc(s?.lastSyncTimestampGMT) };
      },
      // At most 28 days at once. Only asks for what the person allowed. One answer that fails does not
      // lose the others: `missing` names the day sections that could not be read.
      async days(from, to, allows) {
        const parts = {
          summaries: () => json('/usersummary-service/v2/dailysummaries', { startDate: from, endDate: to }).then((r) => r?.data),
          ...(allows('heart') && { hrv: () => json(`/hrv-service/hrv/daily/${from}/${to}`).then((r) => r?.hrvSummaries) }),
          ...(allows('sleep') && { sleep: () => json('/sleep-service/sleep/dailySleepSummariesByDate', { startDate: from, endDate: to }) }),
          ...(allows('activity') && { vo2max: () => json(`/metrics-service/metrics/maxmet/daily/${from}/${to}`) })
        };
        const names = Object.keys(parts);
        const settled = await Promise.allSettled(names.map((n) => parts[n]()));
        const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason);
        const fatal = errors.find((e) => !(e instanceof SourceError) || e.code !== 'unavailable') ?? (errors.length === names.length && errors[0]);
        if (fatal) throw fatal;
        return {
          days: mapDays(Object.fromEntries(names.map((n, i) => [n, list(settled[i].value)]))),
          missing: names.filter((_, i) => settled[i].status === 'rejected').flatMap((n) => PARTS[n])
        };
      },
      async activities(from, to) {
        const found = [];
        for (let start = 0; start < 2000; start += PAGE) {
          const page = list(await json('/activitylist-service/activities/search/activities', { startDate: from, endDate: to, start, limit: PAGE }));
          found.push(...page.map(mapActivity).filter((a) => a.started_at));
          if (page.length < PAGE) break;
        }
        return found;
      },
      // The single sets of a strength activity on this day, the plan it followed and the heart rate during it
      async workout(id, date) {
        const [plans, activity, file] = await Promise.all([
          json(`/activity-service/activity/${id}/workouts`), json('/activitylist-service/activities/search/activities', { startDate: date, endDate: date, start: 0, limit: PAGE }),
          get(`/download-service/files/activity/${id}`, '*/*')
        ]);
        const plan = list(plans)[0];
        const steps = list(plan?.steps);
        const summary = list(list(activity).find((a) => String(a.activityId) === id)?.summarizedExerciseSets);
        let read = { sets: [], heart: [], plan: null };
        try { if (file) read = readActivity(await file.arrayBuffer()); } catch { throw new SourceError('unavailable', 'unreadable activity file'); }
        // Garmin does not list a workout that came from the FitCoach app on the watch, but the file contains it
        const sent = plan ? null : read.plan;
        const named = (s) => s?.name && !s.warm_up ? { name: s.name, also: [], note: s.note } : null;
        return {
          heart: read.heart,
          plan: plan ? { name: plan.workoutName ?? null, exercises: plannedSets(steps) }
            : sent && { name: sent.name, exercises: sent.steps.filter(named).map((s) => ({ exercise: named(s), sets: s.sets })) },
          sets: read.sets.map(({ category, step, ...s }) => {
            const planned = sent?.steps.find((p) => p.index === step);
            return { ...s, exercise: planned?.warm_up ? WARM_UP : named(planned) ?? exerciseOf({ category, step }, steps, summary) };
          })
        };
      },
      async heartRate(date) {
        const d = await json('/wellness-service/wellness/dailyHeartRate', { date });
        return mapSeries(d?.heartRateValues, d?.heartRateValueDescriptors, 'index', 'key', 'heartrate');
      },
      async bodyBattery(date) {
        const [d] = list(await json('/wellness-service/wellness/bodyBattery/reports/daily', { startDate: date, endDate: date, chunks: 288 }));
        return mapSeries(d?.bodyBatteryValuesArray, d?.bodyBatteryValueDescriptorDTOList, 'bodyBatteryValueDescriptorIndex', 'bodyBatteryValueDescriptorKey', 'bodyBatteryLevel');
      },
      // Lower limit of zones 1 to 5
      async zones() {
        const all = list(await json('/biometric-service/heartRateZones/v2'));
        const z = all.find((x) => x.sport === 'DEFAULT') ?? all[0];
        return z ? [1, 2, 3, 4, 5].map((n) => z[`zone${n}Floor`] ?? null) : null;
      }
    };
  };
}
