/**
 * Offline Tesseract.js WASM OCR engine wrapper.
 * Supports BOTH browser (using bundled local ./tesseract/ assets, zero CDN)
 * and Node/Vitest (using local node_modules files).
 */

import { createWorker, PSM, type Worker as TessWorker } from 'tesseract.js';

import {
  blur3x3Gray,
  cropRgba,
  encodeGrayPng,
  medianU8,
  otsuThreshold,
  padGray,
  resizeGray,
  type RgbaImage,
  toMinChannel,
} from './image.ts';

export interface OcrOptions {
  psm?: number;
  whitelist?: string;
  targetHeight?: number;
  binarize?: boolean;
}

export interface OcrAssetPaths {
  workerPath?: string;
  corePath?: string;
  langPath?: string;
  workerBlobURL?: boolean;
}

export function hasInk(
  crop: RgbaImage,
  borderMarginFrac = 0.12,
  inkThresh = 185,
): boolean {
  if (crop.width <= 0 || crop.height <= 0) return false;
  const mx = Math.max(1, Math.floor(crop.width * borderMarginFrac));
  const my = Math.max(1, Math.floor(crop.height * borderMarginFrac));
  const x2 = Math.max(mx + 1, crop.width - mx);
  const y2 = Math.max(my + 1, crop.height - my);
  const iw = x2 - mx;
  const ih = y2 - my;
  if (iw <= 0 || ih <= 0) return false;

  const innerMin = new Uint8Array(iw * ih);
  const d = crop.data;
  let k = 0;
  for (let y = my; y < y2; y++) {
    for (let x = mx; x < x2; x++) {
      const o = (y * crop.width + x) * 4;
      innerMin[k++] = Math.min(d[o], d[o + 1], d[o + 2]);
    }
  }
  const bgMed = medianU8(innerMin);
  const thr = Math.min(inkThresh, bgMed - 35);
  let dark = 0;
  for (let i = 0; i < innerMin.length; i++) {
    if (innerMin[i] < thr) dark++;
  }
  const ratio = dark / innerMin.length;
  return ratio > 0.004 && ratio < 0.75;
}

function inkBox(crop: RgbaImage): { x: number; y: number; w: number; h: number } | null {
  const minCh = toMinChannel(crop);
  const bgMed = medianU8(minCh);
  let minV = 255;
  for (let i = 0; i < minCh.length; i++) if (minCh[i] < minV) minV = minCh[i];
  const span = bgMed - minV;
  if (span < 25) return null;
  // Adaptive threshold so fainter digits in low-res captures are never clipped out of the ink box.
  const thr = Math.min(bgMed - 18, Math.round(bgMed - span * 0.28));
  let minX = crop.width;
  let maxX = -1;
  let minY = crop.height;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < crop.height; y++) {
    const ro = y * crop.width;
    for (let x = 0; x < crop.width; x++) {
      if (minCh[ro + x] < thr) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        count++;
      }
    }
  }
  if (count < 4 || maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function preprocessForOcr(
  crop: RgbaImage,
  targetHeight = 80,
  binarize = true,
  pad = 12,
): Uint8Array {
  if (crop.width <= 0 || crop.height <= 0) {
    return encodeGrayPng(new Uint8Array(32 * 32).fill(255), 32, 32);
  }
  let gray = toMinChannel(crop);
  let w = crop.width;
  let h = crop.height;

  // Contrast-normalize muted ink (e.g. pale antialiased blue/red digits from low-res EMR captures)
  const bgMed = medianU8(gray);
  let minV = 255;
  for (let i = 0; i < gray.length; i++) if (gray[i] < minV) minV = gray[i];
  const wasMuted = minV > 30 && bgMed - minV >= 25;
  if (wasMuted) {
    const span = bgMed - minV;
    const stretched = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) {
      stretched[i] = Math.max(0, Math.min(255, Math.round(((gray[i] - minV) * 255) / span)));
    }
    gray = stretched;
  }

  let scale = targetHeight / Math.max(1, h);
  scale = Math.max(1.0, Math.min(5.0, scale));
  if (Math.abs(scale - 1.0) > 0.05) {
    const nw = Math.max(2, Math.round(w * scale));
    const nh = Math.max(2, Math.round(h * scale));
    gray = resizeGray(gray, w, h, nw, nh);
    w = nw;
    h = nh;
  }

  let proc: Uint8Array;
  if (binarize) {
    const srcForOtsu = wasMuted ? gray : blur3x3Gray(gray, w, h);
    proc = otsuThreshold(srcForOtsu);
  } else {
    proc = gray;
  }

  const padded = padGray(proc, w, h, pad, 255);
  return encodeGrayPng(padded.data, padded.width, padded.height);
}

function psmEnum(psm: number): PSM {
  switch (psm) {
    case 6:
      return PSM.SINGLE_BLOCK;
    case 7:
      return PSM.SINGLE_LINE;
    case 8:
      return PSM.SINGLE_WORD;
    case 10:
      return PSM.SINGLE_CHAR;
    default:
      return PSM.SINGLE_BLOCK;
  }
}

export interface NumberCell {
  value: number | null;
  confidence: number;
  raw: string;
  /** The cell has ink but no number could be read (an empty cell or a lone dash is not `unread`). */
  unread: boolean;
}

export class OcrEngine {
  private worker: TessWorker | null = null;
  private initPromise: Promise<TessWorker> | null = null;
  private assets: OcrAssetPaths;

