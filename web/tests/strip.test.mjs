import test from 'node:test';
import assert from 'node:assert/strict';
import { processTiff, parseTiffForTests } from '../src/strip/exif.js';
import { processJpeg } from '../src/strip/jpeg.js';
import { processPng } from '../src/strip/png.js';
import { processWebp } from '../src/strip/webp.js';
import { detectFormat, extensionMatches, processFormat, MAX_INSPECT_BYTES } from '../src/strip/index.js';
import { sampleExif, buildTiff, buildJpeg, buildPng, buildWebp, asciiEntry, bytesEntry, ascii } from './fixtures.mjs';
import {
  buildGif, buildTiffFile, buildHeif, buildHeifIlocBomb, buildMp3, buildWav, buildAiff, buildFlac,
  buildOggVorbis, buildOggOpus, buildOggTheora, buildOggFlac, buildMp4, buildMkv, buildAvi,
} from './media-fixtures.mjs';

function containsAscii(bytes, text) {
  const needle = ascii(text);
  outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}
function entry(report, id, removed) {
  return report.entries.find((e) => e.id === id && e.removed === removed);
}
function assertNoSecrets(output, secrets) {
  for (const secret of secrets) assert.equal(containsAscii(output, secret), false, secret);
}

test('EXIF: keep mode analyzes without changing a byte', () => {
  const input = sampleExif(true);
  const { output, report, changed } = processTiff(input, false);
  assert.equal(output, input);
  assert.equal(changed, false);
  assert.ok(entry(report, 'exif.make', false));
  assert.ok(entry(report, 'exif.gps', false));
  assert.ok(entry(report, 'exif.makernote', false));
  assert.ok(entry(report, 'exif.thumbnail', false));
  assert.ok(entry(report, 'exif.serial', false));
  assert.ok(!entry(report, 'exif.make', true));
});

test('EXIF: strip mode drops sensitive, maker notes, thumbnails and unknown tags', () => {
  const input = sampleExif(true);
  const { output, report, changed } = processTiff(input, true);
  assert.equal(changed, true);
  assert.notEqual(output.length, 0);
  for (const id of ['exif.make', 'exif.model', 'exif.software', 'exif.datetime', 'exif.artist', 'exif.comment', 'exif.serial', 'exif.gps', 'exif.makernote', 'exif.thumbnail', 'exif.other']) {
    assert.ok(entry(report, id, true), id);
  }
  assertNoSecrets(output, ['AcmePhone', 'Model X', 'Editor 9', 'Alice Example', '2024:01:02', 'MAKERNOTE-GPS-SECRET', 'SN-12345', 'secret-unknown', 'private comment']);
  const parsed = parseTiffForTests(output);
  assert.equal(parsed.hasThumbnail, false);
  assert.equal(parsed.gps, null);
  assert.deepEqual(parsed.ifd0.map((e) => e.tag), [0x0112]);
  assert.ok(parsed.exif.some((e) => e.tag === 0x9000));
  assert.ok(!parsed.exif.some((e) => e.tag === 0x927C));
  assert.ok(!parsed.exif.some((e) => e.tag === 0x9003));
  const second = processTiff(output, true);
  assert.equal(second.report.entries.some((e) => e.removed), false);
});

test('EXIF: big-endian data round-trips and technical tags survive', () => {
  const input = sampleExif(false);
  const { output, report } = processTiff(input, true);
  assert.equal(output[0], 0x4d);
  assert.equal(output[1], 0x4d);
  assert.ok(entry(report, 'exif.make', true));
  assert.ok(entry(report, 'exif.gps', true));
  assertNoSecrets(output, ['AcmePhone', 'Alice Example']);
  const parsed = parseTiffForTests(output);
  assert.equal(parsed.gps, null);
  assert.ok(parsed.ifd0.some((e) => e.tag === 0x0112));
  const second = processTiff(output, false);
  assert.equal(second.changed, false);
  assert.ok(!second.report.entries.some((e) => e.id === 'exif.make'));
  assert.ok(!second.report.entries.some((e) => e.removed));
});

test('EXIF: malformed structures throw instead of being passed through', () => {
  assert.throws(() => processTiff(new Uint8Array(8), true));
  const badOffset = buildTiff({ ifd0: [asciiEntry(0x010f, 'Long Make Value')] });
  badOffset[10 + 8] = 0xff;
  assert.throws(() => processTiff(badOffset, true));
  assert.throws(() => processTiff(Uint8Array.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0]), true));
});

