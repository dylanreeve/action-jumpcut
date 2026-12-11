import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs, runCli } from '../src/cli.mjs';
import { parseResolveXml } from '../src/xmeml.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_XML = path.resolve(__dirname, '../examples/261129_GP1.xml');

test('parseArgs handles proxy + timeline options, --reanalyze, and rejects invalid values', () => {
  const opts = parseArgs([
    'examples\\261129_GP1.mp4',
    'examples\\261129_GP1.xml',
    '--pre',
    '4.5',
    '--post',
    '2.5',
    '--sensitivity',
    'high',
    '--reanalyze',
    '--roi',
    '0.1,0.2,0.8,0.8',
    '-o',
    'out.xml',
  ]);

  assert.deepEqual(opts.inputs, ['examples\\261129_GP1.mp4', 'examples\\261129_GP1.xml']);
  assert.equal(opts.pre, 4.5);
  assert.equal(opts.post, 2.5);
  assert.equal(opts.sensitivity, 'high');
  assert.equal(opts.reanalyze, true);
  assert.deepEqual(opts.roi, { x: 0.1, y: 0.2, w: 0.8, h: 0.8 });
  assert.equal(opts.output, 'out.xml');

  assert.throws(() => parseArgs(['--sensitivity', 'extreme']), /Invalid --sensitivity/);
  assert.throws(() => parseArgs(['--roi', '0.5,0.5,0.8,0.8']), /Invalid --roi/);
});

test('runCli auto-discovers valid analysis cache and includes threshold in title and filename', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jumpcut-cli-'));
  try {
    const proxyPath = path.join(tmpDir, 'demo_proxy.mp4');
    const timelinePath = path.join(tmpDir, 'demo_proxy.xml');
    const cachePath = path.join(tmpDir, 'demo_proxy.analysis.json');

    await fs.writeFile(proxyPath, 'dummy-proxy-bytes', 'utf8');
    const proxyStat = await fs.stat(proxyPath);
    const exampleXmlText = await fs.readFile(EXAMPLE_XML, 'utf8');
    await fs.writeFile(timelinePath, exampleXmlText, 'utf8');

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
      'utf8'
    );

    let outputText = '';
    const stdout = new PassThrough();
    stdout.on('data', (chunk) => {
      outputText += chunk.toString('utf8');
    });

    // Omit -o and omit timeline arg to test auto-XML discovery, auto-cache reuse, and t=15 naming
    const code = await runCli([proxyPath, '--threshold', '15', '--pre', '3', '--post', '2'], {
      stdout,
    });

    assert.equal(code, 0);
    assert.match(outputText, /Using cached analysis:/);
    assert.match(outputText, /1 event\(s\)/);

    const expectedXmlPath = path.join(tmpDir, 'demo_proxy_highlights_t15.xml');
    const outXml = await fs.readFile(expectedXmlPath, 'utf8');
    const reparsed = parseResolveXml(outXml);
    assert.equal(reparsed.sequenceName, '261129_GP1 (Resolve) - Highlights (t=15)');
    assert.equal(reparsed.sequenceRate.timebase, 25);
    assert.equal(reparsed.videoTracks[0].clipitems.length, 1);
    assert.equal(reparsed.videoTracks[0].clipitems[0].inFrame, 925);
    assert.equal(reparsed.videoTracks[0].clipitems[0].outFrame, 1106);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runCli --from-analysis still works explicitly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jumpcut-from-'));
  try {
    const analysisPath = path.join(tmpDir, 'custom.json');
    const xmlPath = path.join(tmpDir, 'out.xml');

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
      'utf8'
    );

    const code = await runCli(
      ['--from-analysis', analysisPath, '--sensitivity', 'low', '-o', xmlPath],
      { stdout: new PassThrough() }
    );
    assert.equal(code, 0);
    const reparsed = parseResolveXml(await fs.readFile(xmlPath, 'utf8'));
    assert.equal(reparsed.sequenceName, '261129_GP1 (Resolve) - Highlights (t=10)');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
