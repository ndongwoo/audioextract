/** Metadata, masking-level (dB EM) table, and speech audiometry table extractors. */

import {
  cropRgba,
  medianU8,
  morphOpenHorizontal,
  morphOpenVertical,
  type RgbaImage,
  toGrayLuma,
} from './image.ts';
import {
  AMBIGUOUS_DATE_REASON,
  createEmptySpeech,
  type DebugRegion,
  type FormType,
  type GridCalibration,
  type SpeechResult,
} from './models.ts';
import { hasInk, type NumberCell, type OcrEngine } from './ocr.ts';

const DATE_RE = /((?:19|20)\d{2})[-./](\d{1,2})[-./](\d{1,2})/g;
const DATE_LABEL_RE =
  /(birth|d\.?\s?o\.?\s?b\b|born)|((?:session|test|exam\w*|measure\w*)\s*date)|(report\s*date)/gi;
const MIN_OCR_CONFIDENCE = 0.65;
const RELIABILITY_WORDS = ['Good', 'Fair', 'Poor', 'Excellent', 'Questionable'];

function findPeaks1d(arr: Float32Array, thresh: number, minDist: number): number[] {
  const groups: number[][] = [];
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > thresh) {
      const last = groups[groups.length - 1];
      if (!last || i - last[last.length - 1] > minDist) groups.push([i]);
      else last.push(i);
    }
  }
  return groups.map((g) => Math.round(g.reduce((a, b) => a + b, 0) / g.length));
}

function rowMeanMask(mask: Uint8Array, w: number, h: number): Float32Array {
  const out = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const ro = y * w;
    for (let x = 0; x < w; x++) s += mask[ro + x];
    out[y] = s / Math.max(1, w);
  }
  return out;
}

function colMeanMask(mask: Uint8Array, w: number, y1: number, y2: number): Float32Array {
  const out = new Float32Array(w);
  const span = Math.max(1, y2 - y1);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = y1; y < y2; y++) s += mask[y * w + x];
    out[x] = s / span;
  }
  return out;
}

/**
 * Pick the test date from the header text. Each date takes the nearest label before it,
 * so that a birth date is never used; without a usable label the latest date is chosen.
 */
export function findTestDate(headerText: string): { date: string | null; ambiguous: boolean } {
  const dates: Array<{ iso: string; label: 'test' | 'report' | null }> = [];
  let prevEnd = 0;
  for (const m of headerText.matchAll(DATE_RE)) {
    const before = headerText.slice(prevEnd, m.index);
    prevEnd = m.index + m[0].length;
    const mo = Number(m[2]);
    const dy = Number(m[3]);
    if (mo < 1 || mo > 12 || dy < 1 || dy > 31) continue;
    const label = [...before.matchAll(DATE_LABEL_RE)].pop();
    if (label?.[1]) continue;
    dates.push({
      iso: `${m[1]}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`,
      label: label?.[2] ? 'test' : label?.[3] ? 'report' : null,
    });
  }
  if (!dates.length) return { date: null, ambiguous: false };

  const latest = dates.map((d) => d.iso).sort()[dates.length - 1];
  const labelled =
    dates.find((d) => d.label === 'test') ?? dates.find((d) => d.label === 'report');
  if (labelled) return { date: labelled.iso, ambiguous: labelled.iso !== latest };
  return { date: latest, ambiguous: dates.some((d) => d.iso !== latest) };
}

