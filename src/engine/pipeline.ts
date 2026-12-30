/** End-to-end offline TypeScript audiogram & speech extraction pipeline. */

import { detectFormType } from './form_detector.ts';
import { calibrateGrid, detectPlotRects } from './grid_detector.ts';
import type { RgbaImage } from './image.ts';
import {
  type AudiogramResult,
  collectReviewItems,
  createEmptyEar,
  type EarResult,
  type FormType,
  type ThresholdPoint,
} from './models.ts';
import type { OcrEngine } from './ocr.ts';
import { detectSymbolsForEar } from './symbols.ts';
import {
  extractHeaderMetadata,
  extractMaskingTable,
  extractSpeechHearingClinicA,
  extractSpeechOtosuite,
} from './tables.ts';

export type ProgressStage = 'read' | 'grid' | 'symbols' | 'ocr' | 'done';

function flagUncertainMasking(
  label: string,
  points: Record<number, ThresholdPoint>,
  uncertain: Record<number, string>,
  topReviewReasons: string[],
): void {
  for (const [fStr, reason] of Object.entries(uncertain)) {
    const pt = points[Number(fStr)];
    if (pt) {
      pt.needs_review = true;
      pt.review_reasons.push(reason);
    } else {
      topReviewReasons.push(`${label} ${fStr}Hz ${reason}`);
    }
  }
}

function crossValidateEar(earRes: EarResult, topReviewReasons: string[]): void {
  const side = earRes.ear === 'right' ? 'R' : 'L';

  for (const [fStr, pt] of Object.entries(earRes.ac)) {
    const f = Number(fStr);
    if (earRes.masking_table_ac[f] !== undefined) {
      pt.masking_level_db = earRes.masking_table_ac[f];
      if (!pt.masked) {
        pt.needs_review = true;
        pt.review_reasons.push(
          `AC 차폐표에 ${pt.masking_level_db} dB EM이 있으나 비차폐 기호(${pt.symbol})로 분류됨`,
        );
      }
    } else if (pt.masked) {
      pt.needs_review = true;
      pt.review_reasons.push(`AC 차폐 기호(${pt.symbol})이나 차폐표 값이 비어 있음`);
    }
  }

  for (const [fStr, pt] of Object.entries(earRes.bc)) {
    const f = Number(fStr);
    if (earRes.masking_table_bc[f] !== undefined) {
      pt.masking_level_db = earRes.masking_table_bc[f];
      if (!pt.masked) {
        pt.needs_review = true;
        pt.review_reasons.push(
          `BC 차폐표에 ${pt.masking_level_db} dB EM이 있으나 비차폐 기호(${pt.symbol})로 분류됨`,
        );
      }
    } else if (pt.masked) {
      pt.needs_review = true;
      pt.review_reasons.push(`BC 차폐 기호(${pt.symbol})이나 차폐표 값이 비어 있음`);
    }
  }

  for (const [fStr, mval] of Object.entries(earRes.masking_table_ac)) {
    const f = Number(fStr);
    if (!earRes.ac[f]) {
      topReviewReasons.push(`${side} AC ${f}Hz 차폐표(${mval} dB EM)가 있으나 기호 미검출`);
    }
  }
  for (const [fStr, mval] of Object.entries(earRes.masking_table_bc)) {
    const f = Number(fStr);
    if (!earRes.bc[f]) {
      topReviewReasons.push(`${side} BC ${f}Hz 차폐표(${mval} dB EM)가 있으나 기호 미검출`);
    }
  }

  // Physiological ABG check
  for (const [fStr, bcPt] of Object.entries(earRes.bc)) {
    const acPt = earRes.ac[Number(fStr)];
    if (
      acPt &&
      acPt.threshold_db !== null &&
      bcPt.threshold_db !== null &&
      !bcPt.no_response &&
      !acPt.no_response &&
      bcPt.threshold_db - acPt.threshold_db > 15
    ) {
      bcPt.needs_review = true;
      bcPt.review_reasons.push(
        `생리적 주의: BC(${bcPt.threshold_db}dB)가 AC(${acPt.threshold_db}dB)보다 15dB 이상 나쁨`,
      );
    }
  }
}

