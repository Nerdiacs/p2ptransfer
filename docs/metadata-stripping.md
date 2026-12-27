# Local metadata stripping

All inspection and rewriting happens in `web/src/workers/analyze.worker.js` inside the host browser. No file bytes leave the device for analysis. Source `File` objects are never modified; a separate sanitized `Blob` is created and sent.

## Policy and UI

- Each pending file has one boolean, **Strip metadata**. It defaults to on and is the only metadata policy. There are no per-category controls.
- The boolean is shown only after content inspection identifies a supported, inspectable format. File extensions are never used to choose a sanitizer; they only produce an `extensionMismatch` note.
- Unsupported content has no toggle and requires the explicit **Send unchanged** acknowledgement. Supported files over the 256 MiB inspection cap are treated as uninspected and also require explicit acknowledgement.
- The global **Strip metadata (all files)** checkbox sits beside **Accept all**. It starts on, applies its value to every pending eligible file, and becomes the default for newly added files. Individual overrides make it show an indeterminate mixed state. Accepted files are locked and excluded from the global control.
- Accepting a file freezes its analyzed Blob (sanitized copy or original bytes) and removes the toggle. The metadata choice cannot be changed after acceptance. `Remove` remains available until transfer starts.
- `Accept all` accepts only ready, eligible pending files. It never acknowledges unsupported or oversized files on the user's behalf.
- When stripping is enabled and a supported file cannot be rewritten safely, the row stays in an error state with **Share original without stripping** (switches the boolean off and re-analyzes as keep) and **Deny**. When stripping is disabled, malformed supported files are sent unchanged with the `malformedKept` note because the host explicitly chose to keep the original.
- Disabling the boolean returns the original bytes unchanged, byte-for-byte. The report still shows the fields that were kept. A sanitized copy for which no entries were removed is byte-identical to the original.

## What is stripped and what is retained

Stripping removes every descriptive and identifying metadata container the format parser understands, including fields written by macOS, Linux and Windows software: creation/modification dates, hostnames, usernames/owners, device and serial identifiers, software/encoder history, comments, tags, artwork, thumbnails and location data. Containers are rebuilt from an allowlist so metadata bytes are dropped rather than merely left unreferenced.

Only display/decode-critical data is retained: image pixel/audio/video payloads, codec and stream structures, ICC/color profiles, EXIF orientation and rendering settings, PNG display chunks, container indexes required for playback, and padding-free structural fields. Non-display metadata is never retained in partial form.

Report categories remain `location`, `device`, `dates`, `author`, `software`, and `embedded` (`CATEGORIES` in `web/src/strip/report.js`). Entry IDs map to `meta.*` i18n keys; note codes map to `app.note.*`.

## Safety rules

- Parsers are bounds-checked, iterative/recursion-limited, count-limited and never decompress metadata. Unknown or unclassifiable containers are dropped when stripping, and formats whose structure cannot be safely rewritten fail closed with a stable error code.
- Output is re-parsed in tests to verify that removed metadata bytes are absent, payloads are preserved, container sizes/offsets/checksums are valid, and a second pass is a no-op.
- Malformed supported files fail closed: no sanitized output is offered. The host must disable stripping or deny the file.
- Content detection is based on magic bytes/brands/subtypes, not extensions. Format vs extension mismatch adds `extensionMismatch`; processing follows detected content.
- File names are always sanitized by the shared canonical `sanitizeFilename` before analysis/report/download; the source file on disk is never renamed.

## Format behavior

### JPEG (`web/src/strip/jpeg.js`, `exif.js`)

- Marker/scan parser handles stuffed `FF 00`, restart markers and EOI-must-be-last; malformed structures fail closed (`jpeg_malformed`).
- Keeps JFIF APP0, ICC APP2 (`ICC_PROFILE\0`), Adobe APP14 and coding segments; drops COM, XMP/Extended XMP, IPTC/Photoshop, unknown APPn and JFIF thumbnails when stripping.
- EXIF APP1 uses the shared TIFF allowlist: make/model, host computer, lens, serials, unique ID, software, all date/time/offset/sub-second fields, artist/copyright/owner/XP author, descriptions, comments, XP fields, print/Microsoft metadata and GPS IFD are removed; MakerNote, thumbnail IFD and unknown tags are removed. Technical/display tags such as orientation, resolution, color space and rendering settings plus ICC are kept. Multiple EXIF segments are processed independently.

### PNG (`web/src/strip/png.js`)

