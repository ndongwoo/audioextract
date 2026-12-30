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

export function computePta4(ear: EarResult): number | null {
  const vals: number[] = [];
  for (const f of [500, 1000, 2000, 4000]) {
    const pt = ear.ac[f];
    if (pt && pt.threshold_db !== null) vals.push(pt.threshold_db);
  }
  if (vals.length < 4) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / 4) * 10) / 10;
}

export function computePta3(ear: EarResult): number | null {
  const vals: number[] = [];
  for (const f of [500, 1000, 2000]) {
    const pt = ear.ac[f];
    if (pt && pt.threshold_db !== null) vals.push(pt.threshold_db);
  }
  if (vals.length < 3) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / 3) * 10) / 10;
}

export function collectReviewItems(res: AudiogramResult): ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const reason of res.review_reasons) {
    items.push({ level: 'WARNING', location: '전반/메타', message: reason });
  }
  for (const earRes of [res.right, res.left]) {
    const side = earRes.ear === 'right' ? 'Right' : 'Left';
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
