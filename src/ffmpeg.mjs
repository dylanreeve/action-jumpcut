import { spawn, execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const IS_WINDOWS = process.platform === "win32";
export const IS_MACOS = process.platform === "darwin";

const WINDOWS_FFMPEG_DIRS = [
  "C:\\ffmpeg\\bin",
  "C:\\Program Files\\ffmpeg\\bin",
  "C:\\Program Files (x86)\\ffmpeg\\bin",
  "C:\\ProgramData\\chocolatey\\bin",
];

const MACOS_FFMPEG_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
];

const LINUX_FFMPEG_DIRS = [
  "/usr/bin",
  "/usr/local/bin",
  "/opt/ffmpeg/bin",
];

async function isExecutableFile(candidate) {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Locate ffmpeg or ffprobe executable across explicit override, env vars, PATH, and known per-platform locations.
 *
 * @param {'ffmpeg'|'ffprobe'} toolName
 * @param {string} [explicitPath]
 * @returns {Promise<string>}
 */
export async function resolveBinary(toolName, explicitPath) {
  const exeName = process.platform === "win32" ? `${toolName}.exe` : toolName;

  if (explicitPath) {
    if (await isExecutableFile(explicitPath)) {
      return path.resolve(explicitPath);
    }
    const nested = path.join(explicitPath, exeName);
    if (await isExecutableFile(nested)) {
      return path.resolve(nested);
    }
    throw new Error(`Specified ${toolName} path not found: ${explicitPath}`);
  }

  const envKey = toolName === "ffmpeg" ? "FFMPEG_PATH" : "FFPROBE_PATH";
  if (process.env[envKey] && (await isExecutableFile(process.env[envKey]))) {
    return path.resolve(process.env[envKey]);
  }

  // Check PATH entries directly
  const pathEnv = process.env.PATH || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.replace(/^"+|"+$/g, "").trim();
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  // Check common per-platform locations (including local user scoop/winget on Windows)
  const extraDirs =
    process.platform === "win32"
      ? [...WINDOWS_FFMPEG_DIRS]
      : process.platform === "darwin"
        ? [...MACOS_FFMPEG_DIRS]
        : [...LINUX_FFMPEG_DIRS];

  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      extraDirs.push(
        path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"),
      );
    }
    if (process.env.USERPROFILE) {
      extraDirs.push(path.join(process.env.USERPROFILE, "scoop", "shims"));
    }
  }

  for (const dir of extraDirs) {
    const candidate = path.join(dir, exeName);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not find ${exeName}. Add it to PATH, set ${envKey}, or pass --${toolName} <path>.`,
  );
}

/**
 * Resolve both ffmpeg and ffprobe together. If only --ffmpeg is supplied, also check its sibling directory for ffprobe.
 *
 * @param {{ ffmpegPath?: string, ffprobePath?: string }} [options]
 * @returns {Promise<{ ffmpegPath: string, ffprobePath: string }>}
 */
export async function resolveFfmpegTools(options = {}) {
  const ffmpegPath = await resolveBinary("ffmpeg", options.ffmpegPath);
  let ffprobePath;
  if (options.ffprobePath) {
    ffprobePath = await resolveBinary("ffprobe", options.ffprobePath);
  } else {
    const siblingName =
      process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
    const sibling = path.join(path.dirname(ffmpegPath), siblingName);
    if (await isExecutableFile(sibling)) {
      ffprobePath = sibling;
    } else {
      ffprobePath = await resolveBinary("ffprobe");
    }
  }
  return { ffmpegPath, ffprobePath };
}

/**
 * Parse an FFmpeg rational frame rate string (e.g. "50/1", "60000/1001") into a number.
 *
 * @param {string|number|undefined} rateStr
 * @returns {number}
 */
export function parseFrameRate(rateStr) {
  if (typeof rateStr === "number")
    return Number.isFinite(rateStr) ? rateStr : 0;
  if (!rateStr || typeof rateStr !== "string") return 0;
  const parts = rateStr.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const parsed = Number(rateStr);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Convert a numeric frame rate to Final Cut Pro 7 XML <rate> parameters.
 *
 * @param {number} fps
 * @returns {{ timebase: number, ntsc: boolean, exactFps: number }}
 */
export function toFcpRate(fps) {
  if (!Number.isFinite(fps) || fps <= 0) {
    return { timebase: 50, ntsc: false, exactFps: 50 };
  }

  const ntscCandidates = [
    { nominal: 24, exact: 24000 / 1001 },
    { nominal: 30, exact: 30000 / 1001 },
    { nominal: 60, exact: 60000 / 1001 },
    { nominal: 120, exact: 120000 / 1001 },
  ];

  for (const cand of ntscCandidates) {
    if (Math.abs(fps - cand.exact) < 0.05) {
      return { timebase: cand.nominal, ntsc: true, exactFps: cand.exact };
    }
  }

  const rounded = Math.round(fps);
  return { timebase: rounded, ntsc: false, exactFps: rounded };
}

/**
 * Convert SMPTE timecode string (HH:MM:SS:FF or HH:MM:SS;FF) to total frames.
 *
 * @param {string} tc
 * @param {number} timebase
 * @returns {{ frames: number, dropFrame: boolean } | null}
 */
export function parseTimecode(tc, timebase) {
  if (!tc || typeof tc !== "string") return null;
  const match = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2,3})$/.exec(tc.trim());
  if (!match) return null;

  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseInt(match[3], 10);
  const sep = match[4];
  const frames = Number.parseInt(match[5], 10);
  const dropFrame = sep === ";";

  // Standard NDF frame calculation (accurate for 50fps PAL / NDF and close approximation for DF start offsets)
  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  let totalFrames = totalSeconds * timebase + frames;

  if (dropFrame && (timebase === 30 || timebase === 60)) {
    const dropFramesPerMin = timebase === 60 ? 4 : 2;
    const totalMinutes = hours * 60 + minutes;
    const nonDropTenMinBlocks = Math.floor(totalMinutes / 10);
    totalFrames -= dropFramesPerMin * (totalMinutes - nonDropTenMinBlocks);
  }

  return { frames: totalFrames, dropFrame };
}

/**
 * Format frame count into SMPTE NDF timecode string.
 *
 * @param {number} totalFrames
 * @param {number} timebase
 * @returns {string}
 */
export function formatTimecode(totalFrames, timebase) {
  const tb = Math.max(1, Math.round(timebase));
  const safeFrames = Math.max(0, Math.round(totalFrames));
  const ff = safeFrames % tb;
  const totalSeconds = Math.floor(safeFrames / tb);
  const ss = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mm = totalMinutes % 60;
  const hh = Math.floor(totalMinutes / 60) % 24;

  const pad2 = (n) => String(n).padStart(2, "0");
  const frameDigits = tb >= 100 ? 3 : 2;
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${String(ff).padStart(frameDigits, "0")}`;
}

