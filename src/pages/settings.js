import { store } from '../store.js';
import { isDemo } from '../storage.js';
import { showToast, confirmDialog, escapeHtml, todayStr, showModal } from '../utils.js';
import { applyTheme } from '../theme.js';
import { account, api, belongsToOther, isSignedIn, parseServer, serverUrl, signIn, signOut, startSession, syncNow, syncStatus } from '../sync.js';
import { renderHealthConnection } from '../healthConnection.js';
import { disablePush, enablePush, pushEnabled, pushSupported } from '../push.js';

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';

export function settingsPage(container) {
  container.onDataChange = () => settingsPage(container);
  const settings = store.getSettings();
  const workouts = store.getWorkouts();

  const segmented = (name, options, current) => `
    <div class="segmented sm" role="radiogroup" aria-label="${name}">
      ${options.map(([value, label]) => `
        <button class="segment ${String(current) === String(value) ? 'active' : ''}" data-setting="${name}" data-value="${value}"
          role="radio" aria-checked="${String(current) === String(value)}">${label}</button>
      `).join('')}
    </div>
  `;

  const toggle = (id, checked, label) => `
    <label class="toggle">
      <input type="checkbox" id="${id}" ${checked ? 'checked' : ''} aria-label="${label}">
      <span class="toggle-slider"></span>
    </label>
  `;

  container.innerHTML = `
    <header class="page-header">
      <h1 class="page-title">Settings</h1>
    </header>

    <p class="section-title">Account</p>
    <div class="settings-group" id="account-group"></div>

    <p class="section-title">Appearance</p>
    <div class="settings-group">
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Theme</div>
        </div>
        ${segmented('theme', [['system', 'Auto'], ['dark', 'Dark'], ['light', 'Light']], settings.theme)}
      </div>
    </div>

    <p class="section-title">Training</p>
    <div class="settings-group">
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Weight unit</div>
        </div>
        ${segmented('weightUnit', [['kg', 'kg'], ['lbs', 'lbs']], settings.weightUnit)}
      </div>
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Weekly goal</div>
          <div class="settings-item-desc">Workouts per week</div>
        </div>
        <div class="stepper">
          <button class="stepper-btn" data-goal="-1" aria-label="Decrease weekly goal">−</button>
          <span class="stepper-value" id="goal-value">${settings.weeklyGoal}</span>
          <button class="stepper-btn" data-goal="1" aria-label="Increase weekly goal">+</button>
        </div>
      </div>
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Auto rest timer</div>
          <div class="settings-item-desc">Start resting when you check off a set</div>
        </div>
        ${toggle('toggle-auto-rest', settings.autoRestTimer, 'Auto rest timer')}
      </div>
      <div class="settings-item column">
        <div class="settings-item-text">
          <div class="settings-item-label">Default rest time</div>
        </div>
        ${segmented('defaultRestTime', [[30, '0:30'], [60, '1:00'], [90, '1:30'], [120, '2:00'], [180, '3:00']], settings.defaultRestTime)}
      </div>
      <a class="settings-item clickable" href="#/notes">
        <div class="settings-item-text">
          <div class="settings-item-label">Coach notes</div>
          <div class="settings-item-desc">Injuries, limits and goals to train around</div>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>
      </a>
    </div>

    <p class="section-title">Feedback</p>
    <div class="settings-group">
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Sounds</div>
          <div class="settings-item-desc">Timer beeps and countdowns</div>
        </div>
        ${toggle('toggle-sound', settings.soundEnabled, 'Sounds')}
      </div>
      ${'vibrate' in navigator ? `
        <div class="settings-item">
          <div class="settings-item-text">
            <div class="settings-item-label">Vibration</div>
            <div class="settings-item-desc">Buzz when a timer ends</div>
          </div>
          ${toggle('toggle-vibration', settings.vibrationEnabled, 'Vibration')}
        </div>
      ` : ''}
    </div>

    <div id="watch-section"></div>

    <p class="section-title">Your data</p>
    <div class="settings-group">
      <button class="settings-item clickable" id="export-data">
        <div class="settings-item-text">
          <div class="settings-item-label">Export backup</div>
          <div class="settings-item-desc">${workouts.length} workouts · download as JSON</div>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>
      </button>
      <button class="settings-item clickable" id="import-data">
        <div class="settings-item-text">
          <div class="settings-item-label">Restore backup</div>
          <div class="settings-item-desc">Replace current data with a JSON file</div>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>
      </button>
      <button class="settings-item clickable" id="clear-data">
        <div class="settings-item-text">
          <div class="settings-item-label text-danger">Delete all data</div>
          <div class="settings-item-desc">Workouts, templates, weight and custom exercises</div>
        </div>
      </button>
    </div>
    <p class="settings-footnote">${isDemo ? 'This is sample data. Your own data on this device is not touched.' : isSignedIn()
      ? 'Everything is synced to your account, including body weight, reminders, coach notes and settings.'
      : 'Everything is stored on this device only. Export a backup regularly so you don\'t lose your history.'}</p>

    <div class="app-footer">
      <div class="app-footer-logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6.5 6.5h11M6.5 17.5h11M6 12h12"/><rect x="2" y="6" width="4" height="12" rx="1.5"/><rect x="18" y="6" width="4" height="12" rx="1.5"/></svg>
      </div>
      <p>FitCoach${APP_VERSION ? ` v${escapeHtml(APP_VERSION)}` : ''}</p>
    </div>

    <input type="file" id="import-file-input" accept=".json,application/json" class="hidden">
  `;

  renderAccount(container);
  renderHealthConnection(container.querySelector('#watch-section'));
  window.removeEventListener('fitcoach:sync', onSync);
  window.addEventListener('fitcoach:sync', onSync);

  // Segmented settings
  container.querySelectorAll('[data-setting]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.setting;
      let value = btn.dataset.value;
      if (key === 'defaultRestTime') value = parseInt(value, 10);
      const current = store.getSettings()[key];
      if (current === value) return;

      if (key === 'weightUnit') {
        const changed = await changeUnit(current, value);
        if (!changed) return;
      } else {
        store.updateSettings({ [key]: value });
      }
      if (key === 'theme') applyTheme(value);

      btn.parentElement.querySelectorAll('[data-setting]').forEach(b => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on);
      });
    });
  });

  container.querySelectorAll('[data-goal]').forEach(btn => {
    btn.addEventListener('click', () => {
      const goal = Math.max(1, Math.min(7, store.getSettings().weeklyGoal + parseInt(btn.dataset.goal, 10)));
      store.updateSettings({ weeklyGoal: goal });
      container.querySelector('#goal-value').textContent = goal;
    });
  });

  const bindToggle = (id, key) => {
    container.querySelector(id)?.addEventListener('change', (e) => {
      store.updateSettings({ [key]: e.target.checked });
    });
  };
  bindToggle('#toggle-auto-rest', 'autoRestTimer');
  bindToggle('#toggle-sound', 'soundEnabled');
  bindToggle('#toggle-vibration', 'vibrationEnabled');

  // Export
  container.querySelector('#export-data').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(store.exportData(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fitcoach-backup-${todayStr()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Backup downloaded');
  });

  // Import
  const fileInput = container.querySelector('#import-file-input');
  container.querySelector('#import-data').addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    // Reset so picking the same file again still fires `change`
    fileInput.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      showToast('File too large (max 10MB)', 'error');
      return;
    }

    const reader = new FileReader();
    reader.onload = async (evt) => {
      let data;
      try {
        data = JSON.parse(evt.target.result);
      } catch {
        showToast('That file isn\'t valid JSON', 'error');
        return;
      }
      const count = Array.isArray(data?.workouts) ? data.workouts.length : 0;
      const ok = await confirmDialog({
        title: 'Restore backup?',
        message: `This replaces your current data${isSignedIn() ? ' on all your devices' : ''} with the backup${count ? ` (${count} workouts)` : ''}. Your current data will be lost unless you export it first.`,
        confirmText: 'Restore',
        danger: true
      });
      if (!ok) return;
      try {
        const summary = store.importData(data);
        applyTheme();
        showToast(`Restored ${summary.workouts ?? 0} workouts`);
        settingsPage(container);
      } catch (err) {
        showToast(err.message || 'Invalid backup file', 'error');
      }
    };
    reader.onerror = () => showToast('Failed to read file', 'error');
    reader.readAsText(file);
  });

  // Clear data — requires typing to confirm
  container.querySelector('#clear-data').addEventListener('click', () => {
    const el = document.createElement('div');
    el.innerHTML = `
      <div class="modal-header">
        <h3 class="modal-title">Delete all data?</h3>
      </div>
      <p class="modal-text">This permanently deletes ${workouts.length} workouts, your templates, weight log, height, reminders, coach notes and custom exercises${isSignedIn() ? ', on <strong>all your devices</strong> and in connected assistants' : ''}. Type <strong>DELETE</strong> to confirm.</p>
      <input type="text" class="input mb-16" id="clear-confirm-input" autocomplete="off" autocapitalize="characters" placeholder="DELETE">
      <div class="modal-actions">
        <button class="btn btn-secondary btn-block" data-close>Cancel</button>
        <button class="btn btn-danger-solid btn-block" id="clear-confirm" disabled>Delete everything</button>
      </div>
    `;
    const close = showModal(el);
    const input = el.querySelector('#clear-confirm-input');
    const btn = el.querySelector('#clear-confirm');
    input.addEventListener('input', () => { btn.disabled = input.value.trim().toUpperCase() !== 'DELETE'; });
    btn.addEventListener('click', () => {
      store.clearAll();
      close();
      showToast('All data deleted');
      settingsPage(container);
    });
  });
}