- Validates signature, chunk bounds (each ≤64 MiB), type letters, CRCs, IHDR first, IDAT present, IEND last/empty and no trailing bytes.
- Keeps critical image chunks and display chunks (`iCCP`, `sRGB`, `gAMA`, `cHRM`, `cICP`, `mDCv`, `cLLi`, `sBIT`, `bKGD`, `hIST`, `tRNS`, `pHYs`, APNG animation chunks, `sPLT`, `sTER`, `oFFs`, `sCAL`, `pCAL`).
- Drops `tEXt`/`zTXt`/`iTXt` (never decompresses compressed text), `eXIf` metadata (rebuilt through the shared EXIF allowlist), `tIME`, `dSIG` signatures and unknown ancillary chunks. Unknown critical chunks fail closed (`png_unknown_critical`).

### WebP (`web/src/strip/webp.js`)

- Validates RIFF/WEBP layout, chunk padding, VP8X first/unique/10 bytes and image/animation presence; malformed fails closed.
- Keeps VP8/VP8L/ALPH/ICCP/ANIM/ANMF; rebuilds EXIF through the shared allowlist; drops XMP and unknown chunks; clears XMP and synchronizes EXIF flags in VP8X. Metadata without VP8X fails closed.

### GIF (`web/src/strip/gif.js`)

- Validates header, logical screen descriptor, global/local color tables, image descriptors, LZW sub-block framing and trailer.
- Copies image/graphic control/display blocks byte-for-byte; drops comment extensions, XMP application extensions, plain-text extensions and unknown application extensions. Netscape/ANIMEXTS loop and ICC application extensions are kept.

### TIFF, DNG and TIFF-family RAW (`web/src/strip/tiff.js`)

- Supports classic little/big-endian TIFF (`II`/`MM`, magic 42), multi-page IFD chains and SubIFDs; BigTIFF and malformed structures fail closed.
- Rebuilds all IFD tables and compacts image strips/tiles. Drops metadata pointers/IFDs (EXIF/GPS/Interop), preview/thumbnail tags, MakerNote, XMP/IPTC/Photoshop, descriptive/exif tags, DNG serial/model/original-file/preview/digest fields, and unknown tags (unknown private tags fail closed with `tiff_unsupported`).
- Keeps known TIFF structural tags, DNG technical/camera-raw calibration tags, pixel data and display profiles. Multi-page and DNG SubIFD payloads are preserved while metadata is removed. Vendor-proprietary RAW layouts whose tags are not in the allowlist fail closed.

### HEIF/AVIF (`web/src/strip/heif.js`)

- Parses ISOBMFF image containers (`ftyp` + `meta` + `mdat`/`idat`) with bounded item tables; `iloc` validates field widths, caps total extents and rejects zero-width extent fields before iteration; unknown top-level/meta boxes, multiple `mdat` boxes, unknown item construction methods and external data references fail closed.
- Removes Exif items, XMP/metadata `mime`/URI items and `thmb` thumbnail items, updates `iinf`, `iref`, `iloc` and primary item validation, and compacts `mdat`/`idat` so removed item bytes are gone. Keeps image item payloads and codec properties.

### MP3 (`web/src/strip/mp3.js`)

- Removes leading/trailing ID3v2 tags (including footer forms), ID3v1/1.1 (`TAG`/`TAG+`), APEv2 leading/trailing tags and Lyrics3v2 tags.
- Preserves MPEG audio frames byte-for-byte and validates an MPEG frame sync at the start (`mp3_malformed`/`mp3_stream` otherwise). ID3/APE tag frames are parsed only for bounded reporting, never decompressed.

### WAV/RF64 (`web/src/strip/wav.js`)

- Parses RIFF/RF64 WAVE chunks with padding and 64-bit `ds64` sizes.
- Removes `LIST INFO`, other metadata lists, `bext`, `iXML`, `axml`, XMP, ID3 and unknown chunks; preserves audio/structural chunks (`fmt `, `data`, `fact`, `ds64`, `JUNK`, `PEAK`, `cue `, `smpl`) and rebuilds RIFF/RF64 sizes.

### AIFF/AIFC (`web/src/strip/aiff.js`)

- Removes `NAME`, `AUTH`, `ANNO`, `COMT`, copyright, ID3/XMP and unknown chunks; keeps `COMM`, `SSND`, `FVER`, `MARK`, `INST` and rebuilds the FORM size.

### FLAC (`web/src/strip/flac.js`)

- Keeps STREAMINFO and SEEKTABLE; removes Vorbis comments (including pictures), PICTURE, APPLICATION, CUESHEET, PADDING and unknown blocks; preserves audio frames and correctly marks the last metadata block.

### OGG (`web/src/strip/ogg.js`)

- Supports single logical streams of Vorbis, Opus, Theora and FLAC-in-Ogg. Multiplexed/chained streams, unknown codecs, invalid CRCs and header packets mixed onto an audio page fail closed.
- Rewrites comment headers with empty vendor/comments (and removes FLAC comment/picture/application/cuesheet/padding metadata blocks, updating FLAC header counts and last-block flags), repaginates header pages with recalculated CRCs/sequence numbers and preserves audio pages/granules; tail pages are renumbered and re-checksummed when header page count changes.

