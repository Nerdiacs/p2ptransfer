# web/src/strip
Synchronous, DOM-free metadata parsers/sanitizers used by the analysis worker and Node tests. Exact behavior: `docs/metadata-stripping.md`; report categories: `report.js` (`CATEGORIES`) are the single source.
- `report.js`: `CATEGORIES`, `newReport`, `addEntry` (aggregates by id+category+removed), `addNote`, `mergeReport`. Entry IDs map to `meta.*` i18n keys; note codes map to `app.note.*`.
- `util.js`: bounds-checked endian/varint/string/slice/concat helpers; throw stable lowercase error codes.
- `tags.js`: shared tag-key classification/reporting for audio/video/comment metadata.
- `index.js`: content-based `detectFormat` (magic bytes/brands/subtypes), extension table (`extensionMatches`), `MAX_INSPECT_BYTES=256 MiB`, `processFormat(bytes, format, stripBool)` dispatching all sanitizers through the processor map. Extension never chooses a sanitizer.
- `exif.js`: strict TIFF/EXIF parser + allowlist rewriter used by JPEG/PNG/WebP. Boolean `strip`: false returns original bytes after analysis; true rebuilds IFD0/Exif with technical tags only (GPS/GPS IFD, sensitive fields, MakerNote/thumbnail/unknown/IPTC/XMP dropped). Malformed throws `exif_malformed`.
- `jpeg.js`: marker/scan parser preserving structural/JFIF/ICC/Adobe segments; drops COM/XMP/IPTC/unknown APPn/JFXX when stripping; EXIF via `processTiff`; malformed `jpeg_malformed`.
- `png.js`: validates signature/chunk bounds/CRCs/IHDR/IDAT/IEND; keeps critical+display chunks; drops text/eXIf/time/signature/unknown ancillary; unknown critical fails closed `png_unknown_critical`.
- `webp.js`: validates RIFF/WEBP/padding/VP8X/image; keeps VP8/VP8L/ALPH/ICCP/ANIM/ANMF; rebuilds EXIF, drops XMP/unknown, syncs VP8X flags; metadata without VP8X fails closed.
- `gif.js`: validates header/descriptors/sub-blocks/trailer; drops comments/XMP/plain-text/unknown app extensions; keeps image/GCE/loop/ICC.
- `tiff.js`: classic TIFF/DNG file rewriter (II/MM magic 42, IFD chains, SubIFDs, strip/tile payload compaction); drops metadata pointers/IFDs, previews, MakerNote, DNG sensitive/original-file/preview/digest tags, descriptive and unknown tags (unrecognized private tags fail closed `tiff_unsupported`); preserves known structural/DNG-technical tags and payloads. BigTIFF/malformed fail closed.
- `heif.js`: HEIF/AVIF ISOBMFF sanitizer; removes Exif/XMP/mime/URI/thumbnail items, rebuilds iinf/iref/iloc and compacts mdat/idat; unknown top/meta boxes, multiple mdat, construction methods != 0/1 or external refs fail closed.
- `mp3.js`: removes leading/trailing ID3v2, ID3v1/1.1, APEv2, Lyrics3; validates MPEG frame sync; preserves audio frames; bounded tag-frame reporting.
- `wav.js`: RIFF/RF64 WAVE chunk parser/rebuilder; drops LIST/INFO, bext, iXML, axml/XMP, ID3, unknown; keeps structural/audio chunks and fixes sizes/padding.
- `aiff.js`: AIFF/AIFC FORM chunks; drops NAME/AUTH/ANNO/COMT/copyright/ID3/XMP/unknown; keeps COMM/SSND/FVER/MARK/INST.
- `flac.js`: native FLAC metadata blocks; keeps STREAMINFO/SEEKTABLE, drops comments/picture/application/cuesheet/padding/unknown, fixes last-block flag, preserves frames.
- `ogg.js`: single logical stream Vorbis/Opus/Theora/FLAC-in-Ogg; rebuilds comment headers (strips vendor/comments/pictures; FLAC header counts/flags), repaginates header pages with CRC/sequence updates, preserves audio pages/granules, renumbers tail when needed; multiplexed/chained/unknown codec/CRC/mixed header-audio page fail closed.
- `mp4.js`: progressive MP4/M4A ISOBMFF; drops udta/meta/uuid/XMP-metadata atoms/free/skip/wide, zeroes mvhd/tkhd/mdhd dates, rewrites stco/co64 offsets when mdat moves; preserves codec/sample data; fragmented/encrypted/chapter/timed-metadata tracks fail closed.
- `mkv.js`: EBML Matroska/WebM; drops Tags/Attachments/Chapters, Info title/date/file names, blanks MuxingApp/WritingApp, drops Track Name and invalidated SeekHead/Cues/Void/CRC; preserves Clusters; malformed/unknown-size non-segment fails closed.
- `avi.js`: RIFF AVI/AVIX; drops INFO lists/IDIT/strn/strd/XMP/ID3/unknown; preserves headers/format/movi/idx1; rebuilds sizes.
- Any parser change needs independent fixture tests (strip, keep, idempotence, malformed/fail-closed) in `web/tests/strip.test.mjs` with builders in `web/tests/fixtures.mjs`/`web/tests/media-fixtures.mjs`, and updates here + metadata/threat-model docs. Never loosen allowlists or send malformed output; never import DOM/worker globals into this folder.

- Parser work budgets: `heif.js` iloc validates field widths, caps total extents and rejects zero-width extent fields before iteration so tiny crafted HEIF files fail closed; tests include `buildHeifIlocBomb`. Keep equivalent count/progress bounds when extending any parser.