// ===== ACCOUNT =====

function onSync({ detail }) {
  const group = document.getElementById('account-group');
  if (!group) return window.removeEventListener('fitcoach:sync', onSync);
  const line = group.querySelector('#sync-line');
  if (detail.signedOut) renderAccount(group.parentElement);
  else if (line) line.textContent = syncLine();
}

function syncLine() {
  if (syncStatus() === 'offline') return 'Can\'t reach the server. Your changes are saved here and sent later.';
  return 'Everything is up to date';
}

function renderAccount(container) {
  const group = container.querySelector('#account-group');

  if (isDemo) {
    group.innerHTML = `
      <div class="settings-item">
        <div class="settings-item-text">
          <div class="settings-item-label">Demo</div>
          <div class="settings-item-desc">Changes stay in this tab and are gone when you close it. Exit the demo to sign in.</div>
        </div>
      </div>
    `;
    return;
  }

  if (!isSignedIn()) {
    group.innerHTML = `
      <button class="settings-item clickable" id="sign-in">
        <div class="settings-item-text">
          <div class="settings-item-label">Sign in</div>
          <div class="settings-item-desc">Share your data with ChatGPT and Claude, and get rest and meal notifications</div>
        </div>
        <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>
      </button>
    `;
    group.querySelector('#sign-in').addEventListener('click', () => showSignIn(container));
    return;
  }

  // On iPhone, notifications only exist for apps added to the Home Screen
  const pushHint = pushSupported()
    ? 'Rest ends and reminders, even with the phone locked'
    : 'Add FitCoach to your Home Screen to use notifications';
  const daily = store.getWorkoutReminder();
  group.innerHTML = `
    <div class="settings-item">
      <div class="settings-item-text">
        <div class="settings-item-label">${escapeHtml(account().user.username)}</div>
        <div class="settings-item-desc">${escapeHtml(serverUrl().replace(/^https?:\/\//, ''))}</div>
        <div class="settings-item-desc" id="sync-line">${escapeHtml(syncLine())}</div>
      </div>
      <button class="btn btn-secondary btn-sm" id="sign-out">Sign out</button>
    </div>
    <div class="settings-item">
      <div class="settings-item-text">
        <div class="settings-item-label">Notifications</div>
        <div class="settings-item-desc">${pushHint}</div>
      </div>
      <label class="toggle">
        <input type="checkbox" id="toggle-push" ${pushEnabled() ? 'checked' : ''} ${pushSupported() ? '' : 'disabled'} aria-label="Notifications">
        <span class="toggle-slider"></span>
      </label>
    </div>
    <div class="settings-item">
      <div class="settings-item-text">
        <div class="settings-item-label">Workout days</div>
        <div class="settings-item-desc">${pushEnabled() ? 'A reminder when a plan is due' : 'Turn on notifications to be reminded on this device'}</div>
      </div>
      <div class="settings-item-controls">
        <input type="time" class="input tabular ${daily.enabled ? '' : 'hidden'}" id="workout-reminder-time" value="${escapeHtml(daily.time)}" aria-label="Reminder time on workout days" required>
        <label class="toggle">
          <input type="checkbox" id="toggle-workout-reminder" ${daily.enabled ? 'checked' : ''} aria-label="Reminder on workout days">
          <span class="toggle-slider"></span>
        </label>
      </div>
    </div>
    <a class="settings-item clickable" href="#/reminders">
      <div class="settings-item-text">
        <div class="settings-item-label">Reminders</div>
        <div class="settings-item-desc">Meals, weigh-ins or anything else at a set time</div>
      </div>
      <svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>
    </a>
    ${pushEnabled() ? `
      <button class="settings-item clickable" id="push-test">
        <div class="settings-item-text">
          <div class="settings-item-label">Send a test notification</div>
          <div class="settings-item-desc">Arrives after 5 seconds, so you can lock the phone</div>
        </div>
      </button>
    ` : ''}
  `;

  group.querySelector('#sign-out').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Sign out?',
      message: 'Your workouts stay on this device, but no longer sync.',
      confirmText: 'Sign out'
    });
    if (!ok) return;
    if (pushEnabled()) await disablePush();
    await signOut();
    settingsPage(container);
  });

  group.querySelector('#toggle-push').addEventListener('change', async (e) => {
    const input = e.target;
    input.disabled = true;
    try {
      if (!input.checked) await disablePush();
      else if (!await enablePush()) showToast('Notifications are blocked. Allow them in your phone\'s settings.', 'error');
    } catch (err) {
      console.error('Push setup failed:', err);
      showToast('Couldn\'t change notifications. Try again.', 'error');
    }
    renderAccount(container);
  });

  const reminderTime = group.querySelector('#workout-reminder-time');
  group.querySelector('#toggle-workout-reminder').addEventListener('change', (e) => {
    store.updateWorkoutReminder({ enabled: e.target.checked });
    reminderTime.classList.toggle('hidden', !e.target.checked);
    syncNow();
  });
  // Saved at once, sent when the picker closes
  reminderTime.addEventListener('change', () => {
    if (reminderTime.value) store.updateWorkoutReminder({ time: reminderTime.value });
  });
  reminderTime.addEventListener('blur', () => {
    reminderTime.value = store.getWorkoutReminder().time; // a cleared field keeps the last time
    syncNow();
  });

  group.querySelector('#push-test')?.addEventListener('click', async () => {
    try {
      await api('/push/test');
      showToast('Lock your phone now');
    } catch {
      showToast('Couldn\'t reach the server', 'error');
    }
  });
}

