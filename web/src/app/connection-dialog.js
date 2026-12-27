// Modal shown only while the first accepted direct connection is being
// established. It has one user action: the titlebar X delegates to the main
// application's leave flow. Progress and failure updates mutate text in place.
import { el } from './dom.js';
import { brandLogo } from './brand.js';
import { t } from '../i18n/index.js';
import { connectionPhaseKey } from '../net/connection-diagnostics.js';

export function connectionDialogCopy(view = {}) {
  const failed = view.mode === 'failed';
  const failureKey = typeof view.failureKey === 'string' && view.failureKey ? view.failureKey : null;
  return {
    title: t('app.connectionDialogTitle'),
    heading: failed ? t('app.connectionDialogFailedHeading') : t('app.connectionDialogHeading'),
    body: failed ? '' : t('app.connectionDialogBody'),
    status: failed
      ? t(failureKey || 'app.connectionDialogFailedStatus')
      : t(connectionPhaseKey(view.phase)),
    detail: failed
      ? (view.terminalKey ? t(view.terminalKey, view.vars || {}) : '')
      : (failureKey ? t(failureKey) : ''),
  };
}

export class ConnectionDialog {
  constructor({ onRequestLeave } = {}) {
    this.onRequestLeave = onRequestLeave;
    this.previousFocus = document.activeElement;
    this.titleId = 'connection-dialog-title';
    this.heading = el('h2', { 'data-connection-dialog-heading': '' });
    this.body = el('p', { class: 'muted connection-dialog-body', 'data-connection-dialog-body': '' });
    this.status = el('p', {
      class: 'connection-dialog-status', role: 'status', 'aria-live': 'polite',
      'data-connection-dialog-status': '',
    });
    this.detail = el('p', { class: 'connection-dialog-detail', 'data-connection-dialog-detail': '' });
    this.spinner = el('div', { class: 'spinner connection-dialog-spinner', 'aria-hidden': 'true' });
    this.failedMark = el('span', { class: 'connection-dialog-failed-mark', 'aria-hidden': 'true', text: '!', hidden: true });
    this.closeButton = el('button', {
      type: 'button', class: 'titlebar-close connection-dialog-close', text: '×',
      'aria-label': t('app.backHome'), title: t('app.backHome'),
      onclick: () => this.onRequestLeave?.(),
    });
    this.title = el('strong', { id: this.titleId, text: t('app.connectionDialogTitle') });
    this.dialog = el('div', {
      class: 'xp-dialog connection-dialog', role: 'dialog', 'aria-modal': 'true',
      'aria-labelledby': this.titleId, 'aria-describedby': 'connection-dialog-status',
    },
      el('div', { class: 'xp-dialog-titlebar connection-dialog-titlebar' },
        brandLogo(), this.title, this.closeButton,
      ),
      el('div', { class: 'connection-dialog-content' },
        this.spinner, this.failedMark, this.heading, this.body, this.status, this.detail,
      ),
    );
    this.status.id = 'connection-dialog-status';
    this.backdrop = el('div', { class: 'xp-modal-backdrop connection-dialog-backdrop' }, this.dialog);
    this.onKeydown = (ev) => {
      if (ev.key !== 'Tab') return;
      // A leave-confirmation dialog above this one owns focus while it is open.
      if (document.querySelector('.xp-modal-backdrop:not(.connection-dialog-backdrop)')) return;
      ev.preventDefault();
      this.closeButton.focus();
    };
    document.addEventListener('keydown', this.onKeydown, true);
    document.body.append(this.backdrop);
    this.closeButton.focus();
  }

  update(view = {}) {
    const copy = connectionDialogCopy(view);
    const failed = view.mode === 'failed';
    this.title.textContent = copy.title;
    this.closeButton.setAttribute('aria-label', t('app.backHome'));
    this.closeButton.title = t('app.backHome');
    this.heading.textContent = copy.heading;
    this.body.textContent = copy.body;
    this.body.hidden = failed;
    this.status.textContent = copy.status;
    this.detail.textContent = copy.detail;
    this.detail.hidden = !copy.detail;
    this.spinner.hidden = failed;
    this.failedMark.hidden = !failed;
    this.dialog.dataset.connectionDialogState = failed ? 'failed' : 'connecting';
  }

  close() {
    document.removeEventListener('keydown', this.onKeydown, true);
    this.backdrop.remove();
    this.dialog = null;
  }
}
