import { el, clear } from './dom.js';
import { t, getLocale, onLocaleChange, bindLanguageButtons } from '../i18n/index.js';
import { legalPages } from './config.js';

export function initChrome(config) {
  bindLanguageButtons(document);
  const renderLegal = () => {
    const lang = getLocale();
    const links = legalPages(config, lang);
    for (const container of document.querySelectorAll('[data-legal-links]')) {
      clear(container);
      if (!links.length) {
        container.hidden = true;
        continue;
      }
      container.hidden = false;
      container.append(el('span', { class: 'footer-sep', text: '·' }));
      links.forEach((link, i) => {
        if (i) container.append(el('span', { class: 'footer-sep', text: '·' }));
        const a = el('a', { href: link.href, class: 'footer-link', text: t(link.key) });
        container.append(a);
      });
    }
    for (const note of document.querySelectorAll('[data-legal-note]')) note.hidden = links.length === 0;
  };
  renderLegal();
  onLocaleChange(renderLegal);
}

export function setWindowTitle(text) {
  const node = document.getElementById('window-title');
  if (node) node.textContent = String(text || '');
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename, rel: 'noopener', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  // Native downloads can outlive a quick click; keep the object URL until the
  // browser has had time to finish reading a large staged file.
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
}

export function errorText(code) {
  const key = `app.error.${code}`;
  const translated = t(key);
  return translated !== key ? translated : t('app.error.generic', { code: code || 'unknown' });
}


const AUTH_CODES = new Set([
  'auth_failed', 'auth_format', 'auth_repeat', 'hello_format', 'hello_state',
  'frame_before_hello', 'frame_type', 'transport_replay',
]);
const INTEGRITY_CODES = new Set([
  'frame_auth', 'frame_version', 'frame_length', 'frame_truncated', 'data_header', 'data_frame',
  'data_length', 'data_kind', 'file_integrity', 'file_incomplete', 'data_overflow',
  'control_header', 'control_bucket', 'control_length', 'control_json', 'control_frame_length',
]);
const LIMIT_CODES = new Set([
  'receive_queue_limit', 'control_limit', 'pause_limit', 'transport_limit', 'ack_limit',
  'data_bound', 'padding', 'manifest_size', 'manifest_files', 'manifest_too_large',
]);
const STATE_CODES = new Set([
  'resume_state', 'resume_files', 'resume_rev', 'resume_epoch', 'resume_reset', 'resume_unexpected',
  'ack_format', 'ack_epoch', 'ack_range', 'ack_bytes', 'unexpected_ack',
  'file_done_format', 'file_done_state', 'unexpected_file_done', 'manifest_ok_state',
  'manifest_update_state', 'manifest_update_format', 'manifest_update_files', 'manifest_changed',
  'manifest_state', 'manifest_rev', 'manifest_order', 'manifest_reuse', 'manifest_immutable',
  'manifest_unchanged', 'manifest_invalid', 'manifest_file', 'manifest_id', 'manifest_name',
  'manifest_root', 'paused_state', 'paused_format', 'resume_please_format', 'control_type',
  'decline_format', 'bye_format', 'abort_format', 'state', 'state_bump', 'state_list', 'state_data',
  'state_remove', 'epoch', 'epoch_exhausted',
]);
const TIMEOUT_CODES = new Set(['auth_timeout', 'offer_timeout']);

export function fatalReasonCategory(code) {
  if (AUTH_CODES.has(code)) return 'auth';
  if (INTEGRITY_CODES.has(code)) return 'integrity';
  if (LIMIT_CODES.has(code)) return 'limit';
  if (STATE_CODES.has(code)) return 'state';
  if (TIMEOUT_CODES.has(code)) return 'timeout';
  return 'generic';
}

export function fatalReasonKey(code, peer = false) {
  return `${peer ? 'app.peerAbortReason' : 'app.fatalReason'}.${fatalReasonCategory(code)}`;
}
