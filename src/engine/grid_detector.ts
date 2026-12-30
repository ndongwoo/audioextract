/** Resolution-independent audiogram plot frame detector and log2/dB grid calibrator. */

import {
  connectedComponentBboxes,
  cropRgba,
  dilateSquare,
  medianU8,
  morphOpenHorizontal,
  morphOpenVertical,
  type RgbaImage,
  toGrayLuma,
  toMinChannel,
} from './image.ts';
import {
  type EarSide,
  type FormType,
  type GridCalibration,
  SUPPORTED_FREQUENCIES,
} from './models.ts';

export function find1dPeaksWeighted(
  profile: Float32Array,
  thresh: number,
  minDist: number,
): number[] {
  const groups: number[][] = [];
  for (let i = 0; i < profile.length; i++) {
    if (profile[i] > thresh) {
      const last = groups[groups.length - 1];
      if (!last || i - last[last.length - 1] > minDist) {
        groups.push([i]);
      } else {
        last.push(i);
      }
    }
  }
  return groups.map((grp) => {
    let wSum = 0;
    let xwSum = 0;
    for (const idx of grp) {
      const w = profile[idx];
      wSum += w;
      xwSum += idx * w;
    }
    return xwSum / Math.max(1e-9, wSum);
  });
}

function linearRegression(xs: number[], ys: number[]): { slope: number; intercept: number } {
  const n = xs.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
  }
  const denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-12) return { slope: 0, intercept: sy / Math.max(1, n) };
  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  return { slope, intercept };
}

function medianNum(arr: number[]): number {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function detectPlotRects(img: RgbaImage): Array<[number, number, number, number]> {
  const { width: w, height: h } = img;
  // Search nearly full height so cropped screenshots (without top A4 header) work identically to full reports.
  const yStart = 0;
  const yEnd = Math.min(h, Math.floor(h * 0.92));
  const roi = cropRgba(img, 0, yStart, w, yEnd - yStart);
  const rw = roi.width;
  const rh = roi.height;

  const minCh = toMinChannel(roi);
  const bgMed = medianU8(minCh);
  const hLen = Math.max(20, Math.floor(w * 0.08));
  const vLen = Math.max(20, Math.floor(Math.min(w, h) * 0.08));
  const dilRad = Math.max(1, Math.round(Math.min(h, w) * 0.001));

  // Try strict threshold first (high-res reports), then progressively relax for low-contrast / antialiased captures.
  const thresholds = [
    Math.min(215, bgMed - 22),
    Math.min(238, bgMed - 18),
    Math.min(242, bgMed - 12),
  ];

  let bestCandidates: Array<[number, number, number, number]> = [];
  for (const thr of thresholds) {
    const dark = new Uint8Array(rw * rh);
    for (let i = 0; i < dark.length; i++) {
      if (minCh[i] < thr) dark[i] = 1;
    }

    // Extract ONLY long horizontal & vertical lines (completely strips axis text labels!)
    const hLines = morphOpenHorizontal(dark, rw, rh, hLen);
    const vLines = morphOpenVertical(dark, rw, rh, vLen);

    const combined = new Uint8Array(rw * rh);
    for (let i = 0; i < combined.length; i++) {
      if (hLines[i] || vLines[i]) combined[i] = 1;
    }

    const frameMask = dilateSquare(combined, rw, rh, dilRad);
    const bboxes = connectedComponentBboxes(frameMask, rw, rh);

    const candidates: Array<[number, number, number, number]> = [];
    for (const [x, y, bw, bh] of bboxes) {
      if (bw > w * 0.24 && bw < w * 0.49 && bh > h * 0.18 && bh < h * 0.92) {
        const aspect = bw / Math.max(1, bh);
        if (aspect >= 0.7 && aspect <= 1.28) {
          let x1 = x + dilRad;
          let y1 = y + dilRad;
          let x2 = x + bw - 1 - dilRad;
          let y2 = y + bh - 1 - dilRad;

          // Snap each border inward past any touching axis labels (e.g. Y-axis numbers) to the
          // true continuous outer frame line (>= 55% coverage along that edge).
          const curH = Math.max(1, y2 - y1 + 1);
          const curW = Math.max(1, x2 - x1 + 1);
          const maxTrimX = Math.floor(curW * 0.12);
          const maxTrimY = Math.floor(curH * 0.12);
          const colCov = (cx: number) => {
            let cnt = 0;
            for (let cy = y1; cy <= y2; cy++) if (vLines[cy * rw + cx]) cnt++;
            return cnt / curH;
          };
          const rowCov = (cy: number) => {
            let cnt = 0;
            const ro = cy * rw;
            for (let cx = x1; cx <= x2; cx++) if (hLines[ro + cx]) cnt++;
            return cnt / curW;
          };
          for (let t = 0; t < maxTrimX && colCov(x1) < 0.55; t++) x1++;
          for (let t = 0; t < maxTrimX && colCov(x2) < 0.55; t++) x2--;
          for (let t = 0; t < maxTrimY && rowCov(y1) < 0.55; t++) y1++;
          for (let t = 0; t < maxTrimY && rowCov(y2) < 0.55; t++) y2--;

          const rrw = Math.max(10, x2 - x1 + 1);
          const rrh = Math.max(10, y2 - y1 + 1);
          const refAspect = rrw / Math.max(1, rrh);
          if (refAspect >= 0.7 && refAspect <= 1.28) {
            candidates.push([x1, y1 + yStart, rrw, rrh]);
          }
        }
      }
    }

    if (candidates.length >= 2) {
      // Pick the best horizontally separated, aligned pair (supports asymmetric left/right cropping too!)
      let bestPair: [[number, number, number, number], [number, number, number, number]] | null = null;
      let bestScore = Infinity;
      for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
          const [a, b] = candidates[i][0] <= candidates[j][0] ? [candidates[i], candidates[j]] : [candidates[j], candidates[i]];
          // Must not overlap horizontally
          if (a[0] + a[2] > b[0] + Math.min(a[2], b[2]) * 0.1) continue;
          const alignCost = Math.abs(a[1] - b[1]) + Math.abs(a[3] - b[3]) + Math.abs(a[2] - b[2]);
          const maxDim = Math.max(a[2], a[3], b[2], b[3]);
          if (alignCost > maxDim * 0.25) continue;
          // Prefer well-aligned and larger plot frames over smaller boxes
          const areaBonus = (a[2] * a[3] + b[2] * b[3]) / Math.max(1, w * h);
          const score = alignCost / Math.max(1, maxDim) - areaBonus * 0.5;
          if (score < bestScore) {
            bestScore = score;
            bestPair = [a, b];
          }
        }
      }
      if (bestPair) return bestPair;
    }

    if (candidates.length > bestCandidates.length) {
      bestCandidates = candidates;
    }
  }

  return bestCandidates.sort((a, b) => a[0] - b[0]);
}