test('JPEG: strip drops metadata segments while preserving image scan bytes', () => {
  const input = buildJpeg();
  const { output, report, changed } = processJpeg(input, true);
  assert.equal(changed, true);
  for (const id of ['jpeg.comment', 'xmp', 'jpeg-iptc', 'jpeg.thumbnail', 'exif.gps']) {
    if (id === 'jpeg.thumbnail') continue;
    assert.ok(entry(report, id, true), id);
  }
  assertNoSecrets(output, ['AcmePhone', 'Model X', 'Alice Example', 'private comment', 'GPS 52.1', 'SN-12345', 'Editor 9']);
  assert.equal(containsAscii(output, 'JFIF'), true);
  assert.equal(containsAscii(output, 'fake-icc-data'), true);
  const scanEntropy = Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);
  let foundScan = false;
  outer: for (let i = 0; i <= output.length - scanEntropy.length; i++) {
    for (let j = 0; j < scanEntropy.length; j++) if (output[i + j] !== scanEntropy[j]) continue outer;
    foundScan = true; break;
  }
  assert.equal(foundScan, true);
  const re = processJpeg(output, false);
  assert.equal(re.changed, false);
  assert.ok(!re.report.entries.some((e) => ['exif.gps', 'exif.make', 'jpeg.comment', 'xmp', 'jpeg-iptc'].includes(e.id)));
});

test('JPEG: keep is byte-identical; malformed fails closed', () => {
  const input = buildJpeg();
  const keep = processJpeg(input, false);
  assert.equal(keep.output, input);
  assert.equal(keep.changed, false);
  assert.ok(entry(keep.report, 'exif.gps', false));
  assert.ok(entry(keep.report, 'xmp', false));
  assert.throws(() => processJpeg(Uint8Array.from([1, 2, 3]), true));
  assert.throws(() => processJpeg(Uint8Array.from([...input, 1]), true));
  assert.throws(() => processJpeg(input.slice(0, input.length - 2), true));
  assert.throws(() => processJpeg(input.slice(0, 90), true));
});

test('PNG: strips classified chunks, rewrites eXIf and recomputes valid CRCs', () => {
  const input = buildPng();
  const { output, report } = processPng(input, true);
  assertNoSecrets(output, ['Alice Example', 'Editor 9', 'Berlin', 'AcmePhone', 'GPS 52.1', 'private metadata', 'XML:com.adobe.xmp', 'private comment']);
  for (const id of ['png.text.author', 'png.text.software', 'png.text.embedded', 'png.text.location', 'png.time', 'xmp', 'png.unknown', 'exif.gps', 'exif.make', 'exif.thumbnail']) {
    assert.ok(entry(report, id, true), id);
  }
  assert.equal(containsAscii(output, 'IHDR'), true);
  assert.equal(containsAscii(output, 'IDAT'), true);
  const again = processPng(output, false);
  assert.equal(again.changed, false);
  assert.ok(!again.report.entries.some((e) => e.removed));
  assert.equal(again.report.entries.length, 0);
});

test('PNG: keep returns original; unknown critical and bad CRC fail closed', () => {
  const input = buildPng();
  const keep = processPng(input, false);
  assert.equal(keep.output, input);
  assert.ok(entry(keep.report, 'png.text.author', false));
  const critical = buildPng({ criticalUnknown: true });
  assert.throws(() => processPng(critical, true), /png_unknown_critical/);
  assert.equal(processPng(critical, false).changed, false);
  const badCrc = input.slice();
  badCrc[badCrc.length - 15] ^= 0xff;
  assert.throws(() => processPng(badCrc, true), /png_crc/);
  assert.throws(() => processPng(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), true));
});

test('WebP: strips XMP/private chunks, rewrites EXIF and fixes VP8X flags', () => {
  const input = buildWebp();
  const { output, report } = processWebp(input, true);
  assertNoSecrets(output, ['AcmePhone', 'Alice Example', 'GPS 52.1', 'private', '<xmp>']);
  assert.equal(containsAscii(output, 'fake-icc'), true);
  assert.equal(containsAscii(output, 'VP8 '), true);
  assert.ok(entry(report, 'xmp', true));
  assert.ok(entry(report, 'webp.unknown', true));
  assert.ok(entry(report, 'exif.gps', true));
  assert.equal(output[20] & 0x04, 0);
  assert.equal(output[20] & 0x08, 0x08);
  assert.equal(output[20] & 0x10, 0x10);
  const riffSize = output[4] | (output[5] << 8) | (output[6] << 16) | (output[7] << 24);
  assert.equal(riffSize + 8, output.length);
  const again = processWebp(output, false);
  assert.ok(!again.report.entries.some((e) => ['xmp', 'exif.gps', 'exif.make', 'webp.unknown'].includes(e.id)));
});

