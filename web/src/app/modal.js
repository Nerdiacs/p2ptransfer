import { el } from './dom.js';
import { t } from '../i18n/index.js';

let openDialog = null;

/** XP-style confirmation dialog. Outside click, Cancel or Escape dismiss it. */
export function openLeaveDialog({ onConfirm } = {}) {
  if (openDialog) {
    openDialog.focusCancel();
    return;
  }
  const previousFocus = document.activeElement;
  let closed = false;

  const cancelBtn = el('button', {
    type: 'button', class: 'btn btn-ghost', text: t('app.leaveConfirmCancel'),
  });
  const okBtn = el('button', {
    type: 'button', class: 'btn btn-primary', text: t('app.leaveConfirmOk'),
  });
  const titleId = 'leave-dialog-title';
  const dialog = el('div', {
    class: 'xp-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
  },
    el('div', { class: 'xp-dialog-titlebar' },
      el('span', { class: 'brand-mark', 'aria-hidden': 'true' }, el('span'), el('span')),
      el('strong', { id: titleId, text: t('app.leaveConfirmTitle') }),
    ),
    el('div', { class: 'xp-dialog-body' },
      el('span', { class: 'dialog-icon', 'aria-hidden': 'true', text: '?' }),
      el('p', { text: t('app.leaveConfirmBody') }),
    ),
    el('div', { class: 'xp-dialog-actions' }, cancelBtn, okBtn),
  );
  const backdrop = el('div', { class: 'xp-modal-backdrop' }, dialog);
  openDialog = { focusCancel: () => cancelBtn.focus() };

  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    backdrop.remove();
    openDialog = null;
    if (restoreFocus && previousFocus && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus(); } catch { /* ignore */ }
    }
  };
  const confirm = () => {
    close(false);
    onConfirm?.();
  };
  function onKeydown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return;
    }
    if (ev.key !== 'Tab') return;
    const first = cancelBtn;
    const last = okBtn;
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  cancelBtn.addEventListener('click', () => close());
  okBtn.addEventListener('click', confirm);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) close();
  });
  document.addEventListener('keydown', onKeydown, true);
  document.body.append(backdrop);
  cancelBtn.focus();
}
