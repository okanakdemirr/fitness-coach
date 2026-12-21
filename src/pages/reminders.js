import { store } from '../store.js';
import { showModal, showToast, escapeHtml, generateId, capitalize } from '../utils.js';
import { isSignedIn } from '../sync.js';
import { pushEnabled } from '../push.js';

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const formatDays = (days) => days.length === 7 ? 'Every day'
  : DAYS.filter(d => days.includes(d)).map(d => capitalize(d.slice(0, 3))).join(', ');

export function remindersPage(container) {
  render(container);
  container.onDataChange = () => render(container);
}

function render(container) {
  const reminders = store.getReminders().sort((a, b) =>
    a.time.localeCompare(b.time) || DAYS.indexOf(a.weekdays[0]) - DAYS.indexOf(b.weekdays[0]));
  const hint = !isSignedIn() ? 'Sign in under Settings to receive reminders.'
    : !pushEnabled() ? 'Turn on notifications under Settings to receive reminders on this device.'
    : '';

  container.innerHTML = `
    <header class="page-header">
      <a href="#/settings" class="icon-btn" aria-label="Back to settings">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M15 18l-6-6 6-6"/></svg>
      </a>
      <h1 class="page-title">Reminders</h1>
    </header>
    ${hint ? `<p class="modal-text">${hint}</p>` : ''}
    ${reminders.length ? `
      <div class="settings-group">
        ${reminders.map(r => `
          <div class="settings-item">
            <button class="settings-item-text reminder-edit" data-id="${escapeHtml(r.id)}">
              <div class="settings-item-label"><span class="tabular">${escapeHtml(r.time)}</span> · ${escapeHtml(r.title)}</div>
              <div class="settings-item-desc">${escapeHtml(formatDays(r.weekdays))}${r.body ? ` · ${escapeHtml(r.body)}` : ''}</div>
            </button>
            <label class="toggle">
              <input type="checkbox" class="reminder-toggle" data-id="${escapeHtml(r.id)}" ${r.enabled ? 'checked' : ''} aria-label="${escapeHtml(r.title)}">
              <span class="toggle-slider"></span>
            </label>
          </div>
        `).join('')}
      </div>
    ` : `
      <div class="empty-state compact">
        <p class="empty-title">No reminders yet</p>
        <p>Add one here, or ask ChatGPT or Claude to add your meal plan.</p>
      </div>
    `}
    <button class="btn btn-primary btn-block" id="add-reminder">Add reminder</button>
  `;

  const find = (el) => reminders.find(r => r.id === el.dataset.id);
  container.querySelector('#add-reminder').addEventListener('click', () => editReminder(container));
  container.querySelectorAll('.reminder-edit').forEach(btn =>
    btn.addEventListener('click', () => editReminder(container, find(btn))));
  container.querySelectorAll('.reminder-toggle').forEach(input =>
    input.addEventListener('change', () => store.saveReminder({ ...find(input), enabled: input.checked })));
}

function editReminder(container, existing) {
  const days = new Set(existing?.weekdays || DAYS);
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">${existing ? 'Edit reminder' : 'New reminder'}</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <form id="reminder-form">
      <label class="input-label" for="reminder-title">Title</label>
      <input class="input mb-16" id="reminder-title" maxlength="100" value="${escapeHtml(existing?.title || '')}" placeholder="Lunch" autocomplete="off" required>
      <label class="input-label" for="reminder-body">Details</label>
      <textarea class="input mb-16" id="reminder-body" maxlength="500" rows="2">${escapeHtml(existing?.body || '')}</textarea>
      <label class="input-label" for="reminder-time">Time</label>
      <input class="input mb-16" id="reminder-time" type="time" value="${escapeHtml(existing?.time || '12:00')}" required>
      <div class="chip-group mb-16" role="group" aria-label="Days">
        ${DAYS.map(d => `<button type="button" class="chip ${days.has(d) ? 'active' : ''}" data-day="${d}" aria-pressed="${days.has(d)}">${capitalize(d.slice(0, 3))}</button>`).join('')}
      </div>
      <div class="modal-actions">
        ${existing ? '<button type="button" class="btn btn-secondary btn-block" id="reminder-delete">Delete</button>' : ''}
        <button type="submit" class="btn btn-primary btn-block">Save</button>
      </div>
    </form>
  `;
  const close = showModal(el);
  const value = (id) => el.querySelector(id).value.trim();

  el.querySelectorAll('[data-day]').forEach(chip => chip.addEventListener('click', () => {
    const on = !days.has(chip.dataset.day);
    if (on) days.add(chip.dataset.day); else days.delete(chip.dataset.day);
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', on);
  }));

  el.querySelector('#reminder-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!value('#reminder-title')) return;
    if (!days.size) {
      showToast('Pick at least one day', 'error');
      return;
    }
    store.saveReminder({
      id: existing?.id || generateId('r_'),
      title: value('#reminder-title'),
      body: value('#reminder-body'),
      time: value('#reminder-time'),
      weekdays: DAYS.filter(d => days.has(d)),
      enabled: existing?.enabled ?? true
    });
    close();
    render(container);
  });

  el.querySelector('#reminder-delete')?.addEventListener('click', () => {
    store.deleteReminder(existing.id);
    close();
    render(container);
    showToast('Reminder deleted', 'success', {
      action: { label: 'Undo', onClick: () => { store.saveReminder(existing); render(container); } }
    });
  });
}
