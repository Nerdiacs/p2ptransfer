// Shared row affordances: an always-reserved preview slot and a Save button,
// grouped on the right side of file entries. Hosts use preview only.
import { el } from '../app/dom.js';
import { t } from '../i18n/index.js';
import { previewKind } from './catalog.js';

function percentText(progress) {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return t('app.savingShort');
  return `${Math.max(0, Math.min(100, Math.round(progress * 100)))}%`;
}

function applyFileAction(button, view) {
  const state = view?.saveState;
  const status = state?.status || 'idle';
  const saving = status === 'saving';
  const ready = Boolean(view?.ready);
  const requested = Boolean(view?.requested);
  const percent = Math.round(Math.max(0, Math.min(1, view?.ratio || 0)) * 100);
  button.disabled = saving || requested || (!ready && !view?.canDownload);
  button.classList.toggle('btn-save-ready', ready || (!requested && Boolean(view?.canDownload)));
  button.classList.toggle('is-saving', saving || requested);
  button.classList.toggle('is-saved', status === 'saved');
  button.classList.toggle('is-error', status === 'error');
  let text = t('app.download');
  let aria = t('app.downloadFileAria', { file: view.name });
  let title = t('app.downloadFile');
  if (requested) {
    text = percent > 0 ? `${percent}%` : t('app.downloadingShort');
    aria = percent > 0
      ? t('app.downloadingFilePercentAria', { file: view.name, percent })
      : t('app.downloadingFileAria', { file: view.name });
    title = t('app.downloadingFile');
  } else if (saving) {
    const progress = percentText(state.progress);
    text = progress;
    aria = progress === t('app.savingShort')
      ? t('app.savingFileAria', { file: view.name })
      : t('app.savingFilePercentAria', { file: view.name, percent: progress });
    title = t('app.savingFile');
  } else if (status === 'saved') {
    text = t('app.saved');
    aria = t('app.savedFileAria', { file: view.name });
    title = t('app.savedFile');
  } else if (ready) {
    text = t('app.save');
    aria = status === 'error' ? t('app.saveFailedAria', { file: view.name }) : t('app.saveFileAria', { file: view.name });
    title = status === 'error' ? t('app.saveFailed') : t('app.saveFile');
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

export function fileAction({ id, name, view, onAction }) {
  const button = el('button', {
    type: 'button',
    class: 'btn btn-small btn-save',
    dataset: { saveId: id, saveName: name },
    onclick: () => {
      if (!button.disabled) onAction(id);
    },
  });
  applyFileAction(button, { ...view, name });
  return button;
}

export function updateFileAction(root, id, name, view) {
  if (!root) return;
  for (const button of root.querySelectorAll(`[data-save-id="${Number(id)}"]`)) {
    applyFileAction(button, { ...view, name: name || button.dataset.saveName || '' });
  }
}