export async function extractAudiogram(
  img: RgbaImage,
  sourceName: string,
  ocr: OcrEngine,
  onProgress?: (stage: ProgressStage) => void,
  /** Form chosen by the user; replaces automatic detection. */
  forcedForm?: FormType,
): Promise<AudiogramResult> {
  const t0 = performance.now();

  const result: AudiogramResult = {
    source_name: sourceName,
    image_width: img.width,
    image_height: img.height,
    form_type: 'Unknown',
    form_confidence: 0,
    test_date: null,
    reliability: null,
    right: createEmptyEar('right'),
    left: createEmptyEar('left'),
    grids: {},
    processing_time_ms: 0,
    needs_review: false,
    review_reasons: [],
    debug_regions: [],
  };

  onProgress?.('grid');
  // 1. Form detection + header OCR
  const formDet = await detectFormType(img, ocr);
  result.form_type = forcedForm ?? formDet.formType;
  result.form_confidence = forcedForm ? 1 : formDet.confidence;
  if (result.form_type === 'Unknown') {
    // Symbol sizes differ per form: guessing them reports BC / NR marks that are not there.
    result.needs_review = true;
    result.review_reasons.push(
      '양식을 판별하지 못해 추출을 중단했습니다. 기본 정보에서 양식을 선택하면 다시 추출합니다',
    );
    result.processing_time_ms = performance.now() - t0;
    onProgress?.('done');
    return result;
  }
  if (result.form_confidence < 0.5) {
    result.needs_review = true;
    result.review_reasons.push(`양식 판별 불확실: ${formDet.formType} (${formDet.confidence.toFixed(2)})`);
  }

  // 2. Plot frame & internal log2/dB grid calibration
  const rects = detectPlotRects(img);
  if (rects.length < 2) {
    result.needs_review = true;
    result.review_reasons.push(`청력검사 그래프 영역 2개를 찾지 못했습니다 (검출 ${rects.length}개)`);
    result.processing_time_ms = performance.now() - t0;
    onProgress?.('done');
    return result;
  }

  const rightGrid = calibrateGrid(img, rects[0], 'right', result.form_type);
  const leftGrid = calibrateGrid(img, rects[1], 'left', result.form_type);
  result.grids.right = rightGrid;
  result.grids.left = leftGrid;

  for (const [label, g] of [
    ['Right', rightGrid],
    ['Left', leftGrid],
  ] as const) {
    if (
      g.x_residual_px > Math.max(2.5, g.octave_px * 0.04) ||
      g.y_residual_px > Math.max(2.5, g.db10_px * 0.07)
    ) {
      result.needs_review = true;
      result.review_reasons.push(
        `${label} 격자 보정 잔차 큼 (x=${g.x_residual_px.toFixed(1)}px, y=${g.y_residual_px.toFixed(1)}px)`,
      );
    }
  }

  // 3. Symbol & NR detection (pure JS/V8, <50ms!)
  onProgress?.('symbols');
  const rSym = detectSymbolsForEar(img, rightGrid, result.form_type);
  const lSym = detectSymbolsForEar(img, leftGrid, result.form_type);
  result.right.ac = rSym.ac;
  result.right.bc = rSym.bc;
  result.left.ac = lSym.ac;
  result.left.bc = lSym.bc;

  // 4. Metadata, Masking tables, and Speech tables OCR
  onProgress?.('ocr');
  const meta = await extractHeaderMetadata(
    img,
    result.form_type,
    formDet.headerText,
    ocr,
    result.debug_regions,
  );
  result.test_date = meta.testDate;
  result.reliability = meta.reliability;
  if (meta.reasons.length) {
    result.needs_review = true;
    result.review_reasons.push(...meta.reasons);
  }

  const rMask = await extractMaskingTable(img, rightGrid, result.form_type, ocr, result.debug_regions);
  const lMask = await extractMaskingTable(img, leftGrid, result.form_type, ocr, result.debug_regions);
  result.right.masking_table_ac = rMask.ac;
  result.right.masking_table_bc = rMask.bc;
  result.left.masking_table_ac = lMask.ac;
  result.left.masking_table_bc = lMask.bc;

  for (const [side, ear, mask] of [
    ['R', result.right, rMask],
    ['L', result.left, lMask],
  ] as const) {
    flagUncertainMasking(`${side} AC`, ear.ac, mask.uncertain_ac, result.review_reasons);
    flagUncertainMasking(`${side} BC`, ear.bc, mask.uncertain_bc, result.review_reasons);
  }

  crossValidateEar(result.right, result.review_reasons);
  crossValidateEar(result.left, result.review_reasons);

  const speech =
    result.form_type === 'OTOsuite'
      ? await extractSpeechOtosuite(img, rightGrid, leftGrid, ocr, result.debug_regions)
      : await extractSpeechHearingClinicA(img, rightGrid, ocr, result.debug_regions);
  result.right.speech = speech.right;
  result.left.speech = speech.left;

  if (collectReviewItems(result).length > 0) {
    result.needs_review = true;
  }

  result.processing_time_ms = performance.now() - t0;
  onProgress?.('done');
  return result;
}