  constructor(assets: OcrAssetPaths = {}) {
    this.assets = assets;
  }

  private async ensureWorker(): Promise<TessWorker> {
    if (this.worker) return this.worker;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const opts: Record<string, unknown> = {
          cacheMethod: 'none',
        };
        if (this.assets.workerPath) opts.workerPath = this.assets.workerPath;
        if (this.assets.corePath) opts.corePath = this.assets.corePath;
        if (this.assets.langPath) opts.langPath = this.assets.langPath;
        if (this.assets.workerBlobURL !== undefined) {
          opts.workerBlobURL = this.assets.workerBlobURL;
        }
        const w = await createWorker('eng', 1, opts);
        this.worker = w;
        return w;
      })().catch((err: unknown) => {
        this.initPromise = null; // let the next call try again
        throw err;
      });
    }
    return this.initPromise;
  }

  async recognizeText(
    crop: RgbaImage,
    options: OcrOptions = {},
  ): Promise<{ text: string; confidence: number }> {
    const worker = await this.ensureWorker();
    const psm = options.psm ?? 6;
    const whitelist = options.whitelist ?? '';
    const targetHeight = options.targetHeight ?? 90;
    const binarize = options.binarize ?? true;

    await worker.setParameters({
      tessedit_pageseg_mode: psmEnum(psm),
      tessedit_char_whitelist: whitelist,
    });

    const pngBytes = preprocessForOcr(crop, targetHeight, binarize, 12);
    const inBrowser =
      typeof Blob !== 'undefined' &&
      (typeof window !== 'undefined' ||
        (typeof self !== 'undefined' && 'WorkerGlobalScope' in self));
    const input: Blob | Buffer = inBrowser
      ? new Blob([pngBytes.slice().buffer], { type: 'image/png' })
      : Buffer.from(pngBytes);

    const { data } = await worker.recognize(input);
    const text = (data.text || '').replace(/\s+/g, ' ').trim();
    const conf = typeof data.confidence === 'number' && data.confidence >= 0 ? data.confidence / 100 : text ? 0.5 : 0;
    return { text, confidence: conf };
  }

  async recognizeNumberCell(
    crop: RgbaImage,
    allowDecimal = false,
    allowNegative = false,
    validRange?: [number, number],
  ): Promise<NumberCell> {
    if (!hasInk(crop)) {
      return { value: null, confidence: 1.0, raw: '', unread: false };
    }
    let whitelist = '0123456789';
    if (allowDecimal) whitelist += '.';
    if (allowNegative) whitelist += '-';

    const ink = inkBox(crop);
    const aspect = ink ? ink.w / ink.h : 1.0;
    const attempts: Array<[number, boolean]> =
      aspect < 0.92
        ? [
            [10, false],
            [8, true],
            [7, true],
          ]
        : [
            [7, false],
            [7, true],
            [8, false],
            [8, true],
          ];

    let bestVal: number | null = null;
    let bestConf = 0;
    let bestRaw = '';
    let bestRank = -1;
    const expectMultiDigit = aspect >= 1.15;

    const runAttempts = async (targetCrop: RgbaImage, list: Array<[number, boolean]>) => {
      for (const [psm, binarize] of list) {
        const { text, confidence } = await this.recognizeText(targetCrop, {
          psm,
          whitelist,
          targetHeight: 56,
          binarize,
        });
        const cleaned = text.replace(/\s+/g, '').trim();
        if (!cleaned) continue;
        const val = Number(cleaned);
        if (Number.isFinite(val)) {
          // If the ink bounding box is clearly wide enough for 2+ digits, penalize a
          // single-digit read so a clipped digit does not beat a genuine multi-digit read.
          const isPartial = expectMultiDigit && cleaned.length === 1;
          const outOfRange =
            validRange !== undefined && (val < validRange[0] || val > validRange[1]);
          let rank = confidence;
          if (isPartial) rank *= 0.5;
          if (outOfRange) rank *= 0.25;
          if (rank > bestRank || bestVal === null) {
            bestVal = val;
            bestConf = confidence;
            bestRaw = cleaned;
            bestRank = rank;
          }
          if (confidence >= 0.72 && !isPartial && !outOfRange) break;
        }
      }
    };

    await runAttempts(crop, attempts);

    // Wide cells with generous margins around low-res digits often fail full-cell PSM 7;
    // retry with a tight crop around the ink bounding box when confidence is still low.
    if (
      bestRank < 0.72 &&
      ink &&
      (ink.w < crop.width * 0.65 || ink.h < crop.height * 0.75)
    ) {
      const m = Math.max(3, Math.round(ink.h * 0.18));
      const tight = cropRgba(
        crop,
        Math.max(0, ink.x - m),
        Math.max(0, ink.y - m),
        ink.w + 2 * m,
        ink.h + 2 * m,
      );
      if (tight.width > 4 && tight.height > 4) {
        await runAttempts(tight, [
          [8, false],
          [7, false],
          [8, true],
        ]);
      }
    }

    // A flat horizontal stroke is a "-" placeholder for "not tested"
    const isDash = ink !== null && aspect > 2 && ink.h < crop.height * 0.2;
    return {
      value: bestVal,
      confidence: bestConf,
      raw: bestRaw,
      unread: bestVal === null && !isDash,
    };
  }

  async terminate(): Promise<void> {
    if (this.worker) {
      await this.worker.terminate();
      this.worker = null;
      this.initPromise = null;
    }
  }
}
