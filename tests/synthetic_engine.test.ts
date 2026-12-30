/** Pure synthetic audiogram test (runs in CI with zero private clinical files). */

import { describe, expect, it } from 'vitest';

import { formatEmrText } from '../src/engine/emr_formats.ts';
import { calibrateGrid, detectPlotRects } from '../src/engine/grid_detector.ts';
import type { RgbaImage } from '../src/engine/image.ts';
import { createEmptyEar, SUPPORTED_FREQUENCIES, type AudiogramResult } from '../src/engine/models.ts';
import { detectSymbolsForEar } from '../src/engine/symbols.ts';

function setPixel(img: RgbaImage, x: number, y: number, r: number, g: number, b: number) {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (xi < 0 || xi >= img.width || yi < 0 || yi >= img.height) return;
  const o = (yi * img.width + xi) * 4;
  img.data[o] = r;
  img.data[o + 1] = g;
  img.data[o + 2] = b;
  img.data[o + 3] = 255;
}

function drawLineRgba(
  img: RgbaImage,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
  g: number,
  b: number,
  thick = 2,
) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1)));
  const rad = Math.floor(thick / 2);
  for (let i = 0; i <= steps; i++) {
    const cx = x1 + ((x2 - x1) * i) / steps;
    const cy = y1 + ((y2 - y1) * i) / steps;
    for (let dy = -rad; dy <= rad; dy++) {
      for (let dx = -rad; dx <= rad; dx++) {
        setPixel(img, cx + dx, cy + dy, r, g, b);
      }
    }
  }
}

function drawCircleRgba(
  img: RgbaImage,
  cx: number,
  cy: number,
  radius: number,
  r: number,
  g: number,
  b: number,
  thick = 2,
) {
  const steps = Math.max(48, Math.ceil(2 * Math.PI * radius * 2));
  const rad = Math.floor(thick / 2);
  for (let i = 0; i < steps; i++) {
    const ang = (2 * Math.PI * i) / steps;
    const px = cx + radius * Math.cos(ang);
    const py = cy + radius * Math.sin(ang);
    for (let dy = -rad; dy <= rad; dy++) {
      for (let dx = -rad; dx <= rad; dx++) {
        setPixel(img, px + dx, py + dy, r, g, b);
      }
    }
  }
}

function buildSyntheticReport(): RgbaImage {
  const width = 1200;
  const height = 1600;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 246;
    data[i * 4 + 1] = 246;
    data[i * 4 + 2] = 246;
    data[i * 4 + 3] = 255;
  }
  const img: RgbaImage = { width, height, data };

  const plotY = Math.floor(height * 0.32);
  const plotW = Math.floor(width * 0.38);
  const plotH = Math.floor(height * 0.32);
  const rects: Array<[number, number, number, number]> = [
    [Math.floor(width * 0.08), plotY, plotW, plotH],
    [Math.floor(width * 0.54), plotY, plotW, plotH],
  ];

  for (let side = 0; side < 2; side++) {
    const [px, py, pw, ph] = rects[side];
    // Fill white plot background
    for (let y = py; y < py + ph; y++) {
      for (let x = px; x < px + pw; x++) setPixel(img, x, y, 255, 255, 255);
    }
    // Outer frame
    drawLineRgba(img, px, py, px + pw, py, 120, 120, 120, 2);
    drawLineRgba(img, px, py + ph, px + pw, py + ph, 120, 120, 120, 2);
    drawLineRgba(img, px, py, px, py + ph, 120, 120, 120, 2);
    drawLineRgba(img, px + pw, py, px + pw, py + ph, 120, 120, 120, 2);

    // 14 horizontal dB lines (-10..120)
    const db10 = ph / 15;
    for (let i = 0; i < 14; i++) {
      const gy = py + db10 * (i + 1);
      drawLineRgba(img, px + 1, gy, px + pw - 1, gy, 180, 180, 180, 1);
    }

    // 12 vertical log2 frequency lines (125..12000)
    const maxOct = Math.log2(12000 / 125);
    const padL = pw * 0.055;
    const octPx = (pw - padL * 1.9) / maxOct;
    const fx: Record<number, number> = {};
    for (const f of SUPPORTED_FREQUENCIES) {
      fx[f] = px + padL + Math.log2(f / 125) * octPx;
      drawLineRgba(img, fx[f], py + 1, fx[f], py + ph - 1, 180, 180, 180, 1);
    }

    const yOf = (db: number) => py + db10 * ((db + 10) / 10 + 1);
    const r = db10 * 0.34;

    if (side === 0) {
      // Right ear (red): AC O at 500:20, 1000:30, 2000:40 + connecting lines across 750 & 1500
      drawLineRgba(img, fx[500], yOf(20), fx[1000], yOf(30), 210, 60, 60, 2);
      drawLineRgba(img, fx[1000], yOf(30), fx[2000], yOf(40), 210, 60, 60, 2);
      for (const [f, d] of [[500, 20], [1000, 30], [2000, 40]] as const) {
        drawCircleRgba(img, fx[f], yOf(d), r, 210, 60, 60, 2);
      }
    } else {
      // Left ear (blue): AC X at 500:30, 1000:30, 2000:30
      drawLineRgba(img, fx[500], yOf(30), fx[2000], yOf(30), 55, 65, 205, 2);
      for (const f of [500, 1000, 2000] as const) {
        const cx = fx[f];
        const cy = yOf(30);
        drawLineRgba(img, cx - r, cy - r, cx + r, cy + r, 55, 65, 205, 2);
        drawLineRgba(img, cx - r, cy + r, cx + r, cy - r, 55, 65, 205, 2);
      }
    }
  }
  return img;
}