test('WebP: keep and malformed handling', () => {
  const input = buildWebp();
  const keep = processWebp(input, false);
  assert.equal(keep.output, input);
  const noVp8x = buildWebp({ withVp8x: false });
  assert.throws(() => processWebp(noVp8x, true), /webp_metadata_without_vp8x/);
  assert.equal(processWebp(noVp8x, false).changed, false);
  const bad = input.slice();
  bad[4] = 0xff;
  assert.throws(() => processWebp(bad, true), /webp_malformed/);
});

test('GIF: removes comments, XMP and plain text while preserving image blocks', () => {
  const input = buildGif();
  const { output, report, changed } = processFormat(input, 'gif', true);
  assert.equal(changed, true);
  assertNoSecrets(output, ['private GIF comment', 'Alice Example', 'XMP DataXMP', '<xmp>']);
  assert.ok(entry(report, 'gif.comment', true));
  assert.ok(entry(report, 'xmp', true));
  assert.equal(containsAscii(output, 'GIF89a'), true);
  assert.equal(containsAscii(output, 'image-data'), true);
  const keep = processFormat(input, 'gif', false);
  assert.equal(keep.output, input);
  assert.equal(processFormat(output, 'gif', true).changed, false);
  assert.throws(() => processFormat(Uint8Array.from([...input.slice(0, input.length - 1)]), 'gif', true));
});

test('TIFF: strips IFD metadata, compacts values and preserves image strips', () => {
  const input = buildTiffFile();
  const { output, report, changed } = processFormat(input, 'tiff', true);
  assert.equal(changed, true);
  assertNoSecrets(output, ['AcmePhone', 'Model X', 'Editor 9', 'Alice-Laptop', '2024:01:02', 'Alice Example', 'Copyright Alice', 'PRINTIM', 'private', 'MAKERNOTE', 'SN-12345']);
  for (const id of ['exif.make', 'exif.model', 'exif.software', 'exif.hostcomputer', 'exif.datetime', 'exif.artist', 'exif.copyright', 'exif.printim', 'exif.gps', 'exif.serial', 'exif.makernote', 'exif.comment']) {
    assert.ok(entry(report, id, true), id);
  }
  assert.equal(containsAscii(output, 'TIFF-IMAGE-PIXEL-DATA'), true);
  const second = processFormat(output, 'tiff', true);
  assert.equal(second.changed, false);
  assert.equal(second.report.entries.length, 0);
  const keep = processFormat(input, 'tiff', false);
  assert.equal(keep.output, input);
  assert.throws(() => processFormat(input.slice(0, 20), 'tiff', true));
});

test('HEIF/AVIF: removes Exif/XMP/thumbnail items and compacts mdat', () => {
  const input = buildHeif();
  const { output, report } = processFormat(input, 'heif', true);
  assertNoSecrets(output, ['ALICE-EXIF-ITEM-SECRET', 'Alice Example', 'THUMBNAIL-SECRET']);
  assert.equal(containsAscii(output, 'PRIMARY-IMAGE-DATA'), true);
  assert.ok(entry(report, 'heif.exif', true));
  assert.ok(entry(report, 'xmp', true));
  assert.ok(entry(report, 'heif.thumbnail', true));
  assert.equal(processFormat(output, 'heif', true).changed, false);
  const keep = processFormat(input, 'heif', false);
  assert.equal(keep.output, input);
  assert.throws(() => processFormat(input.slice(0, 24), 'heif', true));
  // Zero-width iloc extent fields with a large extent count fail closed before
  // iterating instead of spinning on a tiny crafted file.
  assert.throws(() => processFormat(buildHeifIlocBomb(), 'heif', true), /heif_iloc/);
});

test('MP3: removes ID3v2/APEv2/ID3v1 while preserving MPEG audio frames', () => {
  const input = buildMp3();
  const { output, report } = processFormat(input, 'mp3', true);
  assertNoSecrets(output, ['Secret title', 'Alice Example', 'Editor 9', 'private comment', 'private-private', 'private ape', 'Secret Album', 'ID3']);
  assert.equal(output[0], 0xff);
  assert.equal(output[1], 0xfb);
  assert.equal(containsAscii(output, 'AUDIO-FRAME-DATA'), true);
  assert.ok(entry(report, 'tag.id3v2', true));
  assert.ok(entry(report, 'tag.ape', true));
  assert.ok(entry(report, 'tag.id3v1', true));
  assert.equal(processFormat(output, 'mp3', true).changed, false);
  assert.equal(processFormat(input, 'mp3', false).output, input);
  assert.throws(() => processFormat(Uint8Array.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]), 'mp3', true));
});

