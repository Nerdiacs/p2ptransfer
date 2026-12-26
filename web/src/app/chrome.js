import { el, clear, setStatusPill } from './dom.js';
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

export function setNetStatus(state, text) {
  setStatusPill(document.getElementById('net-status'), state, text);
}

export function setOverallProgress({ ratio = 0, text = '', hidden = false, label = '' } = {}) {
  const panel = document.getElementById('overall-progress');
  const bar = document.getElementById('overall-progress-bar');
  const caption = document.getElementById('overall-progress-text');
  if (!panel || !bar) return;
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  panel.hidden = Boolean(hidden);
  bar.value = clamped;
  if (label) bar.setAttribute('aria-label', String(label));
  bar.setAttribute('aria-valuetext', String(text || `${Math.round(clamped * 100)}%`));
  if (caption) caption.textContent = text || `${Math.round(clamped * 100)}%`;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename, rel: 'noopener', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function errorText(code) {
  const key = `app.error.${code}`;
  const translated = t(key);
  return translated !== key ? translated : t('app.error.generic', { code: code || 'unknown' });
}
