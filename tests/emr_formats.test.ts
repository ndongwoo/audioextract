import { describe, expect, it } from 'vitest';

import {
  DEFAULT_EMR_FORMAT_ID,
  WEIGHTS_6FREQ,
  calcWeightedAvg,
  formatAvgToken,
  formatEmrText,
  listEmrFormats,
  registerEmrFormat,
} from '../src/engine/emr_formats.ts';
import {
  type AudiogramResult,
  createEmptyEar,
  type ThresholdPoint,
} from '../src/engine/models.ts';

function pt(
  ear: 'right' | 'left',
  conduction: 'AC' | 'BC',
  freq: number,
  db: number,
  noResponse = false,
): ThresholdPoint {
  return {
    frequency_hz: freq,
    threshold_db: db,
    conduction,
    ear,
    masked: false,
    no_response: noResponse,
    symbol: conduction === 'AC' ? (ear === 'right' ? 'O' : 'X') : ear === 'right' ? '<' : '>',
    masking_level_db: null,
    confidence: 1,
    nr_confidence: noResponse ? 1 : 0,
    needs_review: false,
    review_reasons: [],
    pixel_x: null,
    pixel_y: null,
    bbox: null,
  };
}

function makeBaseResult(): AudiogramResult {
  return {
    source_name: 'test.png',
    image_width: 1000,
    image_height: 1200,
    form_type: 'Hearing-Clinic A',
    form_confidence: 1,
    test_date: '2026-12-29',
    reliability: 'Good',
    right: createEmptyEar('right'),
    left: createEmptyEar('left'),
    grids: {},
    processing_time_ms: 500,
    needs_review: false,
    review_reasons: [],
    debug_regions: [],
  };
}

describe('EMR summary formats (basic, full, extensible registry)', () => {
  it('defaults to basic format: 3-freq BC/AC-WRS% with decimal truncation (Right, Left)', () => {
    const res = makeBaseResult();
    // Right: BC 20/20/20 -> 20, AC 30/30/32 -> 30.66 -> trunc 30, WRS 100%
    res.right.bc[500] = pt('right', 'BC', 500, 20);
    res.right.bc[1000] = pt('right', 'BC', 1000, 20);
    res.right.bc[2000] = pt('right', 'BC', 2000, 20);
    res.right.ac[500] = pt('right', 'AC', 500, 30);
    res.right.ac[1000] = pt('right', 'AC', 1000, 30);
    res.right.ac[2000] = pt('right', 'AC', 2000, 32);
    res.right.speech.wrs_percent = 100.0;

    // Left: BC 30/30/30 -> 30, AC 30/30/30 -> 30, WRS 96%
    res.left.bc[500] = pt('left', 'BC', 500, 30);
    res.left.bc[1000] = pt('left', 'BC', 1000, 30);
    res.left.bc[2000] = pt('left', 'BC', 2000, 30);
    res.left.ac[500] = pt('left', 'AC', 500, 30);
    res.left.ac[1000] = pt('left', 'AC', 1000, 30);
    res.left.ac[2000] = pt('left', 'AC', 2000, 30);
    res.left.speech.wrs_percent = 96;

    expect(DEFAULT_EMR_FORMAT_ID).toBe('basic');
    expect(formatEmrText(res)).toBe('20/30-100%, 30/30-96%');
    expect(formatEmrText(res, 'basic')).toBe('20/30-100%, 30/30-96%');
  });

  it('outputs s.o when any constituent 500/1k/2k frequency has NR', () => {
    const res = makeBaseResult();
    // Right: BC has NR at 2k -> s.o, AC 70/70/70 -> 70, WRS 12%
    res.right.bc[500] = pt('right', 'BC', 500, 60, false);
    res.right.bc[1000] = pt('right', 'BC', 1000, 70, false);
    res.right.bc[2000] = pt('right', 'BC', 2000, 70, true);
    res.right.ac[500] = pt('right', 'AC', 500, 70);
    res.right.ac[1000] = pt('right', 'AC', 1000, 70);
    res.right.ac[2000] = pt('right', 'AC', 2000, 70);
    res.right.speech.wrs_percent = 12;

    // Left: BC 50/50/50 -> 50, AC has NR at 1k -> s.o, WRS 0%
    res.left.bc[500] = pt('left', 'BC', 500, 50);
    res.left.bc[1000] = pt('left', 'BC', 1000, 50);
    res.left.bc[2000] = pt('left', 'BC', 2000, 50);
    res.left.ac[500] = pt('left', 'AC', 500, 90, false);
    res.left.ac[1000] = pt('left', 'AC', 1000, 120, true);
    res.left.ac[2000] = pt('left', 'AC', 2000, 120, false);
    res.left.speech.wrs_percent = 0;

    expect(formatEmrText(res, 'basic')).toBe('s.o/70-12%, 50/s.o-0%');
  });

  it('omits WRS suffix when PTA only (no speech audiometry)', () => {
    const res = makeBaseResult();
    for (const f of [500, 1000, 2000]) {
      res.right.bc[f] = pt('right', 'BC', f, 20);
      res.right.ac[f] = pt('right', 'AC', f, 30);
      res.left.bc[f] = pt('left', 'BC', f, 30);
      res.left.ac[f] = pt('left', 'AC', f, 30);
    }
    expect(formatEmrText(res, 'basic')).toBe('20/30, 30/30');
  });

  it('preserves full detailed format and supports registering new formats (e.g. 6분법)', () => {
    const res = makeBaseResult();
    res.right.ac[500] = pt('right', 'AC', 500, 20);
    res.right.ac[1000] = pt('right', 'AC', 1000, 30);
    res.right.ac[2000] = pt('right', 'AC', 2000, 40);
    res.right.ac[4000] = pt('right', 'AC', 4000, 50);

    const fullText = formatEmrText(res, 'full');
    expect(fullText).toContain('PTA / Speech Audiometry');
    expect(fullText).toContain('[Right]');

    // Verify 6-frequency helper: (20 + 2*30 + 2*40 + 50) / 6 = 210 / 6 = 35
    expect(formatAvgToken(calcWeightedAvg(res.right.ac, WEIGHTS_6FREQ))).toBe('35');

    registerEmrFormat({
      id: 'test_6freq',
      label: '6분법 테스트',
      description: '장애진단/산재용 6분법',
      multiline: false,
      format: (r) => `R6:${formatAvgToken(calcWeightedAvg(r.right.ac, WEIGHTS_6FREQ))}`,
    });
    expect(listEmrFormats().some((f) => f.id === 'test_6freq')).toBe(true);
    expect(formatEmrText(res, 'test_6freq')).toBe('R6:35');
  });
});
