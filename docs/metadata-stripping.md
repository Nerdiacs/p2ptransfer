# Local metadata stripping

Analysis and rewriting run locally in `web/src/workers/analyze.worker.js`; no bytes leave the device for analysis. Source `File` objects are never modified; a separate sanitized `Blob` is sent.

## Policy and UI

- Each pending file has one boolean **Strip metadata** (default on); there are no per-category controls.
- The boolean appears only after content inspection detects a supported inspectable format. Extensions never choose a sanitizer; mismatch adds an `extensionMismatch` note.
- Unsupported content and supported files over the 256 MiB inspection cap are uninspected, show no toggle and require explicit **Send unchanged** acknowledgement.
- Global **Strip metadata (all files)** beside **Accept all** starts on, applies to pending eligible files and becomes the new-file default; overrides show an indeterminate mixed state. Accepted files lock and are excluded from the global control.
- Accepting freezes the analyzed Blob and removes the toggle; choice cannot change later. `Remove` stays available until transfer starts. `Accept all` accepts only ready eligible pending files, never acknowledging unsupported/oversized files.
- With stripping on, a supported file that cannot be safely rewritten shows **Share original without stripping** (switch off, re-analyze keep) and **Deny**. With stripping off, malformed supported files send unchanged with `malformedKept`. Disabling stripping returns original bytes byte-for-byte while reporting kept fields; a sanitized copy removing nothing is byte-identical.

## What is stripped and retained

Stripping removes every descriptive/identifying metadata container a parser understands (dates, names/owners, device/serial ids, software/encoder history, comments, tags, artwork, thumbnails, location, XMP/IPTC/EXIF) and rebuilds containers from allowlists so metadata bytes are dropped, not orphaned.

Only display/decode-critical data is retained: payloads, codec/stream structures, ICC/color profiles, EXIF orientation/rendering settings, PNG display chunks, playback indexes and padding-free structural fields. Non-display metadata is never retained partially.

Report categories are `location`, `device`, `dates`, `author`, `software`, `embedded` (`CATEGORIES` in `web/src/strip/report.js`). Entry ids map to `meta.*`; note codes map to `app.note.*`.

## Safety rules

- Parsers are bounds-checked, recursion/count-limited and never decompress metadata. Unknown/unclassifiable containers are dropped; unsafe layouts fail closed with a stable code.
- Tests re-parse output: removed bytes absent, payloads preserved, sizes/offsets/checksums valid, second pass no-op.
- Malformed supported files fail closed (no sanitized output); host must disable stripping or deny.
- Detection uses magic bytes/brands/subtypes; detected content decides processing. Filenames are canonicalized by shared `sanitizeFilename` before analysis/report/download; disk source files are never renamed.

## Format behavior

Exact allowlists and error codes live in the parser modules; overview:

- **JPEG** (`jpeg.js`, `exif.js`): keeps JFIF APP0, ICC APP2, Adobe APP14, coding segments; drops COM, XMP/Extended XMP, IPTC/Photoshop, unknown APPn, JFIF thumbnails. EXIF uses shared TIFF allowlist (technical/display tags and ICC kept; identifying fields, GPS, MakerNote/thumbnail IFD/unknown tags removed); multiple EXIF segments handled. Malformed/trailing data fails closed (`jpeg_malformed`).
- **PNG** (`png.js`): validates signature, chunk bounds <=64 MiB, type letters, CRCs, IHDR first, IDAT present, IEND last/empty, no trailing bytes. Keeps critical/display chunks and APNG; drops text (`tEXt`/`zTXt`/`iTXt`, never decompressed), `eXIf` (rebuilt via allowlist), `tIME`, `dSIG` and unknown ancillary; unknown critical fails closed (`png_unknown_critical`).
- **WebP** (`webp.js`): validates RIFF/WEBP/padding, VP8X first/unique/10 bytes and image/animation presence. Keeps VP8/VP8L/ALPH/ICCP/ANIM/ANMF; rebuilds EXIF; drops XMP/unknown; synchronizes VP8X flags. Metadata without VP8X fails closed.
- **GIF** (`gif.js`): validates header/screen descriptor/tables/descriptors/LZW sub-blocks/trailer. Copies image/GCE/display blocks; drops comment/XMP/plain-text/unknown application extensions; keeps Netscape/ANIMEXTS loop and ICC.
- **TIFF/DNG/RAW** (`tiff.js`): classic little/big-endian TIFF (magic 42), multi-page IFDs/SubIFDs; BigTIFF/malformed fail closed. Rebuilds IFDs/compacts strips/tiles; drops metadata pointers/IFDs, previews/thumbnails, MakerNote, XMP/IPTC/Photoshop, descriptive/exif tags, DNG sensitive ids, unknown tags (unknown private `tiff_unsupported`). Keeps known structural/DNG technical calibration tags, pixels and display profiles; proprietary RAW outside allowlist fails closed.
- **HEIF/AVIF** (`heif.js`): parses `ftyp`+`meta`+`mdat`/`idat` with bounded item tables; `iloc` validates widths, caps extents and rejects zero-width fields before iteration. Unknown top/meta boxes, multiple `mdat`, unknown construction methods/external refs fail closed. Removes Exif/XMP/metadata `mime`/URI and `thmb` items, updates `iinf`/`iref`/`iloc`/primary item, compacts `mdat`/`idat`; keeps image/codec data.
- **MP3** (`mp3.js`): drops leading/trailing ID3v2 (incl. footer), ID3v1/1.1, APEv2 and Lyrics3v2; preserves MPEG frames and requires valid sync (`mp3_malformed`/`mp3_stream`); parses tags only for bounded reporting, never decompresses.
- **WAV/RF64** (`wav.js`): parses RIFF/RF64 chunks/padding/64-bit `ds64`; drops `LIST INFO`/metadata lists, `bext`, `iXML`, `axml`, XMP, ID3, unknown; keeps audio/structural chunks (`fmt `, `data`, `fact`, `ds64`, `JUNK`, `PEAK`, `cue `, `smpl`); rebuilds sizes.
- **AIFF/AIFC** (`aiff.js`): drops `NAME`/`AUTH`/`ANNO`/`COMT`/copyright/ID3/XMP/unknown; keeps `COMM`/`SSND`/`FVER`/`MARK`/`INST`; rebuilds FORM size.
- **FLAC** (`flac.js`): keeps STREAMINFO/SEEKTABLE; drops comments/pictures, PICTURE, APPLICATION, CUESHEET, PADDING, unknown; preserves audio frames and last-block flag.
- **OGG** (`ogg.js`): single logical Vorbis/Opus/Theora/FLAC-in-Ogg streams; multiplexed/chained/unknown codecs/invalid CRCs/mixed header-audio pages fail closed. Rewrites comment headers (empty vendor/comments; FLAC blocks/counts/flags updated), repaginates headers with recalculated CRCs/sequence numbers, preserves audio/granules and renumbers/re-checksums tail pages when header page count changes.
- **MP4/M4A** (`mp4.js`): progressive unencrypted only; fragmented, encrypted, chapter-reference and timed-metadata tracks fail closed. Drops `udta`/`meta`/unknown UUID/XMP atoms/`free`/`skip`/`wide`/chapters; zeroes `mvhd`/`tkhd`/`mdhd` dates; copies codec/sample data; rewrites `stco`/`co64` offsets when `mdat` shifts.
- **Matroska/WebM** (`mkv.js`): EBML header/segment with `DocType` `matroska`/`webm`; unknown-size non-segment fails closed. Drops `Tags`/`Attachments`/`Chapters`, Info title/date/file names, blanks MuxingApp/WritingApp, removes Track Name and invalidated SeekHead/Cues/Void/CRC; copies Clusters and rebuilds sizes.
- **AVI** (`avi.js`): parses RIFF/AVI/AVIX chunks; drops INFO/IDIT/stream names/dates/XMP/ID3/unknown; preserves headers/format/movi/idx1; rebuilds sizes.

## Failure behavior

| Situation | Strip on | Strip off / unsupported |
|---|---|---|
| Supported, parsed | Sanitized Blob; findings with Removed/Kept chips | Original bytes; findings Kept |
| Supported, malformed | Error row; **Share original without stripping** or Deny; never claims sanitized | Strip-off re-analyzes as malformed-kept original with note |
| Unsupported content / >256 MiB | No toggle; explicit **Send unchanged** acknowledgement | Original after acknowledgement |
| Read failure | Error row (`read_failed`) | Original if readable with `readFailedKept` note |
| Wrong extension | Processed by detected content, `extensionMismatch` | Same note |

## Report and UI

- `entries`: `{id, category, removed, count}` aggregated by id/category/action; UI shows translated label, optional `x count`, Removed (green)/Kept (amber) chip. `notes`: `exifAllowlist`, `extensionMismatch`, `noSensitiveFound`, `malformedKept`, `readFailedKept`, `unsupported`, `tooLarge`.
- Report headers use source labels (`meta.tag.*`, `meta.gif.*`, `meta.tiff.*`, `meta.heif.*`, `meta.mp4.*`, `meta.mkv.*`, `meta.flac.*`, EXIF/PNG/WebP) with `meta.generic` fallback.
- Row **Metadata** button is disabled until a report is viewable; opens a foreground XP window (close/Escape/backdrop/focus restore; capped scroll desktop, fullscreen mobile). Per-file strip switch matches button height and is read-only/disabled after acceptance; only **Remove** changes membership.

## Out of scope / known limits

- Only listed formats are inspected. PDF, Office/ZIP, SVG, BMP, ICO/JPEG XL, unrecognized audio/video, encrypted/fragmented MP4, chained/multiplexed Ogg, BigTIFF, multi-`mdat` HEIF and proprietary RAW are sent unchanged only after confirmation or fail closed.
- Files over 256 MiB are uninspected; metadata parsing is bounded in-memory, never decompresses. Metadata inside payloads, subtitles, visible text or pixels is unchanged; display-critical data is retained.
- Removing metadata can invalidate embedded signatures (PNG `dSIG`, C2PA/JUMBF dropped); UI does not validate signatures. Stripping does not replace reviewing whether visible/audible content is private.
