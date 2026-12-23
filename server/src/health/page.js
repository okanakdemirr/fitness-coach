// One-time page where a person enters the key for their watch account and chooses what FitCoach may read.
import express from 'express';
import { linkUser } from '../db.js';
import { escape, sendHtml } from '../auth.js';
import { CATEGORIES } from './categories.js';
import { addDays } from './health.js';

const KEY_PAGE = 'https://connect.garmin.com/app/settings/personalApiToken';
const PROBLEMS = {
  rejected: 'Garmin did not accept this key. Copy it again, or create a new one.',
  limited: 'Garmin is getting too many requests. Try again in a few minutes.',
  unavailable: 'Garmin cannot be reached right now. Try again in a few minutes.',
  no_key: 'Enter your key.'
};

export function createHealthPage(db, health, limit) {
  const router = express.Router();
  const send = (res, body) => sendHtml(res, body, { lang: 'en' });
  const expired = (res) => send(res.status(400), '<main><h1>FitCoach</h1><p>This link has expired or was already used. Open Settings in FitCoach and start again.</p></main>');
  const today = () => new Date().toISOString().slice(0, 10);

  function page(res, token, userId, { problem, chosen, expires } = {}) {
    const state = health.state(userId);
    const picked = chosen ?? state.categories ?? Object.keys(CATEGORIES);
    send(res, `<form method="post" action="/connect-health" autocomplete="off"><h1>${state.connected ? 'Garmin settings' : 'Connect Garmin'}</h1>
${problem ? `<p class="err" role="alert">${problem}</p>` : ''}
<p>Create a personal API key in <a href="${KEY_PAGE}" target="_blank" rel="noreferrer">Garmin Connect</a> and paste it here. FitCoach only reads; it cannot change anything at Garmin.</p>
<input type="hidden" name="token" value="${escape(token)}">
<label>Garmin key${state.connected ? ' (leave empty to keep the current one)' : ''}<input name="key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="2000" ${state.connected ? '' : 'required'}></label>
<label>The key expires on<input name="expires" type="date" min="${today()}" max="${addDays(today(), 366)}" value="${escape(expires ?? state.key_expires ?? addDays(today(), 365))}" required></label>
<fieldset><legend>FitCoach may read</legend>
${Object.entries(CATEGORIES).map(([id, label]) => `<label class="check"><input type="checkbox" name="categories" value="${id}" ${picked.includes(id) ? 'checked' : ''}><span>${label}</span></label>`).join('\n')}
</fieldset>
<p><small>Your last 90 days are copied to your FitCoach server, stored encrypted, and deleted after 400 days. When you ask ChatGPT or Claude about your health, the data in the answer goes to OpenAI or Anthropic. You can disconnect and delete everything in Settings.</small></p>
<button>${state.connected ? 'Save' : 'Connect and allow'}</button></form>`);
  }

  router.get('/connect-health', limit(20), (req, res) => {
    const user = linkUser(db, 'health', req.query.token);
    if (!user) return expired(res);
    page(res, req.query.token, user.id);
  });
  router.post('/connect-health', express.urlencoded({ extended: false, limit: '10kb' }), limit(20), async (req, res) => {
    const { token, key = '', expires, categories = [] } = req.body ?? {};
    const user = linkUser(db, 'health', token);
    if (!user) return expired(res);
    const chosen = [categories].flat().filter((c) => Object.hasOwn(CATEGORIES, c));
    const typed = typeof key === 'string' ? key.trim() : '';
    const keyExpires = typeof expires === 'string' && /^\d{4}-\d\d-\d\d$/.test(expires) && !Number.isNaN(Date.parse(expires)) ? expires : null;
    const again = (problem, status = 400) => page(res.status(status), token, user.id, { problem, chosen, expires: keyExpires ?? undefined });
    if (!chosen.length) return again('Choose at least one kind of data.');
    if (!keyExpires) return again('Enter the day the key expires.');
    if (typed && !/^[\x21-\x7e]{20,2000}$/.test(typed)) return again('That does not look like a Garmin key. Copy the whole key, without spaces.');
    try {
      await health.connect(user.id, { key: typed, categories: chosen, keyExpires });
    } catch (e) {
      if (!PROBLEMS[e.code]) throw e;
      return again(PROBLEMS[e.code]);
    }
    db.prepare("DELETE FROM oauth_tokens WHERE user_id = ? AND kind = 'health'").run(user.id);
    send(res, `<main><h1>Garmin is connected</h1><p role="status">Your last 90 days are being copied now. You can close this page and go back to FitCoach.</p>
<p>To ask about your health in ChatGPT or Claude, refresh the FitCoach connector there once.</p></main>`);
  });
  return router;
}
