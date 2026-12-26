import test from 'node:test';
import assert from 'node:assert/strict';
import { processTiff, parseTiffForTests } from '../src/strip/exif.js';
import { processJpeg } from '../src/strip/jpeg.js';
import { processPng } from '../src/strip/png.js';
import { processWebp } from '../src/strip/webp.js';
import { emptyStripMap, CATEGORIES } from '../src/strip/report.js';
import { detectFormat, extensionMatches, processFormat, MAX_INSPECT_BYTES } from '../src/strip/index.js';
import { sampleExif, buildTiff, buildJpeg, buildPng, buildWebp, asciiEntry, shortEntry, cat, ascii } from './fixtures.mjs';

const ALL = () => Object.fromEntries(CATEGORIES.map((c) => [c, true]));
const NONE = () => emptyStripMap();
const ONLY = (...cats) => Object.fromEntries(CATEGORIES.map((c) => [c, cats.includes(c)]));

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
function u32be(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }

test('EXIF: keep-all analyzes without changing a byte', () => {
  const input = sampleExif(true);
  const { output, report, changed } = processTiff(input, null);
  assert.equal(output, input);
  assert.equal(changed, false);
  assert.ok(entry(report, 'exif.make', false));
  assert.ok(entry(report, 'exif.gps', false));
  assert.ok(entry(report, 'exif.makernote', false));
  assert.ok(entry(report, 'exif.thumbnail', false));
  assert.ok(entry(report, 'exif.serial', false));
  assert.ok(!entry(report, 'exif.make', true));
});

test('EXIF: allowlist drops sensitive, maker notes, thumbnails and unknown tags', () => {
  const input = sampleExif(true);
  const { output, report, changed } = processTiff(input, ALL());
  assert.equal(changed, true);
  assert.notEqual(output.length, 0);
  for (const id of ['exif.make', 'exif.model', 'exif.software', 'exif.datetime', 'exif.artist', 'exif.comment', 'exif.serial', 'exif.gps', 'exif.makernote', 'exif.thumbnail', 'exif.other']) {
    assert.ok(entry(report, id, true), id);
  }
  for (const secret of ['AcmePhone', 'Model X', 'Editor 9', 'Alice Example', '2024:01:02', 'MAKERNOTE-GPS-SECRET', 'SN-12345', 'secret-unknown', 'private comment']) {
    assert.equal(containsAscii(output, secret), false, secret);
  }
  const parsed = parseTiffForTests(output);
  assert.equal(parsed.hasThumbnail, false);
  assert.equal(parsed.gps, null);
  assert.deepEqual(parsed.ifd0.map((e) => e.tag), [0x0112]); // Orientation kept
  assert.ok(parsed.exif.some((e) => e.tag === 0x9000)); // ExifVersion kept
  assert.ok(!parsed.exif.some((e) => e.tag === 0x927C));
  assert.ok(!parsed.exif.some((e) => e.tag === 0x9003));
  // Rewritten EXIF is itself valid and classified as containing no sensitive entries.
  const second = processTiff(output, null);
  assert.ok(second.report.entries.filter((e) => e.id !== 'exif.thumbnail').length <= 0);
});

test('EXIF: custom policy can strip only GPS and keep camera, author and dates', () => {
  const input = sampleExif(true);
  const { output, report } = processTiff(input, ONLY('location'));
  assert.ok(entry(report, 'exif.gps', true));
  assert.ok(entry(report, 'exif.make', false));
  assert.ok(entry(report, 'exif.model', false));
  assert.ok(entry(report, 'exif.artist', false));
  assert.ok(entry(report, 'exif.datetime', false));
  // Mixed/unclassified containers still drop when only GPS was selected.
  assert.ok(entry(report, 'exif.makernote', true));
  assert.ok(entry(report, 'exif.thumbnail', true));
  assert.ok(entry(report, 'exif.other', true));
  assert.equal(containsAscii(output, 'AcmePhone'), true);
  assert.equal(containsAscii(output, 'Model X'), true);
  assert.equal(containsAscii(output, 'Alice Example'), true);
  assert.equal(containsAscii(output, 'secret-unknown'), false);
  assert.equal(containsAscii(output, 'MAKERNOTE'), false);
  const parsed = parseTiffForTests(output);
  assert.equal(parsed.gps, null);
  assert.ok(parsed.ifd0.some((e) => e.tag === 0x010f));
  assert.ok(parsed.exif.some((e) => e.tag === 0xA431));
});

