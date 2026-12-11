# Proxy Video + Resolve Timeline XML Workflow Plan

## Overview
`jumpcut` focuses on a single, fast workflow:
1. In DaVinci Resolve, place source GoPro clips (e.g. 4K 50fps HEVC) onto a timeline (e.g. 25fps project rate playing 50fps at realtime).
2. Export the timeline as **FCP 7 XML** (`xmeml`, e.g. `261129_GP1.xml`) and render a lightweight **proxy video** (`261129_GP1.mp4`, recommended `640x360` H.264 without audio).
3. Run `jumpcut <proxy.mp4> <timeline.xml>` to detect motion events on the proxy and output a trimmed FCP 7 XML pointing back to the original 4K source clips.

## Key Design Details

### 1. Cut-Aware Motion Detection (`src/detector.mjs`)
- Read exact clip boundaries (`start` / `end` frames) from the input Resolve XML and convert them to proxy timestamps (`frame / sequenceFps`).
- Reset `MotionAnalyzer` background/previous frame state at every clip boundary so hard cuts between recordings never trigger false-positive motion spikes.
- Support `--pre` / `--post` buffers, hysteresis thresholding (`low` / `medium` / `high` or `--threshold`), `--min-duration`, `--merge-gap`, and `--roi`.
- Support `--save-analysis` / `--from-analysis` JSON cache for instant threshold/buffer re-tuning without re-decoding the proxy video.

### 2. Resolve FCP 7 XML Parser & Slicer (`src/xml.mjs`, `src/xmeml.mjs`)
- Parse Resolve's `xmeml` (v4/v5) cleanly into an in-memory XML tree:
  - Sequence `<rate>` (`timebase`, `ntsc`), `<duration>`, `<timecode>`, and `<video><format>`.
  - Full `<file id="...">` registry (preserving `pathurl`, 50fps `<rate>`, `<duration>`, `<timecode>`, `<reel>`, and `<media>`).
  - Video `<track>` `<clipitem>`s and linked stereo `<audio><track>` `<clipitem>`s.
- Preserve Resolve's rate separation:
  - Sequence and `<clipitem>` stay in project/timeline rate (e.g. `25fps`), while `<file>` retains source rate (`50fps`), maintaining realtime 50fps-in-25fps playback on re-import.
- For each detected `[startSec, endSec]` event (converted to timeline frames `[startFrame, endFrame]`):
  - Intersect against enabled video `<clipitem>`s and their linked audio `<clipitem>`s.
  - Compute exact trimmed `<in>` / `<out>` frames (`origIn + offsetInClip`) and contiguous output `<start>` / `<end>` frames.
  - Emit each `<file id="...">` definition once on first use and `<file id="..."/>` thereafter.
  - Emit unique `clipitem` IDs with updated `<link>` references and optional `<marker>`s (`Jump 1`, `Jump 2`, ...).

### 3. CLI & Cleanup
- Remove obsolete native GoPro folder / `.LRV` discovery (`src/discovery.mjs`).
- Accept `jumpcut <proxy.mp4> [timeline.xml] [options]` (auto-matching `<proxyStem>.xml` when omitted, or explicit `--timeline <file.xml>`).
- Support `--export-stills <dir>` from the proxy MP4 at each detected peak timestamp for rapid visual verification.
