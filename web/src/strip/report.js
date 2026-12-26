// Report helpers shared by format sanitizers. IDs are stable keys translated by the UI.
export const CATEGORIES = Object.freeze(['location', 'device', 'dates', 'author', 'software', 'embedded']);

export function emptyStripMap() {
  return { location: false, device: false, dates: false, author: false, software: false, embedded: false };
}

export function newReport() {
  return { entries: [], notes: [] };
}

export function addEntry(report, id, category, removed, count = 1) {
  if (!count) return;
  const existing = report.entries.find((e) => e.id === id && e.category === category && e.removed === removed);
  if (existing) existing.count += count;
  else report.entries.push({ id, category, removed: Boolean(removed), count });
}

export function addNote(report, code) {
  if (!report.notes.includes(code)) report.notes.push(code);
}

export function stripActive(strip) {
  return strip !== null;
}

export function mergeReport(target, source) {
  for (const entry of source.entries) addEntry(target, entry.id, entry.category, entry.removed, entry.count);
  for (const note of source.notes) addNote(target, note);
}