function fitHorizontalDbLines(
  peaks: number[],
  boxH: number,
): { dbY: Record<number, number>; db10Px: number; resid: number } {
  const margin = Math.max(4, boxH * 0.02);
  const inner = peaks.filter((p) => p > margin && p < boxH - margin);
  const expectedDbs = Array.from({ length: 14 }, (_, i) => -10 + i * 10);

  let slope: number;
  let intercept: number;
  let resid: number;

  if (inner.length === 14) {
    const fit = linearRegression(expectedDbs, inner);
    slope = fit.slope;
    intercept = fit.intercept;
    resid =
      inner.reduce((acc, y, idx) => acc + Math.abs(y - (intercept + slope * expectedDbs[idx])), 0) /
      14;
  } else if (inner.length >= 5) {
    const diffs: number[] = [];
    for (let i = 1; i < inner.length; i++) diffs.push(inner[i] - inner[i - 1]);
    const medD = medianNum(diffs);
    const singleDiffs = diffs.filter((d) => d > medD * 0.7 && d < medD * 1.3);
    const estStep = singleDiffs.length ? medianNum(singleDiffs) : medD;

    let bestScore = Infinity;
    slope = estStep / 10;
    intercept = estStep * 2;
    for (const startDb of [-10, 0]) {
      const mDb: number[] = [];
      const mY: number[] = [];
      for (const py of inner) {
        const idx = Math.round((py - inner[0]) / Math.max(1, estStep));
        const dbVal = startDb + idx * 10;
        if (dbVal >= -10 && dbVal <= 120) {
          mDb.push(dbVal);
          mY.push(py);
        }
      }
      if (mDb.length >= 4) {
        const fit = linearRegression(mDb, mY);
        const r =
          mY.reduce((acc, y, idx) => acc + Math.abs(y - (fit.intercept + fit.slope * mDb[idx])), 0) /
          mY.length;
        const yTop = fit.intercept - 10 * fit.slope;
        const yBot = fit.intercept + 120 * fit.slope;
        let pen = 0;
        if (yTop < 2 || yBot > boxH - 2) pen += 50;
        if (startDb === 0 && inner[0] < estStep * 1.45) pen += 10;
        const sc = r + pen;
        if (sc < bestScore) {
          bestScore = sc;
          slope = fit.slope;
          intercept = fit.intercept;
        }
      }
    }
    resid = Math.min(bestScore, 5);
  } else {
    const db10 = boxH / 15;
    slope = db10 / 10;
    intercept = db10 * 2;
    resid = 5;
  }

  const dbY: Record<number, number> = {};
  for (let db = -10; db <= 120; db += 5) {
    dbY[db] = intercept + slope * db;
  }
  return { dbY, db10Px: slope * 10, resid };
}