test('MP3: trailing ID3v2 footer tag is removed', () => {
  const chars = (text) => [...text].map((c) => c.charCodeAt(0));
  const syncsafe = (n) => [(n >>> 21) & 127, (n >>> 14) & 127, (n >>> 7) & 127, n & 127];
  const body = Uint8Array.from([...chars('TPE1'), 0, 0, 0, 7, 0, ...chars('Alice')]);
  const header = Uint8Array.from([...chars('ID3'), 4, 0, 0x10, ...syncsafe(body.length)]);
  const footer = Uint8Array.from([...chars('3DI'), 4, 0, 0x10, ...syncsafe(body.length)]);
  const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
  const input = Uint8Array.from([...audio, ...header, ...body, ...footer]);
  const { output, report } = processFormat(input, 'mp3', true);
  assert.deepEqual(Array.from(output), Array.from(audio));
  assert.ok(entry(report, 'tag.id3v2', true));
});

test('WAV: drops INFO/bext/iXML/ID3, keeps audio chunks and fixes sizes', () => {
  const input = buildWav();
  const { output, report } = processFormat(input, 'wav', true);
  assertNoSecrets(output, ['Secret title', 'Alice Example', 'Editor 9', 'private comment', 'Alice Broadcast', 'Alice Originator', '20240102', 'BWFXML', 'ID3 SECRET']);
  assert.equal(containsAscii(output, 'WAV-AUDIO-DATA'), true);
  assert.equal(containsAscii(output, 'fmt '), true);
  assert.ok(entry(report, 'tag.wav.info', true));
  assert.ok(entry(report, 'tag.wav.bext', true));
  const riffSize = output[4] | (output[5] << 8) | (output[6] << 16) | (output[7] << 24);
  assert.equal(riffSize + 8, output.length);
  assert.equal(processFormat(output, 'wav', true).changed, false);
  assert.equal(processFormat(input, 'wav', false).output, input);
  const bad = input.slice();
  bad[4] = 0xff;
  assert.throws(() => processFormat(bad, 'wav', true));
});

test('AIFF: drops text/comment/ID3/XMP chunks and keeps sound data', () => {
  const input = buildAiff();
  const { output, report } = processFormat(input, 'aiff', true);
  assertNoSecrets(output, ['Secret title', 'Alice Example', 'private annotation', 'private comment', 'ID3 SECRET', '<xmp>']);
  assert.equal(containsAscii(output, 'AIFF-AUDIO-DATA'), true);
  assert.equal(containsAscii(output, 'COMM'), true);
  assert.ok(entry(report, 'tag.aiff.NAME', true));
  assert.ok(entry(report, 'tag.id3v2', true));
  assert.equal(processFormat(output, 'aiff', true).changed, false);
  assert.equal(processFormat(input, 'aiff', false).output, input);
  assert.throws(() => processFormat(input.slice(0, 20), 'aiff', true));
});

test('FLAC: removes comments/picture, keeps stream info/audio and last-block flags', () => {
  const input = buildFlac();
  const { output, report } = processFormat(input, 'flac', true);
  assertNoSecrets(output, ['Alice Example', 'private comment', 'Editor 9', '2024-01-02', 'PICTURE-DATA', 'METADATA_BLOCK']);
  assert.equal(containsAscii(output, 'FLAC-AUDIO-FRAMES'), true);
  assert.ok(entry(report, 'tag.vorbis.comment', true));
  assert.ok(entry(report, 'tag.picture', true));
  assert.equal(processFormat(output, 'flac', true).changed, false);
  assert.equal(processFormat(input, 'flac', false).output, input);
  assert.throws(() => processFormat(input.slice(0, 20), 'flac', true));
});

test('OGG: strips Vorbis/Opus/FLAC comments, updates pages and keeps audio', () => {
  for (const [name, bytes, secretList] of [
    ['vorbis', buildOggVorbis(), ['Alice Example', 'private comment', 'Editor 9', '2024-01-02', 'METADATA_BLOCK']],
    ['opus', buildOggOpus(), ['Alice Ex', 'private og', 'Editor 9']],
    ['theora', buildOggTheora(), ['Alice Example', 'private theora', 'Editor 9']],
    ['flac', buildOggFlac(), ['Alice Example', 'private', 'Editor 9']],
  ]) {
    const { output, report } = processFormat(bytes, 'ogg', true);
    assertNoSecrets(output, secretList);
    assert.ok(entry(report, 'tag.ogg.comment', true) || entry(report, 'tag.vorbis.comment', true), name);
    assert.equal(processFormat(output, 'ogg', true).changed, false, name);
    assert.equal(processFormat(bytes, 'ogg', false).output, bytes, name);
    assert.equal(containsAscii(output, 'OggS'), true, name);
  }
  const bad = buildOggVorbis();
  bad[bad.length - 20] ^= 0xff;
  assert.throws(() => processFormat(bad, 'ogg', true));
});