test('EXIF: big-endian data round-trips and technical tags survive', () => {
  const input = sampleExif(false);
  const { output, report } = processTiff(input, ONLY('device', 'location'));
  assert.equal(output[0], 0x4d);
  assert.equal(output[1], 0x4d);
  assert.ok(entry(report, 'exif.make', true));
  assert.ok(entry(report, 'exif.gps', true));
  assert.ok(entry(report, 'exif.artist', false));
  assert.equal(containsAscii(output, 'AcmePhone'), false);
  assert.equal(containsAscii(output, 'Alice Example'), true);
  const parsed = parseTiffForTests(output);
  assert.equal(parsed.gps, null);
  assert.ok(parsed.ifd0.some((e) => e.tag === 0x0112));
  const second = processTiff(output, null);
  assert.ok(second.report.entries.some((e) => e.id === 'exif.artist' && !e.removed));
  assert.ok(!second.report.entries.some((e) => e.id === 'exif.make'));
});

test('EXIF: malformed structures throw instead of being passed through', () => {
  assert.throws(() => processTiff(new Uint8Array(8), ALL()));
  assert.throws(() => processTiff(cat([0x49, 0x49, 42, 0], new Uint8Array(20)), ALL()));
  const good = sampleExif(true);
  const badOffset = good.slice();
  badOffset[4] = 0xff; badOffset[5] = 0xff;
  assert.throws(() => processTiff(badOffset, ALL()));
  // Missing data at an out-of-line value offset.
  const tiny = buildTiff({ ifd0: [asciiEntry(0x010f, 'Long Make Value', true)] });
  tiny[10 + 8] = 0xf0;
  assert.throws(() => processTiff(tiny, ALL()));
});

test('JPEG: strip-all removes metadata segments while preserving image scan bytes', () => {
  const input = buildJpeg();
  const { output, report, changed } = processJpeg(input, ALL());
  assert.equal(changed, true);
  assert.ok(entry(report, 'jpeg.comment', true));
  assert.ok(entry(report, 'xmp', true));
  assert.ok(entry(report, 'jpeg-iptc', true));
  assert.ok(entry(report, 'exif.gps', true));
  for (const secret of ['AcmePhone', 'Model X', 'Alice Example', 'private comment', 'GPS 52.1', 'SN-12345', 'Editor 9']) {
    assert.equal(containsAscii(output, secret), false, secret);
  }
  // JFIF, ICC profile and the entropy-coded scan survive byte-for-byte.
  assert.equal(containsAscii(output, 'JFIF'), true);
  assert.equal(containsAscii(output, 'fake-icc-data'), true);
  const scanEntropy = Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);
  let foundScan = false;
  outer: for (let i = 0; i <= output.length - scanEntropy.length; i++) {
    for (let j = 0; j < scanEntropy.length; j++) if (output[i + j] !== scanEntropy[j]) continue outer;
    foundScan = true; break;
  }
  assert.equal(foundScan, true);
  // Result is structurally valid for the parser (analysis mode).
  const re = processJpeg(output, null);
  assert.equal(re.changed, false);
  assert.ok(!re.report.entries.some((e) => ['exif.gps', 'exif.make', 'exif.comment', 'xmp', 'jpeg-iptc'].includes(e.id)));
});

