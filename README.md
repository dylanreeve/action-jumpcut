# jumpcut

A lightweight command-line tool that scans a lightweight **proxy video** exported from DaVinci Resolve alongside the timeline's **FCP 7 XML** (`xmeml`), detects sections of interest (e.g., horses jumping in a showjumping arena), and writes a trimmed DaVinci Resolve XML timeline pointing back to the original full-resolution source files.

The primary use case is extracting highlights from long recordings of fixed cameras such as GoPros mounted within an event arena or other situation where useful action is relatively sparse within the larger recording.

It has been designed and tested within a DaVinci Resolve workflow as an intermediate step in dailies/rushes processing, allowing for only useful sections to be rendered into proxies for offline editing, but may be applicable in other workflows.

The software can also be used to create markers that can be applied to a sequence within your NLE, without cutting or otherwise changing the original footage.

## Workflow

1. In DaVinci Resolve, create a timeline with all the clips you want to analyze (e.g. all the recording from a single GoPro card).
2. Export the timeline as **FCP 7 XML** (`File -> Export -> Timeline...` -> `.xml`).
3. Render a lightweight proxy video of that timeline (recommended: **`640x360` H.264 MP4 at ~1Mb/s**, matching the timeline frame rate, audio disabled).
4. Run `jumpcut`:
   ```powershell
   # Windows
   .\jumpcut.cmd "examples\261129_GP1.mp4"
   ```
   ```bash
   # macOS / Linux
   ./jumpcut.sh "examples/261129_GP1.mp4"
   ```
   _(If the Timeline XML has the same filename stem and sits beside the MP4 it will be automatically found, otherwise provide the XML filename as a second argument. Several videos can be processed at once — see "Processing multiple videos" below.)_
5. Import the generated `<filename>_highlights_t<threshold>.xml` back into DaVinci Resolve (`File -> Import -> Timeline...`). All cuts link directly to the original 4K 50fps clips with realtime 25fps playback, linked stereo audio, and `Jump N` peak-motion markers preserved.

## Features

- **Responsive progress feedback**: Displays a live progress bar, percentage, decode speed, ETA, and live count of detected events while scanning.
- **Automatic analysis caching**: Saves `<filename>.analysis.json` (with file size, modification time, sample rate, and ROI metadata) and automatically reuses it on subsequent runs so you can re-tune `--threshold`, `--sensitivity`, `--pre`, or `--post` in <1 second. Pass `--reanalyze` to force a fresh video scan.
- **Threshold-tagged timelines & filenames**: Default sequence title (`"<name> - Highlights (t=5.5)"`) and output XML (`<timeline>_highlights_t5.5.xml`) include the active motion threshold for easy comparison in Resolve.
- **Cut-aware motion detection**: Automatically resets the background model at every clip cut in the XML so hard cuts between recordings never trigger false-positive spikes.
- **Rate-preserving XML slicing**: Keeps `<clipitem>` edit points in the project frame rate (e.g. `25fps`) while retaining `<file>` source rates (e.g. `50fps`) so the re-imported highlights timeline will match the original timeline's playback speed.

## Requirements