describe('Synthetic audiogram calibration and symbol detection (CI-safe)', () => {
  it('calibrates log2 grid, detects AC symbols, rejects connecting lines, and formats basic EMR', () => {
    const img = buildSyntheticReport();
    const rects = detectPlotRects(img);
    expect(rects.length).toBe(2);

    const gr = calibrateGrid(img, rects[0], 'right', 'Hearing-Clinic A');
    const gl = calibrateGrid(img, rects[1], 'left', 'Hearing-Clinic A');
    expect(gr.x_residual_px).toBeLessThan(1.5);
    expect(gr.y_residual_px).toBeLessThan(1.5);

    const rSym = detectSymbolsForEar(img, gr, 'Hearing-Clinic A');
    const lSym = detectSymbolsForEar(img, gl, 'Hearing-Clinic A');

    expect(Object.keys(rSym.ac).map(Number).sort((a, b) => a - b)).toEqual([500, 1000, 2000]);
    expect(rSym.ac[500].threshold_db).toBe(20);
    expect(rSym.ac[1000].threshold_db).toBe(30);
    expect(rSym.ac[2000].threshold_db).toBe(40);
    expect(rSym.ac[750]).toBeUndefined();
    expect(rSym.ac[1500]).toBeUndefined();

    expect(Object.keys(lSym.ac).map(Number).sort((a, b) => a - b)).toEqual([500, 1000, 2000]);
    expect(lSym.ac[500].threshold_db).toBe(30);
    expect(lSym.ac[1000].threshold_db).toBe(30);
    expect(lSym.ac[2000].threshold_db).toBe(30);

    const res: AudiogramResult = {
      source_name: 'synthetic.png',
      image_width: img.width,
      image_height: img.height,
      form_type: 'Hearing-Clinic A',
      form_confidence: 1,
      test_date: '2026-12-30',
      reliability: 'Good',
      right: { ...createEmptyEar('right'), ac: rSym.ac, bc: rSym.bc },
      left: { ...createEmptyEar('left'), ac: lSym.ac, bc: lSym.bc },
      grids: { right: gr, left: gl },
      processing_time_ms: 50,
      needs_review: false,
      review_reasons: [],
      debug_regions: [],
    };
    expect(formatEmrText(res, 'basic')).toBe('-/30, -/30');
  });
});
