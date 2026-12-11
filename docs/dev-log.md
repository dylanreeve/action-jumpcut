# Dev Log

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