function fitVerticalFreqLines(
  peaks: number[],
  boxW: number,
  formType: FormType,
): { freqX: Record<number, number>; octavePx: number; frequencies: number[]; resid: number } {
  const margin = Math.max(4, boxW * 0.015);
  const inner = peaks.filter((p) => p > margin && p < boxW - margin);

  const set12 = [...SUPPORTED_FREQUENCIES];
  const set11 = SUPPORTED_FREQUENCIES.slice(0, -1);
  const candSets = formType === 'OTOsuite' ? [set11, set12] : [set12, set11];

  let bestScore = Infinity;
  let bestRes: {
    freqX: Record<number, number>;
    octavePx: number;
    frequencies: number[];
    resid: number;
  } | null = null;

  for (const freqs of candSets) {
    const octaves = freqs.map((f) => Math.log2(f / 125));
    if (inner.length === freqs.length) {
      const fit = linearRegression(octaves, inner);
      const resid =
        inner.reduce((acc, x, i) => acc + Math.abs(x - (fit.intercept + fit.slope * octaves[i])), 0) /
        inner.length;
      if (resid < bestScore) {
        bestScore = resid;
        const freqX: Record<number, number> = {};
        freqs.forEach((f, i) => {
          freqX[f] = fit.intercept + fit.slope * octaves[i];
        });
        bestRes = { freqX, octavePx: fit.slope, frequencies: freqs, resid };
      }
    } else if (inner.length >= 4) {
      const x0 = inner[0];
      const x1 = inner[inner.length - 1];
      const slopeInit = (x1 - x0) / Math.max(1e-6, octaves[octaves.length - 1] - octaves[0]);
      const interceptInit = x0 - slopeInit * octaves[0];
      const mO: number[] = [];
      const mX: number[] = [];
      for (const o of octaves) {
        const pxPred = interceptInit + slopeInit * o;
        let nearest = inner[0];
        let minD = Math.abs(nearest - pxPred);
        for (const p of inner) {
          const dd = Math.abs(p - pxPred);
          if (dd < minD) {
            minD = dd;
            nearest = p;
          }
        }
        if (minD < slopeInit * 0.14) {
          mO.push(o);
          mX.push(nearest);
        }
      }
      if (mO.length >= Math.max(5, freqs.length - 4)) {
        const fit = linearRegression(mO, mX);
        const resid =
          mX.reduce((acc, x, i) => acc + Math.abs(x - (fit.intercept + fit.slope * mO[i])), 0) /
          mX.length;
        const score = resid + (freqs.length - mO.length) * 1.2;
        if (score < bestScore) {
          bestScore = score;
          const freqX: Record<number, number> = {};
          freqs.forEach((f, i) => {
            freqX[f] = fit.intercept + fit.slope * octaves[i];
          });
          bestRes = { freqX, octavePx: fit.slope, frequencies: freqs, resid };
        }
      }
    }
  }

  if (bestRes) return bestRes;

  const freqs = candSets[0];
  const maxOct = Math.log2(freqs[freqs.length - 1] / 125);
  const padL = boxW * 0.05;
  const padR = boxW * 0.04;
  const slope = (boxW - padL - padR) / maxOct;
  const freqX: Record<number, number> = {};
  for (const f of freqs) freqX[f] = padL + slope * Math.log2(f / 125);
  return { freqX, octavePx: slope, frequencies: freqs, resid: 6.0 };
}

