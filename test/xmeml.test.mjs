import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseResolveXml, sliceResolveXml } from "../src/xmeml.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_XML = path.resolve(__dirname, "../examples/261129_GP1.xml");

test("parseResolveXml parses real Resolve 25fps/50fps xmeml export accurately", async () => {
  const xmlText = await fs.readFile(EXAMPLE_XML, "utf8");
  const parsed = parseResolveXml(xmlText);

  assert.equal(parsed.sequenceName, "261129_GP1 (Resolve)");
  assert.equal(parsed.sequenceDurationFrames, 123658);
  assert.deepEqual(parsed.sequenceRate, {
    timebase: 25,
    ntsc: false,
    exactFps: 25,
  });
  assert.equal(parsed.videoTracks.length, 1);
  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.clipSummaries.length, 13);
  assert.equal(parsed.cutBoundariesSec.length, 12);
  assert.equal(parsed.fileRegistry.size, 13);
  assert.equal(parsed.clipSummaries[0].name, "GX018542.MP4");
  assert.equal(parsed.clipSummaries[0].startFrame, 0);
  assert.equal(parsed.clipSummaries[0].endFrame, 10225);
});

test("sliceResolveXml preserves 25fps clipitem rate over 50fps file rate, deduplicates files, and links audio", async () => {
  const xmlText = await fs.readFile(EXAMPLE_XML, "utf8");
  const parsed = parseResolveXml(xmlText);

  // Two events inside GX018542 (0..409s), plus one event in GX018543 (409..818s)
  const result = sliceResolveXml(
    parsed,
    [
      { startSec: 10, endSec: 16, peakSec: 13, peakScore: 18.4 },
      { startSec: 100, endSec: 105, peakSec: 102.5, peakScore: 24.1 },
      { startSec: 419, endSec: 425, peakSec: 422, peakScore: 19.7 },
    ],
    { sequenceName: "261129_GP1 - Highlights", gapSec: 0 },
  );

  // (6 + 5 + 6)s * 25fps = 425 frames
  assert.equal(result.clipCount, 3);
  assert.equal(result.timelineDurationFrames, 425);

  // File GX018542.MP4 2 must appear as full definition once, then self-closing ref 3 times (1 v + 2 a)
  const fullDefs = result.xml.match(/<file id="GX018542\.MP4 2">/g) || [];
  const refTags = result.xml.match(/<file id="GX018542\.MP4 2"\/>/g) || [];
  assert.equal(fullDefs.length, 1);
  assert.equal(refTags.length, 3);

  // Verify 50fps file rate & duration are preserved while clipitem uses 25fps
  assert.match(result.xml, /<duration>20450<\/duration>/);
  assert.match(result.xml, /<name>Motion 1<\/name>/);
  assert.match(result.xml, /<name>Motion 2<\/name>/);
  assert.match(result.xml, /<name>Motion 3<\/name>/);

  // Round-trip parse the generated XML
  const reparsed = parseResolveXml(result.xml);
  assert.equal(reparsed.sequenceName, "261129_GP1 - Highlights");
  assert.equal(reparsed.sequenceDurationFrames, 425);
  assert.equal(reparsed.videoTracks[0].clipitems.length, 3);
  assert.equal(reparsed.audioTracks[0].clipitems.length, 3);

  const v0 = reparsed.videoTracks[0].clipitems[0];
  const v1 = reparsed.videoTracks[0].clipitems[1];
  const v2 = reparsed.videoTracks[0].clipitems[2];
  assert.equal(v0.start, 0);
  assert.equal(v0.end, 150);
  assert.equal(v0.inFrame, 250);
  assert.equal(v0.outFrame, 400);

  assert.equal(v1.start, 150);
  assert.equal(v1.end, 275);
  assert.equal(v1.inFrame, 2500);
  assert.equal(v1.outFrame, 2625);

  // Event 3 starts at 419s in clip 2 (which starts at 409s = frame 10225) -> inFrame = (419-409)*25 = 250
  assert.equal(v2.name, "GX018543.MP4");
  assert.equal(v2.start, 275);
  assert.equal(v2.end, 425);
  assert.equal(v2.inFrame, 250);
  assert.equal(v2.outFrame, 400);

  // Linked audio clipitem matches video clipitem ID and frame bounds
  const a0 = reparsed.audioTracks[0].clipitems[0];
  assert.equal(a0.start, 0);
  assert.equal(a0.end, 150);
  assert.equal(a0.inFrame, 250);
  assert.equal(a0.outFrame, 400);
  assert.ok(a0.links.some((l) => l.linkclipref === v0.id));
});
