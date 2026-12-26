# Local metadata stripping

All inspection and rewriting happens in `web/src/workers/analyze.worker.js` inside the host browser. No file bytes leave the device for analysis. Source `File` objects are never modified; a separate sanitized `Blob` is created and sent.

## Policies

Per file the host has a policy select:

- **Strip sensitive metadata** (default): allowlist rebuild; deterministic categories below.
- **Keep all metadata**: sends the untouched original byte-for-byte. Survives malformed supported files (explicit user choice) and unsupported formats.
- **Custom…**: same allowlist rebuild but the host chooses which categories are stripped. Unchecking a category keeps matching, individually parsed fields.

Global controls: default policy for newly added files and Apply to all. Changing file/policy state invalidates the current waiting link and creates a fresh one after analysis.

Categories and order (`CATEGORIES` in `web/src/strip/report.js` is the single source of truth):

| id | UI label | Examples |
|---|---|---|
| `location` | Location / GPS | GPS IFD, location text keyword, XMP location |
| `device` | Device identifiers | Make, Model, lens, serials, owner camera fields, unique ID, host computer |
| `dates` | Dates & times | EXIF date/time fields, PNG tIME, date/time text |
| `author` | Author / owner | Artist, Copyright, XP author, CameraOwnerName, author text |
| `software` | Software | Software, ProcessingSoftware, software/generator text |
| `embedded` | Comments & embedded data | descriptions, UserComment, XP comments/keywords, PNG comment/other text |

The UI is English/German; report entry IDs (for example `exif.gps`, `png.text.author`, `webp.unknown`) are translated via `meta.*` keys.

## Safety rule: mixed containers drop whenever any stripping is active

Some containers can hide values from every category. With **any** stripping policy (`strip` or `custom`, even with all categories unchecked), these are always dropped and reported as removed:

- XMP packets (JPEG APP1 XMP, PNG `iTXt` XMP, WebP `XMP `) and Extended XMP.
- IPTC/Photoshop application data (JPEG APP13, EXIF IPTC/Photoshop tags, PNG unknown chunks, WebP unknown chunks).
- EXIF MakerNote, embedded thumbnail IFD, all unknown/unclassified EXIF tags.
- Unknown JPEG APPn segments (except JFIF APP0, ICC APP2, Adobe APP14).
- Unknown PNG ancillary chunks. Unknown PNG **critical** chunks cause fail-closed (`png_unknown_critical`).
- Unknown WebP chunks; EXIF/XMP without VP8X causes fail-closed (`webp_metadata_without_vp8x`).

Known sensitive fields inside EXIF are still kept/dropped individually so “strip GPS but keep phone model” works. A JPEG COM comment is treated as mixed and dropped whenever stripping is active; EXIF UserComment follows the `embedded` category.

## Format behavior

### JPEG (`web/src/strip/jpeg.js`, `exif.js`)

- Structural marker segments and entropy-coded scan bytes are copied verbatim; stuffed `FF 00` and restart markers inside scans are handled. Trailing bytes after EOI, invalid markers/lengths fail closed.
- Always kept: JFIF APP0, ICC profile APP2 (`ICC_PROFILE\0`), Adobe APP14, coding segments (DQT/DHT/SOF/SOS/…). JFIF thumbnail APP0 JFXX follows `embedded`.
- EXIF APP1 (`Exif\0\0` + TIFF): TIFF parser supports both little- and big-endian files, IFD0, Exif IFD, GPS IFD, Interop IFD, bounds/entry limits (256 per IFD, ≤1 MiB), out-of-line values, and byte-for-byte value copies. Rebuild uses a fresh allowlist, removes pointers to empty IFDs, drops the next-IFD thumbnail chain, and re-serialises offsets with 4-byte alignment. Tag classes:
  - `device`: Make, Model, HostComputer, LensMake, LensModel, LensSerialNumber, BodySerialNumber, ImageUniqueID.
  - `software`: Software, ProcessingSoftware.
  - `dates`: DateTime, DateTimeOriginal, DateTimeDigitized, OffsetTime*, SubSecTime*.
  - `author`: Artist, Copyright, XPAuthor, CameraOwnerName.
  - `location`: entire GPS IFD (all tags) — kept only when `location` is not stripped.
  - `embedded`: ImageDescription, UserComment, XPTitle, XPComment, XPKeywords, XPSubject.
  - Technical allowlist (kept on rebuild): orientation, resolution units, YCbCr settings, ICC tag, common exposure/capture/scene settings, and Interop index/version. Unknown tags are always removed on rebuild.
  - MakerNote and thumbnail IFD are always removed when stripping is active.
  - Technical-only EXIF remains; unclassified data never survives.
