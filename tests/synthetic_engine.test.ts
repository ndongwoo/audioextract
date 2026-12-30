/** Pure synthetic audiogram test (runs in CI with zero private clinical files). */

import { describe, expect, it } from 'vitest';

import { formatEmrText } from '../src/engine/emr_formats.ts';
import { calibrateGrid, detectPlotRects } from '../src/engine/grid_detector.ts';
import { resizeRgbaBicubic, type RgbaImage } from '../src/engine/image.ts';
import { createEmptyEar, type AudiogramResult } from '../src/engine/models.ts';
import type { OcrEngine } from '../src/engine/ocr.ts';
import { extractAudiogram } from '../src/engine/pipeline.ts';
import { detectSymbolsForEar } from '../src/engine/symbols.ts';
import { buildSyntheticReport } from './synthetic_report.ts';

/** Box-filter downsample to simulate low-resolution antialiased EMR viewer captures. */
function downsampleBox(src: RgbaImage, dw: number, dh: number): RgbaImage {
  const out = new Uint8ClampedArray(dw * dh * 4);
  const rx = src.width / dw;
  const ry = src.height / dh;
  for (let y = 0; y < dh; y++) {
    const sy0 = Math.floor(y * ry);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * ry)));
    for (let x = 0; x < dw; x++) {
      const sx0 = Math.floor(x * rx);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * rx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const o = (sy * src.width + sx) * 4;
          r += src.data[o];
          g += src.data[o + 1];
          b += src.data[o + 2];
          a += src.data[o + 3];
          n++;
        }
      }
      const d = (y * dw + x) * 4;
      out[d] = Math.round(r / n);
      out[d + 1] = Math.round(g / n);
      out[d + 2] = Math.round(b / n);
      out[d + 3] = Math.round(a / n);
    }
  }
  return { width: dw, height: dh, data: out };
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

  it('extracts low-resolution (~422px) antialiased captures and maps coordinates back', async () => {
    const full = buildSyntheticReport();
    const smallW = 422;
    const smallH = Math.round((full.height * smallW) / full.width);
    const small = downsampleBox(full, smallW, smallH);

    // Quick sanity check on resizeRgbaBicubic dimensions
    const up = resizeRgbaBicubic(small, 844, smallH * 2);
    expect(up.width).toBe(844);
    expect(up.height).toBe(smallH * 2);

    const stubOcr = {
      recognizeText: async () => ({ text: 'Hearing-Clinic A Session Date : 2026-12-30 Reliability Good', confidence: 0.95 }),
      recognizeNumberCell: async () => ({ value: null, confidence: 1, raw: '', unread: false }),
      terminate: async () => {},
    } as unknown as OcrEngine;

    const res = await extractAudiogram(small, 'pasted-lowres.png', stubOcr, undefined, 'Hearing-Clinic A');
    expect(res.image_width).toBe(smallW);
    expect(res.image_height).toBe(smallH);
    expect(res.grids.right).toBeDefined();
    expect(res.grids.left).toBeDefined();
    expect(res.grids.right!.plot_rect[0] + res.grids.right!.plot_rect[2]).toBeLessThanOrEqual(smallW);
    expect(res.grids.left!.plot_rect[0] + res.grids.left!.plot_rect[2]).toBeLessThanOrEqual(smallW);

    expect(res.right.ac[500]?.threshold_db).toBe(20);
    expect(res.right.ac[1000]?.threshold_db).toBe(30);
    expect(res.right.ac[2000]?.threshold_db).toBe(40);
    expect(res.left.ac[500]?.threshold_db).toBe(30);
    expect(res.left.ac[1000]?.threshold_db).toBe(30);
    expect(res.left.ac[2000]?.threshold_db).toBe(30);
    expect(res.right.ac[500]?.pixel_x).toBeLessThan(smallW * 0.5);
    expect(res.left.ac[500]?.pixel_x).toBeGreaterThan(smallW * 0.5);
    expect(formatEmrText(res, 'basic')).toBe('-/30, -/30');
  });

  it('auto-detects and extracts tightly cropped reports without top A4 header', async () => {
    const full = buildSyntheticReport();
    // Crop tightly around the two plots (strip top header & bottom margins)
    const cropY = Math.floor(full.height * 0.28);
    const cropH = Math.floor(full.height * 0.42);
    const cropped: RgbaImage = {
      width: full.width,
      height: cropH,
      data: full.data.slice(cropY * full.width * 4, (cropY + cropH) * full.width * 4),
    };
    // Color the two plot outer borders red (Right) and blue (Left) like OTOsuite
    const rects = detectPlotRects(cropped);
    expect(rects.length).toBe(2);
    const paintBorder = (rect: [number, number, number, number], r: number, g: number, b: number) => {
      const [rx, ry, rw, rh] = rect;
      for (let x = rx; x < rx + rw; x++) {
        for (const y of [ry, ry + 1, ry + rh - 2, ry + rh - 1]) {
          const o = (y * cropped.width + x) * 4;
          cropped.data[o] = r;
          cropped.data[o + 1] = g;
          cropped.data[o + 2] = b;
        }
      }
      for (let y = ry; y < ry + rh; y++) {
        for (const x of [rx, rx + 1, rx + rw - 2, rx + rw - 1]) {
          const o = (y * cropped.width + x) * 4;
          cropped.data[o] = r;
          cropped.data[o + 1] = g;
          cropped.data[o + 2] = b;
        }
      }
    };
    paintBorder(rects[0], 210, 40, 40);
    paintBorder(rects[1], 40, 60, 210);

    const stubOcr = {
      recognizeText: async () => ({ text: '', confidence: 0 }),
      recognizeNumberCell: async () => ({ value: null, confidence: 1, raw: '', unread: false }),
      terminate: async () => {},
    } as unknown as OcrEngine;

    // Auto-detect form without forcedForm!
    const res = await extractAudiogram(cropped, 'cropped-otosuite.png', stubOcr);
    expect(res.form_type).toBe('OTOsuite');
    expect(res.grids.right).toBeDefined();
    expect(res.grids.left).toBeDefined();
  });
});