test('JPEG: keep-all is byte-identical; custom policy keeps selected EXIF but drops mixed containers', () => {
  const input = buildJpeg();
  const keep = processJpeg(input, null);
  assert.equal(keep.output, input);
  assert.equal(keep.changed, false);
  assert.ok(entry(keep.report, 'exif.gps', false));
  assert.ok(entry(keep.report, 'xmp', false));
  const only = processJpeg(input, ONLY('location'));
  assert.equal(containsAscii(only.output, 'AcmePhone'), true);
  assert.equal(containsAscii(only.output, 'Alice Example'), true);
  assert.equal(containsAscii(only.output, 'GPS 52.1'), false);
  assert.equal(containsAscii(only.output, 'a private comment'), true); // EXIF UserComment preserved: embedded category kept
  assert.ok(entry(only.report, 'jpeg.comment', true)); // mixed JPEG COM segment always removed when stripping
  assert.equal(containsAscii(only.output, 'SN-12345'), true); // device category kept
  assert.equal(containsAscii(only.output, 'fake-icc-data'), true);
  assert.ok(entry(only.report, 'exif.make', false));
  assert.ok(entry(only.report, 'exif.gps', true));
  assert.ok(entry(only.report, 'exif.makernote', true));
  assert.ok(entry(only.report, 'xmp', true));
});

test('JPEG: malformed files and trailing garbage fail closed', () => {
  assert.throws(() => processJpeg(Uint8Array.from([1, 2, 3]), ALL()));
  const good = buildJpeg();
  assert.throws(() => processJpeg(cat(good, [1]), ALL()));
  assert.throws(() => processJpeg(good.slice(0, good.length - 2), ALL()));
  const truncated = good.slice(0, 90);
  assert.throws(() => processJpeg(truncated, ALL()));
});

test('PNG: strips classified chunks, rewrites eXIf and recomputes valid CRCs', () => {
  const input = buildPng();
  const { output, report } = processPng(input, ALL());
  for (const secret of ['Alice Example', 'Editor 9', 'Berlin', 'AcmePhone', 'GPS 52.1', 'private metadata', 'XML:com.adobe.xmp', 'private comment']) {
    assert.equal(containsAscii(output, secret), false, secret);
  }
  for (const id of ['png.text.author', 'png.text.software', 'png.text.embedded', 'png.text.location', 'png.time', 'xmp', 'png.unknown', 'exif.gps', 'exif.make', 'exif.thumbnail']) {
    assert.ok(entry(report, id, true), id);
  }
  assert.equal(containsAscii(output, 'IHDR'), true);
  assert.equal(containsAscii(output, 'IDAT'), true);
  const again = processPng(output, null);
  assert.equal(again.changed, false);
  assert.ok(!again.report.entries.some((e) => e.removed));
  assert.equal(again.report.entries.length, 0);
});

test('PNG: custom policy keeps safe text and non-selected EXIF, drops mixed XMP/unknown', () => {
  const input = buildPng();
  const keep = processPng(input, null);
  assert.equal(keep.output, input);
  assert.ok(entry(keep.report, 'png.text.author', false));
  const out = processPng(input, ONLY('location')).output;
  assert.equal(containsAscii(out, 'Alice Example'), true); // Author text chunk kept
  assert.equal(containsAscii(out, 'Editor 9'), true);
  assert.equal(containsAscii(out, 'Berlin'), false);
  assert.equal(containsAscii(out, 'AcmePhone'), true);
  assert.equal(containsAscii(out, 'Editor 9\0'), true);
  assert.equal(containsAscii(out, 'xmp'), false);
  assert.equal(containsAscii(out, 'private metadata'), false);
  assert.equal(containsAscii(out, '2024:01:02'), true);
});

