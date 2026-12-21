import { store } from '../store.js';
import { showModal, showToast, escapeHtml, generateId, formatDate, todayStr } from '../utils.js';
import { isSignedIn } from '../sync.js';

const MAX_NOTES = 50;

export function notesPage(container) {
  render(container);
  container.onDataChange = () => render(container);
}

function render(container) {
  const notes = store.getCoachNotes().sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  container.innerHTML = `
    <header class="page-header">
      <a href="#/settings" class="icon-btn" aria-label="Back to settings">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M15 18l-6-6 6-6"/></svg>
      </a>
      <h1 class="page-title">Coach notes</h1>
    </header>
    <p class="modal-text">${isSignedIn()
      ? 'ChatGPT and Claude read these when FitCoach is connected, so you don\'t have to repeat them in every chat.'
      : 'Sign in under Settings to share these with ChatGPT and Claude.'}</p>
    ${notes.length ? `
      <div class="settings-group">
        ${notes.map(n => `
          <button class="settings-item clickable" data-id="${escapeHtml(n.id)}">
            <div class="settings-item-text">
              <div class="coach-note">${escapeHtml(n.text)}</div>
              <div class="settings-item-desc">${escapeHtml(formatDate(n.date))}</div>
            </div>
          </button>
        `).join('')}
      </div>
    ` : `
      <div class="empty-state compact">
        <p class="empty-title">No notes yet</p>
        <p>Add an injury, a limit or a goal here, or ask ChatGPT or Claude to save one.</p>
      </div>
    `}
    <button class="btn btn-primary btn-block" id="add-note">Add note</button>
  `;

  container.querySelector('#add-note').addEventListener('click', () => {
    if (notes.length >= MAX_NOTES) showToast(`You can keep up to ${MAX_NOTES} notes`, 'error');
    else editNote(container);
  });
  container.querySelectorAll('[data-id]').forEach(btn =>
    btn.addEventListener('click', () => editNote(container, notes.find(n => n.id === btn.dataset.id))));
}

function editNote(container, existing) {
  const el = document.createElement('div');
  el.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">${existing ? 'Edit note' : 'New note'}</h3>
      <button class="modal-close" data-close aria-label="Close">&times;</button>
    </div>
    <form id="note-form">
      <label class="input-label" for="note-text">Note</label>
      <textarea class="input mb-16" id="note-text" maxlength="1000" rows="5" placeholder="Lower back pain: no heavy deadlifts" required>${escapeHtml(existing?.text || '')}</textarea>
      <div class="modal-actions">
        ${existing ? '<button type="button" class="btn btn-secondary btn-block" id="note-delete">Delete</button>' : ''}
        <button type="submit" class="btn btn-primary btn-block">Save</button>
      </div>
    </form>
  `;
  const close = showModal(el);

  el.querySelector('#note-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.querySelector('#note-text').value.trim();
    if (!text) return;
    if (text !== existing?.text) store.saveCoachNote({ id: existing?.id || generateId('n_'), text, date: todayStr() });
    close();
    render(container);
  });

  el.querySelector('#note-delete')?.addEventListener('click', () => {
    store.deleteCoachNote(existing.id);
    close();
    render(container);
    showToast('Note deleted', 'success', {
      action: { label: 'Undo', onClick: () => { store.saveCoachNote(existing); render(container); } }
    });
  });
}