test('MP4/M4A: removes user data/meta/XMP/dates, updates chunk offsets and keeps media', () => {
  const input = buildMp4();
  const { output, report } = processFormat(input, 'mp4', true);
  assertNoSecrets(output, ['Secret title', 'Alice Example', '<xmp>', 'private']);
  assert.equal(containsAscii(output, 'MP4-AUDIO-DATA'), true);
  assert.equal(containsAscii(output, 'moov'), true);
  assert.ok(entry(report, 'mp4.userdata', true));
  assert.ok(entry(report, 'mp4.meta', true));
  assert.ok(entry(report, 'xmp', true));
  assert.ok(entry(report, 'mp4.dates', true));
  assert.equal(processFormat(output, 'mp4', true).changed, false);
  assert.equal(processFormat(input, 'mp4', false).output, input);
  assert.throws(() => processFormat(input.slice(0, 30), 'mp4', true));
});

test('Matroska/WebM: strips info/tags/attachments/chapters and keeps clusters', () => {
  const input = buildMkv();
  const { output, report } = processFormat(input, 'matroska', true);
  assertNoSecrets(output, ['Secret title', 'Editor 9', 'Alice Writer', 'Alice microphone', 'Alice Example']);
  assert.equal(containsAscii(output, 'CLUSTER-SECRET-MEDIA-DATA'), true);
  for (const id of ['mkv.title', 'mkv.application', 'mkv.trackname', 'mkv.tags', 'mkv.attachments', 'mkv.chapters']) {
    assert.ok(entry(report, id, true), id);
  }
  assert.equal(processFormat(output, 'matroska', true).changed, false);
  assert.equal(processFormat(input, 'matroska', false).output, input);
  assert.throws(() => processFormat(input.slice(0, 12), 'matroska', true));
});

test('AVI: strips INFO/IDIT/stream names and keeps media/index chunks', () => {
  const input = buildAvi();
  const { output, report } = processFormat(input, 'avi', true);
  assertNoSecrets(output, ['Alice camera', 'Secret title', 'Alice Example', 'Editor 9', '2024:01:02', '2024-01-02']);
  assert.equal(containsAscii(output, 'AVI-VIDEO-FRAME-DATA'), true);
  assert.equal(containsAscii(output, 'idx1'), true);
  assert.ok(entry(report, 'tag.avi.info', true));
  assert.ok(entry(report, 'tag.avi.idit', true));
  assert.ok(entry(report, 'tag.avi.streamname', true));
  assert.equal(processFormat(output, 'avi', true).changed, false);
  assert.equal(processFormat(input, 'avi', false).output, input);
  assert.throws(() => processFormat(input.slice(0, 16), 'avi', true));
});

test('format detection is content-based and extension mismatch is detectable', () => {
  const cases = [
    [buildJpeg(), 'jpeg'], [buildPng(), 'png'], [buildWebp(), 'webp'], [buildGif(), 'gif'],
    [buildTiffFile(), 'tiff'], [buildHeif(), 'heif'], [buildMp3(), 'mp3'], [buildWav(), 'wav'],
    [buildAiff(), 'aiff'], [buildFlac(), 'flac'], [buildOggVorbis(), 'ogg'], [buildMp4(), 'mp4'],
    [buildMkv(), 'matroska'], [buildAvi(), 'avi'],
  ];
  for (const [bytes, format] of cases) assert.equal(detectFormat(bytes.subarray(0, 64)), format, format);
  assert.equal(detectFormat(Uint8Array.from([1, 2, 3, 4])), 'unknown');
  assert.equal(extensionMatches('jpeg', 'photo.JPG'), true);
  assert.equal(extensionMatches('heif', 'photo.avif'), true);
  assert.equal(extensionMatches('png', 'photo.jpg'), false);
  assert.equal(extensionMatches('webp', 'photo.webp'), true);
  assert.equal(extensionMatches('matroska', 'clip.webm'), true);
  assert.equal(MAX_INSPECT_BYTES, 256 * 1024 * 1024);
  assert.equal(processFormat(buildJpeg(), 'jpeg', false).changed, false);
  assert.throws(() => processFormat(new Uint8Array(4), 'bmp', false));
});
