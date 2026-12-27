// Ogg container metadata sanitizer for Vorbis, Opus, Theora and FLAC-in-Ogg.
// Header comment packets are rebuilt without comments/pictures/vendor strings;
// page sequence/CRCs are recalculated. Audio packets and granules are preserved.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import {
  concatBytes, fail, slice, u32le, writeU32le, writeU16be, u16be, decodeUtf8,
} from './util.js';

function malformed(code = 'ogg_malformed') { fail(code); }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(bytes, start, length) {
  let crc = 0;
  for (let i = start; i < start + length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function pageCrc(pageBytes) {
  const copy = pageBytes.slice();
  writeU32le(copy, 22, 0);
  return oggCrc(copy, 0, copy.length);
}

function parsePages(bytes) {
  const pages = [];
  let pos = 0;
  while (pos < bytes.length) {
    if (pos + 27 > bytes.length) malformed();
    if (bytes[pos] !== 0x4f || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) malformed('ogg_signature');
    if (bytes[pos + 4] !== 0) malformed('ogg_version');
    const headerType = bytes[pos + 5];
    const serial = u32le(bytes, pos + 14);
    const seq = u32le(bytes, pos + 18);
    const storedCrc = u32le(bytes, pos + 22);
    const nseg = bytes[pos + 26];
    if (pos + 27 + nseg > bytes.length) malformed();
    const lacing = bytes.subarray(pos + 27, pos + 27 + nseg);
    let bodyLen = 0;
    for (const n of lacing) bodyLen += n;
    const bodyOffset = 27 + nseg;
    const bodyStart = pos + bodyOffset;
    const end = bodyStart + bodyLen;
    if (end > bytes.length) malformed();
    const raw = bytes.subarray(pos, end);
    if (pageCrc(raw) !== storedCrc) malformed('ogg_crc');
    pages.push({ start: pos, end, headerType, serial, seq, lacing, bodyOffset, raw });
    pos = end;
    if (pages.length > 1000000) malformed('ogg_pages');
  }
  if (!pages.length) malformed();
  return pages;
}

function readPacketData(pages, maxPackets, maxBytes) {
  // Extracts only the first maxPackets packets (for headers) and records which
  // page each packet ends on. All page structures were already validated.
  const packets = [];
  let current = [];
  let currentLen = 0;
  let startPage = 0;
  for (let pi = 0; pi < pages.length && packets.length < maxPackets; pi++) {
    const page = pages[pi];
    let bodyPos = page.bodyOffset;
    for (let li = 0; li < page.lacing.length; li++) {
      const n = page.lacing[li];
      if (packets.length >= maxPackets) break;
      if (currentLen + n > maxBytes) malformed('ogg_header_size');
      current.push(page.raw.subarray(bodyPos, bodyPos + n));
      bodyPos += n;
      currentLen += n;
      if (n < 255) {
        packets.push({ data: concatBytes(current), startPage, endPage: pi, endSegment: li + 1, pageSegments: page.lacing.length });
        current = [];
        currentLen = 0;
        startPage = pi + 1;
      }
    }
    // If the next page does not continue a packet mid-stream, a new packet starts there.
    if (current.length === 0) startPage = pi + 1;
  }
  if (current.length) malformed('ogg_truncated_packet');
  return packets;
}

function parseComments(data, prefixLen, hasFraming, report, strip) {
  let found = 0;
  let pos = prefixLen;
  if (pos + 4 > data.length) malformed();
  const vendorLen = u32le(data, pos); pos += 4;
  if (pos + vendorLen > data.length) malformed();
  const vendor = data.subarray(pos, pos + vendorLen);
  pos += vendorLen;
  if (vendor.some((b) => b !== 0)) { reportTag(report, 'vendor', strip); found += 1; }
  if (pos + 4 > data.length) malformed();
  const count = u32le(data, pos); pos += 4;
  if (count > 100000) malformed();
  for (let i = 0; i < count; i++) {
    if (pos + 4 > data.length) malformed();
    const len = u32le(data, pos); pos += 4;
    if (len > 16 * 1024 * 1024 || pos + len > data.length) malformed();
    const text = decodeUtf8(data.subarray(pos, pos + len));
    pos += len;
    const eq = text.indexOf('=');
    const key = (eq >= 0 ? text.slice(0, eq) : text).trim();
    if (/^metadatabl|coverart/i.test(key)) reportTag(report, 'picture', strip);
    else reportTag(report, key || 'other', strip);
    found += 1;
  }
  if (hasFraming) {
    if (pos >= data.length || (data[pos] & 0x01) !== 0x01) malformed('ogg_framing');
    pos += 1;
  }
  if (pos !== data.length) malformed();
  return found;
}

function makeCommentVorbis() {
  return Uint8Array.from([0x03, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
}

function makeCommentOpus() {
  const out = new Uint8Array(16);
  const magic = 'OpusTags';
  for (let i = 0; i < 8; i++) out[i] = magic.charCodeAt(i);
  return out; // vendor length 0, count 0
}

function makeCommentTheora() {
  const out = new Uint8Array(15);
  out[0] = 0x81;
  const magic = 'theora';
  for (let i = 0; i < 6; i++) out[1 + i] = magic.charCodeAt(i);
  return out;
}

function parseFlacBlockHeader(data, offset) {
  if (offset + 4 > data.length) malformed('ogg_flac_block');
  const type = data[offset] & 0x7f;
  const len = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
  if (offset + 4 + len > data.length) malformed('ogg_flac_block');
  return { type, len, total: 4 + len };
}

function parseFlacMetadataBlock(data, report, strip) {
  const block = parseFlacBlockHeader(data, 0);
  if (block.total !== data.length) malformed('ogg_flac_block');
  if (block.type === 4) {
    const payload = data.subarray(4);
    let pos = 0;
    let found = 0;
    if (pos + 4 > payload.length) malformed();
    const vendorLen = u32le(payload, pos); pos += 4;
    if (pos + vendorLen > payload.length) malformed();
    const vendor = payload.subarray(pos, pos + vendorLen); pos += vendorLen;
    if (vendor.some((b) => b !== 0)) { reportTag(report, 'vendor', strip); found += 1; }
    if (pos + 4 > payload.length) malformed();
    const count = u32le(payload, pos); pos += 4;
    if (count > 100000) malformed();
    for (let i = 0; i < count; i++) {
      if (pos + 4 > payload.length) malformed();
      const len = u32le(payload, pos); pos += 4;
      if (len > 16 * 1024 * 1024 || pos + len > payload.length) malformed();
      const text = decodeUtf8(payload.subarray(pos, pos + len)); pos += len;
      const eq = text.indexOf('=');
      const key = (eq >= 0 ? text.slice(0, eq) : text).trim();
      reportTag(report, /^metadatabl|coverart/i.test(key) ? 'picture' : (key || 'other'), strip);
      found += 1;
    }
    if (pos !== payload.length) malformed();
    if (found) addEntry(report, 'tag.vorbis.comment', 'embedded', strip);
    return false;
  }
  if (block.type === 6) {
    addEntry(report, 'tag.picture', 'embedded', strip);
    return false;
  }
  if (block.type === 0) return true;
  if (block.type === 3) return true; // seek table is technical
  addEntry(report, block.type === 1 ? 'flac.padding' : block.type === 5 ? 'flac.cuesheet' : block.type === 2 ? 'flac.application' : 'flac.unknown', 'embedded', strip);
  return false;
}

function packetSegments(data) {
  const segs = [];
  let pos = 0;
  while (data.length - pos >= 255) {
    segs.push(data.subarray(pos, pos + 255));
    pos += 255;
  }
  if (data.length - pos > 0 || data.length % 255 === 0) segs.push(data.subarray(pos));
  return segs;
}

function buildPages(packets, serial) {
  const segments = [];
  packets.forEach((packet, pi) => {
    const segs = packetSegments(packet);
    segs.forEach((seg, si) => segments.push({ bytes: seg, lastInPacket: si === segs.length - 1, packetIndex: pi }));
  });
  const pages = [];
  let pos = 0;
  let seq = 0;
  while (pos < segments.length) {
    const firstPacket = segments[pos].packetIndex;
    const pageSegments = [];
    let bodyLen = 0;
    let continuation = pos > 0 && !segments[pos - 1].lastInPacket;
    while (pos < segments.length && pageSegments.length < 255) {
      pageSegments.push(segments[pos]);
      bodyLen += segments[pos].bytes.length;
      const endPacket = segments[pos].lastInPacket;
      const endPacketIndex = segments[pos].packetIndex;
      pos += 1;
      // BOS page (packet 0) must contain only the first packet.
      if (firstPacket === 0 && endPacket && endPacketIndex === 0) break;
      if (endPacket && pageSegments.length >= 255) break;
    }
    const header = new Uint8Array(27 + pageSegments.length + bodyLen);
    header[0] = 0x4f; header[1] = 0x67; header[2] = 0x67; header[3] = 0x53;
    header[4] = 0;
    let headerType = 0;
    if (seq === 0) headerType |= 0x02;
    if (continuation) headerType |= 0x01;
    header[5] = headerType;
    // granule position 0 for header pages
    writeU32le(header, 14, serial);
    writeU32le(header, 18, seq);
    header[26] = pageSegments.length;
    for (let i = 0; i < pageSegments.length; i++) header[27 + i] = pageSegments[i].bytes.length;
    let bodyPos = 27 + pageSegments.length;
    for (const seg of pageSegments) { header.set(seg.bytes, bodyPos); bodyPos += seg.bytes.length; }
    writeU32le(header, 22, oggCrc(header, 0, header.length));
    pages.push(header);
    seq += 1;
  }
  return { pages, count: seq };
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processOgg(bytes, strip) {
  const stripping = Boolean(strip);
  const pages = parsePages(bytes);
  const serial = pages[0].serial;
  if (!(pages[0].headerType & 0x02)) malformed('ogg_bos');
  for (const page of pages) if (page.serial !== serial) malformed('ogg_multiplexed');
  const report = newReport();
  const initial = readPacketData(pages, 6, 16 * 1024 * 1024);
  if (!initial.length) malformed('ogg_empty');

  const first = initial[0].data;
  let codec;
  let headerCount;
  let newPackets;
  let lastHeaderPacket = 0;

  if (first.length >= 7 && first[0] === 0x01 && String.fromCharCode(...first.subarray(1, 7)) === 'vorbis') {
    codec = 'vorbis';
    headerCount = 3;
    if (initial.length < 3) malformed('ogg_vorbis_headers');
    if (!(initial[1].data.length >= 7 && initial[1].data[0] === 0x03 && String.fromCharCode(...initial[1].data.subarray(1, 7)) === 'vorbis')) malformed();
    if (!(initial[2].data.length >= 7 && initial[2].data[0] === 0x05 && String.fromCharCode(...initial[2].data.subarray(1, 7)) === 'vorbis')) malformed();
    if (parseComments(initial[1].data, 7, true, report, stripping)) addEntry(report, 'tag.ogg.comment', 'embedded', stripping);
    newPackets = [initial[0].data, makeCommentVorbis(), initial[2].data];
    lastHeaderPacket = 2;
  } else if (first.length >= 8 && String.fromCharCode(...first.subarray(0, 8)) === 'OpusHead') {
    codec = 'opus';
    headerCount = 2;
    if (initial.length < 2) malformed('ogg_opus_headers');
    if (!(initial[1].data.length >= 8 && String.fromCharCode(...initial[1].data.subarray(0, 8)) === 'OpusTags')) malformed();
    if (parseComments(initial[1].data, 8, false, report, stripping)) addEntry(report, 'tag.ogg.comment', 'embedded', stripping);
    newPackets = [initial[0].data, makeCommentOpus()];
    lastHeaderPacket = 1;
  } else if (first.length >= 7 && first[0] === 0x80 && String.fromCharCode(...first.subarray(1, 7)) === 'theora') {
    codec = 'theora';
    headerCount = 3;
    if (initial.length < 3) malformed('ogg_theora_headers');
    if (!(initial[1].data.length >= 7 && initial[1].data[0] === 0x81 && String.fromCharCode(...initial[1].data.subarray(1, 7)) === 'theora')) malformed();
    if (parseComments(initial[1].data, 7, false, report, stripping)) addEntry(report, 'tag.ogg.comment', 'embedded', stripping);
    newPackets = [initial[0].data, makeCommentTheora(), initial[2].data];
    lastHeaderPacket = 2;
  } else if (first.length >= 17 && first[0] === 0x7f && String.fromCharCode(...first.subarray(1, 5)) === 'FLAC' && String.fromCharCode(...first.subarray(9, 13)) === 'fLaC') {
    codec = 'flac';
    headerCount = u16be(first, 7);
    if (headerCount < 1 || headerCount > 64 || initial.length < headerCount) malformed('ogg_flac_headers');
    const firstBlock = parseFlacBlockHeader(first, 13);
    if (firstBlock.type !== 0 || firstBlock.len !== 34 || 13 + firstBlock.total !== first.length) malformed('ogg_flac_streaminfo');
    const streamInfoBlock = first.subarray(13);
    const kept = [];
    for (let i = 1; i < headerCount; i++) {
      const packet = initial[i].data;
      let offset = 0;
      while (offset < packet.length) {
        const block = parseFlacBlockHeader(packet, offset);
        const rawBlock = packet.subarray(offset, offset + block.total);
        if (parseFlacMetadataBlock(rawBlock, report, stripping)) kept.push(rawBlock);
        offset += block.total;
      }
    }
    const newCount = 1 + kept.length;
    const firstOut = new Uint8Array(9 + 4 + streamInfoBlock.length);
    firstOut.set(first.subarray(0, 7), 0);
    writeU16be(firstOut, 7, newCount);
    firstOut.set(first.subarray(9, 13), 9);
    firstOut.set(streamInfoBlock, 13);
    // Normalize last-metadata-block flags across kept blocks.
    firstOut[13] = (newCount === 1 ? 0x80 : 0) | 0;
    const extra = kept.map((raw, i) => {
      const copy = raw.slice();
      copy[0] = (i === kept.length - 1 ? 0x80 : 0) | (copy[0] & 0x7f);
      return copy;
    });
    newPackets = [firstOut, ...extra];
    lastHeaderPacket = headerCount - 1;
  } else {
    malformed('ogg_codec');
  }

  const lastHeaderPage = initial[lastHeaderPacket].endPage;
  // Header packets must end at a page boundary; audio begins on the next page.
  const lastHeader = initial[lastHeaderPacket];
  if (lastHeader.endSegment !== lastHeader.pageSegments) malformed('ogg_header_audio_page');
  for (let i = 0; i <= lastHeaderPacket; i++) {
    if (initial[i].endPage > lastHeaderPage) malformed('ogg_header_order');
  }
  const nextPage = pages[lastHeaderPage + 1];
  if (nextPage && (nextPage.headerType & 0x01)) malformed('ogg_header_continuation');

  // For Vorbis/Opus/Theora there is no page layout change unless setup/header
  // packets shrink inside existing page capacity. Rebuilding all header pages
  // and renumbering subsequent pages keeps output valid in all cases.
  const rebuilt = buildPages(newPackets, serial);
  const parts = [...rebuilt.pages];
  let seq = rebuilt.count;
  for (let pi = lastHeaderPage + 1; pi < pages.length; pi++) {
    const copy = pages[pi].raw.slice();
    writeU32le(copy, 18, seq);
    writeU32le(copy, 22, pageCrc(copy));
    parts.push(copy);
    seq += 1;
  }
  if (!stripping) return { output: bytes, report, changed: false };
  const output = concatBytes(parts);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
