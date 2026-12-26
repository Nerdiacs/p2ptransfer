import { el, clear, setStatusPill } from './dom.js';
import { t, getLocale, onLocaleChange, bindLanguageButtons } from '../i18n/index.js';
import { legalPages } from './config.js';

export function initChrome(config, bg) {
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
  onLocaleChange(() => { renderLegal(); bg?.set({ mode: 'idle' }); });
}

export function setNetStatus(state, text) {
  setStatusPill(document.getElementById('net-status'), state, text);
}

export function backToHome() {
  location.assign('/');
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename, rel: 'noopener', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function summarizeError(error, fallbackKey = 'app.error.generic') {
  const code = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : '';
  const key = `app.error.${code}`;
  const translated = t(key);
  if (translated !== key) return translated;
  return code ? t(fallbackKey, { code }) : t(fallbackKey, { code: 'unknown' });
}

export function errorText(code) {
  const key = `app.error.${code}`;
  const translated = t(key);
  return translated !== key ? translated : t('app.error.generic', { code: code || 'unknown' });
}
