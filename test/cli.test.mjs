import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, runCli, getHelpText, expandGlobs } from "../src/cli.mjs";
import { parseResolveXml } from "../src/xmeml.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_XML = path.resolve(__dirname, "../examples/261129_GP1.xml");

test("parseArgs handles proxy + timeline options, --reanalyze, and rejects invalid values", () => {
  const opts = parseArgs([
    "examples\\261129_GP1.mp4",
    "examples\\261129_GP1.xml",
    "--pre",
    "4.5",
    "--post",
    "2.5",
    "--sensitivity",
    "high",
    "--reanalyze",
    "--roi",
    "0.1,0.2,0.8,0.8",
    "-o",
    "out.xml",
  ]);

  assert.deepEqual(opts.inputs, [
    "examples\\261129_GP1.mp4",
    "examples\\261129_GP1.xml",
  ]);
  assert.equal(opts.pre, 4.5);
  assert.equal(opts.post, 2.5);
  assert.equal(opts.sensitivity, "high");
  assert.equal(opts.reanalyze, true);
  assert.deepEqual(opts.roi, { x: 0.1, y: 0.2, w: 0.8, h: 0.8 });
  assert.equal(opts.output, "out.xml");

  assert.throws(
    () => parseArgs(["--sensitivity", "extreme"]),
    /Invalid --sensitivity/,
  );
  assert.throws(() => parseArgs(["--roi", "0.5,0.5,0.8,0.8"]), /Invalid --roi/);
});

