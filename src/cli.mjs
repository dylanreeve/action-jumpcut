import fs from "node:fs/promises";
import path from "node:path";
import {
  LiveEventCounter,
  MotionAnalyzer,
  SENSITIVITY_PRESETS,
  parseRoi,
  segmentMotion,
} from "./detector.mjs";
import {
  IS_WINDOWS,
  extractThumbnail,
  formatTimecode,
  probeVideo,
  resolveFfmpegTools,
  streamGrayFrames,
} from "./ffmpeg.mjs";
import { parseResolveXml, sliceResolveXml } from "./xmeml.mjs";
import { emitMarkers, parseMarkerOffset } from "./markers.mjs";

export function formatDuration(seconds) {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}h${String(m).padStart(2, "0")}m${sec.toFixed(1).padStart(4, "0")}s`;
  }
  if (m > 0) {
    return `${m}m${sec.toFixed(1).padStart(4, "0")}s`;
  }
  return `${sec.toFixed(1)}s`;
}

export function formatThresholdTag(threshold) {
  return Number(threshold.toFixed(2)).toString();
}

export function getHelpText() {
  return `jumpcut - Extract action highlights using a Resolve proxy video + exported XML timeline

Usage:
  jumpcut <proxy-video> [timeline.xml] [options]
  jumpcut <proxy-video>... [options]        (wildcards supported, e.g. *.mp4; each video is processed with its own auto-matched <proxy>.xml timeline)
  jumpcut --from-analysis <analysis.json> [options]

Arguments:
  <proxy-video>               Rendered proxy video from DaVinci Resolve (e.g. 640x360 MP4). Standard wildcards (*, ?, [...]) are supported; each matching video is processed independently with the XML timeline beside it (<proxy>.xml).
  [timeline.xml]              Exported Resolve FCP 7 XML timeline (auto-matches <proxy>.xml if omitted). Single-file use only.

Options:
  -t, --timeline <file>       Path to exported Resolve FCP 7 XML timeline
  -o, --output <file>         Output XML path (default: <timeline>_highlights_t<threshold>.xml). Single-file use only.
  -n, --name <name>           Output sequence name in Resolve (default: "<name> - Highlights (t=<threshold>)")
  --pre <seconds>             Buffer before each action event (default: 3.0)
  --post <seconds>            Buffer after each action event (default: 2.0)
  -s, --sensitivity <level>       Preset: low | medium | high (default: medium)
  --threshold <number>        Custom trigger score (overrides sensitivity trigger)
  --min-duration <seconds>    Minimum active motion duration to keep (default: 0.4)
  --merge-gap <seconds>       Merge motion bursts closer than this gap (default: 3.0)
  --gap <seconds>             Empty gap inserted between separate events on timeline (default: 0)
  --sample-fps <fps>          Frames per second to analyze in proxy (default: 4)
  --keyframes                 Decode proxy keyframes only
  --hwaccel <mode>            FFmpeg hardware decode: none | auto | d3d11va | cuda (default: none)
  --roi <x,y,w,h>             Normalized detection area 0..1 (e.g. 0.1,0.2,0.8,0.8)
  --no-markers                Omit peak-motion timeline markers from the output XML
  --markers-only [resolve|avid|xml] Emit only peak-motion markers (no clip slicing):
                                resolve (default) writes a Resolve EDL marker list;
                                avid writes an Avid tab-separated text file;
                                xml writes a Resolve FCP 7 XML marker-only timeline.
                                Runs without a timeline XML; rate/duration derived
                                from the proxy via ffprobe.
  --markers-offset <tc|frames>  Offset applied to marker timecodes on output:
                                HH:MM:SS:FF, +HH:MM:SS:FF, -HH:MM:SS:FF
                                (timecode offset) or a frame count (e.g. -90000)
  --reanalyze                 Ignore cached <proxy>.analysis.json and re-scan the proxy video
  --save-analysis <file>      Override path where the motion analysis JSON cache is saved. Single-file use only.
  --from-analysis <file>      Re-segment & export XML from a specific analysis JSON file. Single-file use only.
  --export-stills <dir>       Save a JPEG thumbnail from the proxy at each event's peak frame
  --dry-run                   Print detected sections without writing the output XML file
  --verbose                   Print each detected event as it is found (default: summary only)
  -v                          Alias for --verbose
  --ffmpeg <path>             Path to ffmpeg executable
  --ffprobe <path>            Path to ffprobe executable
  -h, --help                  Show this help message

Multiple files:
  When several proxy videos are given (including wildcards), each is processed
  independently: its own analysis cache (<proxy>.analysis.json), its own
  auto-matched <proxy>.xml timeline, and its own output
  <timeline>_highlights_t<threshold>.xml. With several videos, --export-stills thumbnails are prefixed with the video stem so names do not collide.
