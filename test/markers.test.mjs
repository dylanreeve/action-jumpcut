import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { parseArgs, runCli, defaultMarkersOutputPath } from "../src/cli.mjs";
import { emitMarkers, parseMarkerOffset } from "../src/markers.mjs";
import { parseResolveXml } from "../src/xmeml.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_XML = path.resolve(__dirname, "../examples/261129_GP1.xml");
const EXAMPLE_XML_TEXT = readFileSync(EXAMPLE_XML, "utf8");

const EVENTS = [
  { startSec: 10, endSec: 16, peakSec: 13, peakScore: 18.4 },
  { startSec: 100, endSec: 105, peakSec: 102.5, peakScore: 24.1 },
  { startSec: 419, endSec: 425, peakSec: 422, peakScore: 19.7 },
];

test("parseArgs recognizes --markers-only with no value (defaults to resolve)", () => {
  const opts = parseArgs(["examples\\261129_GP1.mp4", "--markers-only"]);
  assert.equal(opts.markersOnly, true);
  assert.equal(opts.markersFormat, "resolve");
});

test("parseArgs recognizes --markers-only resolve, avid, and xml", () => {
  assert.equal(
    parseArgs(["examples\\261129_GP1.mp4", "--markers-only", "resolve"])
      .markersFormat,
    "resolve",
  );
  assert.equal(
    parseArgs(["examples\\261129_GP1.mp4", "--markers-only", "avid"])
      .markersFormat,
    "avid",
  );
  assert.equal(
    parseArgs(["examples\\261129_GP1.mp4", "--markers-only", "xml"])
      .markersFormat,
    "xml",
  );
});

test("parseArgs rejects invalid --markers-only value", () => {
  assert.throws(
    () => parseArgs(["examples\\261129_GP1.mp4", "--markers-only", "bogus"]),
    /Invalid value for --markers-only/,
  );
});

test("parseArgs rejects --no-markers combined with --markers-only", () => {
  assert.throws(
    () =>
      parseArgs([
        "examples\\261129_GP1.mp4",
        "--no-markers",
        "--markers-only",
      ]),
    /--markers-only cannot be combined with --no-markers/,
  );
  assert.throws(
    () =>
      parseArgs([
        "examples\\261129_GP1.mp4",
        "--markers-only",
        "--no-markers",
      ]),
    /--markers-only cannot be combined with --no-markers/,
  );
});

test("parseMarkerOffset parses timecode and frame-count offsets", () => {
  // 25fps timebase
  assert.equal(parseMarkerOffset("01:00:00:00", 25), 90000);
  assert.equal(parseMarkerOffset("+01:00:00:00", 25), 90000);
  assert.equal(parseMarkerOffset("-01:00:00:00", 25), -90000);
  assert.equal(parseMarkerOffset("00:00:01:00", 25), 25);
  assert.equal(parseMarkerOffset("00:00:00:01", 25), 1);
  // Plain frame count
  assert.equal(parseMarkerOffset("90000", 25), 90000);
  assert.equal(parseMarkerOffset("-90000", 25), -90000);
  assert.equal(parseMarkerOffset("+90000", 25), 90000);
  assert.equal(parseMarkerOffset("0", 25), 0);
});

test("parseMarkerOffset rejects invalid values", () => {
  assert.throws(() => parseMarkerOffset("bogus", 25), /Invalid --markers-offset/);
  assert.throws(() => parseMarkerOffset("", 25), /Invalid --markers-offset/);
  assert.throws(() => parseMarkerOffset("1:2:3:4", 25), /Invalid --markers-offset/);
});

test("emitMarkers resolve produces a Resolve EDL marker list", () => {
  const parsed = parseResolveXml(EXAMPLE_XML_TEXT);
  const { text, extension } = emitMarkers(EVENTS, parsed, "resolve");

  assert.equal(extension, ".edl");
  assert.match(text, /TITLE:/);
  assert.match(text, /FCM: NON-DROP FRAME/);
  // One EDL entry per event
  const eventCount = (text.match(/^\d{3}  \d{3}      V     C        /gm) || [])
    .length;
  assert.equal(eventCount, EVENTS.length);
  // Each entry has |C: color, |M: name, |D: duration tags
  assert.match(text, /\|C:ResolveColor/);
  assert.match(text, /\|M:Motion \d+/);
  assert.match(text, /\|D:1/);
  // First marker at 13s -> 00:00:13:00
  assert.match(text, /00:00:13:00/);
  // Marker names present
  assert.match(text, /\|M:Motion 1/);
  assert.match(text, /\|M:Motion 2/);
  assert.match(text, /\|M:Motion 3/);
});

