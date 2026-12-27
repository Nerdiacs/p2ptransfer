// Shared tag-name classification for audio/video metadata containers.
// The UI shows translated labels and reports aggregate by id + category.
import { addEntry } from './report.js';

const KNOWN = new Map([
  ['artist', 'tag.artist'], ['author', 'tag.author'], ['albumartist', 'tag.albumartist'],
  ['album artist', 'tag.albumartist'], ['composer', 'tag.composer'], ['performer', 'tag.artist'],
  ['conductor', 'tag.artist'], ['lyricist', 'tag.author'], ['writer', 'tag.author'],
  ['copyright', 'tag.copyright'], ['owner', 'tag.owner'], ['user', 'tag.user'],
  ['username', 'tag.user'], ['engineer', 'tag.author'], ['producer', 'tag.author'],
  ['title', 'tag.title'], ['album', 'tag.album'], ['genre', 'tag.genre'],
  ['comment', 'tag.comment'], ['description', 'tag.comment'], ['lyrics', 'tag.lyrics'],
  ['picture', 'tag.picture'], ['cover', 'tag.picture'], ['coverart', 'tag.picture'],
  ['encodedby', 'tag.software'], ['encoder', 'tag.software'], ['software', 'tag.software'],
  ['tool', 'tag.software'], ['generator', 'tag.software'], ['handler', 'tag.software'],
  ['writingapp', 'tag.software'], ['muxingapp', 'tag.software'], ['vendor', 'tag.software'],
  ['date', 'tag.date'], ['year', 'tag.date'], ['time', 'tag.date'], ['datetime', 'tag.date'],
  ['creationtime', 'tag.date'], ['created', 'tag.date'], ['modified', 'tag.date'],
  ['modificationtime', 'tag.date'], ['datecreated', 'tag.date'], ['datemodified', 'tag.date'],
  ['originaldate', 'tag.date'], ['recordingtime', 'tag.date'], ['taggingtime', 'tag.date'],
  ['location', 'tag.location'], ['gps', 'tag.location'], ['place', 'tag.location'],
  ['latitude', 'tag.location'], ['longitude', 'tag.location'],
  ['host', 'tag.host'], ['hostcomputer', 'tag.host'], ['computer', 'tag.host'],
  ['machine', 'tag.host'], ['device', 'tag.device'], ['model', 'tag.device'],
  ['make', 'tag.device'], ['camera', 'tag.device'], ['lens', 'tag.device'],
  ['serial', 'tag.device'], ['serialnumber', 'tag.device'], ['hardware', 'tag.device'],
  ['track', 'tag.track'], ['tracknumber', 'tag.track'], ['disc', 'tag.track'],
  ['discnumber', 'tag.track'], ['isrc', 'tag.other'], ['publisher', 'tag.other'],
  ['label', 'tag.other'], ['organization', 'tag.other'], ['rating', 'tag.other'],
]);

const CATEGORY = new Map([
  ['tag.artist', 'author'], ['tag.author', 'author'], ['tag.albumartist', 'author'],
  ['tag.composer', 'author'], ['tag.copyright', 'author'], ['tag.owner', 'author'],
  ['tag.user', 'author'],
  ['tag.title', 'embedded'], ['tag.album', 'embedded'], ['tag.genre', 'embedded'],
  ['tag.comment', 'embedded'], ['tag.lyrics', 'embedded'], ['tag.picture', 'embedded'],
  ['tag.track', 'embedded'], ['tag.other', 'embedded'],
  ['tag.software', 'software'],
  ['tag.date', 'dates'],
  ['tag.location', 'location'],
  ['tag.host', 'device'], ['tag.device', 'device'],
]);

function normalized(key) {
  return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function classifyTagKey(key) {
  const norm = normalized(key);
  if (KNOWN.has(norm)) {
    const id = KNOWN.get(norm);
    return { id, category: CATEGORY.get(id) };
  }
  if (/gps|location|latitude|longitude|place|coord/.test(norm)) return { id: 'tag.location', category: 'location' };
  if (/date|time|year|created|modified/.test(norm)) return { id: 'tag.date', category: 'dates' };
  if (/host|computer|machine|username|user|owner|author|artist|composer|copyright/.test(norm)) {
    return { id: /host|computer|machine/.test(norm) ? 'tag.host' : 'tag.author', category: /host|computer|machine/.test(norm) ? 'device' : 'author' };
  }
  if (/device|model|make|serial|hardware|camera|lens/.test(norm)) return { id: 'tag.device', category: 'device' };
  if (/software|encoder|tool|generator|handler|writing|muxing|vendor/.test(norm)) return { id: 'tag.software', category: 'software' };
  if (/title|album|genre|comment|description|lyric|picture|cover|track|disc/.test(norm)) return { id: 'tag.embedded', category: 'embedded' };
  return { id: 'tag.other', category: 'embedded' };
}

export function reportTag(report, key, strip, count = 1) {
  const info = classifyTagKey(key);
  addEntry(report, info.id, info.category, Boolean(strip), count);
}
