/** Data models for audiogram & speech audiometry extraction (browser + Node). */

export const SUPPORTED_FREQUENCIES = [
  125, 250, 500, 750, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 12000,
] as const;

export const VALID_THRESHOLDS_DB: readonly number[] = Array.from(
  { length: 27 },
  (_, i) => -10 + i * 5,
);

export type FormType = 'Hearing-Clinic A' | 'OTOsuite' | 'Unknown';
export type EarSide = 'right' | 'left';
export type Conduction = 'AC' | 'BC';

export interface ThresholdPoint {
  frequency_hz: number;
  threshold_db: number | null;
  conduction: Conduction;
  ear: EarSide;
  masked: boolean;
  no_response: boolean;
  symbol: string;
  masking_level_db: number | null;
  confidence: number;
  nr_confidence: number;
  needs_review: boolean;
  review_reasons: string[];
  pixel_x: number | null;
  pixel_y: number | null;
  bbox: [number, number, number, number] | null; // [x, y, w, h]
}

export interface SpeechResult {
  srt_db: number | null;
  srt_masking_db: number | null;
  wrs_percent: number | null;
  wrs_level_db: number | null;
  wrs_masking_db: number | null;
  needs_review: boolean;
  review_reasons: string[];
}

export interface EarResult {
  ear: EarSide;
  ac: Record<number, ThresholdPoint>;
  bc: Record<number, ThresholdPoint>;
  masking_table_ac: Record<number, number>;
  masking_table_bc: Record<number, number>;
  speech: SpeechResult;
}

export interface GridCalibration {
  ear: EarSide;
  plot_rect: [number, number, number, number];
  freq_x: Record<number, number>;
  db_y: Record<number, number>;
  octave_px: number;
  db10_px: number;
  frequencies: number[];
  x_residual_px: number;
  y_residual_px: number;
}

export interface DebugRegion {
  label: string;
  bbox: [number, number, number, number];
  value: string;
  color: string; // CSS hex color
}

export interface ReviewItem {
  level: 'ERROR' | 'WARNING' | 'INFO';
  location: string;
  message: string;
}

export interface AudiogramResult {
  source_name: string;
  image_width: number;
  image_height: number;
  form_type: FormType;
  form_confidence: number;
  test_date: string | null;
  reliability: string | null;
  right: EarResult;
  left: EarResult;
  grids: Partial<Record<EarSide, GridCalibration>>;
  processing_time_ms: number;
  needs_review: boolean;
  review_reasons: string[];
  debug_regions: DebugRegion[];
}

export const AMBIGUOUS_DATE_REASON = '상단에 날짜가 여러 개 있어 검사일이 불확실합니다';

export function createEmptySpeech(): SpeechResult {
  return {
    srt_db: null,
    srt_masking_db: null,
    wrs_percent: null,
    wrs_level_db: null,
    wrs_masking_db: null,
    needs_review: false,
    review_reasons: [],
  };
}

export function createEmptyEar(ear: EarSide): EarResult {
  return {
    ear,
    ac: {},
    bc: {},
    masking_table_ac: {},
    masking_table_bc: {},
    speech: createEmptySpeech(),
  };
}

export type AvgResult =
  | { kind: 'value'; value: number }
  | { kind: 'so' }
  | { kind: 'missing' };

export type FreqWeights = ReadonlyArray<readonly [number, number]>;

export const WEIGHTS_3FREQ: FreqWeights = [
  [500, 1],
  [1000, 1],
  [2000, 1],
];

export const WEIGHTS_4FREQ: FreqWeights = [
  [500, 1],
  [1000, 1],
  [2000, 1],
  [4000, 1],
];

export const WEIGHTS_6FREQ: FreqWeights = [
  [500, 1],
  [1000, 2],
  [2000, 2],
  [4000, 1],
];

/**
 * Unrounded weighted pure-tone average; the single source of the NR / missing rules.
 * - If ANY constituent frequency has `no_response === true`, returns `{ kind: 'so' }`.
 * - If ANY constituent frequency is missing (and none is NR), returns `{ kind: 'missing' }`.
 */
function weightedMean(
  points: Record<number, ThresholdPoint>,
  weights: FreqWeights,
): AvgResult {
  let missing = false;
  let weightedSum = 0;
  let totalWeight = 0;
  for (const [freq, w] of weights) {
    const pt = points[freq];
    if (pt?.no_response) return { kind: 'so' };
    if (!pt || pt.threshold_db === null) {
      missing = true;
      continue;
    }
    weightedSum += pt.threshold_db * w;
    totalWeight += w;
  }
  if (missing || totalWeight <= 0) return { kind: 'missing' };
  return { kind: 'value', value: weightedSum / totalWeight };
}

/**
 * Weighted average with the decimal part truncated (버림), as used in EMR summaries.
 * Supports 3분법, 4분법 and 6분법 (장애진단/산재용) through the WEIGHTS_* tables.
 */
export function calcWeightedAvg(
  points: Record<number, ThresholdPoint>,
  weights: FreqWeights,
): AvgResult {
  const avg = weightedMean(points, weights);
  return avg.kind === 'value' ? { kind: 'value', value: Math.trunc(avg.value) } : avg;
}

