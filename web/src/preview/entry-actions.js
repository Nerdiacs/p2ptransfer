// Shared row affordances: an always-reserved preview slot and a Save button,
// grouped on the right side of file entries. Hosts use preview only.
import { el } from '../app/dom.js';
import { t } from '../i18n/index.js';
import { previewKind } from './catalog.js';

function percentText(progress) {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return t('app.savingShort');
  return `${Math.max(0, Math.min(100, Math.round(progress * 100)))}%`;
}

function applySaveState(button, name, ready, state) {
  const status = state?.status || 'idle';
  const saving = status === 'saving';
  button.disabled = !ready || saving;
  button.classList.toggle('btn-save-ready', Boolean(ready));
  button.classList.toggle('is-saving', saving);
  button.classList.toggle('is-saved', status === 'saved');
  button.classList.toggle('is-error', status === 'error');
  let text = t('app.save');
  let aria = ready ? t('app.saveFileAria', { file: name }) : t('app.savePendingAria', { file: name });
  let title = ready ? t('app.saveFile') : t('app.savePending');
  if (saving) {
    const percent = percentText(state.progress);
    text = percent;
    aria = percent === t('app.savingShort')
      ? t('app.savingFileAria', { file: name })
      : t('app.savingFilePercentAria', { file: name, percent });
    title = t('app.savingFile');
  } else if (status === 'saved') {
    text = t('app.saved');
    aria = t('app.savedFileAria', { file: name });
    title = t('app.savedFile');
  } else if (status === 'error') {
    aria = t('app.saveFailedAria', { file: name });
    title = t('app.saveFailed');
  }
  button.textContent = text;
  button.setAttribute('aria-label', aria);
  button.title = title;
}

export function previewAction({ id, name, ready, onOpen }) {
  const slot = el('span', { class: 'entry-preview-slot' });
  if (!previewKind(name)) return slot;
  const label = ready ? t('app.previewFileAria', { file: name }) : t('app.previewPendingAria', { file: name });
  const button = el('button', {
    type: 'button',
    class: 'preview-open',
    disabled: !ready,
    'aria-label': label,
    title: ready ? t('app.previewFile') : t('app.previewPending'),
    dataset: { previewId: id },
    onclick: (ev) => {
      if (ready) onOpen(id, ev.currentTarget);
    },
  }, el('span', { class: 'preview-open-icon', 'aria-hidden': 'true' }));
  slot.append(button);
  return slot;
}

export function saveAction({ id, name, ready, state, onSave }) {
  const button = el('button', {
    type: 'button',
    class: 'btn btn-small btn-save',
    dataset: { saveId: id, saveName: name },
    onclick: () => {
      if (!button.disabled) onSave(id);
    },
  });
  applySaveState(button, name, ready, state);
  return button;
}

export function updateSaveAction(root, id, name, ready, state) {
  if (!root) return;
  for (const button of root.querySelectorAll(`[data-save-id="${Number(id)}"]`)) {
    applySaveState(button, name || button.dataset.saveName || '', ready, state);
  }
}
