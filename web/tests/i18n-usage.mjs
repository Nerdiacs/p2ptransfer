import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));
const I18N_DIR = path.join(WEB_ROOT, 'src', 'i18n');
const TESTS_DIR = path.join(WEB_ROOT, 'tests');
const REGEX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);

function productionFiles(dir = WEB_ROOT) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== I18N_DIR && full !== TESTS_DIR) files.push(...productionFiles(full));
    } else if (full.endsWith('.js') || full.endsWith('.html')) {
      files.push(full);
    }
  }
  return files.sort();
}

function scanJavaScript(source) {
  const literals = new Set();
  const templates = [];
  const tokens = [];
  let i = 0;
  const n = source.length;

  const addLiteral = (value) => {
    literals.add(value);
    tokens.push({ type: 'string', value });
  };

  const decodeEscape = () => {
    const c = source[i++];
    if (c === 'n') return '\n';
    if (c === 'r') return '\r';
    if (c === 't') return '\t';
    if (c === 'b') return '\b';
    if (c === 'f') return '\f';
    if (c === 'v') return '\v';
    if (c === '0') return '\0';
    if (c === 'x') {
      const hex = source.slice(i, i + 2);
      i += 2;
      return String.fromCharCode(parseInt(hex, 16));
    }
    if (c === 'u') {
      if (source[i] === '{') {
        const end = source.indexOf('}', i);
        const hex = source.slice(i + 1, end);
        i = end + 1;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      const hex = source.slice(i, i + 4);
      i += 4;
      return String.fromCharCode(parseInt(hex, 16));
    }
    if (c === '\n') return '';
    if (c === '\r') {
      if (source[i] === '\n') i++;
      return '';
    }
    return c;
  };

  const regexAllowed = (prev) => prev === null
    || (prev.length === 1 && '([{,:;=!&|?+-*%^~<>'.includes(prev))
    || REGEX_KEYWORDS.has(prev);

  function readString() {
    const quote = source[i++];
    let value = '';
    while (i < n) {
      const c = source[i++];
      if (c === quote) break;
      if (c === '\\') {
        value += decodeEscape();
        continue;
      }
      value += c;
    }
    addLiteral(value);
  }

  function skipRegex() {
    i++;
    let inClass = false;
    while (i < n) {
      const c = source[i++];
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === '\n') break;
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        while (i < n && /[a-z]/i.test(source[i])) i++;
        break;
      }
    }
  }

  function readTemplate() {
    i++;
    const parts = [];
    let current = '';
    let hasExpr = false;
    while (i < n) {
      const c = source[i++];
      if (c === '`') break;
      if (c === '\\') {
        current += decodeEscape();
        continue;
      }
      if (c === '$' && source[i] === '{') {
        i++;
        if (!hasExpr) {
          hasExpr = true;
          tokens.push({ type: 'template' });
        }
        parts.push(current);
        current = '';
        scanCode(true);
        continue;
      }
      current += c;
    }
    parts.push(current);
    if (hasExpr) templates.push(parts);
    else addLiteral(parts[0]);
  }

  function scanCode(stopAtBrace = false) {
    let depth = 0;
    let prev = null;
    while (i < n) {
      const c = source[i];
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (c === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < n && source[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (c === '/' && regexAllowed(prev)) {
        skipRegex();
        prev = 'value';
        continue;
      }
      if (c === "'" || c === '"') {
        readString();
        prev = 'value';
        continue;
      }
      if (c === '`') {
        readTemplate();
        prev = 'value';
        continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        let end = i + 1;
        while (end < n && /[\w$]/.test(source[end])) end++;
        const word = source.slice(i, end);
        i = end;
        tokens.push({ type: 'ident', value: word });
        prev = REGEX_KEYWORDS.has(word) ? word : 'value';
        continue;
      }
      if (/[0-9]/.test(c)) {
        let end = i + 1;
        while (end < n && /[\w.]/.test(source[end])) end++;
        i = end;
        prev = 'value';
        continue;
      }
      i++;
      if (c === '}' && stopAtBrace && depth === 0) return;
      tokens.push({ type: 'punct', value: c });
      if (c === '{') {
        depth++;
        prev = c;
      } else if (c === '}') {
        depth--;
        prev = 'value';
      } else {
        prev = (c === ')' || c === ']') ? 'value' : c;
      }
    }
  }

  scanCode();
  return { literals, templates, tokens };
}

function tCallKeys(tokens) {
  const keys = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'ident' || tokens[i].value !== 't') continue;
    if (i > 0 && tokens[i - 1].type === 'punct' && tokens[i - 1].value === '.') continue;
    if (tokens[i + 1]?.type !== 'punct' || tokens[i + 1].value !== '(') continue;
    let depth = 0;
    for (let j = i + 2; j < tokens.length; j++) {
      const token = tokens[j];
      if (token.type === 'punct') {
        if (token.value === '(' || token.value === '[' || token.value === '{') {
          depth++;
        } else if (token.value === ')' || token.value === ']' || token.value === '}') {
          if (depth === 0) break;
          depth--;
        } else if (token.value === ',' && depth === 0) {
          break;
        }
      } else if (token.type === 'string' && depth === 0) {
        keys.add(token.value);
      }
    }
  }
  return keys;
}