export async function extractHeaderMetadata(
  img: RgbaImage,
  formType: FormType,
  headerText: string,
  ocr: OcrEngine,
  debugRegions: DebugRegion[],
  plotRects?: Array<[number, number, number, number]>,
): Promise<{ testDate: string | null; reliability: string | null; reasons: string[] }> {
  const { width: w, height: h } = img;
  const reasons: string[] = [];
  let testDate: string | null = null;
  let reliability: string | null = null;

  const found = findTestDate(headerText);
  testDate = found.date;
  if (found.ambiguous) {
    reasons.push(`${AMBIGUOUS_DATE_REASON} (${testDate})`);
  }

  // Only inspect the header Reliability box if a top header is actually present above the plots
  const plotTop = plotRects && plotRects.length >= 2 ? Math.min(plotRects[0][1], plotRects[1][1]) : h * 0.3;
  const hasFullHeader = plotTop > h * 0.2;

  if (hasFullHeader) {
    let rx1: number;
    let ry1: number;
    let rx2: number;
    let ry2: number;
    if (formType === 'OTOsuite') {
      rx1 = Math.floor(w * 0.06);
      ry1 = Math.floor(h * 0.14);
      rx2 = Math.floor(w * 0.26);
      ry2 = Math.floor(h * 0.24);
    } else {
      rx1 = Math.floor(w * 0.45);
      ry1 = Math.floor(h * 0.14);
      rx2 = Math.floor(w * 0.95);
      ry2 = Math.floor(h * 0.21);
    }

    const relCrop = cropRgba(img, rx1, ry1, rx2 - rx1, ry2 - ry1);
    const { text: relTxt } = await ocr.recognizeText(relCrop, {
      psm: 6,
      targetHeight: formType === 'OTOsuite' ? 140 : 110,
      binarize: true,
    });
    debugRegions.push({
      label: 'Reliability',
      bbox: [rx1, ry1, rx2 - rx1, ry2 - ry1],
      value: relTxt,
      color: '#f59e0b',
    });

    for (const word of RELIABILITY_WORDS) {
      if (relTxt.toLowerCase().includes(word.toLowerCase())) {
        reliability = word;
        break;
      }
    }
    if (!reliability && formType === 'OTOsuite') {
      // Low-res OTOsuite captures can lose faint text inside the bordered box; retry inner white area unbinarized.
      const innerRel = cropRgba(
        img,
        Math.floor(w * 0.09),
        Math.floor(h * 0.17),
        Math.floor(w * 0.14),
        Math.floor(h * 0.05),
      );
      const { text: innerTxt } = await ocr.recognizeText(innerRel, {
        psm: 7,
        targetHeight: 80,
        binarize: false,
      });
      for (const word of RELIABILITY_WORDS) {
        if (innerTxt.toLowerCase().includes(word.toLowerCase())) {
          reliability = word;
          break;
        }
      }
    }
  }
  if (!reliability) {
    for (const word of RELIABILITY_WORDS) {
      if (headerText.toLowerCase().includes(word.toLowerCase())) {
        reliability = word;
        break;
      }
    }
  }

  // Fallback for low-res or cropped OTOsuite: read white date text on the dark-navy RIGHT/LEFT plot banners
  if (!testDate && formType === 'OTOsuite') {
    const bannerBoxes: Array<[number, number, number, number]> =
      plotRects && plotRects.length >= 2
        ? plotRects.map(([px, py, pw, ph]) => {
            const by1 = Math.max(0, py - Math.round(ph * 0.22));
            const by2 = Math.max(by1 + 4, py - Math.round(ph * 0.05));
            return [Math.max(0, px - Math.round(pw * 0.08)), by1, Math.min(w, pw + Math.round(pw * 0.16)), by2 - by1];
          })
        : [[Math.floor(w * 0.08), Math.floor(h * 0.245), Math.floor(w * 0.42), Math.floor(h * 0.035)]];

    for (const [bx, by, bw, bh] of bannerBoxes) {
      if (bw < 20 || bh < 6) continue;
      const banner = cropRgba(img, bx, by, bw, bh);
      const invData = new Uint8ClampedArray(banner.data.length);
      for (let i = 0; i < banner.data.length; i += 4) {
        invData[i] = 255 - banner.data[i];
        invData[i + 1] = 255 - banner.data[i + 1];
        invData[i + 2] = 255 - banner.data[i + 2];
        invData[i + 3] = 255;
      }
      const { text: banTxt } = await ocr.recognizeText(
        { width: banner.width, height: banner.height, data: invData },
        { psm: 7, targetHeight: 70, binarize: false },
      );
      const banFound = findTestDate(banTxt);
      if (banFound.date) {
        testDate = banFound.date;
        break;
      }
    }
  }

  return { testDate, reliability, reasons };
}

function freqSpanCells(grid: GridCalibration): Record<number, [number, number]> {
  const freqs = grid.frequencies;
  const xs = freqs.map((f) => grid.freq_x[f]);
  const [px, , pw] = grid.plot_rect;
  const minX = px + 4;
  const maxX = px + pw - 4;
  const spans: Record<number, [number, number]> = {};
  for (let i = 0; i < freqs.length; i++) {
    const rawLeft = i === 0 ? xs[i] - (xs[i + 1] - xs[i]) * 0.45 : (xs[i - 1] + xs[i]) * 0.5;
    const rawRight =
      i === freqs.length - 1 ? xs[i] + (xs[i] - xs[i - 1]) * 0.45 : (xs[i] + xs[i + 1]) * 0.5;
    spans[freqs[i]] = [
      Math.round(Math.max(minX, rawLeft)),
      Math.round(Math.min(maxX, rawRight)),
    ];
  }
  return spans;
}

export interface MaskingTable {
  ac: Record<number, number>;
  bc: Record<number, number>;
  /** Cells whose value could not be read reliably (frequency -> reason). */
  uncertain_ac: Record<number, string>;
  uncertain_bc: Record<number, string>;
}

function emptyMaskingTable(): MaskingTable {
  return { ac: {}, bc: {}, uncertain_ac: {}, uncertain_bc: {} };
}