function showSignIn(container) {
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">Sign in</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <form id="sign-in-form">
      <label class="input-label" for="sign-in-server">Server address</label>
      <input class="input mb-16" id="sign-in-server" type="text" inputmode="url" value="${escapeHtml(serverUrl())}" placeholder="fit.example.com" autocomplete="url" autocapitalize="none" autocorrect="off" spellcheck="false" required>
      <label class="input-label" for="sign-in-user">Username</label>
      <input class="input mb-16" id="sign-in-user" autocomplete="username" autocapitalize="none" autocorrect="off" required>
      <label class="input-label" for="sign-in-pass">Password</label>
      <input class="input mb-16" id="sign-in-pass" type="password" autocomplete="current-password" required>
      <p class="modal-text text-danger hidden" id="sign-in-error" role="alert"></p>
      <button type="submit" class="btn btn-primary btn-block">Sign in</button>
    </form>
  `;
  const close = showModal(el);
  const error = el.querySelector('#sign-in-error');
  const button = el.querySelector('[type="submit"]');

  el.querySelector('#sign-in-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const server = parseServer(el.querySelector('#sign-in-server').value);
    if (!server) {
      error.textContent = 'Enter the address of your server, for example https://fit.example.com.';
      error.classList.remove('hidden');
      return;
    }
    button.disabled = true;
    error.classList.add('hidden');
    let session;
    try {
      session = await signIn(el.querySelector('#sign-in-user').value.trim(), el.querySelector('#sign-in-pass').value, server);
    } catch (err) {
      error.textContent = err.status === 401 ? 'Wrong username or password.'
        : err.status === 429 ? 'Too many attempts. Try again in 15 minutes.'
        : err.status === 404 || err instanceof SyntaxError ? 'There is no FitCoach server at this address.'
        : 'Couldn\'t reach the server. Check the address and your connection.';
      error.classList.remove('hidden');
      button.disabled = false;
      return;
    }
    close();
    let replaceData = false;
    if (belongsToOther(session.user)) {
      replaceData = await confirmDialog({
        title: 'Replace data on this device?',
        message: 'The workouts here belong to another account. They will be removed from this device and yours loaded instead.',
        confirmText: 'Replace',
        danger: true
      });
      if (!replaceData) return;
    }
    const synced = await startSession(session, { replaceData });
    showToast(synced ? 'Signed in and synced' : 'Signed in. Sync will continue when the server is reachable.');
    settingsPage(container);
  });
}

async function changeUnit(from, to) {
  const hasData = store.getWorkouts().length > 0 || store.getBodyStats().length > 0 || store.getActiveWorkout();
  if (!hasData) {
    store.updateSettings({ weightUnit: to });
    showToast(`Using ${to}`);
    return true;
  }

  return new Promise((resolve) => {
    let result = false;
    const el = document.createElement('div');
    el.innerHTML = `
      <div class="modal-header">
        <h3 class="modal-title">Switch to ${to}?</h3>
      </div>
      <p class="modal-text">Convert your logged weights from ${from} to ${to}? For example, 100 ${from} becomes ${to === 'lbs' ? '220.5 lbs' : '45.4 kg'}.</p>
      <div class="modal-actions stacked">
        <button class="btn btn-primary btn-block" id="unit-convert">Convert my data</button>
        <button class="btn btn-secondary btn-block" id="unit-keep">Just change the label</button>
        <button class="btn btn-ghost btn-block" data-close>Cancel</button>
      </div>
    `;
    const close = showModal(el, { onClose: () => resolve(result) });
    el.querySelector('#unit-convert').addEventListener('click', () => {
      store.convertAllWeights(from, to);
      store.updateSettings({ weightUnit: to });
      showToast(`Converted to ${to}`);
      result = true;
      close();
    });
    el.querySelector('#unit-keep').addEventListener('click', () => {
      store.updateSettings({ weightUnit: to });
      // Relabel body-weight entries so they display in the new unit
      store.set('bodyStats', store.getBodyStats().map(s => ({ ...s, unit: to })));
      showToast(`Using ${to}`);
      result = true;
      close();
    });
  });
}
