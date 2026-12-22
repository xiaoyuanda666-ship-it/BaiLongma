import { apiUrl } from './api-client.js';
import { t } from './i18n/index.js';

const state = {
  drafts: [],
  loadError: '',
  actionError: '',
};
const busyIds = new Set();
let trayEl = null;
let loadSequence = 0;

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function renderTray() {
  if (!trayEl) return;
  trayEl.replaceChildren();
  const hasContent = state.drafts.length > 0 || Boolean(state.loadError) || Boolean(state.actionError);
  trayEl.hidden = !hasContent;
  if (!hasContent) return;

  const header = document.createElement('div');
  header.className = 'draft-tray-header';
  const title = document.createElement('strong');
  title.className = 'draft-tray-title';
  title.textContent = t('drafts.title');
  const hint = document.createElement('span');
  hint.className = 'draft-tray-hint';
  hint.textContent = t('drafts.hint');
  header.append(title, hint);
  trayEl.append(header);

  const errorText = state.actionError || state.loadError;
  if (errorText) {
    const errorEl = document.createElement('div');
    errorEl.className = 'draft-tray-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.textContent = errorText;
    trayEl.append(errorEl);
  }

  for (const draft of state.drafts) {
    const card = document.createElement('article');
    card.className = 'draft-card';
    card.dataset.draftId = draft.id;

    const meta = document.createElement('div');
    meta.className = 'draft-card-meta';
    const recipient = document.createElement('span');
    recipient.className = 'draft-card-recipient';
    const targetLabel = draft.personName
      ? `${draft.personName} (${draft.targetId})`
      : draft.targetId;
    recipient.textContent = t('drafts.recipient', { target: targetLabel });
    const channel = document.createElement('span');
    channel.className = 'draft-card-channel';
    channel.textContent = t('drafts.channel', {
      channel: draft.channel || t('drafts.autoChannel'),
    });
    meta.append(recipient, channel);

    const content = document.createElement('p');
    content.className = 'draft-card-content';
    content.textContent = draft.content;

    const isBusy = busyIds.has(draft.id);
    const actions = document.createElement('div');
    actions.className = 'draft-card-actions';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'draft-btn draft-confirm-btn';
    confirmBtn.textContent = isBusy ? t('drafts.working') : t('drafts.confirm');
    confirmBtn.disabled = isBusy;
    confirmBtn.addEventListener('click', () => void actOnDraft(draft.id, 'confirm'));
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'draft-btn draft-cancel-btn';
    cancelBtn.textContent = t('drafts.cancel');
    cancelBtn.disabled = isBusy;
    cancelBtn.addEventListener('click', () => void actOnDraft(draft.id, 'cancel'));
    actions.append(confirmBtn, cancelBtn);

    card.append(meta, content, actions);
    trayEl.append(card);
  }
}

async function loadPending() {
  if (!trayEl) return;
  const sequence = ++loadSequence;
  try {
    const response = await fetch(apiUrl('/drafts'), { headers: { Accept: 'application/json' } });
    const data = await readJson(response);
    if (sequence !== loadSequence) return;
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${response.status}`);
    }
    state.drafts = Array.isArray(data.drafts) ? data.drafts : [];
    state.loadError = '';
  } catch (error) {
    if (sequence !== loadSequence) return;
    state.loadError = t('drafts.loadFailed', { error: error?.message || String(error) });
  }
  renderTray();
}

async function actOnDraft(id, action) {
  if (busyIds.has(id)) return;
  busyIds.add(id);
  state.actionError = '';
  renderTray();
  try {
    const response = await fetch(apiUrl(`/drafts/${encodeURIComponent(id)}/${action}`), {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) {
      const key = action === 'confirm' ? 'drafts.confirmFailed' : 'drafts.cancelFailed';
      state.actionError = t(key, { error: data.error || `HTTP ${response.status}` });
    }
  } catch (error) {
    const key = action === 'confirm' ? 'drafts.confirmFailed' : 'drafts.cancelFailed';
    state.actionError = t(key, { error: error?.message || String(error) });
  } finally {
    busyIds.delete(id);
    await loadPending();
    renderTray();
  }
}

export function initDrafts() {
  trayEl = document.getElementById('draft-tray');
  if (!trayEl) return;
  renderTray();
  void loadPending();
}

export function refreshDrafts() {
  return loadPending();
}