test("emitMarkers resolve EDL places markers at peak frames", () => {
  const parsed = parseResolveXml(EXAMPLE_XML_TEXT);
  const { text } = emitMarkers(EVENTS, parsed, "resolve");

  // 13s * 25fps = 325 frames = 00:00:13:00
  // 102.5s * 25fps = 2562.5 -> 2563 frames = 00:01:42:13
  // 422s * 25fps = 10550 frames = 00:07:02:00
  assert.match(text, /00:00:13:00/);
  assert.match(text, /00:01:42:13/);
  assert.match(text, /00:07:02:00/);
});

test("emitMarkers avid produces tab-separated marker text", () => {
  const parsed = parseResolveXml(EXAMPLE_XML_TEXT);
  const { text, extension } = emitMarkers(EVENTS, parsed, "avid");

  assert.equal(extension, ".txt");
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, EVENTS.length);

  // Each line: Username<TAB>Timecode<TAB>Track<TAB>Colour<TAB>
  //   Marker Comment<TAB>Marker duration<TAB>Marker Name<TAB>Colour
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const cols = line.split("\t");
    assert.equal(cols.length, 8, `line ${idx} has 8 columns`);
    assert.equal(cols[0], "Jumpcut"); // Username
    assert.match(cols[1], /^\d{2}:\d{2}:\d{2}:\d{2}$/); // Timecode
    assert.equal(cols[2], "V1"); // Track
    assert.equal(cols[3], "Cyan"); // Colour
    assert.equal(cols[4], `Peak motion score: ${EVENTS[idx].peakScore.toFixed(1)}`); // Marker Comment
    assert.equal(cols[5], "0"); // Marker duration
    assert.equal(cols[6], `Motion ${idx + 1}`); // Marker Name
    assert.equal(cols[7], "Cyan"); // Colour again
  }

  // Sorted by timecode
  const timecodes = lines.map((l) => l.split("\t")[1]);
  assert.deepEqual(timecodes, [...timecodes].sort());

  // First marker at 13s -> 00:00:13:00
  const firstCols = lines[0].split("\t");
  assert.equal(firstCols[0], "Jumpcut");
  assert.equal(firstCols[1], "00:00:13:00");
  assert.equal(firstCols[2], "V1");
  assert.equal(firstCols[3], "Cyan");
  assert.equal(firstCols[4], "Peak motion score: 18.4");
  assert.equal(firstCols[5], "0");
  assert.equal(firstCols[6], "Motion 1");
  assert.equal(firstCols[7], "Cyan");
});