function htmlI18nKeys(source) {
  const keys = new Set();
  const attr = /\bdata-i18n(?:-[a-z-]+)?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(attr)) keys.add(match[1] ?? match[2]);
  return keys;
}

export function auditI18nUsage(dictionaries) {
  const jsLiterals = new Set();
  const htmlKeys = new Set();
  const templates = [];
  const tokens = [];
  for (const file of productionFiles()) {
    const source = readFileSync(file, 'utf8');
    if (file.endsWith('.js')) {
      const scanned = scanJavaScript(source);
      for (const value of scanned.literals) jsLiterals.add(value);
      templates.push(...scanned.templates);
      tokens.push(...scanned.tokens);
    } else {
      for (const key of htmlI18nKeys(source)) htmlKeys.add(key);
    }
  }

  const literals = new Set([...jsLiterals, ...htmlKeys]);
  const defined = new Set(Object.values(dictionaries).flatMap((dictionary) => Object.keys(dictionary)));
  const used = new Set();

  for (const key of defined) {
    if (literals.has(key)) used.add(key);
  }

  // Keys composed as `prefix + value` or `prefix + value + suffix`, such as
  // `meta.${id}`, `app.note.${code}`, `png.text.${class}` or `tag.aiff.${id}`.
  for (const parts of templates) {
    if (parts.length !== 2) continue;
    const [prefix, suffix] = parts;
    for (const key of defined) {
      if (used.has(key)) continue;
      if (!prefix) {
        if (!suffix || !key.endsWith(suffix)) continue;
        const value = key.slice(0, -suffix.length);
        if (value && literals.has(value)) used.add(key);
        continue;
      }
      const at = key.indexOf(prefix);
      if (at < 0 || (at > 0 && key[at - 1] !== '.')) continue;
      let value = key.slice(at + prefix.length);
      if (suffix) {
        if (!value.endsWith(suffix)) continue;
        value = value.slice(0, -suffix.length);
      }
      if (value && literals.has(value)) used.add(key);
    }
  }

  // Keys composed from two dynamic parts, such as `${prefix}.${category}`.
  for (const key of defined) {
    if (used.has(key)) continue;
    for (const prefix of literals) {
      if (!prefix.includes('.') || !key.startsWith(prefix + '.')) continue;
      if (literals.has(key.slice(prefix.length + 1))) {
        used.add(key);
        break;
      }
    }
  }

  const namespaces = new Set([...defined].map((key) => key.split('.')[0]));
  const namespacePrefixes = new Set();
  for (const key of defined) {
    const segments = key.split('.');
    for (let count = 1; count < segments.length; count++) namespacePrefixes.add(segments.slice(0, count).join('.'));
  }
  const keyShape = /^[a-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/;
  const referenced = new Set([...htmlKeys, ...tCallKeys(tokens)]);
  for (const value of jsLiterals) {
    if (!keyShape.test(value) || !namespaces.has(value.split('.')[0])) continue;
    if (!namespacePrefixes.has(value)) referenced.add(value);
  }

  const missing = new Map();
  const abandoned = new Map();
  const add = (map, key, locale) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(locale);
  };
  for (const [locale, dictionary] of Object.entries(dictionaries)) {
    for (const key of referenced) {
      if (!Object.hasOwn(dictionary, key)) add(missing, key, locale);
    }
    for (const key of Object.keys(dictionary)) {
      if (!used.has(key)) add(abandoned, key, locale);
    }
  }
  return { missing, abandoned };
}