/**
 * Probe a video file with ffprobe and extract metadata needed for motion analysis and Resolve XML export.
 *
 * @param {string} ffprobePath
 * @param {string} filePath
 * @returns {Promise<{
 *   filePath: string,
 *   width: number,
 *   height: number,
 *   fps: number,
 *   fcpRate: { timebase: number, ntsc: boolean, exactFps: number },
 *   durationSec: number,
 *   durationFrames: number,
 *   startTimecode: string,
 *   startTimecodeFrames: number,
 *   dropFrame: boolean,
 *   hasAudio: boolean,
 *   audioChannels: number,
 *   audioSampleRate: number,
 *   creationTime: string|null
 * }>}
 */
export async function probeVideo(ffprobePath, filePath) {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: IS_WINDOWS },
  );

  const info = JSON.parse(stdout);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const format = info.format || {};

  const videoStream = streams.find((s) => s.codec_type === "video");
  if (!videoStream) {
    throw new Error(`No video stream found in ${filePath}`);
  }

  const audioStream = streams.find((s) => s.codec_type === "audio");
  const tmcdStream = streams.find(
    (s) => s.codec_codec_tag_string === "tmcd" || s.codec_tag_string === "tmcd",
  );

  const rawFps =
    parseFrameRate(videoStream.r_frame_rate) ||
    parseFrameRate(videoStream.avg_frame_rate) ||
    50;
  const fcpRate = toFcpRate(rawFps);

  const durationSec =
    Number.parseFloat(videoStream.duration) ||
    Number.parseFloat(format.duration) ||
    0;

  const nbFrames = Number.parseInt(videoStream.nb_frames, 10);
  const durationFrames =
    Number.isFinite(nbFrames) && nbFrames > 0
      ? nbFrames
      : Math.max(1, Math.round(durationSec * fcpRate.exactFps));

  const tcRaw =
    videoStream.tags?.timecode ||
    tmcdStream?.tags?.timecode ||
    format.tags?.timecode ||
    null;
  const parsedTc = tcRaw ? parseTimecode(tcRaw, fcpRate.timebase) : null;

  const startTimecodeFrames = parsedTc ? parsedTc.frames : 0;
  const dropFrame = parsedTc ? parsedTc.dropFrame : false;
  const startTimecode = tcRaw || formatTimecode(0, fcpRate.timebase);

  return {
    filePath,
    width: Number(videoStream.width) || 3840,
    height: Number(videoStream.height) || 2160,
    fps: fcpRate.exactFps,
    fcpRate,
    durationSec:
      durationSec > 0 ? durationSec : durationFrames / fcpRate.exactFps,
    durationFrames,
    startTimecode,
    startTimecodeFrames,
    dropFrame,
    hasAudio: Boolean(audioStream),
    audioChannels: audioStream ? Number(audioStream.channels) || 2 : 0,
    audioSampleRate: audioStream
      ? Number(audioStream.sample_rate) || 48000
      : 48000,
    creationTime:
      format.tags?.creation_time || videoStream.tags?.creation_time || null,
  };
}

