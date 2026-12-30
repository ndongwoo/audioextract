/** Guards against wrong values reaching the EMR text without a visible warning. */

import { createWorker } from 'tesseract.js';
import { describe, expect, it, vi } from 'vitest';

import { buildCsvString, formatEmrText } from '../src/engine/formatters.ts';
import type { RgbaImage } from '../src/engine/image.ts';
import {
  type AudiogramResult,
  createEmptySpeech,
  parseInputValue,
  resolveSpeechReview,
  collectReviewItems,
  createEmptyEar,
  type FormType,
  type ThresholdPoint,
} from '../src/engine/models.ts';
import { type NumberCell, OcrEngine } from '../src/engine/ocr.ts';
import { extractAudiogram } from '../src/engine/pipeline.ts';
import { findTestDate } from '../src/engine/tables.ts';
import { buildSyntheticReport, drawLineRgba } from './synthetic_report.ts';

vi.mock('tesseract.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('tesseract.js')>()),
  createWorker: vi.fn(),
}));

const HEADER = 'Hearing-Clinic Pure Tone Audiometry Session Date 2026-12-30 Reliability Good';
const EMPTY_CELL: NumberCell = { value: null, confidence: 1, raw: '', unread: false };

function fakeOcr(header: string, cell: NumberCell = EMPTY_CELL): OcrEngine {
  return {
    recognizeText: async () => ({ text: header, confidence: 0.9 }),
    recognizeNumberCell: async () => cell,
  } as unknown as OcrEngine;
}

/** Synthetic report plus an empty speech table for each ear. */
function reportWithSpeechTable(): RgbaImage {
  const img = buildSyntheticReport();
  for (const [x1, x2] of [[40, 580], [620, 1160]]) {
    for (const y of [1330, 1370, 1410, 1450]) drawLineRgba(img, x1, y, x2, y, 90, 90, 90, 2);
    for (let i = 0; i < 7; i++) {
      const x = x1 + ((x2 - x1) * i) / 6;
      drawLineRgba(img, x, 1330, x, 1450, 90, 90, 90, 2);
    }
  }
  return img;
}

function extract(img: RgbaImage, ocr: OcrEngine, form?: FormType): Promise<AudiogramResult> {
  return extractAudiogram(img, 'synthetic.png', ocr, undefined, form);
}

function acPoint(db: number | null, nr = false): ThresholdPoint {
  return { threshold_db: db, no_response: nr, review_reasons: [] } as unknown as ThresholdPoint;
}

describe('NR handling is the same in every output', () => {
  const res = {
    source_name: 'x',
    form_type: 'OTOsuite',
    review_reasons: [],
    processing_time_ms: 1,
    right: createEmptyEar('right'),
    left: createEmptyEar('left'),
  } as unknown as AudiogramResult;
  res.right.ac = { 500: acPoint(90), 1000: acPoint(110, true), 2000: acPoint(120), 4000: acPoint(120) };
  res.left.ac = { 500: acPoint(30), 1000: acPoint(30), 2000: acPoint(35), 4000: acPoint(40, true) };

  it('shows s.o instead of an average of NR intensities', () => {
    expect(formatEmrText(res, 'basic')).toBe('-/s.o, -/31');
    const full = formatEmrText(res, 'full');
    expect(full).toContain('[Right] (PTA4 s.o, PTA3 s.o)');
    expect(full).toContain('[Left] (PTA4 s.o, PTA3 31.7 dB)');
  });

  it('leaves the CSV average blank and marks the NR column', () => {
    const [head, row] = buildCsvString([res]).slice(1).split('\r\n').map((l) => l.split(','));
    const cell = (name: string) => row[head.indexOf(name)];
    expect([cell('R_PTA3'), cell('R_PTA3_NR')]).toEqual(['', 'NR']);
    expect([cell('L_PTA3'), cell('L_PTA3_NR')]).toEqual(['31.7', '']);
    expect([cell('L_PTA4'), cell('L_PTA4_NR')]).toEqual(['', 'NR']);
  });
});

