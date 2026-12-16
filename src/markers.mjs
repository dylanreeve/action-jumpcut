import { formatTimecode } from "./ffmpeg.mjs";
import { makeNode, serializeNode } from "./xml.mjs";

function markerComment(peakScore) {
  return `Peak motion score: ${Number(peakScore ?? 0).toFixed(1)}`;
}

function markerName(eventNumber) {
  return `Motion ${eventNumber}`;
}

// Resolve EDL color cycle used for exported markers.
const EDL_COLORS = [
  "ResolveColorRed",
  "ResolveColorGreen",
  "ResolveColorBlue",
  "ResolveColorYellow",
  "ResolveColorCyan",
  "ResolveColorMagenta",
];

// Avid text-marker color used for every exported marker, matching the Avid
// export example (examples/261128_GP2_markers-out.txt).
const AVID_MARKER_COLOR = "Cyan";

// Avid sequence-level markers live on the video track.
const AVID_MARKER_TRACK = "V1";

// Marker duration placeholder used in Avid text-marker output.
const AVID_MARKER_DURATION = "0";

// Avid text-marker username emitted on every line.
const AVID_USERNAME = "Jumpcut";

/**
 * Peak position for a detected event, falling back to the event start when no
 * peak sample was recorded.
 *
 * @param {{ startSec: number, peakSec?: number }} ev
 * @returns {number}
 */
function peakSec(ev) {
  return typeof ev.peakSec === "number" ? ev.peakSec : ev.startSec;
}

/**
 * Parse a `--markers-offset` value into a frame offset (may be negative).
 *
 * Accepts:
 *   `HH:MM:SS:FF`   timecode offset (positive frames)
 *   `+HH:MM:SS:FF`  relative timecode offset
 *   `-HH:MM:SS:FF`  negative relative timecode offset
 *   `+N` / `-N` / `N` frame count offset
 *
 * @param {string} offsetStr
 * @param {number} timebase
 * @returns {number} frame offset (may be negative)
 */