/**
 * Stream downscaled grayscale raw frames from a video file using ffmpeg.
 *
 * @param {string} ffmpegPath
 * @param {string} filePath
 * @param {{
 *   sampleFps?: number,
 *   width?: number,
 *   height?: number,
 *   keyframesOnly?: boolean,
 *   hwaccel?: string,
 *   durationSec?: number
 * }} options
 * @param {(frame: { data: Uint8Array, timestampSec: number, index: number }) => void | Promise<void>} onFrame
 * @returns {Promise<{ framesDecoded: number }>}
 */
export async function streamGrayFrames(ffmpegPath, filePath, options, onFrame) {
  const {
    sampleFps = 4,
    width = 320,
    height = 180,
    keyframesOnly = false,
    hwaccel = "",
  } = options;

  const frameSize = width * height;
  const args = ["-hide_banner", "-loglevel", keyframesOnly ? "info" : "error"];

  if (hwaccel && hwaccel !== "none") {
    args.push("-hwaccel", hwaccel);
  }
  if (keyframesOnly) {
    args.push("-skip_frame", "nokey");
  }

  args.push("-i", filePath, "-an", "-sn", "-dn");

  const filters = [];
  if (!keyframesOnly) {
    filters.push(`fps=${sampleFps}`);
  }
  filters.push(`scale=${width}:${height}:flags=fast_bilinear`);
  if (keyframesOnly) {
    filters.push("showinfo");
  }
  filters.push("format=gray");

  args.push("-vf", filters.join(","));
  if (keyframesOnly) {
    args.push("-fps_mode", "passthrough");
  }
  args.push("-f", "rawvideo", "-pix_fmt", "gray", "pipe:1");

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: IS_WINDOWS,
    });

    const ptsQueue = [];
    let stderrBuf = "";
    const errorLines = [];

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || "";
      for (const line of lines) {
        if (keyframesOnly && line.includes("pts_time:")) {
          const m = /pts_time:([0-9.+-]+)/.exec(line);
          if (m) {
            ptsQueue.push(Number.parseFloat(m[1]));
            continue;
          }
        }
        if (/error|invalid|failed|no such file/i.test(line)) {
          errorLines.push(line.trim());
        }
      }
    });

    let carry = Buffer.alloc(0);
    let frameIndex = 0;
    let chain = Promise.resolve();
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error
      }
      reject(err);
    };

    child.stdout.on("data", (chunk) => {
      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let offset = 0;

      while (offset + frameSize <= combined.length) {
        const frameBuf = Buffer.from(
          combined.subarray(offset, offset + frameSize),
        );
        const idx = frameIndex;
        frameIndex += 1;
        offset += frameSize;

        const timestampSec = keyframesOnly
          ? ptsQueue.length > idx
            ? ptsQueue[idx]
            : idx / Math.max(0.5, sampleFps)
          : idx / sampleFps;

        chain = chain
          .then(() => onFrame({ data: frameBuf, timestampSec, index: idx }))
          .catch(fail);
      }

      carry =
        offset < combined.length
          ? Buffer.from(combined.subarray(offset))
          : Buffer.alloc(0);
    });

    child.on("error", (err) => fail(err));

    child.on("close", async (code) => {
      try {
        await chain;
      } catch (err) {
        fail(err);
        return;
      }
      if (settled) return;
      settled = true;
      if (code !== 0) {
        const detail = errorLines.slice(-5).join("\n") || stderrBuf.trim();
        reject(
          new Error(
            `ffmpeg exited with code ${code} for ${filePath}${detail ? `\n${detail}` : ""}`,
          ),
        );
        return;
      }
      resolve({
        framesDecoded: frameIndex,
        ptsTimes: keyframesOnly ? ptsQueue : null,
      });
    });
  });
}

/**
 * Extract a single JPEG preview frame at a given timestamp.
 *
 * @param {string} ffmpegPath
 * @param {string} filePath
 * @param {number} timestampSec
 * @param {string} outPath
 * @returns {Promise<void>}
 */
export async function extractThumbnail(
  ffmpegPath,
  filePath,
  timestampSec,
  outPath,
) {
  await execFileAsync(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-ss",
      Math.max(0, timestampSec).toFixed(3),
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      "scale=960:-1",
      "-q:v",
      "3",
      outPath,
    ],
    { windowsHide: IS_WINDOWS },
  );
}