export function calibrateGrid(
  img: RgbaImage,
  plotRect: [number, number, number, number],
  ear: EarSide,
  formType: FormType,
): GridCalibration {
  const [x, y, rw, rh] = plotRect;
  const box = cropRgba(img, x, y, rw, rh);
  const gray = toGrayLuma(box);
  const valid = new Uint8Array(rw * rh);
  const d = box.data;
  for (let i = 0; i < rw * rh; i++) {
    const o = i * 4;
    const r = d[o];
    const g = d[o + 1];
    const b = d[o + 2];
    if (Math.abs(r - g) <= 22 && Math.abs(b - g) <= 22) valid[i] = 1;
  }

  const bgMed = medianU8(gray, valid);
  const bTrim = Math.max(2, Math.round(Math.min(rw, rh) * 0.008));
  const minVDist = Math.max(4, Math.round(rw * 0.022));
  const minHDist = Math.max(4, Math.round(rh * 0.025));
  const marginV = Math.max(4, rw * 0.015);
  const marginH = Math.max(4, rh * 0.02);
  const countInner = (peaks: number[], margin: number, limit: number) =>
    peaks.filter((p) => p > margin && p < limit - margin).length;

  const projectLines = (gridThresh: number) => {
    const vProj = new Float32Array(rw);
    const hProj = new Float32Array(rh);

    for (let cx = 0; cx < rw; cx++) {
      let num = 0;
      let den = 0;
      for (let cy = bTrim; cy < rh - bTrim; cy++) {
        const idx = cy * rw + cx;
        if (valid[idx]) {
          den++;
          if (gray[idx] < gridThresh) num++;
        }
      }
      vProj[cx] = num / Math.max(1, den);
    }

    for (let cy = 0; cy < rh; cy++) {
      let num = 0;
      let den = 0;
      const ro = cy * rw;
      for (let cx = bTrim; cx < rw - bTrim; cx++) {
        const idx = ro + cx;
        if (valid[idx]) {
          den++;
          if (gray[idx] < gridThresh) num++;
        }
      }
      hProj[cy] = num / Math.max(1, den);
    }

    let vp = find1dPeaksWeighted(vProj, 0.18, minVDist);
    let hp = find1dPeaksWeighted(hProj, 0.18, minHDist);
    if (countInner(vp, marginV, rw) < 11) {
      const vpLow = find1dPeaksWeighted(vProj, 0.1, minVDist);
      if (countInner(vpLow, marginV, rw) <= 14 && countInner(vpLow, marginV, rw) > countInner(vp, marginV, rw)) {
        vp = vpLow;
      }
    }
    if (countInner(hp, marginH, rh) < 14) {
      const hpLow = find1dPeaksWeighted(hProj, 0.1, minHDist);
      if (countInner(hpLow, marginH, rh) <= 16 && countInner(hpLow, marginH, rh) > countInner(hp, marginH, rh)) {
        hp = hpLow;
      }
    }
    return { vPeaks: vp, hPeaks: hp };
  };

  const strictThresh = Math.max(120, bgMed - Math.max(18, (255 - bgMed) * 0.4 + 14));
  let { vPeaks, hPeaks } = projectLines(strictThresh);

  // Fallback for faint antialiased grid lines on low-resolution screenshots
  const innerH = countInner(hPeaks, marginH, rh);
  const innerV = countInner(vPeaks, marginV, rw);
  if (innerH < 14 || innerV < 11) {
    const soft = projectLines(Math.max(120, bgMed - 12));
    const softInnerH = countInner(soft.hPeaks, marginH, rh);
    const softInnerV = countInner(soft.vPeaks, marginV, rw);
    if (innerH < 14 && softInnerH <= 16 && Math.abs(softInnerH - 14) < Math.abs(innerH - 14)) {
      hPeaks = soft.hPeaks;
    }
    if (innerV < 11 && softInnerV <= 14 && softInnerV > innerV) {
      vPeaks = soft.vPeaks;
    }
  }

  const hFit = fitHorizontalDbLines(hPeaks, rh);
  const vFit = fitVerticalFreqLines(vPeaks, rw, formType);

  const freqXAbs: Record<number, number> = {};
  for (const f of vFit.frequencies) freqXAbs[f] = x + vFit.freqX[f];
  const dbYAbs: Record<number, number> = {};
  for (let db = -10; db <= 120; db += 5) dbYAbs[db] = y + hFit.dbY[db];

  return {
    ear,
    plot_rect: plotRect,
    freq_x: freqXAbs,
    db_y: dbYAbs,
    octave_px: vFit.octavePx,
    db10_px: hFit.db10Px,
    frequencies: vFit.frequencies,
    x_residual_px: vFit.resid,
    y_residual_px: hFit.resid,
  };
}
