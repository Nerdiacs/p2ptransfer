export function formatBytes(bytes, lang) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const nf = new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
  return `${nf.format(value)} ${units[unit]}`;
}

export function formatDuration(totalSeconds, lang) {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (lang === 'de') return m > 0 ? `${m} Min. ${String(sec).padStart(2, '0')} Sek.` : `${sec} Sek.`;
  if (lang === 'en') return m > 0 ? `${m} min ${String(sec).padStart(2, '0')} sec` : `${sec} sec`;
  return formatDuration(totalSeconds, 'en');
}

export function percent(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  return Math.max(0, Math.min(1, part / whole));
}

const MAX_COUNT = 0xffffffffffffffffn;

export function parseCount(raw) {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(raw)) return null;
  const value = BigInt(raw);
  return value <= MAX_COUNT ? value : null;
}

export function formatCount(value, lang) {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_COUNT) return '-';
  return new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-US').format(value);
}