export async function extractMaskingTable(
  img: RgbaImage,
  grid: GridCalibration,
  formType: FormType,
  ocr: OcrEngine,
  debugRegions: DebugRegion[],
): Promise<MaskingTable> {
  const { width: w, height: h } = img;
  const [px, py, pw, ph] = grid.plot_rect;
  const y1 = py + ph + Math.floor(ph * 0.04);
  const y2 = Math.min(h, py + ph + Math.floor(ph * 0.36));
  const x1 = Math.max(0, px - Math.floor(pw * 0.03));
  const x2 = Math.min(w, px + pw + Math.floor(pw * 0.03));

  const roi = cropRgba(img, x1, y1, x2 - x1, y2 - y1);
  if (roi.width <= 0 || roi.height <= 0) return emptyMaskingTable();

  const gray = toGrayLuma(roi);
  const bgMed = medianU8(gray);
  const minDist = Math.max(8, Math.floor(ph * 0.025));

  let lineMask = new Uint8Array(roi.width * roi.height);
  let rowBounds: [number, number, number] | null = null;
  let usedRelaxed = false;

  const findRowBoundsFromMask = (mask: Uint8Array, morphFilter: boolean): [number, number, number] | null => {
    const hMask = morphFilter
      ? morphOpenHorizontal(mask, roi.width, roi.height, Math.max(20, Math.floor(roi.width * 0.35)))
      : mask;
    const hProj = rowMeanMask(hMask, roi.width, roi.height);
    let hLines = findPeaks1d(hProj, 0.5, minDist);
    if (hLines.length < 3) hLines = findPeaks1d(hProj, 0.35, minDist);
    if (hLines.length < 3) return null;
    let bestDiff = Infinity;
    let found: [number, number, number] | null = null;
    for (let i = 0; i < hLines.length - 2; i++) {
      const r1 = hLines[i + 1] - hLines[i];
      const r2 = hLines[i + 2] - hLines[i + 1];
      if (r1 >= Math.max(10, Math.floor(ph * 0.035)) && r2 >= Math.max(10, Math.floor(ph * 0.035))) {
        const diff = Math.abs(r1 - r2);
        if (diff < Math.max(7, Math.floor(ph * 0.02)) && diff < bestDiff) {
          bestDiff = diff;
          found = [hLines[i], hLines[i + 1], hLines[i + 2]];
        }
      }
    }
    return found;
  };

  for (const [thr, morphFilter] of [
    [Math.min(215, bgMed - 18), false],
    [Math.min(242, bgMed - 13), true],
  ] as const) {
    lineMask = new Uint8Array(roi.width * roi.height);
    for (let i = 0; i < gray.length; i++) if (gray[i] < thr) lineMask[i] = 1;
    rowBounds = findRowBoundsFromMask(lineMask, morphFilter);
    if (rowBounds) {
      usedRelaxed = morphFilter;
      break;
    }
  }
  if (!rowBounds) return emptyMaskingTable();

  const [ryTop, ryMid, ryBot] = rowBounds;
  const rowH = Math.max(10, Math.min(ryMid - ryTop, ryBot - ryMid));
  const vPad = Math.max(4, Math.round(rowH * 0.14));
  const acY1 = y1 + ryTop + vPad;
  const acY2 = y1 + ryMid - vPad;
  const bcY1 = y1 + ryMid + vPad;
  const bcY2 = y1 + ryBot - vPad;

  let freqCells: Record<number, [number, number]> = {};
  if (formType === 'Hearing-Clinic A') {
    const vSource = usedRelaxed
      ? morphOpenVertical(lineMask, roi.width, roi.height, Math.max(10, Math.floor((ryBot - ryTop) * 0.55)))
      : lineMask;
    const vProj = colMeanMask(vSource, roi.width, ryTop, ryBot);
    const vLines = findPeaks1d(vProj, usedRelaxed ? 0.4 : 0.5, Math.max(10, Math.floor(pw * 0.03)));
    const vAbs = vLines.map((vx) => x1 + vx);
    if (vAbs.length >= grid.frequencies.length + 1) {
      let cells: Array<[number, number]> = [];
      for (let i = 0; i < vAbs.length - 1; i++) cells.push([vAbs[i], vAbs[i + 1]]);
      cells = cells.filter((c) => c[1] > px - 10 && c[0] < px + pw + 10);
      if (cells.length === grid.frequencies.length) {
        grid.frequencies.forEach((f, idx) => {
          freqCells[f] = cells[idx];
        });
      } else {
        for (const f of grid.frequencies) {
          const fx = grid.freq_x[f];
          const matching = cells.filter((c) => c[0] - 5 <= fx && fx <= c[1] + 5);
          if (matching.length) {
            matching.sort((a, b) => Math.abs((a[0] + a[1]) * 0.5 - fx) - Math.abs((b[0] + b[1]) * 0.5 - fx));
            freqCells[f] = matching[0];
          }
        }
      }
    } else {
      freqCells = freqSpanCells(grid);
    }
  } else {
    freqCells = freqSpanCells(grid);
  }

  const out = emptyMaskingTable();

  for (const [condName, cy1, cy2, target, uncertain] of [
    ['AC', acY1, acY2, out.ac, out.uncertain_ac],
    ['BC', bcY1, bcY2, out.bc, out.uncertain_bc],
  ] as const) {
    for (const [fStr, [cx1, cx2]] of Object.entries(freqCells)) {
      const f = Number(fStr);
      const padFrac = usedRelaxed ? 0.14 : 0.09;
      const padX = Math.max(3, Math.floor((cx2 - cx1) * padFrac));
      const ccx1 = Math.max(0, Math.round(cx1) + padX);
      const ccx2 = Math.min(w, Math.round(cx2) - padX);
      if (ccx2 <= ccx1 + 3 || cy2 <= cy1 + 3) continue;
      const crop = cropRgba(img, ccx1, cy1, ccx2 - ccx1, cy2 - cy1);
      if (!hasInk(crop, 0.1)) continue;
      const { value, confidence, unread } = await ocr.recognizeNumberCell(crop, false, false);
      if (unread) uncertain[f] = 'EM 판독 실패: 원본 확인';
      if (value !== null) {
        const ival = Math.round(value);
        if (ival >= 0 && ival <= 120) {
          target[f] = ival;
          if (confidence < MIN_OCR_CONFIDENCE) {
            uncertain[f] = `EM 판독 신뢰도 낮음 (${ival}, ${confidence.toFixed(2)})`;
          }
          debugRegions.push({
            label: `${grid.ear[0].toUpperCase()}_M_${condName}_${f}`,
            bbox: [ccx1, cy1, ccx2 - ccx1, cy2 - cy1],
            value: String(ival),
            color: '#0284c7',
          });
        } else {
          uncertain[f] = `EM 판독 범위 이상 (${ival})`;
        }
      }
    }
  }

  return out;
}