- **Node.js** 20+ (download from https://nodejs.org — no install step needed beyond that)
- **FFmpeg & FFprobe** — automatically discovered from `PATH`, `FFMPEG_PATH`/`FFPROBE_PATH`, or common per-platform locations.

Supported on **Windows** (and experimentally on **macOS**, and **Linux**)

## Getting Started (no npm install)

`jumpcut` is distributed as a plain zip — there is nothing to install and no npm commands to learn.

1. Download a build of **Node.js 20+** for your OS from https://nodejs.org and make sure `node` is on your `PATH`.
2. Download a build of **FFmpeg** for your OS (e.g. https://ffmpeg.org/download.html) and make sure `ffmpeg` and `ffprobe` are on your `PATH` (jumpcut also checks common install locations automatically).
3. Download and unzip the `jumpcut` release.
4. Run the wrapper for your platform from inside the unzipped folder:
   - **Windows**: `jumpcut.cmd`
   - **macOS / Linux**: `./jumpcut.sh` (run `chmod +x jumpcut.sh` if necessary to make the command executable)

## Command Reference

### Usage

```powershell
jumpcut.cmd <proxy-video> [timeline.xml] [options]
jumpcut.cmd <proxy-video>... [options]
jumpcut.cmd --from-analysis <analysis.json> [options]
```

### Arguments

| Argument         | Description                                                                                                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<proxy-video>`  | Rendered proxy video from DaVinci Resolve (e.g. 640x360 MP4). Standard wildcards (`*`, `?`, `[...]`) are supported, e.g. `*.mp4`. Each matching video is processed independently with its auto-matched `<proxy>.xml` timeline beside it. |
| `[timeline.xml]` | Exported Resolve FCP 7 XML timeline (auto-matches `<proxy>.xml` if omitted). Single-file use only.                                                                                                                                       |

### Options

| Flag               | Alias | Description                                                                                                                                                                                                 | Default                                  |
| ------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `--timeline`       | `-t`  | Path to exported Resolve FCP 7 XML timeline                                                                                                                                                                 | auto-matched                             |
| `--output`         | `-o`  | Output XML path                                                                                                                                                                                             | `<timeline>_highlights_t<threshold>.xml` |
| `--name`           | `-n`  | Output sequence name in Resolve                                                                                                                                                                             | `"<name> - Highlights (t=<threshold>)"`  |
| `--pre`            |       | Buffer before each action event (seconds)                                                                                                                                                                   | `3.0`                                    |
| `--post`           |       | Buffer after each action event (seconds)                                                                                                                                                                    | `2.0`                                    |
| `--sensitivity`    | `-s`  | Preset: `low` \| `medium` \| `high`                                                                                                                                                                         | `medium`                                 |
| `--threshold`      |       | Custom trigger score (overrides sensitivity trigger)                                                                                                                                                        | from sensitivity                         |
| `--min-duration`   |       | Minimum active motion duration to keep (seconds)                                                                                                                                                            | `0.4`                                    |
| `--merge-gap`      |       | Merge motion bursts closer than this gap (seconds)                                                                                                                                                          | `3.0`                                    |
| `--gap`            |       | Empty gap inserted between separate events on timeline (seconds)                                                                                                                                            | `0`                                      |
| `--sample-fps`     |       | Frames per second to analyze in proxy                                                                                                                                                                       | `4`                                      |
| `--keyframes`      |       | Decode proxy keyframes only                                                                                                                                                                                 | `false`                                  |
| `--hwaccel`        |       | FFmpeg hardware decode: `none` \| `auto` \| platform name (Windows: `d3d11va`, `cuda`; macOS: `videotoolbox`; Linux: `vaapi`)                                                                               | `none`                                   |
| `--roi`            |       | Normalized detection area 0..1 where 0.5 is the center of frame (e.g. `0.1,0.2,0.8,0.8`)                                                                                                                    | full frame                               |
| `--no-markers`     |       | Omit peak-motion timeline markers from output XML                                                                                                                                                           | `false`                                  |
| `--markers-only`   |       | Emit only peak-motion markers (no clip slicing): `resolve` (default) writes a Resolve EDL marker list; `avid` writes an Avid tab-separated text file; `xml` writes a Resolve FCP 7 XML marker-only timeline | `resolve`                                |
| `--markers-offset` |       | Offset applied to marker timecodes on output: `HH:MM:SS:FF`, `+HH:MM:SS:FF`, `-HH:MM:SS:FF` (timecode offset) or a frame count (e.g. `-90000`)                                                              | `0`                                      |
| `--reanalyze`      |       | Ignore cached `<proxy>.analysis.json` and re-scan proxy video                                                                                                                                               | `false`                                  |
| `--save-analysis`  |       | Override path where motion analysis JSON cache is saved                                                                                                                                                     | `<proxy>.analysis.json`                  |
| `--from-analysis`  |       | Re-segment & export XML from a specific analysis JSON file                                                                                                                                                  | —                                        |
| `--export-stills`  |       | Save JPEG thumbnail from proxy at each event's peak frame                                                                                                                                                   | —                                        |
| `--dry-run`        |       | Print detected sections without writing output XML file                                                                                                                                                     | `false`                                  |
| `--verbose`        | `-v`  | Print each detected event as it is found (default: summary only)                                                                                                                                            | `off`                                    |
| `--ffmpeg`         |       | Path to ffmpeg executable                                                                                                                                                                                   | auto-detected                            |
| `--ffprobe`        |       | Path to ffprobe executable                                                                                                                                                                                  | auto-detected                            |
| `--help`           | `-h`  | Show help message                                                                                                                                                                                           | —                                        |

### Processing multiple videos

Several proxy videos can be processed in one run, including with standard wildcards. Each video is handled independently with its own auto-matched `<proxy>.xml` timeline, its own analysis cache, and its own output `<timeline>_highlights_t<threshold>.xml`:

```powershell
# Process every MP4 in the folder, each with its own 261129_GP1-style XML beside it
jumpcut *.mp4
# macOS/Linux: ./jumpcut.sh *.mp4

# List every detected event per file (summary-only by default)
jumpcut *.mp4 --verbose

# Re-tune the threshold across all matching videos without writing XML
jumpcut *.mp4 --threshold 20 --dry-run
```

`--timeline`, `--output`, `--save-analysis`, and `--from-analysis` apply to a single file only; omit them (or use `--verbose`) when processing several videos at once. With several videos, `--export-stills` prefixes each thumbnail with the video stem so names do not collide.

### Markers-only output

`--markers-only` emits only the detected peak-motion markers and skips clip slicing entirely. Three output formats are supported:

- `--markers-only` (or `--markers-only resolve`) — writes a Resolve-formatted EDL marker list (`.edl`), the default format.
- `--markers-only avid` — writes an Avid-style tab-separated text file matching Avid's marker export format.
- `--markers-only xml` — writes a Resolve FCP 7 XML marker-only timeline.

`--markers-only` can run without a timeline XML. When no `<proxy>.xml` is found (and none is given via `--timeline` or a positional argument), the proxy file is treated as a single clip. This is useful for quickly generating marker lists from a proxy video alone.

`--markers-offset <tc|frames>` applies a timecode or frame-count offset to every marker's timeline position before output. Accepts `HH:MM:SS:FF`, `+HH:MM:SS:FF`, `-HH:MM:SS:FF` (timecode offset) or a frame count (e.g. `-90000`). Useful when the proxy video's timecode doesn't match the source timeline's timecode.

The marker is placed at each event's peak frame, and the comment records the peak motion score. `--markers-only` implies markers are on, so it cannot be combined with `--no-markers`. Use `--output` to override the default output path, and `--dry-run` to preview without writing.

```powershell
# Resolve EDL marker list (default format, with timeline)
.\jumpcut.cmd "examples\261129_GP1.mp4" "examples\261129_GP1.xml" --markers-only
# writes 261129_GP1_markers.edl (Resolve marker EDL format)

# Resolve EDL marker list (without timeline; rate/duration derived from proxy)
.\jumpcut.cmd "examples\261129_GP1.mp4" --markers-only
# writes 261129_GP1_markers.edl (Resolve marker EDL format)

# Resolve FCP 7 XML marker-only timeline
.\jumpcut.cmd "examples\261129_GP1.mp4" "examples\261129_GP1.xml" --markers-only xml
# writes 261129_GP1_markers.xml

# Avid tab-separated marker text (without timeline)
.\jumpcut.cmd "examples\261129_GP1.mp4" --markers-only avid -o markers.txt

# Avid markers with a +1 hour timecode offset
.\jumpcut.cmd "examples\261129_GP1.mp4" --markers-only avid --markers-offset +01:00:00:00 -o markers_offset.txt

# Avid markers with a -90000 frame offset
.\jumpcut.cmd "examples\261129_GP1.mp4" --markers-only avid --markers-offset -90000 -o markers_offset.txt
```

### Sensitivity Presets

| Preset   | Trigger Score | Sustain Score | Pixel Threshold |
| -------- | ------------- | ------------- | --------------- |
| `low`    | 10.0          | 4.5           | 18              |
| `medium` | 5.5           | 2.5           | 18              |
| `high`   | 3             | 1.4           | 18              |

## Common Commands

Examples below use the Windows wrapper (`jumpcut.cmd`). On macOS/Linux, use `./jumpcut.sh` with the same arguments (forward slashes in paths).

```powershell
# Initial scan (uses 261129_GP1.xml located with the video file, writes 261129_GP1.analysis.json and 261129_GP1_highlights_t5.5.xml)
.\jumpcut.cmd "examples\261129_GP1.mp4"
# macOS/Linux: ./jumpcut.sh "examples/261129_GP1.mp4"

# Instant re-tuning (auto-reuses 261129_GP1.analysis.json -> writes 261129_GP1_highlights_t20.xml) with longer pre- and post-roll margins.
.\jumpcut.cmd "examples\261129_GP1.mp4" --threshold 20 --pre 5 --post 10

# Force a fresh scan of the proxy video
.\jumpcut.cmd "examples\261129_GP1.mp4" "examples\261129_GP1.xml" --reanalyze

# Use high sensitivity preset with custom output
.\jumpcut.cmd "examples\261129_GP1.mp4" --sensitivity high -o my_highlights.xml

# Analyze only a region of interest (center 80% of frame)
.\jumpcut.cmd "examples\261129_GP1.mp4" --roi 0.1,0.1,0.8,0.8

# Export peak thumbnails for review
.\jumpcut.cmd "examples\261129_GP1.mp4" --export-stills ./stills

# Preview detected events without writing XML
.\jumpcut.cmd "examples\261129_GP1.mp4" --dry-run

# Process every proxy video in a folder at once (each with its auto-matched .xml)
jumpcut *.mp4 --verbose
# macOS/Linux: ./jumpcut.sh *.mp4 --verbose

# Re-segment from a cached analysis with different threshold
.\jumpcut.cmd --from-analysis "examples\261129_GP1.analysis.json" --threshold 15

# Use hardware acceleration (Windows with NVIDIA GPU: --hwaccel cuda; macOS: --hwaccel auto; Linux: --hwaccel vaapi)
.\jumpcut.cmd "examples\261129_GP1.mp4" --hwaccel cuda
```

## AI Development

This tool has been developed with the manual use of AI development tools. Code has been manually reviewed and tested, but is still largely AI-generated.