function computePta(ear: EarResult, weights: FreqWeights): AvgResult {
  const avg = weightedMean(ear.ac, weights);
  return avg.kind === 'value' ? { kind: 'value', value: Math.round(avg.value * 10) / 10 } : avg;
}

/** AC averages to one decimal place, for the detailed summary, result cards and CSV. */
export function computePta4(ear: EarResult): AvgResult {
  return computePta(ear, WEIGHTS_4FREQ);
}

export function computePta3(ear: EarResult): AvgResult {
  return computePta(ear, WEIGHTS_3FREQ);
}

export function formatPta(avg: AvgResult, missingText = '-'): string {
  if (avg.kind === 'so') return 's.o';
  if (avg.kind === 'missing') return missingText;
  return `${avg.value.toFixed(1)} dB`;
}

/** PTA frequencies with no threshold: a missed symbol looks the same as an untested frequency. */
function missingPtaFreqs(points: Record<number, ThresholdPoint>): number[] {
  return WEIGHTS_3FREQ.map(([f]) => f).filter((f) => (points[f]?.threshold_db ?? null) === null);
}

/** Accepted range of each manually entered value: [min, max, decimals]. */
export const INPUT_RANGES = {
  threshold: [-10, 120, 0],
  masking: [0, 120, 0],
  srt: [-10, 120, 0],
  wrsPercent: [0, 100, 1],
  wrsLevel: [-10, 125, 0],
} as const;

export type InputKind = keyof typeof INPUT_RANGES;

/** Parse a typed value: null when blank, undefined when it is not a number within range. */
export function parseInputValue(text: string, kind: InputKind): number | null | undefined {
  const s = text.trim();
  if (!s) return null;
  if (!/^[+-]?\d+(\.\d+)?$/.test(s)) return undefined;
  const [min, max, decimals] = INPUT_RANGES[kind];
  const n = Number(s);
  if (n < min || n > max) return undefined;
  const scale = 10 ** decimals;
  return Math.round(n * scale) / scale;
}

export const SPEECH_LABELS = {
  srt_db: 'SRT',
  srt_masking_db: 'SRT 차폐',
  wrs_percent: 'WRS%',
  wrs_level_db: 'WRS 제시강도',
  wrs_masking_db: 'WRS 차폐',
} as const;

export type SpeechField = keyof typeof SPEECH_LABELS;

/** Drop the warnings settled by editing one speech value; warnings on other values stay. */
export function resolveSpeechReview(sp: SpeechResult, field: SpeechField): void {
  const longestFirst = Object.values(SPEECH_LABELS).sort((a, b) => b.length - a.length);
  sp.review_reasons = sp.review_reasons.filter((r) => {
    const label = longestFirst.find((l) => r.startsWith(`${l} `));
    return label !== undefined && label !== SPEECH_LABELS[field];
  });
  sp.needs_review = sp.review_reasons.length > 0;
}

export function collectReviewItems(res: AudiogramResult): ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const reason of res.review_reasons) {
    items.push({ level: 'WARNING', location: '전반/메타', message: reason });
  }
  if (!res.test_date) {
    items.push({ level: 'WARNING', location: '전반/메타', message: '검사일을 인식하지 못했습니다' });
  }
  if (!res.reliability) {
    items.push({
      level: 'WARNING',
      location: '전반/메타',
      message: '검사 신뢰도(Reliability)를 인식하지 못했습니다',
    });
  }
  for (const earRes of [res.right, res.left]) {
    const side = earRes.ear === 'right' ? 'Right' : 'Left';
    // Derived from the current values, so the item disappears once the user fills them in
    const missingAc = missingPtaFreqs(earRes.ac);
    if (missingAc.length) {
      items.push({
        level: 'WARNING',
        location: `${side} AC`,
        message: `${missingAc.join('·')}Hz 역치 없음 (미측정 또는 기호 검출 실패): 원본 확인`,
      });
    }
    const missingBc = missingPtaFreqs(earRes.bc);
    if (missingBc.length && Object.keys(earRes.bc).length) {
      items.push({
        level: 'WARNING',
        location: `${side} BC`,
        message: `${missingBc.join('·')}Hz 역치 없음 (미측정 또는 기호 검출 실패): 원본 확인`,
      });
    }
    for (const [condName, map] of [
      ['AC', earRes.ac],
      ['BC', earRes.bc],
    ] as const) {
      const freqs = Object.keys(map)
        .map(Number)
        .sort((a, b) => a - b);
      for (const f of freqs) {
        const pt = map[f];
        if (pt && pt.needs_review) {
          items.push({
            level: 'WARNING',
            location: `${side} ${condName} ${f}Hz`,
            message: pt.review_reasons.length ? pt.review_reasons.join('; ') : '낮은 신뢰도',
          });
        }
      }
    }
    if (earRes.speech.needs_review) {
      items.push({
        level: 'WARNING',
        location: `${side} Speech`,
        message: earRes.speech.review_reasons.length
          ? earRes.speech.review_reasons.join('; ')
          : '어음검사 확인 필요',
      });
    }
  }
  return items;
}