/** Flag a speech-table cell that was unreadable, read with low confidence, or read as negative. */
function checkSpeechCell(sp: SpeechResult, label: string, cell: NumberCell): boolean {
  let reason: string | null = null;
  let unreliable = false;
  if (cell.unread) {
    reason = `${label} 판독 실패: 원본 확인`;
    unreliable = true;
  } else if (cell.value === null) {
    return true;
  } else if (cell.confidence < MIN_OCR_CONFIDENCE) {
    reason = `${label} OCR 신뢰도 낮음 (${cell.raw || cell.value}, ${cell.confidence.toFixed(2)})`;
    unreliable = true;
  } else if (cell.value < 0) {
    reason = `${label} 음수 판독 (${cell.value}): 원본 확인`;
    unreliable = true;
  }
  if (!reason) return true;
  sp.needs_review = true;
  sp.review_reasons.push(reason);
  return !unreliable;
}

function validateSpeechRanges(sp: SpeechResult): void {
  if (sp.srt_db !== null && (sp.srt_db < -10 || sp.srt_db > 120)) {
    sp.needs_review = true;
    sp.review_reasons.push(`SRT 범위 이상 (${sp.srt_db} dB): 원본 확인`);
    sp.srt_db = null;
  }
  if (sp.wrs_percent !== null && (sp.wrs_percent < 0 || sp.wrs_percent > 100)) {
    sp.needs_review = true;
    sp.review_reasons.push(`WRS% 범위 이상 (${sp.wrs_percent}%): 원본 확인`);
    sp.wrs_percent = null;
  }
  if (sp.wrs_level_db !== null && (sp.wrs_level_db < -10 || sp.wrs_level_db > 125)) {
    sp.needs_review = true;
    sp.review_reasons.push(`WRS 제시강도 범위 이상 (${sp.wrs_level_db} dB): 원본 확인`);
    sp.wrs_level_db = null;
  }
  if (sp.srt_masking_db !== null && (sp.srt_masking_db < 0 || sp.srt_masking_db > 120)) {
    sp.needs_review = true;
    sp.review_reasons.push(`SRT 차폐 범위 이상 (${sp.srt_masking_db} dB): 원본 확인`);
    sp.srt_masking_db = null;
  }
  if (sp.wrs_masking_db !== null && (sp.wrs_masking_db < 0 || sp.wrs_masking_db > 120)) {
    sp.needs_review = true;
    sp.review_reasons.push(`WRS 차폐 범위 이상 (${sp.wrs_masking_db} dB): 원본 확인`);
    sp.wrs_masking_db = null;
  }
}

