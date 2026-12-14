# Dev Log

## 2026-12-14 — `--markers-only` option + Avid-style marker output

**Goal:** Let `jumpcut` emit only peak-motion markers (no clip slicing) behind `--markers-only`, writing either a Resolve FCP 7 XML marker-only timeline (`resolve`, default) or an Avid tab-separated text file (`avid`). Also added `--markers-offset` to shift marker timecodes on output.

### Changes (`src/cli.mjs`)
- Added `--markers-only [resolve|avid]` to `parseArgs` (defaults to `resolve` when the flag is given bare). `--markers-only avid` selects the Avid text emitter. Invalid values and the `--no-markers` combination are rejected with clear parse errors.
- Added `--markers-offset <tc|frames>` to `parseArgs`: `HH:MM:SS:FF`, `+HH:MM:SS:FF`, `-HH:MM:SS:FF` (timecode offset) or a frame count (e.g. `-90000`). The raw string is stored and parsed in `processOne` once the timeline's timebase is known.
- Added `defaultMarkersOutputPath(timelinePath, explicitOutput, format)`: `<stem>_markers.xml` for `resolve`, `<stem>_markers.txt` for `avid`; `--output` overrides.
- Added a markers-only branch in `processOne`: after motion segmentation, when `--markers-only` is set it emits markers via `src/markers.mjs`, writes the markers file (respecting `--dry-run`), and skips `sliceResolveXml`/clip slicing entirely. `--verbose` still lists detected events; `--from-analysis` and multiple proxies work unchanged.

### New file (`src/markers.mjs`)
- `emitMarkers(events, parsedTimeline, format, offsetFrames)` → `{ text, extension }`. `offsetFrames` is applied to every marker's timeline position before formatting (clamped at 0).
  - `resolve`: FCP 7 XML `<xmeml><sequence>` with `<name>`, `<duration>`, `<rate>`, an empty `<media><video><track>`, and one `<marker>` per event at its peak frame (NDF timecode via `formatTimecode`). Sequence name ends ` - Markers`. No clipitems.
  - `avid`: tab-separated `USERNAME<TAB>TIMECODE<TAB>TRACK<TAB>COLOUR<TAB>MARKER COMMENT<TAB>MARKER DURATION<TAB>MARKER NAME<TAB>COLOUR` lines (8 columns), matching Avid's marker export format. Defaults: Username=`Jumpcut`, Track=`V1`, Colour=`Cyan`, Marker duration=`0`, Marker Name=`Motion N`, Marker Comment=`Peak motion score: X.X`.
- `parseMarkerOffset(offsetStr, timebase)` → frame offset (may be negative). Parses timecode offsets (`HH:MM:SS:FF`, `+HH:MM:SS:FF`, `-HH:MM:SS:FF`) and frame-count offsets (`+N`, `-N`, `N`).

### Tests (`test/markers.test.mjs`)
- Unit: `--markers-only` parsing (default resolve, explicit resolve/avid, invalid value, `--no-markers` exclusion); `parseMarkerOffset` (timecode/frame-count parsing, invalid values); `emitMarkers` resolve XML structure (markers present, no clipitems, round-trips through `parseResolveXml`, peak-frame placement); `emitMarkers` avid-txt 8 columns, sorting, timecode format; `defaultMarkersOutputPath`.
- CLI e2e (cache-based, no ffmpeg): markers-only resolve writes `_markers.xml`; markers-only avid writes `_markers.txt`; markers-only avid with `--markers-offset` shifts timecodes; `--dry-run` writes nothing; `--no-markers --markers-only` rejected.

`npm test`: all new marker tests pass (29/30; the single `expandGlobs` failure is pre-existing and unrelated — the `examples/` folder ships 3 `*_highlights_t*.xml` files while that test expects 4).

### Docs (`README.md`)
- `--markers-only` and `--markers-offset` rows added to the options table.
- "Markers-only output" section updated with corrected Avid 8-column format and `--markers-offset` examples.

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
