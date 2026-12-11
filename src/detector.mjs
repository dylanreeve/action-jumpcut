export const SENSITIVITY_PRESETS = {
  low: {
    pixelThreshold: 18,
    triggerScore: 10.0,
    sustainScore: 4.5,
  },
  medium: {
    pixelThreshold: 18,
    triggerScore: 5.5,
    sustainScore: 2.5,
  },
  high: {
    pixelThreshold: 18,
    triggerScore: 3.0,
    sustainScore: 1.4,
  },
};

/**
 * Parse a normalized ROI string "x,y,w,h" (values in 0..1) into validated bounds.
 *
 * @param {string|undefined|null} roiStr
 * @returns {{ x: number, y: number, w: number, h: number } | null}
 */
export function parseRoi(roiStr) {
  if (!roiStr) return null;
  const parts = String(roiStr)
    .split(",")
    .map((p) => Number.parseFloat(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --roi "${roiStr}". Expected 4 numbers: x,y,w,h (normalized 0..1).`,
    );
  }
  const [x, y, w, h] = parts;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) {
    throw new Error(
      `Invalid --roi "${roiStr}". Values must be in 0..1 with x+w <= 1 and y+h <= 1.`,
    );
  }
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

/**
 * Stateful frame-by-frame motion analyzer optimized for static cameras (e.g. jump-mounted GoPros).
 * Uses global illumination compensation, adaptive background subtraction, short-term frame delta,
 * and spatial block clustering so concentrated foreground motion (a horse jumping) stands out over
 * cloud shadows or dispersed background foliage movement.
 */
export class MotionAnalyzer {
  /**
   * @param {{
   *   width: number,
   *   height: number,
   *   pixelThreshold?: number,
   *   gridCols?: number,
   *   gridRows?: number,
   *   bgAlphaQuiet?: number,
   *   bgAlphaActive?: number,
   *   roi?: { x: number, y: number, w: number, h: number } | null
   * }} options
   */
  constructor(options) {
    this.width = options.width;
    this.height = options.height;
    this.pixelThreshold = options.pixelThreshold ?? 18;
    this.gridCols = options.gridCols ?? 16;
    this.gridRows = options.gridRows ?? 9;
    this.bgAlphaQuiet = options.bgAlphaQuiet ?? 0.25;
    this.bgAlphaActive = options.bgAlphaActive ?? 0.2;

    const roi = options.roi || { x: 0, y: 0, w: 1, h: 1 };
    this.x0 = Math.max(0, Math.floor(roi.x * this.width));
    this.y0 = Math.max(0, Math.floor(roi.y * this.height));
    this.x1 = Math.min(
      this.width,
      Math.max(this.x0 + 1, Math.ceil((roi.x + roi.w) * this.width)),
    );
    this.y1 = Math.min(
      this.height,
      Math.max(this.y0 + 1, Math.ceil((roi.y + roi.h) * this.height)),
    );
    this.roiW = this.x1 - this.x0;
    this.roiH = this.y1 - this.y0;
    this.roiPixels = this.roiW * this.roiH;

    this.bg = null;
    this.prev = null;
    this.blockActiveCounts = new Int32Array(this.gridCols * this.gridRows);
    this.blockTotalCounts = new Int32Array(this.gridCols * this.gridRows);
    this.blockRatios = new Float32Array(this.gridCols * this.gridRows);
  }

  /**
   * Reset background/previous frame state (e.g. at timeline clip cut boundaries).
   */
  reset() {
    this.bg = null;
    this.prev = null;
  }

  /**
   * Process a single grayscale frame and return motion metrics.
   *
   * @param {Uint8Array} frame
   * @returns {{ score: number, globalPct: number, clusterPct: number }}
   */
  processFrame(frame) {
    const { width, x0, y0, x1, y1, roiW, roiH, roiPixels, gridCols, gridRows } =
      this;

    if (!this.bg) {
      this.bg = Float32Array.from(frame);
      this.prev = Uint8Array.from(frame);
      return { score: 0, globalPct: 0, clusterPct: 0 };
    }

    // Pass 1: Compute mean brightness shift relative to background and previous frame
    // to cancel global cloud/auto-exposure changes.
    let sumBgDelta = 0;
    let sumPrevDelta = 0;
    for (let y = y0; y < y1; y += 1) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x += 1) {
        const idx = rowOffset + x;
        const val = frame[idx];
        sumBgDelta += val - this.bg[idx];
        sumPrevDelta += val - this.prev[idx];
      }
    }
    const meanBgDelta = sumBgDelta / roiPixels;
    const meanPrevDelta = sumPrevDelta / roiPixels;

    this.blockActiveCounts.fill(0);
    this.blockTotalCounts.fill(0);

    let totalActive = 0;
    const thresh = this.pixelThreshold;
    const bgAlphaQuiet = this.bgAlphaQuiet;
    const bgAlphaActive = this.bgAlphaActive;

    // Pass 2: Classify active foreground pixels, bin into spatial grid, and update adaptive background.
    for (let y = y0; y < y1; y += 1) {
      const rowOffset = y * width;
      const by = Math.min(
        gridRows - 1,
        Math.floor(((y - y0) * gridRows) / roiH),
      );
      const blockRowOffset = by * gridCols;

      for (let x = x0; x < x1; x += 1) {
        const idx = rowOffset + x;
        const bx = Math.min(
          gridCols - 1,
          Math.floor(((x - x0) * gridCols) / roiW),
        );
        const bIdx = blockRowOffset + bx;

        const val = frame[idx];
        const bgDiff = Math.abs(val - this.bg[idx] - meanBgDelta);
        const prevDiff = Math.abs(val - this.prev[idx] - meanPrevDelta);
        const isActive = bgDiff > thresh || prevDiff * 1.15 > thresh;

        this.blockTotalCounts[bIdx] += 1;
        if (isActive) {
          totalActive += 1;
          this.blockActiveCounts[bIdx] += 1;
          this.bg[idx] =
            this.bg[idx] * (1 - bgAlphaActive) + val * bgAlphaActive;
        } else {
          this.bg[idx] = this.bg[idx] * (1 - bgAlphaQuiet) + val * bgAlphaQuiet;
        }

        this.prev[idx] = val;
      }
    }

    const globalPct = (totalActive / roiPixels) * 100;

    // Compute per-block active percentage and average the top ~10% most active blocks
    let validBlocks = 0;
    for (let i = 0; i < this.blockRatios.length; i += 1) {
      const total = this.blockTotalCounts[i];
      if (total > 0) {
        this.blockRatios[validBlocks] =
          (this.blockActiveCounts[i] / total) * 100;
        validBlocks += 1;
      }
    }

    let clusterPct = 0;
    if (validBlocks > 0) {
      const activeView = this.blockRatios.subarray(0, validBlocks);
      activeView.sort();
      const topK = Math.max(2, Math.round(validBlocks * 0.1));
      const count = Math.min(topK, validBlocks);
      let sumTop = 0;
      for (let i = validBlocks - count; i < validBlocks; i += 1) {
        sumTop += activeView[i];
      }
      clusterPct = sumTop / count;
    }

    const score = 0.45 * globalPct + 0.55 * clusterPct;
    return {
      score: Number(score.toFixed(3)),
      globalPct: Number(globalPct.toFixed(3)),
      clusterPct: Number(clusterPct.toFixed(3)),
    };
  }
}

/**
 * Segment a chronological array of motion samples into buffered events of interest.
 *
 * @param {Array<{ timestampSec: number, score: number, globalPct?: number, clusterPct?: number }>} samples
 * @param {{
 *   totalDurationSec: number,
 *   triggerScore?: number,
 *   sustainScore?: number,
 *   minDurationSec?: number,
 *   mergeGapSec?: number,
 *   preBufferSec?: number,
 *   postBufferSec?: number,
 *   keyframesOnly?: boolean
 * }} options
 * @returns {Array<{
 *   startSec: number,
 *   endSec: number,
 *   rawStartSec: number,
 *   rawEndSec: number,
 *   peakSec: number,
 *   peakScore: number
 * }>}
 */
export function segmentMotion(samples, options) {
  const {
    totalDurationSec,
    triggerScore = SENSITIVITY_PRESETS.medium.triggerScore,
    sustainScore = SENSITIVITY_PRESETS.medium.sustainScore,
    minDurationSec = 0.4,
    mergeGapSec = 3.0,
    preBufferSec = 3.0,
    postBufferSec = 2.0,
    keyframesOnly = false,
  } = options;

  if (!samples || samples.length === 0 || totalDurationSec <= 0) {
    return [];
  }

  // Estimate typical sample interval so single-keyframe detections still have realistic duration
  let medianStep = 0.25;
  if (samples.length > 1) {
    const steps = [];
    for (let i = 1; i < Math.min(samples.length, 50); i += 1) {
      const dt = samples[i].timestampSec - samples[i - 1].timestampSec;
      if (dt > 0) steps.push(dt);
    }
    if (steps.length > 0) {
      steps.sort((a, b) => a - b);
      medianStep = steps[Math.floor(steps.length / 2)];
    }
  }

  // Step 1: Hysteresis thresholding into raw active segments
  const rawSegments = [];
  let active = null;

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    const nextTime =
      i + 1 < samples.length
        ? samples[i + 1].timestampSec
        : Math.min(totalDurationSec, s.timestampSec + medianStep);

    if (!active) {
      if (s.score >= triggerScore) {
        active = {
          rawStartSec: s.timestampSec,
          rawEndSec: nextTime,
          peakSec: s.timestampSec,
          peakScore: s.score,
          sampleCount: 1,
        };
      }
    } else if (s.score >= sustainScore) {
      active.rawEndSec = nextTime;
      active.sampleCount += 1;
      if (s.score > active.peakScore) {
        active.peakScore = s.score;
        active.peakSec = s.timestampSec;
      }
    } else {
      rawSegments.push(active);
      active = null;
    }
  }
  if (active) {
    rawSegments.push(active);
  }

  if (rawSegments.length === 0) {
    return [];
  }

  // Step 2: Merge nearby raw segments within mergeGapSec BEFORE filtering minDurationSec
  // (helps catch intermittent motion at the start of a motion event).
  const mergedRaw = [rawSegments[0]];
  for (let i = 1; i < rawSegments.length; i += 1) {
    const prev = mergedRaw[mergedRaw.length - 1];
    const curr = rawSegments[i];
    if (curr.rawStartSec - prev.rawEndSec <= mergeGapSec) {
      prev.rawEndSec = Math.max(prev.rawEndSec, curr.rawEndSec);
      prev.sampleCount += curr.sampleCount;
      if (curr.peakScore > prev.peakScore) {
        prev.peakScore = curr.peakScore;
        prev.peakSec = curr.peakSec;
      }
    } else {
      mergedRaw.push(curr);
    }
  }

  // Step 3: Filter out tiny transient glitches shorter than minDurationSec
  // In keyframe-only mode (~1 fps), allow single strong keyframes if minDurationSec <= medianStep * 1.1
  const effectiveMinDuration = keyframesOnly
    ? Math.min(minDurationSec, medianStep * 0.9)
    : minDurationSec;

  const filtered = mergedRaw.filter(
    (seg) => seg.rawEndSec - seg.rawStartSec >= effectiveMinDuration,
  );

  if (filtered.length === 0) {
    return [];
  }

  // Step 4: Expand with configurable pre/post buffers and clamp to [0, totalDurationSec]
  const buffered = filtered.map((seg) => ({
    startSec: Math.max(0, seg.rawStartSec - preBufferSec),
    endSec: Math.min(totalDurationSec, seg.rawEndSec + postBufferSec),
    rawStartSec: seg.rawStartSec,
    rawEndSec: seg.rawEndSec,
    peakSec: seg.peakSec,
    peakScore: seg.peakScore,
  }));

  // Step 5: Merge any overlapping/touching buffered intervals so timeline has no duplicates
  const finalEvents = [buffered[0]];
  for (let i = 1; i < buffered.length; i += 1) {
    const prev = finalEvents[finalEvents.length - 1];
    const curr = buffered[i];
    if (curr.startSec <= prev.endSec) {
      prev.endSec = Math.max(prev.endSec, curr.endSec);
      prev.rawEndSec = Math.max(prev.rawEndSec, curr.rawEndSec);
      if (curr.peakScore > prev.peakScore) {
        prev.peakScore = curr.peakScore;
        prev.peakSec = curr.peakSec;
      }
    } else {
      finalEvents.push(curr);
    }
  }

  return finalEvents;
}

/**
 * Lightweight incremental event counter for live progress reporting during video decoding.
 * Tracks hysteresis bursts and merges bursts closer than mergeGapSec.
 */
export class LiveEventCounter {
  /**
   * @param {{ triggerScore: number, sustainScore: number, mergeGapSec?: number }} options
   */
  constructor(options) {
    this.triggerScore = options.triggerScore;
    this.sustainScore = options.sustainScore;
    this.mergeGapSec = options.mergeGapSec ?? 3.0;
    this.active = false;
    this.lastEventEndSec = -Infinity;
    this.count = 0;
  }

  /**
   * Call when crossing a hard clip cut boundary so bursts do not merge across unrelated clips.
   */
  resetBoundary() {
    this.active = false;
    this.lastEventEndSec = -Infinity;
  }

  /**
   * Update live event count with one sample.
   *
   * @param {number} timestampSec
   * @param {number} score
   * @returns {number} Current event count
   */
  update(timestampSec, score) {
    if (!this.active) {
      if (score >= this.triggerScore) {
        this.active = true;
        if (timestampSec - this.lastEventEndSec > this.mergeGapSec) {
          this.count += 1;
        }
      }
    } else if (score >= this.sustainScore) {
      this.lastEventEndSec = timestampSec;
    } else {
      this.lastEventEndSec = timestampSec;
      this.active = false;
    }
    return this.count;
  }
}