export async function extractSpeechHearingClinicA(
  img: RgbaImage,
  rightGrid: GridCalibration,
  leftGrid: GridCalibration,
  ocr: OcrEngine,
  debugRegions: DebugRegion[],
): Promise<{ right: SpeechResult; left: SpeechResult }> {
  const { width: w, height: h } = img;
  const pyBot = Math.max(
    rightGrid.plot_rect[1] + rightGrid.plot_rect[3],
    leftGrid.plot_rect[1] + leftGrid.plot_rect[3],
  );
  const ph = rightGrid.plot_rect[3];
  const yStart = Math.min(h - 1, pyBot + Math.floor(ph * 0.3));
  const yEnd = Math.min(h, pyBot + Math.floor(ph * 1.0));
  const rRight = rightGrid.plot_rect[0] + rightGrid.plot_rect[2];
  const lLeft = leftGrid.plot_rect[0];
  const gap = Math.max(0, lLeft - rRight);
  // Left plot's Y-axis labels sit inside the gap to the left of lLeft (~70% of gap),
  // so the true boundary between the Right and Left speech tables is at rRight + 0.30 * gap.
  const splitX = Math.round(rRight + gap * 0.3);
  const padSide = Math.max(4, Math.round(gap * 0.06));

  const res: Record<'right' | 'left', SpeechResult> = {
    right: createEmptySpeech(),
    left: createEmptySpeech(),
  };

  const halves: Array<['right' | 'left', number, number]> = [
    ['right', 0, Math.min(w, splitX + padSide)],
    ['left', Math.max(0, splitX - padSide), w],
  ];

  for (const [ear, hx1, hx2] of halves) {
    const sp = res[ear];
    const roi = cropRgba(img, hx1, yStart, hx2 - hx1, yEnd - yStart);
    if (roi.width <= 0 || roi.height <= 0) {
      sp.needs_review = true;
      sp.review_reasons.push('어음검사 표 영역을 찾지 못했습니다');
      continue;
    }

    const gray = toGrayLuma(roi);
    const bgMed = medianU8(gray);
    const hMinDist = Math.max(12, Math.floor(h * 0.012));
    const vMinDist = Math.max(12, Math.floor((hx2 - hx1) * 0.04));

    let hLines: number[] = [];
    let vLines: number[] = [];

    for (const [thr, morphFilter, hRunFrac] of [
      [Math.min(215, bgMed - 20), false, 0.35],
      [Math.min(242, bgMed - 13), true, 0.35],
      [Math.min(246, bgMed - 9), true, 0.25],
    ] as const) {
      const lineMask = new Uint8Array(roi.width * roi.height);
      for (let i = 0; i < gray.length; i++) if (gray[i] < thr) lineMask[i] = 1;

      const hSrc = morphFilter
        ? morphOpenHorizontal(lineMask, roi.width, roi.height, Math.max(20, Math.floor(roi.width * hRunFrac)))
        : lineMask;
      const hProj = rowMeanMask(hSrc, roi.width, roi.height);
      let candH = findPeaks1d(hProj, morphFilter ? 0.45 : 0.5, hMinDist);
      if (candH.length < 4) candH = findPeaks1d(hProj, morphFilter ? 0.3 : 0.32, hMinDist);
      if (candH.length < 4) continue;

      const [topLine, , , row2Bot] = candH.slice(-4);
      const vSrc = morphFilter
        ? morphOpenVertical(lineMask, roi.width, roi.height, Math.max(15, Math.floor((row2Bot - topLine) * 0.55)))
        : lineMask;
      const vProj = colMeanMask(vSrc, roi.width, topLine, row2Bot);
      let candV = findPeaks1d(vProj, morphFilter ? 0.45 : 0.5, vMinDist);
      if (candV.length < 7) candV = findPeaks1d(vProj, morphFilter ? 0.3 : 0.32, vMinDist);

      hLines = candH;
      vLines = candV;
      if (candV.length >= 7) break;
    }

    if (hLines.length < 4) {
      sp.needs_review = true;
      sp.review_reasons.push('어음검사 표 행 구분선을 찾지 못했습니다');
      continue;
    }
    if (vLines.length < 7) {
      sp.needs_review = true;
      sp.review_reasons.push(`어음검사 표 열 구분선 부족 (${vLines.length})`);
      continue;
    }

    const [, hdrBot, row1Bot, row2Bot] = hLines.slice(-4);

    const cols: Array<[number, number]> = [];
    for (let i = 0; i < vLines.length - 1; i++) cols.push([hx1 + vLines[i], hx1 + vLines[i + 1]]);
    const rowRanges: Array<[number, number]> = [
      [yStart + hdrBot + 2, yStart + row1Bot - 2],
      [yStart + row1Bot + 2, yStart + row2Bot - 2],
    ];

    for (let rIdx = 0; rIdx < rowRanges.length; rIdx++) {
      const [ry1, ry2] = rowRanges[rIdx];
      const [tx1, tx2] = cols[1];
      const typeCrop = cropRgba(img, tx1 + 3, ry1, tx2 - tx1 - 6, ry2 - ry1);
      const { text: typeTxt } = await ocr.recognizeText(typeCrop, { psm: 7, targetHeight: 90, binarize: true });
      const tUp = typeTxt.toUpperCase();
      const rowKind =
        tUp.includes('SRT') || (rIdx === 0 && !tUp.includes('WRS')) ? 'SRT' : 'WRS';

      const readCol = async (
        colIdx: number,
        allowDec = false,
        allowNeg = false,
      ): Promise<NumberCell> => {
        if (colIdx >= cols.length) return { value: null, confidence: 1, raw: '', unread: false };
        const [cx1, cx2] = cols[colIdx];
        const pad = Math.max(2, Math.floor((cx2 - cx1) * 0.06));
        const crop = cropRgba(img, cx1 + pad, ry1, cx2 - cx1 - 2 * pad, ry2 - ry1);
        const r = await ocr.recognizeNumberCell(crop, allowDec, allowNeg);
        if (r.value !== null) {
          debugRegions.push({
            label: `${ear[0].toUpperCase()}_${rowKind}_c${colIdx}`,
            bbox: [cx1 + pad, ry1, cx2 - cx1 - 2 * pad, ry2 - ry1],
            value: r.raw,
            color: '#ea580c',
          });
        }
        return r;
      };

      const pct = await readCol(3, true);
      const db = await readCol(4, false, true);
      const em = await readCol(5, false);

      if (rowKind === 'SRT') {
        sp.srt_db = db.value !== null ? Math.round(db.value) : null;
        sp.srt_masking_db = em.value !== null ? Math.round(em.value) : null;
        checkSpeechCell(sp, 'SRT', db);
        checkSpeechCell(sp, 'SRT 차폐', em);
      } else {
        const pctOk = checkSpeechCell(sp, 'WRS%', pct);
        sp.wrs_percent = pctOk && pct.value !== null ? Math.round(pct.value * 10) / 10 : null;
        sp.wrs_level_db = db.value !== null ? Math.round(db.value) : null;
        sp.wrs_masking_db = em.value !== null ? Math.round(em.value) : null;
        checkSpeechCell(sp, 'WRS 제시강도', db);
        checkSpeechCell(sp, 'WRS 차폐', em);
      }
    }

    validateSpeechRanges(sp);
  }

  return res;
}