describe('Extraction problems are flagged for review', () => {
  it('does not flag a cleanly read report', async () => {
    const res = await extract(reportWithSpeechTable(), fakeOcr(HEADER));
    expect(formatEmrText(res)).toBe('-/30, -/30');
    expect(collectReviewItems(res)).toEqual([]);
  });

  it('flags missing PTA thresholds until they are filled in', async () => {
    const img = reportWithSpeechTable();
    for (let i = 0; i < img.data.length; i += 4) {
      if (img.data[i] === 210 && img.data[i + 1] === 60) img.data.fill(255, i, i + 3);
    }
    const res = await extract(img, fakeOcr(HEADER));
    expect(res.needs_review).toBe(true);
    expect(collectReviewItems(res).map((i) => i.location)).toEqual(['Right AC']);
    for (const f of [500, 1000, 2000]) res.right.ac[f] = acPoint(30);
    expect(collectReviewItems(res)).toEqual([]);
  });

  it('reports no symbols for an unknown form, and extracts once the form is chosen', async () => {
    const img = reportWithSpeechTable();
    const unknown = await extract(img, fakeOcr(''));
    expect(unknown.form_type).toBe('Unknown');
    expect(formatEmrText(unknown)).toBe('-/-, -/-');
    expect(unknown.review_reasons.join()).toContain('양식');

    const forced = await extract(img, fakeOcr(''), 'Hearing-Clinic A');
    expect(forced.form_type).toBe('Hearing-Clinic A');
    expect(formatEmrText(forced)).toBe('-/30, -/30');
  });

  it.each<[string, NumberCell]>([
    ['판독 실패', { value: null, confidence: 0, raw: '', unread: true }],
    ['신뢰도 낮음', { value: 40, confidence: 0.3, raw: '40', unread: false }],
    ['음수 판독', { value: -5, confidence: 0.9, raw: '-5', unread: false }],
  ])('flags speech cells: %s', async (text, cell) => {
    const res = await extract(reportWithSpeechTable(), fakeOcr(HEADER, cell));
    expect(res.right.speech.needs_review).toBe(true);
    expect(res.right.speech.review_reasons.join()).toContain(text);
  });

  it('drops impossible out-of-range WRS% (e.g. 1000%) from EMR output and flags it', async () => {
    const res = await extract(
      reportWithSpeechTable(),
      fakeOcr(HEADER, { value: 1000, confidence: 0.9, raw: '1000', unread: false }),
    );
    expect(res.right.speech.wrs_percent).toBeNull();
    expect(res.right.speech.needs_review).toBe(true);
    expect(res.right.speech.review_reasons.join()).toContain('WRS% 범위 이상');
    expect(formatEmrText(res, 'basic')).not.toContain('1000%');
  });
});

describe('Test date selection', () => {
  it.each([
    ['Birth Date 2015-03-02 Session Date 2026-12-30', '2026-12-30', false],
    ['DOB: 2015.3.2 ID 1234 2026.12.30', '2026-12-30', false],
    ['Date of Birth 2015-03-02', null, false],
    ['Report Date: 2026/12/30', '2026-12-30', false],
    ['2026-12-30', '2026-12-30', false],
    ['2015-03-02 2026-12-30', '2026-12-30', true],
    ['Birth Session Date 2015-03-02 2026-12-30', '2015-03-02', true],
    ['no date', null, false],
  ])('%s', (text, date, ambiguous) => {
    expect(findTestDate(text)).toEqual({ date, ambiguous });
  });
});

describe('Manual edits', () => {
  it.each([
    ['', 'threshold', null],
    [' -10 ', 'threshold', -10],
    ['120', 'threshold', 120],
    ['400', 'threshold', undefined],
    ['4O', 'threshold', undefined],
    ['1e2', 'threshold', undefined],
    ['-5', 'masking', undefined],
    ['92.5', 'wrsPercent', 92.5],
    ['101', 'wrsPercent', undefined],
  ] as const)('parses %j as %s -> %s', (text, kind, expected) => {
    expect(parseInputValue(text, kind)).toBe(expected);
  });

  it('settles only the warnings of the edited speech value', () => {
    const sp = createEmptySpeech();
    sp.needs_review = true;
    sp.review_reasons = ['SRT 판독 실패', 'SRT 차폐 판독 실패', 'WRS% 판독 실패'];
    resolveSpeechReview(sp, 'srt_db');
    expect(sp.review_reasons).toEqual(['SRT 차폐 판독 실패', 'WRS% 판독 실패']);
    resolveSpeechReview(sp, 'srt_masking_db');
    resolveSpeechReview(sp, 'wrs_percent');
    expect(sp.needs_review).toBe(false);
  });

  it('clears metadata warnings once the values are entered', async () => {
    const res = await extract(reportWithSpeechTable(), fakeOcr(''), 'Hearing-Clinic A');
    expect(collectReviewItems(res).map((i) => i.message)).toEqual([
      '검사일을 인식하지 못했습니다',
      '검사 신뢰도(Reliability)를 인식하지 못했습니다',
    ]);
    res.test_date = '2026-12-30';
    res.reliability = 'Good';
    expect(collectReviewItems(res)).toEqual([]);
  });
});

describe('OCR start-up', () => {
  it('tries again after a failed initialization', async () => {
    const worker = {
      setParameters: async () => {},
      recognize: async () => ({ data: { text: 'ok', confidence: 90 } }),
    };
    vi.mocked(createWorker)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(worker as never);
    const ocr = new OcrEngine();
    const crop: RgbaImage = { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(255) };
    await expect(ocr.recognizeText(crop)).rejects.toThrow('offline');
    expect((await ocr.recognizeText(crop)).text).toBe('ok');
  });
});