- Multiple EXIF segments are processed independently; XMP segments and other APP1 are dropped; comments and all other APPn dropped when stripping active. Output re-checks JPEG segment length limits; errors fail closed.
- Analysis (`Keep all`) reports sensitive and mixed fields but returns the original bytes.

### PNG (`web/src/strip/png.js`)

- Validates signature, chunk bounds (≤64 MiB each), chunk-type letters, CRCs, first IHDR, presence of IDAT, final IEND, no trailing data.
- Always kept: critical chunks (IHDR, PLTE, IDAT, IEND) and display chunks iCCP, sRGB, gAMA, cHRM, cICP, mDCv, cLLi, sBIT, bKGD, hIST, tRNS, pHYs, APNG acTL/fcTL/fdAT, sPLT, sTER, oFFs, sCAL, pCAL.
- Text (`tEXt`, `zTXt`, `iTXt`): keyword (Latin-1, 1–80 bytes, before first NUL) is classified; compressed text is never decompressed (avoids decompression bombs). Rules:
  - `XML:com.adobe.xmp` → mixed XMP, always dropped when stripping.
  - keyword containing gps/location/latitude/longitude → `location`; time/date → `dates`; starting with author/artist/copyright/creator/owner/byline/credit/contact/email → `author`; software/generator/processing/application → `software`; everything else → `embedded`.
  - Entry id is `png.text.<category>` or `xmp`.
- `eXIf`: TIFF payload (optional `Exif\0\0` prefix is preserved) goes through the shared EXIF allowlist and is rebuilt as a new chunk; the original prefix form is retained.
- `tIME` → `dates` (`png.time`, 7 bytes required).
- `dSIG` signatures are always removed when stripping (any edit invalidates them).
- Unknown ancillary chunks are always removed and reported as `png.unknown`; unknown critical chunks fail closed.

### WebP (`web/src/strip/webp.js`)

- Validates RIFF/WEBP header, RIFF length, even-length padding byte zero, chunk bounds, VP8X first/unique/10 bytes, image presence (VP8/VP8L or animation).
- Always kept: VP8, VP8L, ALPH, ICCP, ANIM, ANMF.
- EXIF (`EXIF` chunk, optional `Exif\0\0` prefix preserved): shared EXIF allowlist and rebuild.
- XMP (`XMP `): always dropped when stripping. Unknown chunks: always dropped. Both reported.
- VP8X flags: XMP flag cleared; EXIF flag set iff EXIF chunk is present. ICC/alpha/animation flags left untouched.
- Rebuilds RIFF length and chunk padding. EXIF/XMP without VP8X fails closed in strip mode.

## Failure behavior

| Situation | Strip / Custom | Keep all |
|---|---|---|
| Supported, parsed | Sanitized Blob; findings list with Removed/Kept chips | Original File; findings all Kept |
| Supported, malformed | Error row; link not offered until fixed, removed, or Keep all chosen. Error code mapped via `app.error.*` | Explicit Keep all returns original File; row notes metadata could not be parsed; findings empty |
| Unsupported format | Link not offered until host ticks acknowledgement; row says sent unchanged | Original sent; no acknowledgement needed |
| Supported >256 MiB (inspection cap) | Treated as uninspected: acknowledgement required | Original sent |
| Read failure | Error row; Keep all fallback allowed | Original (if readable) |

Unsupported and malformed files are never silently presented as sanitized. The host can always see exactly what will be sent before the link is offered.

## Report and UI

- `entries`: `{id, category, removed, count}` aggregated by entry ID/category/action. UI shows translated label, optional `×count`, and Removed (green) / Kept (amber) chip.
- `notes`: codes rendered via `app.note.*`: `exifAllowlist`, `extensionMismatch`, `noSensitiveFound`, `malformedKept`, `readFailedKept`, `unsupported`, `tooLarge`.
- Format detection is content-based from magic bytes, not extension. Detected format vs extension mismatch adds `extensionMismatch`; processing uses detected format.
- File names are always sanitized by the shared canonical `sanitizeFilename` before analysis/report/download; the source file on disk is never renamed.

## Out of scope / known limits

- Only JPEG, PNG, and WebP are inspected. PDF, Office/ZIP, audio/video, HEIC, AVIF, TIFF files, and archives are transmitted unchanged after explicit confirmation.
- Granular XMP/IPTC preservation is not implemented; whole containers are dropped when any stripping is active.
- Unknown EXIF tags, MakerNotes, and thumbnails are never preserved in partial mode.
- Text keyword classification is heuristic; unclassified text is dropped under `embedded`.
- Supported files over 256 MiB are not inspected.
- Removing metadata can invalidate embedded signatures (dSIG always dropped; C2PA/JUMBF APP11 segments are treated as unknown JPEG APPn and dropped when stripping). The UI warns via removed entries but does not separately validate signatures.
- Metadata stripping is not a substitute for reviewing whether the image content itself reveals private information.
