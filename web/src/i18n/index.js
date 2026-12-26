import en from './en.js';
import de from './de.js';

const dictionaries = { en, de };
export const SUPPORTED = Object.freeze(['en', 'de']);
const STORAGE_KEY = 'p2pft.lang';
let current = 'en';
let initialized = false;
const listeners = new Set();

export function normalizeLocale(tag) {
  if (typeof tag !== 'string') return null;
  const base = tag.toLowerCase().split(/[-_]/)[0];
  return Object.hasOwn(dictionaries, base) ? base : null;
}

export function detectLocale(languages) {
  if (Array.isArray(languages)) {
    for (const tag of languages) {
      const loc = normalizeLocale(tag);
      if (loc) return loc;
    }
  }
  return 'en';
}

function readStored() {
  try {
    return normalizeLocale(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStored(lang) {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Storage can be disabled; language still switches for this page view.
  }
}

function detectInitial() {
  try {
    const fromQuery = normalizeLocale(new URLSearchParams(location.search).get('lang'));
    if (fromQuery) return fromQuery;
  } catch { /* ignore */ }
  const stored = readStored();
  if (stored) return stored;
  return detectLocale(typeof navigator !== 'undefined' ? navigator.languages ?? [navigator.language] : []);
}

export function initI18n() {
  if (!initialized) {
    initialized = true;
    current = detectInitial();
    try {
      if (normalizeLocale(new URLSearchParams(location.search).get('lang'))) writeStored(current);
    } catch { /* ignore */ }
    const html = document.documentElement;
    html.lang = current;
    html.dataset.locale = current;
  }
  applyStatic(document);
  return current;
}

export function getLocale() {
  return current;
}

export function t(key, vars) {
  let text = dictionaries[current]?.[key];
  if (text === undefined) text = dictionaries.en[key];
  if (text === undefined) return key;
  if (vars) {
    text = text.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : match));
  }
  return text;
}

export function applyStatic(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.getAttribute('data-i18n'));
  }
  for (const [attr, datasetKey] of [['aria-label', 'i18nAriaLabel'], ['title', 'i18nTitle'], ['placeholder', 'i18nPlaceholder']]) {
    for (const el of root.querySelectorAll(`[data-${datasetKey.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}]`)) {
      const key = el.getAttribute(`data-${datasetKey.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`);
      el.setAttribute(attr, t(key));
    }
  }
  updateLanguageButtons(root);
}

export function updateLanguageButtons(root = document) {
  for (const btn of root.querySelectorAll('[data-lang]')) {
    const active = btn.getAttribute('data-lang') === current;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

export function bindLanguageButtons(root = document) {
  for (const btn of root.querySelectorAll('[data-lang]')) {
    btn.addEventListener('click', () => {
      const lang = normalizeLocale(btn.getAttribute('data-lang'));
      if (lang) setLocale(lang);
    });
  }
}

export function setLocale(lang, { persist = true } = {}) {
  const loc = normalizeLocale(lang);
  if (!loc || loc === current) return;
  current = loc;
  if (persist) writeStored(loc);
  document.documentElement.lang = loc;
  document.documentElement.dataset.locale = loc;
  applyStatic(document);
  for (const fn of listeners) {
    try { fn(loc); } catch { /* keep other listeners running */ }
  }
}

export function onLocaleChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Test seam for dictionary parity checks.
export function dictionariesForTest() {
  return { en, de };
}
