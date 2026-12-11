import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveEventCounter, MotionAnalyzer, parseRoi, segmentMotion } from '../src/detector.mjs';

function makeSolidFrame(w, h, value) {
  const buf = new Uint8Array(w * h);
  buf.fill(value);
  return buf;
}

function drawRect(buf, w, h, rx, ry, rw, rh, value) {
  const xEnd = Math.min(w, rx + rw);
  const yEnd = Math.min(h, ry + rh);
  for (let y = Math.max(0, ry); y < yEnd; y += 1) {
    const row = y * w;
    for (let x = Math.max(0, rx); x < xEnd; x += 1) {
      buf[row + x] = value;
    }
  }
}

test('MotionAnalyzer ignores global brightness shifts and detects localized foreground motion', () => {
  const w = 160;
  const h = 90;
  const analyzer = new MotionAnalyzer({ width: w, height: h });

  const f0 = makeSolidFrame(w, h, 80);
  assert.equal(analyzer.processFrame(f0).score, 0);

  // Global cloud/exposure shift (+25 across whole frame)
  const f1 = makeSolidFrame(w, h, 105);
  const cloudMetrics = analyzer.processFrame(f1);
  assert.ok(cloudMetrics.score < 1.0, `Expected cloud shift < 1.0, got ${cloudMetrics.score}`);

  // Horse jumps across center-right of frame
  const f2 = makeSolidFrame(w, h, 105);
  drawRect(f2, w, h, 50, 20, 45, 50, 220);
  const horseMetrics = analyzer.processFrame(f2);
  assert.ok(
    horseMetrics.score > 15,
    `Expected strong jump motion > 15, got ${horseMetrics.score}`
  );
});

test('MotionAnalyzer.reset eliminates false-positive spikes across hard clip cuts', () => {
  const w = 160;
  const h = 90;
  const analyzer = new MotionAnalyzer({ width: w, height: h });

  // Clip A: bright left half, dark right half
  const clipA = makeSolidFrame(w, h, 40);
  drawRect(clipA, w, h, 0, 0, 80, 90, 200);
  assert.equal(analyzer.processFrame(clipA).score, 0);

  // Hard cut to Clip B (inverted pattern) -> reset before processing first frame of Clip B
  analyzer.reset();
  const clipB = makeSolidFrame(w, h, 200);
  drawRect(clipB, w, h, 0, 0, 80, 90, 40);
  assert.equal(analyzer.processFrame(clipB).score, 0);
});

test('MotionAnalyzer respects normalized ROI bounds', () => {
  const w = 160;
  const h = 90;
  const roi = parseRoi('0,0.5,1,0.5');
  const analyzer = new MotionAnalyzer({ width: w, height: h, roi });

  const f0 = makeSolidFrame(w, h, 80);
  analyzer.processFrame(f0);

  // Motion only in top half (outside ROI)
  const f1 = makeSolidFrame(w, h, 80);
  drawRect(f1, w, h, 20, 5, 60, 25, 230);
  assert.equal(analyzer.processFrame(f1).score, 0);

  // Motion in bottom half (inside ROI)
  const f2 = makeSolidFrame(w, h, 80);
  drawRect(f2, w, h, 40, 50, 40, 30, 230);
  assert.ok(analyzer.processFrame(f2).score > 10);
});

test('segmentMotion applies hysteresis, glitch filtering, merge gap, and pre/post buffers', () => {
  const samples = [];
  for (let i = 0; i < 160; i += 1) {
    const t = i * 0.25;
    let score = 0.5;
    if (Math.abs(t - 4.0) < 0.01) score = 12; // 0.25s glitch < 0.4s minDuration
    if (t >= 10.0 && t <= 11.0) score = 15;
    if (t >= 12.25 && t <= 13.0) score = 9;
    if (t >= 25.0 && t <= 26.5) score = 20;
    samples.push({ timestampSec: t, score });
  }

  const events = segmentMotion(samples, {
    totalDurationSec: 40,
    triggerScore: 6,
    sustainScore: 2.5,
    minDurationSec: 0.4,
    mergeGapSec: 2.0,
    preBufferSec: 3.0,
    postBufferSec: 2.0,
  });

  assert.equal(events.length, 2);
  assert.equal(events[0].startSec, 7.0);
  assert.equal(events[0].endSec, 15.25);
  assert.equal(events[0].peakScore, 15);
  assert.equal(events[1].startSec, 22.0);
  assert.equal(events[1].endSec, 28.75);
});

test('LiveEventCounter tracks bursts, merge gap, and cut boundaries', () => {
  const counter = new LiveEventCounter({
    triggerScore: 6,
    sustainScore: 2.5,
    mergeGapSec: 3.0,
  });

  // Burst 1 at t=1.0..1.5, then brief gap 1.75..2.5, second burst at 3.0 (merged into event 1)
  assert.equal(counter.update(0.5, 1.0), 0);
  assert.equal(counter.update(1.0, 10.0), 1);
  assert.equal(counter.update(1.5, 1.0), 1);
  assert.equal(counter.update(3.0, 9.0), 1);
  assert.equal(counter.update(3.5, 0.5), 1);

  // Event 2 after >3s gap
  assert.equal(counter.update(7.0, 12.0), 2);
  assert.equal(counter.update(7.5, 0.5), 2);

  // Hard cut resets merge window so immediate motion at t=8.0 counts as new event
  counter.resetBoundary();
  assert.equal(counter.update(8.0, 12.0), 3);
});
