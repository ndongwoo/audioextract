/** Pure synthetic audiogram test (runs in CI with zero private clinical files). */

import { describe, expect, it } from 'vitest';

import { formatEmrText } from '../src/engine/emr_formats.ts';
import { calibrateGrid, detectPlotRects } from '../src/engine/grid_detector.ts';
import { createEmptyEar, type AudiogramResult } from '../src/engine/models.ts';
import { detectSymbolsForEar } from '../src/engine/symbols.ts';
import { buildSyntheticReport } from './synthetic_report.ts';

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