test("emitMarkers xml produces a Resolve FCP 7 XML marker-only timeline", () => {
  const parsed = parseResolveXml(EXAMPLE_XML_TEXT);
  const { text, extension } = emitMarkers(EVENTS, parsed, "xml");

  assert.equal(extension, ".xml");
  assert.match(text, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(text, /<!DOCTYPE xmeml>/);
  assert.match(text, /<xmeml version="5">/);
  assert.match(text, /<name>261129_GP1 \(Resolve\) - Markers<\/name>/);
  assert.match(text, /<duration>123658<\/duration>/);
  assert.match(text, /<timebase>25<\/timebase>/);
  assert.match(text, /<media>.*<video>.*<track\/?>/s);
  // Markers present, one per event
  const markerCount = (text.match(/<marker>/g) || []).length;
  assert.equal(markerCount, EVENTS.length);
  // No clipitems sliced
  assert.equal((text.match(/<clipitem/g) || []).length, 0);
  // Motion marker names present
  assert.match(text, /<name>Motion 1<\/name>/);
  assert.match(text, /<name>Motion 2<\/name>/);
  assert.match(text, /<name>Motion 3<\/name>/);
  // Peak score comments present
  assert.match(text, /Peak motion score: 18.4/);
  assert.match(text, /Peak motion score: 24.1/);
  assert.match(text, /Peak motion score: 19.7/);

  // Round-trip parses as valid Resolve XML
  const reparsed = parseResolveXml(text);
  assert.equal(reparsed.sequenceName, "261129_GP1 (Resolve) - Markers");
  assert.equal(reparsed.videoTracks[0].clipitems.length, 0);
});

test("emitMarkers xml places markers at peak frames", () => {
  const parsed = parseResolveXml(EXAMPLE_XML_TEXT);
  const { text } = emitMarkers(EVENTS, parsed, "xml");

  // 13s * 25fps = 325 frames; 102.5s * 25fps = 2562.5 -> 2563; 422s * 25 = 10550
  assert.match(text, /<in>325<\/in>/);
  assert.match(text, /<in>2563<\/in>/);
  assert.match(text, /<in>10550<\/in>/);
  // Markers use out="-1" (plus one sequence-level <out>-1</out>)
  const outMinusOne = (text.match(/<out>-1<\/out>/g) || []).length;
  assert.equal(outMinusOne, EVENTS.length + 1);
});

test("defaultMarkersOutputPath derives name per format", () => {
  const dir = "/tmp/proj";
  const tl = path.join(dir, "show.xml");
  const px = path.join(dir, "show.mp4");
  assert.equal(
    defaultMarkersOutputPath(tl, px, null, "resolve"),
    path.join(dir, "show_markers.edl"),
  );
  assert.equal(
    defaultMarkersOutputPath(tl, px, null, "avid"),
    path.join(dir, "show_markers.txt"),
  );
  assert.equal(
    defaultMarkersOutputPath(tl, px, null, "xml"),
    path.join(dir, "show_markers.xml"),
  );
  // --output overrides
  assert.equal(
    defaultMarkersOutputPath(tl, px, "/custom/out.edl", "resolve"),
    path.resolve("/custom/out.edl"),
  );
  assert.equal(
    defaultMarkersOutputPath(tl, px, "/custom/out.txt", "avid"),
    path.resolve("/custom/out.txt"),
  );
  assert.equal(
    defaultMarkersOutputPath(tl, px, "/custom/out.xml", "xml"),
    path.resolve("/custom/out.xml"),
  );
  // No timeline: uses proxy stem
  assert.equal(
    defaultMarkersOutputPath(null, px, null, "resolve"),
    path.join(dir, "show_markers.edl"),
  );
  assert.equal(
    defaultMarkersOutputPath(null, px, null, "avid"),
    path.join(dir, "show_markers.txt"),
  );
  assert.equal(
    defaultMarkersOutputPath(null, px, null, "xml"),
    path.join(dir, "show_markers.xml"),
  );
});

async function writeCacheFixture(tmpDir, name) {
  const proxyPath = path.join(tmpDir, `${name}.mp4`);
  const timelinePath = path.join(tmpDir, `${name}.xml`);
  const cachePath = path.join(tmpDir, `${name}.analysis.json`);

  await fs.writeFile(proxyPath, "dummy-proxy-bytes", "utf8");
  const proxyStat = await fs.stat(proxyPath);
  await fs.writeFile(timelinePath, EXAMPLE_XML_TEXT, "utf8");

  const samples = Array.from({ length: 200 }, (_, idx) => {
    const t = idx * 0.25;
    const active = t >= 40 && t <= 42;
    return {
      timestampSec: t,
      score: active ? 18 : 0.4,
      globalPct: active ? 12 : 0.2,
      clusterPct: active ? 22 : 0.5,
    };
  });

  await fs.writeFile(
    cachePath,
    JSON.stringify({
      version: 3,
      proxyPath,
      proxySize: proxyStat.size,
      proxyMtimeMs: proxyStat.mtimeMs,
      timelinePath,
      proxyDurationSec: 4946.32,
      sampleFps: 4,
      keyframesOnly: false,
      roi: null,
      samples,
    }),
    "utf8",
  );

  return { proxyPath, timelinePath, cachePath };
}

test("runCli markers-only resolve writes _markers.edl", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-markers-"));
  try {
    const { proxyPath, timelinePath } = await writeCacheFixture(
      tmpDir,
      "demo_proxy",
    );

    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [proxyPath, "--threshold", "15", "--markers-only"],
      { stdout },
    );

    assert.equal(code, 0);
    const expectedEdl = path.join(tmpDir, "demo_proxy_markers.edl");
    const outEdl = await fs.readFile(expectedEdl, "utf8");
    assert.match(outEdl, /TITLE:/);
    assert.match(outEdl, /FCM: NON-DROP FRAME/);
    assert.match(outEdl, /\|M:Motion 1/);
    assert.match(outputText, /Wrote markers:.*demo_proxy_markers\.edl/);
    assert.match(outputText, /Events marked: 1/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli markers-only xml writes _markers.xml", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-markers-xml-"));
  try {
    const { proxyPath, timelinePath } = await writeCacheFixture(
      tmpDir,
      "demo_proxy",
    );

    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [proxyPath, "--threshold", "15", "--markers-only", "xml"],
      { stdout },
    );

    assert.equal(code, 0);
    const expectedXml = path.join(tmpDir, "demo_proxy_markers.xml");
    const outXml = await fs.readFile(expectedXml, "utf8");
    const reparsed = parseResolveXml(outXml);
    assert.equal(
      reparsed.sequenceName,
      "261129_GP1 (Resolve) - Markers",
    );
    assert.equal(reparsed.videoTracks[0].clipitems.length, 0);
    const markerCount = (outXml.match(/<marker>/g) || []).length;
    assert.equal(markerCount, 1);
    assert.match(outputText, /Wrote markers:.*demo_proxy_markers\.xml/);
    assert.match(outputText, /Events marked: 1/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli markers-only avid writes _markers.txt", async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "jumpcut-markers-avid-"),
  );
  try {
    const { proxyPath, timelinePath } = await writeCacheFixture(
      tmpDir,
      "demo_proxy",
    );
    const outTxtPath = path.join(tmpDir, "custom_markers.txt");

    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [
        proxyPath,
        "--threshold",
        "15",
        "--markers-only",
        "avid",
        "-o",
        outTxtPath,
      ],
      { stdout },
    );

    assert.equal(code, 0);
    const outTxt = await fs.readFile(outTxtPath, "utf8");
    const lines = outTxt.trimEnd().split("\n");
    assert.equal(lines.length, 1);
    const cols = lines[0].split("\t");
    assert.equal(cols.length, 8);
    assert.equal(cols[0], "Jumpcut"); // Username
    assert.match(cols[1], /^\d{2}:\d{2}:\d{2}:\d{2}$/); // Timecode
    assert.equal(cols[2], "V1"); // Track
    assert.equal(cols[3], "Cyan"); // Colour
    assert.match(cols[4], /^Peak motion score:/); // Marker Comment (detail)
    assert.equal(cols[5], "0"); // Marker duration
    assert.equal(cols[6], "Motion 1"); // Marker Name
    assert.equal(cols[7], "Cyan"); // Colour again
    assert.match(outputText, /Wrote markers:.*custom_markers\.txt/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli markers-only avid with --markers-offset shifts timecodes", async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "jumpcut-markers-offset-"),
  );
  try {
    const { proxyPath, timelinePath } = await writeCacheFixture(
      tmpDir,
      "demo_proxy",
    );
    const outTxtPath = path.join(tmpDir, "offset_markers.txt");

    // Event peak is at 40s (first active sample with max score) -> frame 1000.
    // +01:00:00:00 adds 90000 frames -> 91000 -> 01:00:40:00
    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [
        proxyPath,
        "--threshold",
        "15",
        "--markers-only",
        "avid",
        "--markers-offset",
        "+01:00:00:00",
        "-o",
        outTxtPath,
      ],
      { stdout },
    );

    assert.equal(code, 0);
    const outTxt = await fs.readFile(outTxtPath, "utf8");
    const lines = outTxt.trimEnd().split("\n");
    assert.equal(lines.length, 1);
    const cols = lines[0].split("\t");
    assert.equal(cols.length, 8);
    assert.equal(cols[0], "Jumpcut");
    assert.equal(cols[1], "01:00:40:00"); // shifted by +1 hour
    assert.equal(cols[2], "V1");
    assert.equal(cols[3], "Cyan");
    assert.equal(cols[4], "Peak motion score: 18.0"); // cache fixture uses score 18
    assert.equal(cols[5], "0");
    assert.equal(cols[6], "Motion 1");
    assert.equal(cols[7], "Cyan");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli markers-only --dry-run writes nothing", async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "jumpcut-markers-dry-"),
  );
  try {
    const { proxyPath } = await writeCacheFixture(tmpDir, "demo_proxy");

    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [proxyPath, "--threshold", "15", "--markers-only", "--dry-run"],
      { stdout },
    );

    assert.equal(code, 0);
    assert.match(
      outputText,
      /Dry run enabled; markers file not written\./,
    );
    const expectedEdl = path.join(tmpDir, "demo_proxy_markers.edl");
    let exists = false;
    try {
      await fs.stat(expectedEdl);
      exists = true;
    } catch {
      // not found
    }
    assert.equal(exists, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli --markers-only --no-markers is rejected", async () => {
  await assert.rejects(
    runCli(
      ["examples\\261129_GP1.mp4", "--no-markers", "--markers-only"],
      { stdout: new PassThrough() },
    ),
    /--markers-only cannot be combined with --no-markers/,
  );
});

test("runCli without timeline and without --markers-only throws an error", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-notimeline-"));
  try {
    const noTimelineProxy = path.join(tmpDir, "no_timeline_here.mp4");
    // File doesn't exist; expandGlobs passes it through, no auto-matched XML.
    await assert.rejects(
      runCli([noTimelineProxy], { stdout: new PassThrough() }),
      /Could not find matching XML timeline/,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli --markers-only without timeline is accepted by parseArgs", () => {
  const tmpDir = path.join(os.tmpdir(), "jumpcut-notimeline2");
  const opts = parseArgs([path.join(tmpDir, "video.mp4"), "--markers-only"]);
  assert.equal(opts.markersOnly, true);
  assert.equal(opts.markersFormat, "resolve");
});

