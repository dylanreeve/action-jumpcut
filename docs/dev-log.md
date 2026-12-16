# Dev Log

## 2026-12-16 — `--markers-only` format restructuring (resolve = EDL default)

**Goal:** Change `--markers-only` default output from Resolve FCP 7 XML to Resolve EDL, and add `xml` as an explicit format option for FCP7 XML output.

### Changes (`src/cli.mjs`)
- `--markers-only [resolve|avid|xml]`: `resolve` (default) now emits a Resolve EDL marker list; `avid` emits Avid tab-separated text; `xml` emits Resolve FCP 7 XML marker-only timeline.
- Invalid values and the `--no-markers` combination are rejected with clear parse errors.
- Updated `defaultMarkersOutputPath`: resolve → `<stem>_markers.edl`, avid → `<stem>_markers.txt`, xml → `<stem>_markers.xml`; `--output` overrides.

### Changes (`src/markers.mjs`)
- `emitMarkers(events, parsedTimeline, format, offsetFrames)` → `{ text, extension }`. `offsetFrames` is applied to every marker's timeline position before formatting (clamped at 0).
  - `resolve` (default): Resolve EDL format matching `examples/resolve-markers.edl` — `TITLE:`, `FCM: NON-DROP FRAME`, per-event entries with timecodes and `|C:<color>`, `|M:<name>`, `|D:1` tags. Extension: `.edl`.
  - `avid`: tab-separated `USERNAME<TAB>TIMECODE<TAB>TRACK<TAB>COLOUR<TAB>MARKER COMMENT<TAB>MARKER DURATION<TAB>MARKER NAME<TAB>COLOUR` lines (8 columns). Extension: `.txt`.
  - `xml`: Resolve FCP 7 XML marker-only timeline (`<xmeml><sequence>` + `<marker>` elements, no clipitems). Extension: `.xml`.
- `parseMarkerOffset(offsetStr, timebase)` → frame offset (may be negative). Parses timecode offsets (`HH:MM:SS:FF`, `+HH:MM:SS:FF`, `-HH:MM:SS:FF`) and frame-count offsets (`+N`, `-N`, `N`).

### Tests (`test/markers.test.mjs`)
- Unit: `--markers-only` parsing (default resolve, explicit resolve/avid/xml, invalid value, `--no-markers` exclusion); `parseMarkerOffset`; `emitMarkers` for all three formats (EDL structure, EDL peak-frame placement, avid-txt 8 columns, xml XML structure and round-trip); `defaultMarkersOutputPath`.
- CLI e2e (cache-based, no ffmpeg): markers-only resolve writes `_markers.edl`; markers-only xml writes `_markers.xml`; markers-only avid writes `_markers.txt`; markers-only avid with `--markers-offset` shifts timecodes; `--dry-run` writes nothing; `--no-markers --markers-only` rejected.

`npm test`: all new marker tests pass (32/33; the single `expandGlobs` failure is pre-existing and unrelated — the `examples/` folder ships 3 `*_highlights_t*.xml` files while that test expects 4).

### Docs (`README.md`)
- `--markers-only` row updated in options table to document all three formats.
- "Markers-only output" section updated with EDL (default), avid, and xml format descriptions and examples.

## 2026-12-14 — `--markers-only` option + Avid-style marker output

## 2026-12-12 — Multiple-file wildcard support + `--verbose` event listing

**Goal:** Make `jumpcut` accept multiple proxy videos via standard filesystem wildcards (`*`, `?`, `[...]`, `**`), and make the per-event `=== Detected Sections of Interest ===` listing opt-in behind `--verbose`/`-v`.

### Changes (`src/cli.mjs`)
- Added `--verbose` / `-v` to `parseArgs` (defaults to `false`) and documented it in the help text.
- Added `expandGlobs(pattern)`: cross-platform wildcard expansion (cmd.exe does not expand globs, so this runs in Node on every platform). Supports `*`, `?`, `[...]`, and `**`; literal paths pass through; unmatched wildcards throw a clear error. Exported for testing.
- Added `buildFilePairs(opts)`: partitions positional inputs into proxies vs `.xml` timelines, expands wildcards, and pairs each proxy with its own timeline — explicit `--timeline`/positional XML for single-file use, otherwise auto-matched `<proxy>.xml` beside the video. `--timeline`, `--output`, `--save-analysis`, and `--from-analysis` are rejected with multiple proxies (single-file only).
- Rewrote `runCli` to loop over `(proxy, timeline)` pairs via a new per-file `processOne()` (analysis cache reuse, motion detection, slicing, XML output all unchanged per file). Fails fast on the first error.
- `--export-stills` now prefixes thumbnail names with the video stem when processing multiple files, avoiding collisions.
- The `=== Detected Sections of Interest ===` per-event listing is now printed only when `--verbose` is given; the summary line and per-file progress remain on by default.

### Tests (`test/cli.test.mjs`)
- `parseArgs recognizes --verbose / -v`
- `getHelpText documents --verbose and wildcard usage`
- `expandGlobs passes through literal paths and expands wildcards`
- `runCli processes multiple proxy videos with auto-matched timelines` (cache-based, no ffmpeg needed)
- `runCli lists detected events only when --verbose is given`

`npm test`: 15/15 passing.

### Docs (`README.md`)
- Usage shows `jumpcut <proxy-video>... [options]` wildcard form.
- `<proxy-video>` argument documents wildcard support; `[timeline.xml]` marked single-file only.
- `--verbose | -v` row added to the options table.
- New "Processing multiple videos" section with examples; Common Commands gained a `jumpcut *.mp4 --verbose` example.

### Notes
- `jumpcut.cmd` passes `%*` through literally, so `*.mp4` arrives unexpanded on cmd.exe — Node-side expansion covers that. PowerShell/bash expand wildcards before Node sees them, and literal existing paths pass through `expandGlobs` unchanged.
- No `--from-analysis` combination with multiple inputs (re-segmenting one analysis JSON is inherently single-file).
