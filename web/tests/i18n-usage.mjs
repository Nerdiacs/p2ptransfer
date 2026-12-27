import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IGNORED_DIRS = new Set([path.join(WEB_ROOT, 'src', 'i18n'), path.join(WEB_ROOT, 'tests')]);
const REGEX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);
const KEY_SHAPE = /^[a-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/;

function productionFiles(dir = WEB_ROOT) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(full)) files.push(...productionFiles(full));
    } else if (/\.(?:js|html)$/.test(full)) {
      files.push(full);
    }
  }
  return files.sort();
}

// Ignore comments, regex literals and template text while collecting strings,
// template prefixes and the tokens needed to find literal t() arguments.
function scanJavaScript(source) {
  const literals = new Set();
  const prefixes = new Set();
  const tokens = [];
  let i = 0;
  const n = source.length;

  const addLiteral = (value) => {
    literals.add(value);
    tokens.push({ type: 'string', value });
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
      if (c === '\\') i++;
      else value += c;
    }
    addLiteral(value);
  }

  function skipRegex() {
    i++;
    let inClass = false;
    while (i < n) {
      const c = source[i++];
      if (c === '\\') i++;
      else if (c === '\n') break;
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        while (i < n && /[a-z]/i.test(source[i])) i++;
        break;
      }
    }
  }

  function readTemplate() {
    i++;
    let prefix = '';
    let hasExpr = false;
    while (i < n) {
      const c = source[i++];
      if (c === '`') break;
      if (c === '\\') {
        if (!hasExpr) prefix += source[i] ?? '';
        i++;
        continue;
      }
      if (c === '$' && source[i] === '{') {
        if (!hasExpr) {
          hasExpr = true;
          prefixes.add(prefix);
        }
        i++;
        scanCode(true);
        continue;
      }
      if (!hasExpr) prefix += c;
    }
    if (!hasExpr) addLiteral(prefix);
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
        if (word === 't') tokens.push({ type: 'ident', value: word });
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
      if ('()[]{},.'.includes(c)) tokens.push({ type: 'punct', value: c });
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
  return { literals, prefixes, tokens };
}

function tCallKeys(tokens) {
  const keys = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'ident' || tokens[i].value !== 't') continue;
    if (tokens[i - 1]?.value === '.') continue;
    if (tokens[i + 1]?.value !== '(') continue;
    let depth = 0;
    for (let j = i + 2; j < tokens.length; j++) {
      const token = tokens[j];
      if (token.type === 'string' && depth === 0) {
        keys.add(token.value);
      } else if (token.type === 'punct') {
        if ('([{'.includes(token.value)) depth++;
        else if (')]}'.includes(token.value)) {
          if (depth === 0) break;
          depth--;
        } else if (token.value === ',' && depth === 0) {
          break;
        }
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
  const literals = new Set();
  const prefixes = new Set();
  const tokens = [];
  for (const file of productionFiles()) {
    const source = readFileSync(file, 'utf8');
    if (file.endsWith('.js')) {
      const scanned = scanJavaScript(source);
      for (const value of scanned.literals) literals.add(value);
      for (const value of scanned.prefixes) prefixes.add(value);
      tokens.push(...scanned.tokens);
    } else {
      for (const key of htmlI18nKeys(source)) literals.add(key);
    }
  }

  const keys = [...new Set(Object.values(dictionaries).flatMap((dictionary) => Object.keys(dictionary)))];
  const namespaces = new Set(keys.map((key) => key.split('.')[0]));
  const referenced = new Set(tCallKeys(tokens));
  for (const value of literals) {
    if (!value.includes('.')) continue;
    const prefix = keys.some((key) => key.startsWith(value + '.'));
    if (prefix) prefixes.add(value + '.');
    if ((!prefix || keys.includes(value)) && KEY_SHAPE.test(value) && namespaces.has(value.split('.')[0])) referenced.add(value);
  }

  // Resolve keys assembled from a template prefix and a literal value, such as
  // `meta.${id}`, `app.note.${code}` or `png.text.${className}`, plus two-part
  // compositions such as `${namespace}.${category}`.
  const used = new Set();
  for (const key of keys) {
    if (literals.has(key)) {
      used.add(key);
      continue;
    }
    for (const prefix of prefixes) {
      const at = key.indexOf(prefix);
      if (at < 0 || (at > 0 && key[at - 1] !== '.')) continue;
      if (literals.has(key.slice(at + prefix.length))) {
        used.add(key);
        break;
      }
    }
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
