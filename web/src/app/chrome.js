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
