/** End-to-end offline TypeScript audiogram & speech extraction pipeline. */

import { detectFormType } from './form_detector.ts';
import { calibrateGrid, detectPlotRects } from './grid_detector.ts';
import { resizeRgbaBicubic, type RgbaImage } from './image.ts';
import {
  type AudiogramResult,
  collectReviewItems,
  createEmptyEar,
  type EarResult,
  type FormType,
  type GridCalibration,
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

const MIN_WORK_WIDTH = 1100;
const TARGET_WORK_WIDTH = 1400;
const MAX_UPSCALE_FACTOR = 4.0;

function rescaleGrid(g: GridCalibration, inv: number): GridCalibration {
  const freqX: Record<number, number> = {};
  for (const [f, x] of Object.entries(g.freq_x)) freqX[Number(f)] = x * inv;
  const dbY: Record<number, number> = {};
  for (const [db, y] of Object.entries(g.db_y)) dbY[Number(db)] = y * inv;
  return {
    ...g,
    plot_rect: [
      Math.round(g.plot_rect[0] * inv),
      Math.round(g.plot_rect[1] * inv),
      Math.round(g.plot_rect[2] * inv),
      Math.round(g.plot_rect[3] * inv),
    ],
    freq_x: freqX,
    db_y: dbY,
    octave_px: g.octave_px * inv,
    db10_px: g.db10_px * inv,
    x_residual_px: g.x_residual_px * inv,
    y_residual_px: g.y_residual_px * inv,
  };
}

function rescalePoints(pts: Record<number, ThresholdPoint>, inv: number): void {
  for (const pt of Object.values(pts)) {
    if (pt.pixel_x !== null) pt.pixel_x *= inv;
    if (pt.pixel_y !== null) pt.pixel_y *= inv;
    if (pt.bbox) {
      pt.bbox = [
        Math.round(pt.bbox[0] * inv),
        Math.round(pt.bbox[1] * inv),
        Math.round(pt.bbox[2] * inv),
        Math.round(pt.bbox[3] * inv),
      ];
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

  // Upscale low-resolution captures (e.g., EMR viewer screenshots pasted via clipboard)
  // so grid lines, symbols, and table cells have sufficient pixel resolution; coordinates
  // are mapped back to the original image dimensions before returning.
  let upscale = 1;
  let workImg = img;
  if (img.width > 0 && img.height > 0 && img.width < MIN_WORK_WIDTH) {
    upscale = Math.min(MAX_UPSCALE_FACTOR, TARGET_WORK_WIDTH / img.width);
    const dw = Math.round(img.width * upscale);
    const dh = Math.round(img.height * upscale);
    workImg = resizeRgbaBicubic(img, dw, dh);
    upscale = dw / img.width;
  }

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

  if (img.width > 0 && img.width < 600) {
    result.needs_review = true;
    result.review_reasons.push(
      `저해상도 이미지 (${img.width}×${img.height}px): 작은 숫자(어음·차폐표)와 겹친 기호는 원본과 대조하세요 (EMR 뷰어를 크게 확대해 캡처하면 정확도가 높아집니다)`,
    );
  }

  onProgress?.('grid');
  // 1. Detect plot frames first (form-independent, crop-invariant) so form detection can use them too
  const rects = detectPlotRects(workImg);

  // 2. Form detection + header OCR (supports both full A4 reports and cropped graph+table screenshots)
  const formDet = await detectFormType(workImg, ocr, rects);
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

  // 3. Plot frame & internal log2/dB grid calibration
  if (rects.length < 2) {
    result.needs_review = true;
    result.review_reasons.push(`청력검사 그래프 영역 2개를 찾지 못했습니다 (검출 ${rects.length}개)`);
    result.processing_time_ms = performance.now() - t0;
    onProgress?.('done');
    return result;
  }

  const rightGrid = calibrateGrid(workImg, rects[0], 'right', result.form_type);
  const leftGrid = calibrateGrid(workImg, rects[1], 'left', result.form_type);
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

  // 4. Symbol & NR detection (pure JS/V8, <50ms!)
  onProgress?.('symbols');
  const rSym = detectSymbolsForEar(workImg, rightGrid, result.form_type, upscale);
  const lSym = detectSymbolsForEar(workImg, leftGrid, result.form_type, upscale);
  result.right.ac = rSym.ac;
  result.right.bc = rSym.bc;
  result.left.ac = lSym.ac;
  result.left.bc = lSym.bc;

  // 5. Metadata, Masking tables, and Speech tables OCR
  onProgress?.('ocr');
  const meta = await extractHeaderMetadata(
    workImg,
    result.form_type,
    formDet.headerText,
    ocr,
    result.debug_regions,
    rects,
  );
  result.test_date = meta.testDate;
  result.reliability = meta.reliability;
  if (meta.reasons.length) {
    result.needs_review = true;
    result.review_reasons.push(...meta.reasons);
  }

  const rMask = await extractMaskingTable(workImg, rightGrid, result.form_type, ocr, result.debug_regions);
  const lMask = await extractMaskingTable(workImg, leftGrid, result.form_type, ocr, result.debug_regions);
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
      ? await extractSpeechOtosuite(workImg, rightGrid, leftGrid, ocr, result.debug_regions)
      : await extractSpeechHearingClinicA(workImg, rightGrid, leftGrid, ocr, result.debug_regions);
  result.right.speech = speech.right;
  result.left.speech = speech.left;

  if (upscale !== 1) {
    const inv = 1 / upscale;
    if (result.grids.right) result.grids.right = rescaleGrid(result.grids.right, inv);
    if (result.grids.left) result.grids.left = rescaleGrid(result.grids.left, inv);
    rescalePoints(result.right.ac, inv);
    rescalePoints(result.right.bc, inv);
    rescalePoints(result.left.ac, inv);
    rescalePoints(result.left.bc, inv);
    for (const reg of result.debug_regions) {
      reg.bbox = [
        Math.round(reg.bbox[0] * inv),
        Math.round(reg.bbox[1] * inv),
        Math.round(reg.bbox[2] * inv),
        Math.round(reg.bbox[3] * inv),
      ];
    }
  }

  if (collectReviewItems(result).length > 0) {
    result.needs_review = true;
  }

  result.processing_time_ms = performance.now() - t0;
  onProgress?.('done');
  return result;
}
