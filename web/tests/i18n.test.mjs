import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLocale, normalizeLocale, dictionariesForTest, t } from '../src/i18n/index.js';
import { auditI18nUsage } from './i18n-usage.mjs';

test('locale detection follows browser preference order and falls back to English', () => {
  assert.equal(normalizeLocale('de-DE'), 'de');
  assert.equal(normalizeLocale('DE_at'), 'de');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('fr-FR'), null);
  assert.equal(normalizeLocale(null), null);
  assert.equal(detectLocale(['fr-FR', 'de-CH', 'en-US']), 'de');
  assert.equal(detectLocale(['fr-FR', 'es']), 'en');
  assert.equal(detectLocale([]), 'en');
  assert.equal(detectLocale(undefined), 'en');
  assert.equal(t('definitely.missing.key'), 'definitely.missing.key');
});

test('English and German dictionaries have identical keys and matching placeholders', () => {
  const { en, de } = dictionariesForTest();
  assert.deepEqual(Object.keys(en).sort(), Object.keys(de).sort());
  const placeholders = (s) => [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(en)) {
    assert.equal(typeof en[key], 'string', key);
    assert.equal(typeof de[key], 'string', key);
    assert.ok(en[key].length > 0, `empty en ${key}`);
    assert.ok(de[key].length > 0, `empty de ${key}`);
    assert.deepEqual(placeholders(de[key]), placeholders(en[key]), `placeholder mismatch ${key}`);
  }
});

test('every dictionary key is used and every referenced key is translated', () => {
  const { missing, abandoned } = auditI18nUsage(dictionariesForTest());
  const lines = [];
  for (const [title, problems] of [['Missing i18n keys:', missing], ['Abandoned i18n keys:', abandoned]]) {
    if (!problems.size) continue;
    lines.push(title);
    for (const [key, locales] of [...problems].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      lines.push(`  ${key} (${[...new Set(locales)].sort().join(', ')})`);
    }
  }
  assert.equal(lines.length, 0, `\n${lines.join('\n')}\n`);
});