test("runCli auto-discovers valid analysis cache and includes threshold in title and filename", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-cli-"));
  try {
    const proxyPath = path.join(tmpDir, "demo_proxy.mp4");
    const timelinePath = path.join(tmpDir, "demo_proxy.xml");
    const cachePath = path.join(tmpDir, "demo_proxy.analysis.json");

    await fs.writeFile(proxyPath, "dummy-proxy-bytes", "utf8");
    const proxyStat = await fs.stat(proxyPath);
    const exampleXmlText = await fs.readFile(EXAMPLE_XML, "utf8");
    await fs.writeFile(timelinePath, exampleXmlText, "utf8");

    const samples = Array.from({ length: 2000 }, (_, idx) => {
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

    let outputText = "";
    const stdout = new PassThrough();
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    // Omit -o and omit timeline arg to test auto-XML discovery, auto-cache reuse, and t=15 naming
    const code = await runCli(
      [proxyPath, "--threshold", "15", "--pre", "3", "--post", "2"],
      {
        stdout,
      },
    );

    assert.equal(code, 0);
    assert.match(outputText, /Using cached analysis:/);
    assert.match(outputText, /1 event\(s\)/);

    const expectedXmlPath = path.join(tmpDir, "demo_proxy_highlights_t15.xml");
    const outXml = await fs.readFile(expectedXmlPath, "utf8");
    const reparsed = parseResolveXml(outXml);
    assert.equal(
      reparsed.sequenceName,
      "261129_GP1 (Resolve) - Highlights (t=15)",
    );
    assert.equal(reparsed.sequenceRate.timebase, 25);
    assert.equal(reparsed.videoTracks[0].clipitems.length, 1);
    assert.equal(reparsed.videoTracks[0].clipitems[0].inFrame, 925);
    assert.equal(reparsed.videoTracks[0].clipitems[0].outFrame, 1106);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli --from-analysis still works explicitly", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-from-"));
  try {
    const analysisPath = path.join(tmpDir, "custom.json");
    const xmlPath = path.join(tmpDir, "out.xml");

    const samples = Array.from({ length: 400 }, (_, idx) => {
      const t = idx * 0.25;
      const active = t >= 20 && t <= 22;
      return { timestampSec: t, score: active ? 16 : 0.4 };
    });

    await fs.writeFile(
      analysisPath,
      JSON.stringify({
        version: 3,
        timelinePath: EXAMPLE_XML,
        proxyDurationSec: 4946.32,
        samples,
      }),
      "utf8",
    );

    const code = await runCli(
      ["--from-analysis", analysisPath, "--sensitivity", "low", "-o", xmlPath],
      { stdout: new PassThrough() },
    );
    assert.equal(code, 0);
    const reparsed = parseResolveXml(await fs.readFile(xmlPath, "utf8"));
    assert.equal(
      reparsed.sequenceName,
      "261129_GP1 (Resolve) - Highlights (t=10)",
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseArgs recognizes --verbose / -v", () => {
  assert.equal(
    parseArgs(["examples\\261129_GP1.mp4", "--verbose"]).verbose,
    true,
  );
  assert.equal(parseArgs(["examples\\261129_GP1.mp4", "-v"]).verbose, true);
  assert.equal(parseArgs(["examples\\261129_GP1.mp4"]).verbose, false);
});

test("getHelpText documents --verbose and wildcard usage", () => {
  const help = getHelpText();
  assert.match(help, /--verbose/);
  assert.match(help, />\.\.\. \[options\]/); // multiple proxy videos usage
  assert.match(help, /\*\.mp4/); // wildcard example
});

test("expandGlobs passes through literal paths and expands wildcards", async () => {
  const ex = path.resolve(__dirname, "../examples");
  const mp4 = path.join(ex, "261129_GP1.mp4");
  const xml = path.join(ex, "261129_GP1.xml");

  // Literal existing path passes through unchanged.
  assert.deepEqual(await expandGlobs(mp4), [mp4]);
  // Literal missing path passes through; existence is the caller's concern.
  const missing = path.join(ex, "does-not-exist.mp4");
  assert.deepEqual(await expandGlobs(missing), [missing]);
  // Wildcard matching a single file.
  assert.deepEqual(await expandGlobs(path.join(ex, "*_GP1.mp4")), [mp4]);
  // Character class wildcard.
  assert.deepEqual(await expandGlobs(path.join(ex, "261129_GP1.xm[l]")), [xml]);
  // Multiple matches, de-duplicated and sorted.
  const highlights = await expandGlobs(
    path.join(ex, "261129_GP1_highlights_t*.xml"),
  );
  assert.equal(highlights.length, 4);
  assert.deepEqual(highlights, [...highlights].sort());
  assert.ok(highlights.some((p) => p.endsWith("t15.xml")));
  assert.ok(highlights.some((p) => p.endsWith("t5.5.xml")));
  // Unmatched wildcard throws.
  await assert.rejects(
    expandGlobs(path.join(ex, "nope_*.mp4")),
    /No files matched wildcard/,
  );
});

test("runCli processes multiple proxy videos with auto-matched timelines", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-multi-"));
  try {
    const exampleXmlText = await fs.readFile(EXAMPLE_XML, "utf8");
    for (const name of ["a", "b"]) {
      const proxyPath = path.join(tmpDir, `${name}.mp4`);
      const timelinePath = path.join(tmpDir, `${name}.xml`);
      const cachePath = path.join(tmpDir, `${name}.analysis.json`);
      await fs.writeFile(proxyPath, "dummy-proxy-bytes", "utf8");
      const proxyStat = await fs.stat(proxyPath);
      await fs.writeFile(timelinePath, exampleXmlText, "utf8");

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
    }

    const stdout = new PassThrough();
    let outputText = "";
    stdout.on("data", (chunk) => {
      outputText += chunk.toString("utf8");
    });

    const code = await runCli(
      [
        path.join(tmpDir, "a.mp4"),
        path.join(tmpDir, "b.mp4"),
        "--threshold",
        "15",
      ],
      { stdout },
    );

    assert.equal(code, 0);

    for (const name of ["a", "b"]) {
      const outXml = await fs.readFile(
        path.join(tmpDir, `${name}_highlights_t15.xml`),
        "utf8",
      );
      const reparsed = parseResolveXml(outXml);
      assert.equal(
        reparsed.sequenceName,
        "261129_GP1 (Resolve) - Highlights (t=15)",
      );
      assert.equal(reparsed.videoTracks[0].clipitems.length, 1);
      assert.equal(reparsed.videoTracks[0].clipitems[0].inFrame, 925);
      assert.equal(reparsed.videoTracks[0].clipitems[0].outFrame, 1106);
    }

    assert.match(outputText, /Using cached analysis:/);
    assert.match(
      outputText,
      /Wrote DaVinci Resolve XML:.*a_highlights_t15\.xml/,
    );
    assert.match(
      outputText,
      /Wrote DaVinci Resolve XML:.*b_highlights_t15\.xml/,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runCli lists detected events only when --verbose is given", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jumpcut-verbose-"));
  try {
    const proxyPath = path.join(tmpDir, "demo_proxy.mp4");
    const timelinePath = path.join(tmpDir, "demo_proxy.xml");
    const cachePath = path.join(tmpDir, "demo_proxy.analysis.json");

    await fs.writeFile(proxyPath, "dummy-proxy-bytes", "utf8");
    const proxyStat = await fs.stat(proxyPath);
    const exampleXmlText = await fs.readFile(EXAMPLE_XML, "utf8");
    await fs.writeFile(timelinePath, exampleXmlText, "utf8");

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

    const run = async (extraArgs) => {
      const stdout = new PassThrough();
      let text = "";
      stdout.on("data", (chunk) => {
        text += chunk.toString("utf8");
      });
      const code = await runCli(
        [proxyPath, "--threshold", "15", ...extraArgs],
        { stdout },
      );
      return { code, text };
    };

    // Default: summary only, no per-event listing.
    const normal = await run([]);
    assert.equal(normal.code, 0);
    assert.ok(!/=== Detected Sections of Interest ===/.test(normal.text));
    assert.ok(!/  #\d{2} \|/.test(normal.text));
    assert.match(normal.text, /Summary: 1 event\(s\)/);
    assert.match(
      normal.text,
      /Wrote DaVinci Resolve XML:.*demo_proxy_highlights_t15\.xml/,
    );

    // --verbose: every detected event is listed.
    const verbose = await run(["--verbose"]);
    assert.equal(verbose.code, 0);
    assert.match(verbose.text, /=== Detected Sections of Interest ===/);
    assert.match(verbose.text, /  #01 \| GX018542\.MP4 \|/);
    assert.match(verbose.text, /Summary: 1 event\(s\)/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