export function parseMarkerOffset(offsetStr, timebase) {
  const trimmed = offsetStr.trim();
  // Timecode pattern: optional sign, then HH:MM:SS:FF
  const tcMatch = /^([+-]?)(\d{2}):(\d{2}):(\d{2}):(\d{2,3})$/.exec(trimmed);
  if (tcMatch) {
    const sign = tcMatch[1] === "-" ? -1 : 1;
    const hours = Number.parseInt(tcMatch[2], 10);
    const minutes = Number.parseInt(tcMatch[3], 10);
    const seconds = Number.parseInt(tcMatch[4], 10);
    const frames = Number.parseInt(tcMatch[5], 10);
    const totalSeconds = hours * 3600 + minutes * 60 + seconds;
    return sign * (totalSeconds * timebase + frames);
  }
  // Plain number: frame count offset (entire string must be an integer)
  if (/^[+-]?\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  throw new Error(
    `Invalid --markers-offset value: "${offsetStr}" (expected HH:MM:SS:FF, +HH:MM:SS:FF, -HH:MM:SS:FF, or a frame count)`,
  );
}

/**
 * Emit peak-motion markers for detected events in the requested format.
 *
 * @param {Array<{ startSec: number, endSec: number, peakSec?: number, peakScore?: number }>} events
 * @param {{
 *   sequenceName: string,
 *   sequenceDurationFrames: number,
 *   sequenceRate: { timebase: number, exactFps: number }
 * }} parsedTimeline
 * @param {"resolve" | "avid" | "xml"} format
 *   - `resolve` (default): Resolve EDL marker list (`.edl`)
 *   - `avid`: Avid tab-separated text file (`.txt`)
 *   - `xml`: Resolve FCP 7 XML marker-only timeline (`.xml`)
 * @param {number} [offsetFrames=0] frame offset applied to every marker's
 *   timeline position before formatting (may be negative, clamped at 0)
 * @returns {{ text: string, extension: string }}
 */
export function emitMarkers(events, parsedTimeline, format, offsetFrames = 0) {
  const seqFps = parsedTimeline.sequenceRate.exactFps;
  const timebase = parsedTimeline.sequenceRate.timebase;

  if (format === "avid") {
    // Avid text-marker format (8 columns):
    // Username<TAB>Timecode<TAB>Track<TAB>Colour<TAB>Marker Comment<TAB>
    //   Marker duration<TAB>Marker Name<TAB>Colour
    const lines = events.map((ev, idx) => {
      const eventNumber = idx + 1;
      let frame = Math.max(0, Math.round(peakSec(ev) * seqFps));
      frame = Math.max(0, frame + offsetFrames);
      const tc = formatTimecode(frame, timebase);
      return `${AVID_USERNAME}\t${tc}\t${AVID_MARKER_TRACK}\t${AVID_MARKER_COLOR}\t${markerComment(ev.peakScore)}\t${AVID_MARKER_DURATION}\t${markerName(eventNumber)}\t${AVID_MARKER_COLOR}`;
    });
    return {
      text: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      extension: ".txt",
    };
  }

  if (format === "xml") {
    // Resolve FCP 7 XML marker-only timeline (no clipitems)
    const markers = events.map((ev, idx) => {
      const eventNumber = idx + 1;
      let peakTimelineFrame = Math.max(0, Math.round(peakSec(ev) * seqFps));
      peakTimelineFrame = Math.max(0, peakTimelineFrame + offsetFrames);
      return makeNode("marker", "", {}, [
        makeNode("comment", markerComment(ev.peakScore)),
        makeNode("name", markerName(eventNumber)),
        makeNode("in", peakTimelineFrame),
        makeNode("out", -1),
      ]);
    });

    const outRoot = {
      tag: "xmeml",
      attrs: { version: "5" },
      children: [],
      text: "",
    };
    const outSeq = makeNode("sequence", "", {}, [
      makeNode("name", `${parsedTimeline.sequenceName} - Markers`),
      makeNode("duration", parsedTimeline.sequenceDurationFrames),
      makeNode("rate", "", {}, [
        makeNode("timebase", timebase),
        makeNode("ntsc", "FALSE"),
      ]),
      makeNode("in", -1),
      makeNode("out", -1),
      makeNode("media", "", {}, [
        makeNode("video", "", {}, [
          makeNode("track", "", {}, []),
        ]),
      ]),
      ...markers,
    ]);
    outRoot.children.push(outSeq);

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<!DOCTYPE xmeml>",
      serializeNode(outRoot, ""),
      "",
    ].join("\n");

    return { text: xml, extension: ".xml" };
  }

  // resolve (default): Resolve EDL marker list
  // Format (based on examples/resolve-markers.edl):
  //   TITLE: <title>
  //   FCM: NON-DROP FRAME
  //
  //   <event#>  <reel>      V     C        <src_in> <src_out> <rec_in> <rec_out>
  //   <comment> |C:<color> |M:<name> |D:<duration>
  //
  const reelId = "001";
  const title = parsedTimeline.sequenceName;
  const lines = [`TITLE: ${title}`, "FCM: NON-DROP FRAME", ""];

  events.forEach((ev, idx) => {
    const eventNumber = idx + 1;
    let frame = Math.max(0, Math.round(peakSec(ev) * seqFps));
    frame = Math.max(0, frame + offsetFrames);
    const tc = formatTimecode(frame, timebase);
    const outTc = formatTimecode(frame + 1, timebase); // duration of 1 frame

    const eventNumStr = String(eventNumber).padStart(3, "0");
    const reelStr = String(reelId).padStart(3, "0");
    const edlLine = `${eventNumStr}  ${reelStr}      V     C        ${tc} ${outTc} ${tc} ${outTc}  `;

    const color = EDL_COLORS[idx % EDL_COLORS.length];
    const markerLine = `${markerComment(ev.peakScore)} |C:${color} |M:${markerName(eventNumber)} |D:1`;

    lines.push(edlLine, markerLine, "");
  });

  return {
    text: lines.join("\n"),
    extension: ".edl",
  };
}