export async function extractSpeechOtosuite(
  img: RgbaImage,
  rightGrid: GridCalibration,
  leftGrid: GridCalibration,
  ocr: OcrEngine,
  debugRegions: DebugRegion[],
): Promise<{ right: SpeechResult; left: SpeechResult }> {
  const { width: w, height: h } = img;
  const pyBot = Math.max(
    rightGrid.plot_rect[1] + rightGrid.plot_rect[3],
    leftGrid.plot_rect[1] + leftGrid.plot_rect[3],
  );
  const ph = rightGrid.plot_rect[3];
  const yStart = pyBot + Math.floor(ph * 0.12);
  const yEnd = Math.min(h, pyBot + Math.floor(ph * 1.15));
  const xStart = Math.max(
    0,
    Math.min(
      rightGrid.plot_rect[0] - Math.floor(rightGrid.plot_rect[2] * 0.14),
      Math.floor(w * 0.02),
    ),
  );
  const xEnd = Math.min(
    w,
    Math.max(
      leftGrid.plot_rect[0] + leftGrid.plot_rect[2] + Math.floor(leftGrid.plot_rect[2] * 0.14),
      Math.floor(w * 0.98),
    ),
  );

  const spRight = createEmptySpeech();
  const spLeft = createEmptySpeech();

  const roi = cropRgba(img, xStart, yStart, xEnd - xStart, yEnd - yStart);
  if (roi.width <= 0 || roi.height <= 0) return { right: spRight, left: spLeft };

  // Slate-blue header bar of OTOsuite speech table
  const hdrMask = new Uint8Array(roi.width * roi.height);
  const d = roi.data;
  for (let i = 0; i < roi.width * roi.height; i++) {
    const o = i * 4;
    const r = d[o];
    const b = d[o + 2];
    if (b - r > 12 && b > 165 && r < 195) hdrMask[i] = 1;
  }
  const hdrProj = rowMeanMask(hdrMask, roi.width, roi.height);
  const hdrRows: number[] = [];
  for (let y = 0; y < hdrProj.length; y++) if (hdrProj[y] > 0.45) hdrRows.push(y);
  if (hdrRows.length < 5) {
    spRight.needs_review = true;
    spLeft.needs_review = true;
    spRight.review_reasons.push('OTOsuite 어음표 헤더를 찾지 못했습니다');
    return { right: spRight, left: spLeft };
  }

  const hdrY1 = hdrRows[0];
  const hdrY2 = hdrRows[hdrRows.length - 1];
  const hdrH = Math.max(12, hdrY2 - hdrY1);

  const colProj = colMeanMask(hdrMask, roi.width, hdrY1, hdrY2 + 1);
  const colsOn: number[] = [];
  for (let x = 0; x < colProj.length; x++) if (colProj[x] > 0.4) colsOn.push(x);
  if (colsOn.length < 50) return { right: spRight, left: spLeft };

  const tx1 = xStart + colsOn[0];
  const tx2 = xStart + colsOn[colsOn.length - 1];
  const tw = tx2 - tx1;

  const subY1 = yStart + hdrY2;
  const subY2 = Math.min(h, subY1 + Math.floor(hdrH * 12));
  const tableCrop = cropRgba(img, tx1, subY1, tw, subY2 - subY1);
  const tGray = toGrayLuma(tableCrop);

  let rowsY: Array<[number, number]> = [];
  let vLines: number[] = [];

  // OTOsuite alternates white and light-gray (~211) zebra rows; keep horizontal line thresholds
  // below ~206 to isolate row dividers without filling zebra rows, while vertical dividers can
  // use a softer threshold (up to 232) because morphOpenVertical across >=65% of table height
  // strips single-row zebra fills and text completely.
  for (const [hThr, vThr, morphFilter] of [
    [175, 175, false],
    [202, 238, true],
    [206, 242, true],
  ] as const) {
    const hLineMask = new Uint8Array(tableCrop.width * tableCrop.height);
    for (let i = 0; i < tGray.length; i++) if (tGray[i] < hThr) hLineMask[i] = 1;

    const hSrc = morphFilter
      ? morphOpenHorizontal(hLineMask, tableCrop.width, tableCrop.height, Math.max(20, Math.floor(tw * 0.3)))
      : hLineMask;
    const hProj = rowMeanMask(hSrc, tableCrop.width, tableCrop.height);
    const rowLines = findPeaks1d(hProj, morphFilter ? 0.45 : 0.55, Math.max(10, Math.floor(hdrH * 0.6)));
    const boundaries = [0, ...rowLines.filter((rl) => rl > hdrH * 0.5)];
    const candRows: Array<[number, number]> = [];
    for (let i = 0; i < boundaries.length - 1; i++) {
      const rhI = boundaries[i + 1] - boundaries[i];
      if (rhI >= hdrH * 0.55 && rhI <= hdrH * 1.8) {
        const padY = Math.max(2, Math.round(rhI * 0.11));
        candRows.push([subY1 + boundaries[i] + padY, subY1 + boundaries[i + 1] - padY]);
      }
    }
    if (!candRows.length) continue;

    const dataYEnd = Math.max(1, candRows[candRows.length - 1][1] - subY1);
    const vLineMask =
      vThr === hThr
        ? hLineMask
        : (() => {
            const vm = new Uint8Array(tableCrop.width * tableCrop.height);
            for (let i = 0; i < tGray.length; i++) if (tGray[i] < vThr) vm[i] = 1;
            return vm;
          })();
    const vSrc = morphFilter
      ? morphOpenVertical(
          vLineMask,
          tableCrop.width,
          tableCrop.height,
          Math.max(12, Math.floor(dataYEnd * 0.65)),
        )
      : vLineMask;
    const vProj = colMeanMask(vSrc, tableCrop.width, 0, dataYEnd);
    let candV = findPeaks1d(vProj, morphFilter ? 0.4 : 0.55, Math.max(12, Math.floor(tw * 0.025)));
    if (!candV.length || candV[0] > 15) candV = [0, ...candV];
    if (candV[candV.length - 1] < tw - 15) candV.push(tw - 1);

    if (candV.length > vLines.length) {
      rowsY = candRows;
      vLines = candV;
    }
    if (candV.length >= 9) break;
  }

  if (!rowsY.length) {
    spRight.needs_review = true;
    spLeft.needs_review = true;
    spRight.review_reasons.push('OTOsuite 어음표 행을 찾지 못했습니다');
    return { right: spRight, left: spLeft };
  }
  if (vLines.length < 6) {
    spRight.needs_review = true;
    spLeft.needs_review = true;
    spRight.review_reasons.push('OTOsuite 어음표 열을 찾지 못했습니다');
    return { right: spRight, left: spLeft };
  }

  const cols: Array<[number, number]> = [];
  for (let i = 0; i < vLines.length - 1; i++) cols.push([tx1 + vLines[i], tx1 + vLines[i + 1]]);

  for (const [ry1, ry2] of rowsY) {
    const earCrop = cropRgba(img, cols[1][0] + 2, ry1, cols[1][1] - cols[1][0] - 4, ry2 - ry1);
    const testCrop = cropRgba(img, cols[2][0] + 2, ry1, cols[2][1] - cols[2][0] - 4, ry2 - ry1);

    const { text: earTxt } = await ocr.recognizeText(earCrop, {
      psm: 10,
      whitelist: 'LRlr',
      targetHeight: 90,
      binarize: true,
    });
    const earCh = earTxt.trim().toUpperCase();

    // Cross-check red/blue ink in ear column
    let redCnt = 0;
    let blueCnt = 0;
    const ed = earCrop.data;
    for (let i = 0; i < earCrop.width * earCrop.height; i++) {
      const o = i * 4;
      if (ed[o] - Math.max(ed[o + 1], ed[o + 2]) > 25) redCnt++;
      if (ed[o + 2] - Math.max(ed[o + 1], ed[o]) > 25) blueCnt++;
    }

    let targetSp: SpeechResult;
    let earTag: string;
    if (earCh.includes('R') || (redCnt > blueCnt * 2 && redCnt > 8)) {
      targetSp = spRight;
      earTag = 'R';
    } else if (earCh.includes('L') || (blueCnt > redCnt * 2 && blueCnt > 8)) {
      targetSp = spLeft;
      earTag = 'L';
    } else {
      continue;
    }

    const { text: testTxt } = await ocr.recognizeText(testCrop, {
      psm: 7,
      targetHeight: 90,
      binarize: true,
    });
    const tUp = testTxt.toUpperCase();

    const dbCrop = cropRgba(img, cols[3][0] + 3, ry1, cols[3][1] - cols[3][0] - 6, ry2 - ry1);
    const scCrop = cropRgba(img, cols[4][0] + 3, ry1, cols[4][1] - cols[4][0] - 6, ry2 - ry1);

    // OTOsuite places contralateral masking in brackets inside the dB cell, e.g. "78 [56]"
    let dbRes: NumberCell;
    let emRes: NumberCell = { value: null, confidence: 1, raw: '', unread: false };
    const { text: rawDbTxt, confidence: rawDbConf } = await ocr.recognizeText(dbCrop, {
      psm: 7,
      whitelist: '0123456789-[] ',
      targetHeight: 70,
      binarize: true,
    });
    const bracketMatch = rawDbTxt.match(/(-?\d{1,3})\s*(?:\[\s*(\d{1,3})\s*\]|\s+(\d{1,3}))/);
    if (bracketMatch) {
      dbRes = {
        value: Number(bracketMatch[1]),
        confidence: rawDbConf,
        raw: bracketMatch[1],
        unread: false,
      };
      const maskStr = bracketMatch[2] ?? bracketMatch[3];
      emRes = {
        value: Number(maskStr),
        confidence: rawDbConf,
        raw: maskStr,
        unread: false,
      };
    } else {
      dbRes = await ocr.recognizeNumberCell(dbCrop, false, true, [-10, 125]);
    }
    const scRes = await ocr.recognizeNumberCell(scCrop, true, false, [0, 100]);

    // OTOsuite always formats WRS Score with 1 decimal place (e.g. "100.0", "92.0").
    // On low-res captures the 1px decimal dot can vanish so Tesseract reads "1000" or "920" at high confidence.
    let dotRecovered = false;
    if (
      scRes.value !== null &&
      scRes.value > 100 &&
      scRes.value <= 1000 &&
      scRes.value % 10 === 0 &&
      scRes.confidence >= 0.7 &&
      /^\d{3,4}$/.test(scRes.raw)
    ) {
      const origRaw = scRes.raw;
      scRes.value = scRes.value / 10;
      scRes.raw = `${scRes.value.toFixed(1)}`;
      dotRecovered = true;
      targetSp.needs_review = true;
      targetSp.review_reasons.push(`WRS% 소수점 누락 보정 (${origRaw}→${scRes.value}%): 원본 확인`);
    }
    void dotRecovered;

    const isWrsRow = tUp.includes('WRS') || tUp.includes('SDS') || scRes.value !== null || scRes.unread;
    const isSrtRow = tUp.includes('SRT') || (!isWrsRow && (dbRes.value !== null || dbRes.unread));

    if (isSrtRow && !isWrsRow) {
      checkSpeechCell(targetSp, 'SRT', dbRes);
      checkSpeechCell(targetSp, 'SRT 차폐', emRes);
      targetSp.srt_db = dbRes.value !== null ? Math.round(dbRes.value) : null;
      if (emRes.value !== null) targetSp.srt_masking_db = Math.round(emRes.value);
      if (dbRes.value !== null) {
        debugRegions.push({
          label: `${earTag}_SRT_dB`,
          bbox: [cols[3][0] + 3, ry1, cols[3][1] - cols[3][0] - 6, ry2 - ry1],
          value: emRes.value !== null ? `${dbRes.raw} [${emRes.raw}]` : dbRes.raw,
          color: '#ea580c',
        });
      }
    } else if (isWrsRow) {
      const scOk = checkSpeechCell(targetSp, 'WRS%', scRes);
      const dbOk = checkSpeechCell(targetSp, 'WRS 제시강도', dbRes);
      checkSpeechCell(targetSp, 'WRS 차폐', emRes);
      targetSp.wrs_level_db = dbOk && dbRes.value !== null ? Math.round(dbRes.value) : null;
      // Preserve out-of-range value briefly so validateSpeechRanges reports the exact bad reading before clearing it
      targetSp.wrs_percent =
        scRes.value !== null && (scOk || scRes.value > 100)
          ? Math.round(scRes.value * 10) / 10
          : null;
      if (emRes.value !== null) targetSp.wrs_masking_db = Math.round(emRes.value);
      if (dbRes.value !== null) {
        debugRegions.push({
          label: `${earTag}_WRS_dB`,
          bbox: [cols[3][0] + 3, ry1, cols[3][1] - cols[3][0] - 6, ry2 - ry1],
          value: emRes.value !== null ? `${dbRes.raw} [${emRes.raw}]` : dbRes.raw,
          color: '#ea580c',
        });
      }
      if (scRes.value !== null) {
        debugRegions.push({
          label: `${earTag}_WRS_%`,
          bbox: [cols[4][0] + 3, ry1, cols[4][1] - cols[4][0] - 6, ry2 - ry1],
          value: scRes.raw,
          color: '#ea580c',
        });
      }
    }
  }

  validateSpeechRanges(spRight);
  validateSpeechRanges(spLeft);
  return { right: spRight, left: spLeft };
}