`;
}

/**
 * Parse CLI arguments.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    inputs: [],
    timeline: null,
    output: null,
    name: null,
    pre: 3.0,
    post: 2.0,
    sensitivity: "medium",
    threshold: null,
    minDuration: 0.4,
    mergeGap: 3.0,
    gap: 0,
    sampleFps: 4,
    keyframesOnly: false,
    hwaccel: "none",
    roi: null,
    includeMarkers: true,
    markersOnly: false,
    markersFormat: "resolve",
    markersOffset: null,
    reanalyze: false,
    saveAnalysis: null,
    fromAnalysis: null,
    exportStills: null,
    dryRun: false,
    ffmpegPath: null,
    ffprobePath: null,
    help: false,
    verbose: false,
  };

  function requireValue(i, flag) {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  }

  function parseNumber(val, flag, min = 0) {
    const n = Number.parseFloat(val);
    if (!Number.isFinite(n) || n < min) {
      throw new Error(
        `Invalid value for ${flag}: "${val}" (expected number >= ${min})`,
      );
    }
    return n;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--keyframes") {
      opts.keyframesOnly = true;
    } else if (arg === "--no-markers") {
      opts.includeMarkers = false;
    } else if (arg === "--markers-only") {
      opts.markersOnly = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        const val = argv[i + 1].toLowerCase();
        if (val === "resolve" || val === "avid" || val === "xml") {
          opts.markersFormat = val;
          i += 1;
        } else {
          throw new Error(
            `Invalid value for --markers-only: "${argv[i + 1]}" (expected resolve, avid, or xml).`,
          );
        }
      }
    } else if (arg === "--markers-offset") {
      opts.markersOffset = requireValue(i, arg);
      i += 1;
    } else if (arg === "--reanalyze") {
      opts.reanalyze = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--verbose" || arg === "-v") {
      opts.verbose = true;
    } else if (arg === "-t" || arg === "--timeline") {
      opts.timeline = requireValue(i, arg);
      i += 1;
    } else if (arg === "-o" || arg === "--output") {
      opts.output = requireValue(i, arg);
      i += 1;
    } else if (arg === "-n" || arg === "--name") {
      opts.name = requireValue(i, arg);
      i += 1;
    } else if (arg === "--pre") {
      opts.pre = parseNumber(requireValue(i, arg), arg, 0);
      i += 1;
    } else if (arg === "--post") {
      opts.post = parseNumber(requireValue(i, arg), arg, 0);
      i += 1;
    } else if (arg === "-s" || arg === "--sensitivity") {
      const val = requireValue(i, arg).toLowerCase();
      if (!SENSITIVITY_PRESETS[val]) {
        throw new Error(
          `Invalid --sensitivity "${val}". Choose low, medium, or high.`,
        );
      }
      opts.sensitivity = val;
      i += 1;
    } else if (arg === "--threshold") {
      opts.threshold = parseNumber(requireValue(i, arg), arg, 0.1);
      i += 1;
    } else if (arg === "--min-duration") {
      opts.minDuration = parseNumber(requireValue(i, arg), arg, 0);
      i += 1;
    } else if (arg === "--merge-gap") {
      opts.mergeGap = parseNumber(requireValue(i, arg), arg, 0);
      i += 1;
    } else if (arg === "--gap") {
      opts.gap = parseNumber(requireValue(i, arg), arg, 0);
      i += 1;
    } else if (arg === "--sample-fps") {
      opts.sampleFps = parseNumber(requireValue(i, arg), arg, 0.2);
      i += 1;
    } else if (arg === "--hwaccel") {
      opts.hwaccel = requireValue(i, arg);
      i += 1;
    } else if (arg === "--roi") {
      opts.roi = parseRoi(requireValue(i, arg));
      i += 1;
    } else if (arg === "--save-analysis") {
      opts.saveAnalysis = requireValue(i, arg);
      i += 1;
    } else if (arg === "--from-analysis") {
      opts.fromAnalysis = requireValue(i, arg);
      i += 1;
    } else if (arg === "--export-stills") {
      opts.exportStills = requireValue(i, arg);
      i += 1;
    } else if (arg === "--ffmpeg") {
      opts.ffmpegPath = requireValue(i, arg);
      i += 1;
    } else if (arg === "--ffprobe") {
      opts.ffprobePath = requireValue(i, arg);
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.inputs.push(arg);
    }
  }

  if (opts.markersOnly && !opts.includeMarkers) {
    throw new Error(
      "--markers-only cannot be combined with --no-markers.",
    );
  }

  return opts;
}

function parseGoProStem(name) {
  const stem = path.basename(name, path.extname(name));
  const modern = /^G([HXLSP])(\d{2})(\d{4,})$/i.exec(stem);
  if (modern) {
    return {
      isGoPro: true,
      chapter: Number.parseInt(modern[2], 10),
      clipId: modern[3],
    };
  }
  const gopr = /^GOPR(\d{4,})$/i.exec(stem);
  if (gopr) {
    return { isGoPro: true, chapter: 0, clipId: gopr[1] };
  }
  const gp = /^GP(\d{2})(\d{4,})$/i.exec(stem);
  if (gp) {
    return {
      isGoPro: true,
      chapter: Number.parseInt(gp[1], 10),
      clipId: gp[2],
    };
  }
  return { isGoPro: false, chapter: 0, clipId: stem };
}

function areConsecutiveChapters(prevClip, nextClip) {
  if (!prevClip || !nextClip) return false;
  if (Math.abs(nextClip.startFrame - prevClip.endFrame) > 1) return false;
  const a = parseGoProStem(prevClip.name);
  const b = parseGoProStem(nextClip.name);
  return (
    a.isGoPro &&
    b.isGoPro &&
    a.clipId === b.clipId &&
    b.chapter === a.chapter + 1
  );
}

function buildContinuousSpans(clipSummaries, totalDurationSec) {
  if (!clipSummaries || clipSummaries.length === 0) {
    return [{ startSec: 0, endSec: totalDurationSec }];
  }

  const spans = [];
  let current = {
    startSec: clipSummaries[0].startSec,
    endSec: clipSummaries[0].endSec,
    lastClip: clipSummaries[0],
  };

  for (let i = 1; i < clipSummaries.length; i += 1) {
    const clip = clipSummaries[i];
    if (areConsecutiveChapters(current.lastClip, clip)) {
      current.endSec = Math.max(current.endSec, clip.endSec);
      current.lastClip = clip;
    } else {
      spans.push({ startSec: current.startSec, endSec: current.endSec });
      current = {
        startSec: clip.startSec,
        endSec: clip.endSec,
        lastClip: clip,
      };
    }
  }
  spans.push({ startSec: current.startSec, endSec: current.endSec });
  return spans;
}

async function resolveProxyAndTimelinePaths(opts) {
  if (opts.inputs.length === 0) {
    throw new Error("Missing <proxy-video> argument.");
  }

  let proxyPath = null;
  let timelinePath = opts.timeline ? path.resolve(opts.timeline) : null;

  for (const inp of opts.inputs) {
    const resolved = path.resolve(inp);
    const ext = path.extname(resolved).toLowerCase();
    if (ext === ".xml" && !timelinePath) {
      timelinePath = resolved;
    } else if (!proxyPath) {
      proxyPath = resolved;
    } else if (!timelinePath) {
      timelinePath = resolved;
    } else {
      throw new Error(`Unexpected extra positional argument: ${inp}`);
    }
  }

  if (!proxyPath) {
    throw new Error("Missing <proxy-video> file path.");
  }

  if (!timelinePath) {
    const dir = path.dirname(proxyPath);
    const stem = path.basename(proxyPath, path.extname(proxyPath));
    const autoXml = path.join(dir, `${stem}.xml`);
    try {
      const st = await fs.stat(autoXml);
      if (st.isFile()) {
        timelinePath = autoXml;
      }
    } catch {
      // Auto-match not found
    }
  }

  if (!timelinePath) {
    throw new Error(
      `Could not find matching XML timeline for "${path.basename(proxyPath)}". Pass it explicitly: jumpcut <proxy.mp4> <timeline.xml>`,
    );
  }

  return { proxyPath, timelinePath };
}

export function defaultCachePath(proxyPath) {
  const dir = path.dirname(proxyPath);
  const stem = path.basename(proxyPath, path.extname(proxyPath));
  return path.join(dir, `${stem}.analysis.json`);
}

export function defaultOutputPath(timelinePath, explicitOutput, thresholdTag) {
  if (explicitOutput) return path.resolve(explicitOutput);
  const dir = path.dirname(timelinePath);
  const stem = path.basename(timelinePath, path.extname(timelinePath));
  return path.join(dir, `${stem}_highlights_t${thresholdTag}.xml`);
}

export function defaultMarkersOutputPath(timelinePath, proxyPath, explicitOutput, format) {
  if (explicitOutput) return path.resolve(explicitOutput);
  const basePath = timelinePath || proxyPath;
  const dir = path.dirname(basePath);
  const stem = path.basename(basePath, path.extname(basePath));
  const ext = format === "avid" ? ".txt" : format === "xml" ? ".xml" : ".edl";
  return path.join(dir, `${stem}_markers${ext}`);
}

function sameRoi(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) < 1e-4 &&
    Math.abs(a.y - b.y) < 1e-4 &&
    Math.abs(a.w - b.w) < 1e-4 &&
    Math.abs(a.h - b.h) < 1e-4
  );
}

/**
 * Check if a cached analysis JSON matches the current proxy file and analysis settings.
 */
async function tryLoadValidCache(cachePath, proxyStat, opts) {
  let raw;
  try {
    raw = await fs.readFile(cachePath, "utf8");
  } catch {
    return { hit: false, reason: null };
  }

  let cached;
  try {
    cached = JSON.parse(raw);
  } catch {
    return { hit: false, reason: "invalid JSON" };
  }

  if (!Array.isArray(cached.samples)) {
    return { hit: false, reason: "missing samples" };
  }

  if (
    typeof cached.proxySize === "number" &&
    cached.proxySize !== proxyStat.size
  ) {
    return { hit: false, reason: "proxy file size changed" };
  }
  if (
    typeof cached.proxyMtimeMs === "number" &&
    Math.abs(cached.proxyMtimeMs - proxyStat.mtimeMs) > 50
  ) {
    return { hit: false, reason: "proxy modification time changed" };
  }
  if (
    typeof cached.sampleFps === "number" &&
    cached.sampleFps !== opts.sampleFps
  ) {
    return {
      hit: false,
      reason: `sample-fps changed (${cached.sampleFps} -> ${opts.sampleFps})`,
    };
  }
  if (
    typeof cached.keyframesOnly === "boolean" &&
    cached.keyframesOnly !== opts.keyframesOnly
  ) {
    return { hit: false, reason: "keyframes mode changed" };
  }
  if (cached.roi !== undefined && !sameRoi(cached.roi, opts.roi)) {
    return { hit: false, reason: "ROI changed" };
  }

  return { hit: true, cached };
}

function renderProgressBar(fraction, width = 20) {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

/**
 * Execute the CLI pipeline.
 *
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
const GLOB_MAGIC = /[*?[]/;

/**
 * Escape a string for literal insertion into a regular expression.
 *
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Convert a single path-segment glob pattern (*, ?, [...]) to a RegExp.
 * `**` is handled by the caller and is not a valid segment here.
 *
 * @param {string} seg
 * @returns {RegExp}
 */
function segmentPatternToRegex(seg) {
  let re = "";
  let i = 0;
  while (i < seg.length) {
    const c = seg[i];
    if (c === "*") {
      re += "[^/\\\\]*";
      i += 1;
    } else if (c === "?") {
      re += "[^/\\\\]";
      i += 1;
    } else if (c === "[") {
      const close = seg.indexOf("]", i + 1);
      if (close === -1) {
        re += "\\[";
        i += 1;
      } else {
        re += seg.slice(i, close + 1);
        i = close + 1;
      }
    } else {
      re += escapeRegExp(c);
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Expand standard filesystem wildcards (*, ?, [...], **) in a single path pattern.
 *
 * Literal paths without wildcards pass through unchanged (the caller reports a
 * clear error if the file is missing). A wildcard pattern that matches nothing
 * throws. Results are absolute, de-duplicated, and sorted.
 *
 * @param {string} pattern
 * @returns {Promise<string[]>}
 */
export async function expandGlobs(pattern) {
  const resolved = path.resolve(pattern);
  const segs = resolved.split(/[/\\]/).filter((s) => s.length > 0);

  const magicIdx = segs.findIndex((s) => GLOB_MAGIC.test(s));
  if (magicIdx === -1) {
    return [resolved];
  }

  const restSegs = segs.slice(magicIdx);
  const matches = [];

  async function collectAllFiles(dir, out) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectAllFiles(full, out);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }

  async function matchDir(dir, segs, i) {
    if (i === segs.length) return;
    const head = segs[i];
    const rest = segs.slice(i + 1);
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    if (head === "**") {
      if (rest.length === 0) {
        await collectAllFiles(dir, matches);
        return;
      }
      for (const entry of entries) {
        if (
          rest.length === 1 &&
          entry.isFile() &&
          segmentPatternToRegex(rest[0]).test(entry.name)
        ) {
          matches.push(path.join(dir, entry.name));
        }
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await matchDir(path.join(dir, entry.name), segs, i);
        }
      }
      return;
    }

    const re = segmentPatternToRegex(head);
    for (const entry of entries) {
      if (!re.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (rest.length === 0) {
        if (entry.isFile()) matches.push(full);
      } else if (entry.isDirectory()) {
        await matchDir(full, rest, 0);
      }
    }
  }

  const rootDir =
    magicIdx === 0
      ? path.parse(resolved).root || "."
      : path.join(...segs.slice(0, magicIdx));
  await matchDir(rootDir, restSegs, 0);

  const unique = [...new Set(matches)].sort();
  if (unique.length === 0) {
    throw new Error(`No files matched wildcard: ${pattern}`);
  }
  return unique;
}

/**
 * Resolve positional inputs into independent (proxy, timeline) pairs.
 *
 * Wildcards are expanded. Every proxy is paired with its own timeline: an
 * explicit --timeline / positional .xml (single-file use only), or the
 * auto-matched <proxy>.xml beside the video. Returns one pair per proxy.
 *
 * @param {object} opts
 * @returns {Promise<Array<{ proxyPath: string | null, timelinePath: string | null, fromAnalysis: boolean, analysisPath?: string }>>}
 */
async function buildFilePairs(opts) {
  let proxies = [];
  let timelines = [];
  for (const inp of opts.inputs) {
    const resolved = path.resolve(inp);
    const ext = path.extname(resolved).toLowerCase();
    if (ext === ".xml") {
      timelines.push(resolved);
    } else {
      proxies.push(resolved);
    }
  }

  proxies = (await Promise.all(proxies.map(expandGlobs))).flat();
  timelines = (await Promise.all(timelines.map(expandGlobs))).flat();

  if (timelines.length > 1) {
    throw new Error("Multiple timeline XML files given; specify only one.");
  }

  if (opts.fromAnalysis) {
    if (proxies.length > 0 || timelines.length > 0) {
      throw new Error("--from-analysis cannot be combined with input files.");
    }
    return [
      {
        proxyPath: null,
        timelinePath: null,
        fromAnalysis: true,
        analysisPath: path.resolve(opts.fromAnalysis),
      },
    ];
  }

  if (proxies.length === 0) {
    throw new Error("Missing <proxy-video> file path.");
  }

  if (opts.saveAnalysis && proxies.length > 1) {
    throw new Error(
      "--save-analysis can only be used with a single proxy video.",
    );
  }
  if (opts.output && proxies.length > 1) {
    throw new Error("--output can only be used with a single proxy video.");
  }

  let explicitTimeline = null;
  if (opts.timeline) {
    if (timelines.length > 0) {
      throw new Error(
        "Specify the timeline only once (--timeline or a positional .xml), not both.",
      );
    }
    if (proxies.length > 1) {
      throw new Error("--timeline can only be used with a single proxy video.");
    }
    explicitTimeline = path.resolve(opts.timeline);
  }
  if (timelines.length > 0) {
    if (proxies.length > 1) {
      throw new Error(
        "A positional timeline XML can only be used with a single proxy video.",
      );
    }
    explicitTimeline = timelines[0];
  }

  const pairs = [];
  for (const proxy of proxies) {
    let timelinePath = explicitTimeline;
    if (!timelinePath) {
      const dir = path.dirname(proxy);
      const stem = path.basename(proxy, path.extname(proxy));
      const autoXml = path.join(dir, `${stem}.xml`);
      try {
        const st = await fs.stat(autoXml);
        if (st.isFile()) {
          timelinePath = autoXml;
        }
      } catch {
        // Auto-match not found
      }
    }
    if (!timelinePath) {
      if (opts.markersOnly) {
        // Markers-only mode can run without a timeline XML; the proxy file
        // is treated as a single clip with rate/duration derived via ffprobe.
        timelinePath = null;
      } else {
        throw new Error(
          `Could not find matching XML timeline for "${path.basename(proxy)}". Pass it explicitly: jumpcut <proxy.mp4> <timeline.xml>`,
        );
      }
    }
    pairs.push({ proxyPath: proxy, timelinePath, fromAnalysis: false });
  }
  return pairs;
}

/**
 * Run the full detection + export pipeline for one proxy video + timeline pair.
 *
 * @param {object} opts
 * @param {{ proxyPath: string | null, timelinePath: string | null, fromAnalysis: boolean, analysisPath?: string }} pair
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} io
 * @param {boolean} multi - true when several videos are being processed in one run
 * @returns {Promise<number>}
 */
async function processOne(opts, pair, io, multi) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  let { proxyPath, timelinePath } = pair;
  const { fromAnalysis, analysisPath } = pair;

  const preset = SENSITIVITY_PRESETS[opts.sensitivity];
  const triggerScore = opts.threshold ?? preset.triggerScore;
  const sustainScore =
    opts.threshold !== null ? triggerScore * 0.45 : preset.sustainScore;
  const thresholdTag = formatThresholdTag(triggerScore);

  let parsedTimeline = null;
  let proxyDurationSec = 0;
  let samples = [];
  let ffmpegPath = null;

  if (fromAnalysis) {
    const raw = await fs.readFile(analysisPath, "utf8");
    const cached = JSON.parse(raw);
    if (!Array.isArray(cached.samples) || !cached.timelinePath) {
      throw new Error(`Invalid analysis JSON file: ${analysisPath}`);
    }
    timelinePath = cached.timelinePath;
    const timelineXmlText = await fs.readFile(timelinePath, "utf8");
    parsedTimeline = parseResolveXml(timelineXmlText);
    proxyDurationSec =
      cached.proxyDurationSec ||
      parsedTimeline.sequenceDurationFrames /
        parsedTimeline.sequenceRate.exactFps;
    samples = cached.samples;
    out.write(
      `Loaded ${samples.length} motion sample(s) from ${analysisPath} (timeline: ${path.basename(timelinePath)})\n`,
    );
  } else {
    const proxyStat = await fs.stat(proxyPath);
    let needAnalysis = true;
    let cachePath;

    if (timelinePath === null) {
      // Markers-only without a timeline XML: treat the proxy as a single clip
      // with a virtual timeline derived from ffprobe.
      if (!opts.markersOnly) {
        throw new Error(
          "A timeline XML is required unless --markers-only is used.",
        );
      }
      const tools = await resolveFfmpegTools({
        ffmpegPath: opts.ffmpegPath,
        ffprobePath: opts.ffprobePath,
      });
      ffmpegPath = tools.ffmpegPath;
      const proxyProbe = await probeVideo(tools.ffprobePath, proxyPath);
      proxyDurationSec = proxyProbe.durationSec;
      const seqFps = proxyProbe.fps;
      parsedTimeline = {
        sequenceName: path.basename(proxyPath, path.extname(proxyPath)),
        sequenceDurationFrames: Math.round(proxyDurationSec * seqFps),
        sequenceRate: { timebase: Math.round(seqFps), exactFps: seqFps },
        cutBoundariesSec: [],
        clipSummaries: [],
      };
      out.write(
        `Proxy:    ${path.basename(proxyPath)} (${proxyProbe.width}x${proxyProbe.height} @ ${proxyProbe.fps.toFixed(2).replace(/\.00$/, "")}fps, ${formatDuration(proxyDurationSec)})\n`,
      );
      out.write(
        `Timeline: "${parsedTimeline.sequenceName}" (no timeline XML; derived from proxy, ${formatDuration(proxyDurationSec)} @ ${parsedTimeline.sequenceRate.exactFps}fps)\n`,
      );
      samples = [];
      cachePath = opts.saveAnalysis
        ? path.resolve(opts.saveAnalysis)
        : defaultCachePath(proxyPath);

      if (!opts.reanalyze) {
        const cacheCheck = await tryLoadValidCache(cachePath, proxyStat, opts);
        if (cacheCheck.hit) {
          needAnalysis = false;
          samples = cacheCheck.cached.samples;
          proxyDurationSec =
            cacheCheck.cached.proxyDurationSec ||
            parsedTimeline.sequenceDurationFrames /
              parsedTimeline.sequenceRate.exactFps;
          out.write(
            `Timeline: "${parsedTimeline.sequenceName}" (no timeline XML; derived from proxy, ${formatDuration(proxyDurationSec)} @ ${parsedTimeline.sequenceRate.exactFps}fps)\n`,
          );
          out.write(
            `Using cached analysis: ${cachePath} (${samples.length} samples; pass --reanalyze to re-scan)\n`,
          );
        } else if (cacheCheck.reason) {
          out.write(
            `Existing cache ignored (${cacheCheck.reason}); re-analyzing proxy.\n`,
          );
        }
      }
    } else {
      const timelineXmlText = await fs.readFile(timelinePath, "utf8");
      parsedTimeline = parseResolveXml(timelineXmlText);

      const timelineDurationSec =
        parsedTimeline.sequenceDurationFrames /
        parsedTimeline.sequenceRate.exactFps;

      const cachePath = opts.saveAnalysis
        ? path.resolve(opts.saveAnalysis)
        : defaultCachePath(proxyPath);

      let reusedCache = false;
      if (!opts.reanalyze) {
        const cacheCheck = await tryLoadValidCache(cachePath, proxyStat, opts);
        if (cacheCheck.hit) {
          reusedCache = true;
          needAnalysis = false;
          samples = cacheCheck.cached.samples;
          proxyDurationSec =
            cacheCheck.cached.proxyDurationSec || timelineDurationSec;
          out.write(
            `Timeline: "${parsedTimeline.sequenceName}" (${parsedTimeline.clipSummaries.length} clip(s), ${formatDuration(timelineDurationSec)} @ ${parsedTimeline.sequenceRate.exactFps}fps)\n`,
          );
          out.write(
            `Using cached analysis: ${cachePath} (${samples.length} samples; pass --reanalyze to re-scan)\n`,
          );
        } else if (cacheCheck.reason) {
          out.write(
            `Existing cache ignored (${cacheCheck.reason}); re-analyzing proxy.\n`,
          );
        }
      }

      if (needAnalysis) {
        const tools = await resolveFfmpegTools({
          ffmpegPath: opts.ffmpegPath,
          ffprobePath: opts.ffprobePath,
        });
        ffmpegPath = tools.ffmpegPath;

        const proxyProbe = await probeVideo(tools.ffprobePath, proxyPath);
        proxyDurationSec = proxyProbe.durationSec;

        out.write(
          `Timeline: "${parsedTimeline.sequenceName}" (${parsedTimeline.clipSummaries.length} clip(s), ${formatDuration(timelineDurationSec)} @ ${parsedTimeline.sequenceRate.exactFps}fps)\n`,
        );
        out.write(
          `Proxy:    ${path.basename(proxyPath)} (${proxyProbe.width}x${proxyProbe.height} @ ${proxyProbe.fps.toFixed(2).replace(/\.00$/, "")}fps, ${formatDuration(proxyDurationSec)})\n`,
        );

        if (Math.abs(proxyDurationSec - timelineDurationSec) > 2.0) {
          err.write(
            `Warning: Proxy duration (${formatDuration(proxyDurationSec)}) differs from timeline XML duration (${formatDuration(timelineDurationSec)}).\n`,
          );
        }

        const analysisW = 320;
        const analysisH = 180;
        out.write(
          `Analyzing at ${opts.keyframesOnly ? "keyframes-only" : `${opts.sampleFps} fps`} (${analysisW}x${analysisH}), sensitivity=${opts.sensitivity} (trigger=${thresholdTag}, sustain=${formatThresholdTag(sustainScore)})...\n`,
        );

        const analyzer = new MotionAnalyzer({
          width: analysisW,
          height: analysisH,
          pixelThreshold: preset.pixelThreshold,
          roi: opts.roi,
        });
        const liveCounter = new LiveEventCounter({
          triggerScore,
          sustainScore,
          mergeGapSec: opts.mergeGap,
        });

        const cutBoundaries = parsedTimeline.cutBoundariesSec;
        let nextCutIdx = 0;
        const t0 = Date.now();
        const isTty = Boolean(out.isTTY);
        let lastReportMs = t0;
        let lastLineLen = 0;

        const formatStatus = (ts, elapsedSec, liveEvents) => {
          const frac =
            proxyDurationSec > 0 ? Math.min(1, ts / proxyDurationSec) : 0;
          const pct = (frac * 100).toFixed(1).padStart(5);
          const speed = elapsedSec > 0.2 ? ts / elapsedSec : 0;
          const etaSec =
            speed > 0 ? Math.max(0, (proxyDurationSec - ts) / speed) : 0;
          const bar = renderProgressBar(frac);
          return (
            `${bar} ${pct}% | ${formatDuration(ts)} / ${formatDuration(proxyDurationSec)}` +
            ` | ${speed.toFixed(1)}x | ETA ${formatDuration(etaSec)} | events: ${liveEvents}`
          );
        };

        const { ptsTimes } = await streamGrayFrames(
          ffmpegPath,
          proxyPath,
          {
            sampleFps: opts.sampleFps,
            width: analysisW,
            height: analysisH,
            keyframesOnly: opts.keyframesOnly,
            hwaccel: opts.hwaccel,
            durationSec: proxyDurationSec,
          },
          ({ data, timestampSec }) => {
            while (
              nextCutIdx < cutBoundaries.length &&
              timestampSec >= cutBoundaries[nextCutIdx]
            ) {
              analyzer.reset();
              liveCounter.resetBoundary();
              nextCutIdx += 1;
            }
            const metrics = analyzer.processFrame(data);
            const liveEvents = liveCounter.update(timestampSec, metrics.score);
            samples.push({
              timestampSec,
              score: metrics.score,
              globalPct: metrics.globalPct,
              clusterPct: metrics.clusterPct,
            });

            const now = Date.now();
            const intervalMs = isTty ? 400 : 5000;
            if (now - lastReportMs >= intervalMs) {
              lastReportMs = now;
              const status = formatStatus(
                timestampSec,
                (now - t0) / 1000,
                liveEvents,
              );
              if (isTty) {
                const padded = status.padEnd(lastLineLen);
                lastLineLen = status.length;
                out.write(`\r${padded}`);
              } else {
                out.write(`  ${status}\n`);
              }
            }
          },
        );

        if (ptsTimes && ptsTimes.length > 0) {
          for (let i = 0; i < Math.min(samples.length, ptsTimes.length); i += 1) {
            samples[i].timestampSec = ptsTimes[i];
          }
        }

        const elapsedSec = (Date.now() - t0) / 1000;
        const speedMult = elapsedSec > 0 ? proxyDurationSec / elapsedSec : 0;
        if (isTty) {
          const doneLine = formatStatus(
            proxyDurationSec,
            elapsedSec,
            liveCounter.count,
          );
          out.write(`\r${doneLine.padEnd(lastLineLen)}\n`);
        }
        out.write(
          `Decoded & analyzed ${samples.length} sample frames in ${elapsedSec.toFixed(1)}s (${speedMult.toFixed(1)}x realtime)\n`,
        );

        await fs.mkdir(path.dirname(cachePath), { recursive: true });
        await fs.writeFile(
          cachePath,
          JSON.stringify(
            {
              version: 3,
              createdAt: new Date().toISOString(),
              proxyPath,
              proxySize: proxyStat.size,
              proxyMtimeMs: proxyStat.mtimeMs,
              timelinePath,
              proxyDurationSec,
              sampleFps: opts.sampleFps,
              keyframesOnly: opts.keyframesOnly,
              roi: opts.roi,
              samples,
            },
            null,
            2,
          ),
          "utf8",
        );
        out.write(`Saved analysis cache to ${cachePath}\n`);
      }
    }

    if (timelinePath === null && needAnalysis) {
      // For null timeline, we already probed in the null branch above.
      // ffmpegPath is set, proxyDurationSec is set, samples is empty.
      // Just need to run the analysis loop.
      const analysisW = 320;
      const analysisH = 180;
      out.write(
        `Analyzing at ${opts.keyframesOnly ? "keyframes-only" : `${opts.sampleFps} fps`} (${analysisW}x${analysisH}), sensitivity=${opts.sensitivity} (trigger=${thresholdTag}, sustain=${formatThresholdTag(sustainScore)})...\n`,
      );

      const analyzer = new MotionAnalyzer({
        width: analysisW,
        height: analysisH,
        pixelThreshold: preset.pixelThreshold,
        roi: opts.roi,
      });
      const liveCounter = new LiveEventCounter({
        triggerScore,
        sustainScore,
        mergeGapSec: opts.mergeGap,
      });

      const cutBoundaries = parsedTimeline.cutBoundariesSec;
      let nextCutIdx = 0;
      const t0 = Date.now();
      const isTty = Boolean(out.isTTY);
      let lastReportMs = t0;
      let lastLineLen = 0;

      const formatStatus = (ts, elapsedSec, liveEvents) => {
        const frac =
          proxyDurationSec > 0 ? Math.min(1, ts / proxyDurationSec) : 0;
        const pct = (frac * 100).toFixed(1).padStart(5);
        const speed = elapsedSec > 0.2 ? ts / elapsedSec : 0;
        const etaSec =
          speed > 0 ? Math.max(0, (proxyDurationSec - ts) / speed) : 0;
        const bar = renderProgressBar(frac);
        return (
          `${bar} ${pct}% | ${formatDuration(ts)} / ${formatDuration(proxyDurationSec)}` +
          ` | ${speed.toFixed(1)}x | ETA ${formatDuration(etaSec)} | events: ${liveEvents}`
        );
      };

      const { ptsTimes } = await streamGrayFrames(
        ffmpegPath,
        proxyPath,
        {
          sampleFps: opts.sampleFps,
          width: analysisW,
          height: analysisH,
          keyframesOnly: opts.keyframesOnly,
          hwaccel: opts.hwaccel,
          durationSec: proxyDurationSec,
        },
        ({ data, timestampSec }) => {
          while (
            nextCutIdx < cutBoundaries.length &&
            timestampSec >= cutBoundaries[nextCutIdx]
          ) {
            analyzer.reset();
            liveCounter.resetBoundary();
            nextCutIdx += 1;
          }
          const metrics = analyzer.processFrame(data);
          const liveEvents = liveCounter.update(timestampSec, metrics.score);
          samples.push({
            timestampSec,
            score: metrics.score,
            globalPct: metrics.globalPct,
            clusterPct: metrics.clusterPct,
          });

          const now = Date.now();
          const intervalMs = isTty ? 400 : 5000;
          if (now - lastReportMs >= intervalMs) {
            lastReportMs = now;
            const status = formatStatus(
              timestampSec,
              (now - t0) / 1000,
              liveEvents,
            );
            if (isTty) {
              const padded = status.padEnd(lastLineLen);
              lastLineLen = status.length;
              out.write(`\r${padded}`);
            } else {
              out.write(`  ${status}\n`);
            }
          }
        },
      );

      if (ptsTimes && ptsTimes.length > 0) {
        for (let i = 0; i < Math.min(samples.length, ptsTimes.length); i += 1) {
          samples[i].timestampSec = ptsTimes[i];
        }
      }

      const elapsedSec = (Date.now() - t0) / 1000;
      const speedMult = elapsedSec > 0 ? proxyDurationSec / elapsedSec : 0;
      if (isTty) {
        const doneLine = formatStatus(
          proxyDurationSec,
          elapsedSec,
          liveCounter.count,
        );
        out.write(`\r${doneLine.padEnd(lastLineLen)}\n`);
      }
      out.write(
        `Decoded & analyzed ${samples.length} sample frames in ${elapsedSec.toFixed(1)}s (${speedMult.toFixed(1)}x realtime)\n`,
      );

      if (cachePath) {
        await fs.mkdir(path.dirname(cachePath), { recursive: true });
        await fs.writeFile(
          cachePath,
          JSON.stringify(
            {
              version: 3,
              createdAt: new Date().toISOString(),
              proxyPath,
              proxySize: proxyStat.size,
              proxyMtimeMs: proxyStat.mtimeMs,
              timelinePath: null,
              proxyDurationSec,
              sampleFps: opts.sampleFps,
              keyframesOnly: opts.keyframesOnly,
              roi: opts.roi,
              samples,
            },
            null,
            2,
          ),
          "utf8",
        );
        out.write(`Saved analysis cache to ${cachePath}\n`);
      }
    }
  }

  const timelineDurationSec =
    parsedTimeline.sequenceDurationFrames /
    parsedTimeline.sequenceRate.exactFps;
  const spans = buildContinuousSpans(
    parsedTimeline.clipSummaries,
    timelineDurationSec,
  );
  const allEvents = [];

  for (const span of spans) {
    const spanSamples = samples
      .filter(
        (s) => s.timestampSec >= span.startSec && s.timestampSec < span.endSec,
      )
      .map((s) => ({
        ...s,
        timestampSec: s.timestampSec - span.startSec,
      }));

    const spanEvents = segmentMotion(spanSamples, {
      totalDurationSec: span.endSec - span.startSec,
      triggerScore,
      sustainScore,
      minDurationSec: opts.minDuration,
      mergeGapSec: opts.mergeGap,
      preBufferSec: opts.pre,
      postBufferSec: opts.post,
      keyframesOnly: opts.keyframesOnly,
    });

    for (const ev of spanEvents) {
      allEvents.push({
        startSec: span.startSec + ev.startSec,
        endSec: span.startSec + ev.endSec,
        peakSec: span.startSec + ev.peakSec,
        peakScore: ev.peakScore,
      });
    }
  }

  if (allEvents.length === 0) {
    out.write(
      `No events exceeded threshold (trigger=${thresholdTag}). Try --sensitivity high or lower --threshold.\n`,
    );
    return 0;
  }

  if (opts.markersOnly) {
    let offsetFrames = 0;
    if (typeof opts.markersOffset === "string") {
      offsetFrames = parseMarkerOffset(
        opts.markersOffset,
        parsedTimeline.sequenceRate.timebase,
      );
    }
    const { text, extension } = emitMarkers(
      allEvents,
      parsedTimeline,
      opts.markersFormat,
      offsetFrames,
    );
    const outputPath = defaultMarkersOutputPath(
      timelinePath,
      proxyPath,
      opts.output,
      opts.markersFormat,
    );

    if (opts.verbose) {
      out.write("\n=== Detected Sections of Interest ===\n");
      const seqFps = parsedTimeline.sequenceRate.exactFps;
      const tb = parsedTimeline.sequenceRate.timebase;
      for (let i = 0; i < allEvents.length; i += 1) {
        const ev = allEvents[i];
        const pSec = typeof ev.peakSec === "number" ? ev.peakSec : ev.startSec;
        let peakFrame = Math.max(0, Math.round(pSec * seqFps));
        peakFrame = Math.max(0, peakFrame + offsetFrames);
        const peakTc = formatTimecode(peakFrame, tb);
        out.write(
          `  #${String(i + 1).padStart(2, "0")} | peak=${peakTc} | score=${(
            ev.peakScore ?? 0
          ).toFixed(1)}\n`,
        );
      }
    }

    if (opts.dryRun) {
      out.write("Dry run enabled; markers file not written.\n");
      return 0;
    }

    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, text, "utf8");

    out.write(
      `\nWrote markers: ${outputPath}\n` +
        `Events marked: ${allEvents.length}\n`,
    );
    return 0;
  }

  const defaultSeqName = `${parsedTimeline.sequenceName} - Highlights (t=${thresholdTag})`;
  const result = sliceResolveXml(parsedTimeline, allEvents, {
    sequenceName: opts.name || defaultSeqName,
    gapSec: opts.gap,
    includeMarkers: opts.includeMarkers,
  });

  const tb = parsedTimeline.sequenceRate.timebase;
  const seqFps = parsedTimeline.sequenceRate.exactFps;

  if (opts.verbose) {
    out.write("\n=== Detected Sections of Interest ===\n");
    for (const s of result.slices) {
      const inTc = formatTimecode(s.inFrame, tb);
      const outTc = formatTimecode(s.outFrame, tb);
      const dur = formatDuration((s.endFrame - s.startFrame) / seqFps);
      out.write(
        `  #${String(s.eventNumber).padStart(2, "0")} | ${s.clipName} | ${inTc} -> ${outTc} (${dur}) | peak=${s.peakScore.toFixed(1)}\n`,
      );
    }
  }

  const totalKeptSec = result.timelineDurationFrames / seqFps;
  const keptPct =
    timelineDurationSec > 0 ? (totalKeptSec / timelineDurationSec) * 100 : 0;

  out.write(
    `\nSummary: ${allEvents.length} event(s) across ${result.clipCount} clip slice(s) | Kept ${formatDuration(totalKeptSec)} of ${formatDuration(timelineDurationSec)} (${keptPct.toFixed(1)}%)\n`,
  );

  if (opts.exportStills && proxyPath) {
    if (!ffmpegPath) {
      const tools = await resolveFfmpegTools({
        ffmpegPath: opts.ffmpegPath,
        ffprobePath: opts.ffprobePath,
      });
      ffmpegPath = tools.ffmpegPath;
    }
    const stillsDir = path.resolve(opts.exportStills);
    await fs.mkdir(stillsDir, { recursive: true });
    const stillPrefix = multi
      ? `${path.basename(proxyPath, path.extname(proxyPath))}_`
      : "";
    for (let idx = 0; idx < allEvents.length; idx += 1) {
      const ev = allEvents[idx];
      const stillName = `jump_${stillPrefix}${String(idx + 1).padStart(3, "0")}.jpg`;
      await extractThumbnail(
        ffmpegPath,
        proxyPath,
        ev.peakSec,
        path.join(stillsDir, stillName),
      );
    }
    out.write(
      `Exported ${allEvents.length} peak thumbnail(s) to ${stillsDir}\n`,
    );
  }

  if (opts.dryRun) {
    out.write("Dry run enabled; XML file not written.\n");
    return 0;
  }

  const outputXml = defaultOutputPath(timelinePath, opts.output, thresholdTag);
  await fs.mkdir(path.dirname(outputXml), { recursive: true });
  await fs.writeFile(outputXml, result.xml, "utf8");

  out.write(
    `\nWrote DaVinci Resolve XML: ${outputXml}\n` +
      `Sequence "${result.sequenceName}" (${result.clipCount} clips, ${result.timelineDurationFrames} frames @ ${seqFps}fps)\n`,
  );

  return 0;
}

/**
 * Execute the CLI pipeline.
 *
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const out = io.stdout || process.stdout;

  const opts = parseArgs(argv);
  if (opts.help || (opts.inputs.length === 0 && !opts.fromAnalysis)) {
    out.write(getHelpText());
    return opts.help ? 0 : 1;
  }

  const pairs = await buildFilePairs(opts);
  const multi = pairs.length > 1;

  for (const pair of pairs) {
    await processOne(opts, pair, io, multi);
  }
  return 0;
}
