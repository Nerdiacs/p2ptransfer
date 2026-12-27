// Shared acknowledgement page used before a host sends or a guest receives.
import { el } from './dom.js';
import { t } from '../i18n/index.js';

function noticeItem([titleKey, bodyKey]) {
  return el('li', { class: 'notice-item' },
    el('span', { class: 'notice-icon', 'aria-hidden': 'true', text: '!' }),
    el('div', {},
      el('strong', { text: t(titleKey) }),
      el('p', { text: t(bodyKey) }),
    ),
  );
}

export function renderAcknowledgement({ titleKey, subtitleKey, notices, actions = [], footer = null }) {
  return el('div', { class: 'ack-layout' },
    el('div', { class: 'stage-head' },
      el('div', {},
        el('h1', { text: t(titleKey) }),
        el('p', { class: 'lead-sm', text: t(subtitleKey) }),
      ),
    ),
    el('div', { class: 'xp-panel disclaimer-panel' },
      el('ul', { class: 'notice-list' }, notices.map(noticeItem)),
      el('div', { class: 'actions' }, ...actions),
      footer,
    ),
  );
}