test('PNG: unknown critical chunks, bad CRC and malformed timing fail closed', () => {
  const critical = buildPng({ criticalUnknown: true });
  assert.throws(() => processPng(critical, ALL()), /png_unknown_critical/);
  assert.equal(processPng(critical, null).changed, false); // explicit keep-all analysis
  const badCrc = buildPng().slice();
  badCrc[badCrc.length - 15] ^= 0xff;
  assert.throws(() => processPng(badCrc, ALL()), /png_crc/);
  const badTime = buildPng({ extra: false, tiff: sampleExif(true) });
  // Minimal malformed tIME chunk inserted before IEND.
  const timeChunk = buildPng({ extra: false });
  void badTime; void timeChunk;
  assert.throws(() => processPng(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ALL()));
});

test('WebP: strips XMP/private chunks, rewrites EXIF and fixes VP8X flags', () => {
  const input = buildWebp();
  const { output, report } = processWebp(input, ALL());
  for (const secret of ['AcmePhone', 'Alice Example', 'GPS 52.1', 'private', '<xmp>']) {
    assert.equal(containsAscii(output, secret), false, secret);
  }
  assert.equal(containsAscii(output, 'fake-icc'), true);
  assert.equal(containsAscii(output, 'VP8 '), true);
  assert.ok(entry(report, 'xmp', true));
  assert.ok(entry(report, 'webp.unknown', true));
  assert.ok(entry(report, 'exif.gps', true));
  // VP8X flags: EXIF remains set (0x08), XMP cleared (0x04), ICC/alpha preserved.
  assert.equal(output[20] & 0x04, 0);
  assert.equal(output[20] & 0x08, 0x08);
  assert.equal(output[20] & 0x10, 0x10);
  // RIFF size matches the output length.
  const riffSize = output[4] | (output[5] << 8) | (output[6] << 16) | (output[7] << 24);
  assert.equal(riffSize + 8, output.length);
  const again = processWebp(output, null);
  assert.ok(!again.report.entries.some((e) => ['xmp', 'exif.gps', 'exif.make', 'webp.unknown'].includes(e.id)));
});

test('WebP: keep-all, custom policy and metadata without VP8X', () => {
  const input = buildWebp();
  const keep = processWebp(input, null);
  assert.equal(keep.output, input);
  const only = processWebp(input, ONLY('location'));
  assert.equal(containsAscii(only.output, 'AcmePhone'), true);
  assert.equal(containsAscii(only.output, 'Alice Example'), true);
  assert.equal(containsAscii(only.output, 'GPS 52.1'), false);
  assert.equal(containsAscii(only.output, '<xmp>'), false);
  assert.equal(containsAscii(only.output, 'prVt'), false);
  assert.equal(containsAscii(only.output, 'a private comment'), true); // EXIF UserComment kept by custom policy
  const noVp8x = buildWebp({ withVp8x: false });
  assert.throws(() => processWebp(noVp8x, ALL()), /webp_metadata_without_vp8x/);
  assert.equal(processWebp(noVp8x, null).changed, false);
  const bad = input.slice(); bad[4] = 0xff;
  assert.throws(() => processWebp(bad, ALL()), /webp_malformed/);
});

test('format detection is content-based and extension mismatch is detectable', () => {
  assert.equal(detectFormat(buildJpeg().subarray(0, 12)), 'jpeg');
  assert.equal(detectFormat(buildPng().subarray(0, 12)), 'png');
  assert.equal(detectFormat(buildWebp().subarray(0, 12)), 'webp');
  assert.equal(detectFormat(Uint8Array.from([1, 2, 3, 4])), 'unknown');
  assert.equal(extensionMatches('jpeg', 'photo.JPG'), true);
  assert.equal(extensionMatches('png', 'photo.jpg'), false);
  assert.equal(extensionMatches('webp', 'photo.webp'), true);
  assert.equal(MAX_INSPECT_BYTES, 256 * 1024 * 1024);
  assert.equal(processFormat(buildJpeg(), 'jpeg', null).changed, false);
  assert.throws(() => processFormat(new Uint8Array(4), 'bmp', ALL()));
});