### MP4/M4A (`web/src/strip/mp4.js`)

- Supports progressive, unencrypted MP4/M4A. Fragmented (`moof`/`mvex`), encrypted (`sinf`/`enca`/etc.), chapter-reference and timed-metadata tracks fail closed.
- Removes `udta`, `meta`, unknown UUID/XMP atoms, `free`/`skip`/`wide` boxes and chapter metadata; zeroes `mvhd`/`tkhd`/`mdhd` creation and modification times. Copies codec/sample data and rewrites `stco`/`co64` chunk offsets when `mdat` shifts.

### Matroska/WebM (`web/src/strip/mkv.js`)

- Parses EBML header/segment, requires `DocType` `matroska` or `webm`, and handles known-size elements; unknown-size non-segment elements fail closed.
- Removes `Tags`, `Attachments`, `Chapters`, Info title/date/file names, replaces mandatory MuxingApp/WritingApp with empty strings, removes Track Name, and drops `SeekHead`/`Cues`/Void/CRC elements whose offsets/checksums become invalid. Cluster media bytes are copied verbatim and sizes are rebuilt.

### AVI (`web/src/strip/avi.js`)

- Parses one or more RIFF/AVI/AVIX chunks (hdrl/strl/movi/odml + INFO/IDIT).
- Drops INFO lists, stream names/data, digitization dates, XMP/ID3 and unknown chunks; preserves stream headers/format, movi media data and idx1 index data; rebuilds RIFF/LIST sizes.

## Failure behavior

| Situation | Strip on | Strip off / unsupported |
|---|---|---|
| Supported, parsed | Sanitized Blob; findings list with Removed/Kept chips | Original File/bytes byte-for-byte; findings Kept |
| Supported, malformed | Error row; **Share original without stripping** or Deny; link never claims sanitized | Explicit strip-off re-analyzes as malformed-kept original with note; no silent sanitize |
| Unsupported content | No toggle; explicit **Send unchanged** acknowledgement required | Original sent after acknowledgement |
| Supported >256 MiB | No toggle; explicit **Send unchanged** acknowledgement required | Original sent after acknowledgement |
| Read failure | Error row (`read_failed`) | Original if readable with `readFailedKept` note |
| Wrong extension | Processed by detected content, with `extensionMismatch` note | Same note |

## Report and UI

- `entries`: `{id, category, removed, count}` aggregated by entry ID/category/action. UI shows translated label, optional `×count`, and Removed (green) / Kept (amber) chip.
- `notes`: `exifAllowlist`, `extensionMismatch`, `noSensitiveFound`, `malformedKept`, `readFailedKept`, `unsupported`, `tooLarge`.
- Report headers use source-specific labels (`meta.tag.*`, `meta.gif.*`, `meta.tiff.*`, `meta.heif.*`, `meta.mp4.*`, `meta.mkv.*`, `meta.flac.*`, plus EXIF/PNG/WebP labels) and fall back to `meta.generic`.
- Each file row has an **Metadata** (`app.findings`) button to the left of Accept/Remove. It is disabled while the report cannot be viewed (analyzing, error, unsupported or oversized/uninspected). Clicking it opens a Windows XP-style metadata application window in front of the current window with its own close button, Escape/backdrop dismissal and focus restore. On desktop the window is centered with a capped height and its own vertical scrollbar when content overflows; on mobile/tablet it becomes fullscreen and scrolls normally.
- The per-file strip control is an Apple/Android-style switch matching button height. After accepting a file, the same switch is shown read-only (disabled) instead of status text; only **Remove** can change the file's presence in the list.

## Out of scope / known limits

- Only the formats listed above are inspected. PDF, Office/ZIP, SVG, BMP, ICO/JPEG XL, unrecognized audio/video, encrypted/fragmented MP4, chained/multiplexed Ogg, BigTIFF, multi-`mdat` HEIF and vendor-proprietary RAW layouts are transmitted unchanged only after explicit confirmation or fail closed.
- Files over 256 MiB are not inspected; the worker uses bounded in-memory metadata parsing and does not decompress metadata.
- Metadata inside encoded audio/video/image payloads, subtitles, visible text or pixel content is not changed. Display-critical ICC, orientation and codec data are retained as described above.
- Removing metadata can invalidate embedded signatures (PNG `dSIG` always dropped; C2PA/JUMBF boxes are dropped as unknown metadata). The UI reports removed entries but does not validate signatures.
- Metadata stripping is not a substitute for reviewing whether visible/audible content reveals private information.
