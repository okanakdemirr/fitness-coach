// Settings section for the optional watch connection and for linking the FitCoach app on the watch. The key and all health data stay on the server;
// this only shows the state and opens the server's one-time page.
import { api, isSignedIn } from './sync.js';
import { confirmDialog, escapeHtml, formatClock, formatShortDate, plural, promptDialog, showModal, showToast, toDateStr } from './utils.js';

const CHEVRON = '<svg class="chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 6l6 6-6 6"/></svg>';
const WARN_DAYS = 14;

const PROBLEMS = {
  rejected: 'Garmin no longer accepts the key. Enter a new one.',
  limited: 'Garmin is busy. FitCoach tries again later.',
  unavailable: 'Garmin can\'t be reached. FitCoach tries again later.',
  partial: 'Some data couldn\'t be read. FitCoach tries again later.',
  failed: 'The last sync failed. FitCoach tries again later.'
};

const when = (iso) => {
  const day = toDateStr(new Date(iso));
  return `${day === toDateStr() ? 'today' : formatShortDate(day)} at ${formatClock(iso)}`;
};

function line(state) {
  if (!state.connected) {
    return state.days ? `Disconnected. ${plural(state.days, 'day')} of history kept.` : 'Optional. Ask ChatGPT or Claude about your sleep, heart rate and recovery';
  }
  if (state.error) return PROBLEMS[state.error] || PROBLEMS.failed;
  const left = state.key_expires ? Math.round((Date.parse(state.key_expires) - Date.parse(toDateStr())) / 864e5) : null;
  if (left !== null && left <= WARN_DAYS) return left < 0 ? 'Your Garmin key has expired. Enter a new one.' : `Your Garmin key expires ${left === 0 ? 'today' : `in ${plural(left, 'day')}`}. Enter a new one.`;
  if (state.syncing && !state.fetched_at) return 'Copying your last 90 days…';
  return state.device_synced_at ? `Watch synced ${when(state.device_synced_at)}` : 'Connected. Waiting for the watch to sync';
}

// Fills `section`, which stays hidden when signed out, offline or when the server has no such feature
export async function renderHealthConnection(section) {
  if (!isSignedIn()) return;
  let state, app;
  try {
    [state, app] = await Promise.all([api('/health', null, { method: 'GET' }), api('/watch', null, { method: 'GET' }).catch(() => null)]);
  } catch { return; }
  if (!section.isConnected) return;
  const attention = state.connected && (state.error || line(state).includes('key'));
  section.innerHTML = `
    <p class="section-title">Watch</p>
    <div class="settings-group">
      <button class="settings-item clickable" id="watch">
        <div class="settings-item-text">
          <div class="settings-item-label">${state.connected ? escapeHtml(state.source) : `Connect ${escapeHtml(state.source)}`}</div>
          <div class="settings-item-desc ${attention ? 'text-danger' : ''}">${escapeHtml(line(state))}</div>
        </div>
        ${CHEVRON}
      </button>
      ${app && (state.connected || app.linked) ? `
        <button class="settings-item clickable" id="watch-app">
          <div class="settings-item-text">
            <div class="settings-item-label">Watch app</div>
            <div class="settings-item-desc">${app.linked ? 'Linked. It can only read your plans' : 'Start your plans from the FitCoach app on your watch'}</div>
          </div>
          ${CHEVRON}
        </button>
      ` : ''}
    </div>
  `;
  section.querySelector('#watch').addEventListener('click', () => showConnection(section, state));
  section.querySelector('#watch-app')?.addEventListener('click', () => (app.linked ? unlinkWatchApp : linkWatchApp)(section));
}

async function linkWatchApp(section) {
  const code = await promptDialog({ title: 'Link watch app', label: 'Open FitCoach on your watch and enter the code it shows', placeholder: '123 456', confirmText: 'Link', inputMode: 'numeric', maxLength: 7 });
  if (!code) return;
  try {
    await api('/watch/link', { code });
    showToast('Watch linked. Your plans appear on it in a few seconds');
  } catch (e) {
    showToast(e.status === 409 ? e.message : 'Couldn\'t reach the server', 'error');
  }
  renderHealthConnection(section);
}

async function unlinkWatchApp(section) {
  const ok = await confirmDialog({ title: 'Unlink watch app?', message: 'The app on your watch can no longer load your plans. Your workouts stay as they are.', confirmText: 'Unlink' });
  if (!ok) return;
  try {
    await api('/watch/unlink');
    showToast('Watch unlinked');
  } catch {
    showToast('Couldn\'t reach the server', 'error');
  }
  renderHealthConnection(section);
}

async function showConnection(section, state) {
  // Fetched first: a link the user taps opens reliably, a window opened later may be blocked
  let url;
  try { ({ url } = await api('/health/link')); } catch {
    showToast('Couldn\'t reach the server', 'error');
    return;
  }
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">${state.connected ? escapeHtml(state.source) : `Connect ${escapeHtml(state.source)}`}</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <p class="modal-text">${state.connected
      ? `${escapeHtml(line(state))}. ${plural(state.days, 'day')} stored, encrypted, on your FitCoach server.`.replace('..', '.')
      : 'You\'ll create a personal key in Garmin Connect and paste it on a FitCoach page, where you also choose what to share. FitCoach only reads. Everything else works the same without it.'}</p>
    <div class="modal-actions stacked">
      <a class="btn ${state.connected ? 'btn-secondary' : 'btn-primary'} btn-block" id="watch-open" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${state.connected ? 'Change key or shared data' : 'Continue'}</a>
      ${state.connected ? `
        <button class="btn btn-secondary btn-block" id="watch-sync">Sync now</button>
        <button class="btn btn-secondary btn-block" id="watch-disconnect">Disconnect</button>
      ` : ''}
      ${state.connected || state.days ? '<button class="btn btn-danger btn-block" id="watch-delete">Delete health data</button>' : ''}
    </div>
  `;
  const close = showModal(el);
  const refresh = () => renderHealthConnection(section);
  const send = async (path, body, done) => {
    try {
      await api(path, body);
      close();
      showToast(done);
    } catch {
      showToast('Couldn\'t reach the server', 'error');
    }
    refresh();
  };

  el.querySelector('#watch-open').addEventListener('click', () => {
    // Show the new state when the user comes back from that page
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', back);
      if (section.isConnected) refresh();
    };
    document.addEventListener('visibilitychange', back);
    close();
  });
  el.querySelector('#watch-sync')?.addEventListener('click', () => send('/health/sync', {}, 'Syncing'));
  el.querySelector('#watch-disconnect')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Disconnect?',
      message: 'FitCoach forgets the key and stops reading. Assistants can no longer see your health data. The history stays for when you reconnect. Also delete the key in Garmin Connect.',
      confirmText: 'Disconnect'
    });
    if (ok) send('/health/disconnect', { delete_data: false }, 'Disconnected');
  });
  el.querySelector('#watch-delete')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete health data?',
      message: `This disconnects ${state.source} and permanently deletes ${plural(state.days, 'day')} of health data. Copies in the server's backups can no longer be read. Your workouts stay, and nothing changes at Garmin.`,
      confirmText: 'Delete',
      danger: true
    });
    if (ok) send('/health/disconnect', { delete_data: true }, 'Health data deleted');
  });
}
