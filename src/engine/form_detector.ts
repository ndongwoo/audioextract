/** Automatic report form detector (Hearing-Clinic A vs OTOsuite). */

import { cropRgba, type RgbaImage } from './image.ts';
import type { FormType } from './models.ts';
import type { OcrEngine } from './ocr.ts';

function regionPixelRatio(
  img: RgbaImage,
  x1Frac: number,
  y1Frac: number,
  x2Frac: number,
  y2Frac: number,
  pred: (r: number, g: number, b: number) => boolean,
): number {
  const x1 = Math.floor(img.width * x1Frac);
  const y1 = Math.floor(img.height * y1Frac);
  const x2 = Math.floor(img.width * x2Frac);
  const y2 = Math.floor(img.height * y2Frac);
  let hits = 0;
  let total = 0;
  const d = img.data;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const o = (y * img.width + x) * 4;
      if (pred(d[o], d[o + 1], d[o + 2])) hits++;
      total++;
    }
  }
  return total > 0 ? hits / total : 0;
}

function rectBorderPixelRatio(
  img: RgbaImage,
  rect: [number, number, number, number],
  pred: (r: number, g: number, b: number) => boolean,
): number {
  const [rx, ry, rw, rh] = rect;
  const band = Math.max(2, Math.round(Math.min(rw, rh) * 0.01));
  const d = img.data;
  let hits = 0;
  let total = 0;

  const checkPixel = (x: number, y: number) => {
    if (x < 0 || x >= img.width || y < 0 || y >= img.height) return;
    const o = (y * img.width + x) * 4;
    if (pred(d[o], d[o + 1], d[o + 2])) hits++;
    total++;
  };

  // Top & bottom border strips
  for (let x = rx; x < rx + rw; x += 2) {
    let topHit = false;
    let botHit = false;
    for (let dy = -band; dy <= band; dy++) {
      const ty = ry + dy;
      if (ty >= 0 && ty < img.height) {
        const o = (ty * img.width + x) * 4;
        if (pred(d[o], d[o + 1], d[o + 2])) topHit = true;
      }
      const by = ry + rh - 1 + dy;
      if (by >= 0 && by < img.height) {
        const o = (by * img.width + x) * 4;
        if (pred(d[o], d[o + 1], d[o + 2])) botHit = true;
      }
    }
    if (topHit) hits++;
    if (botHit) hits++;
    total += 2;
  }

  // Left & right border strips
  for (let y = ry; y < ry + rh; y += 2) {
    let leftHit = false;
    let rightHit = false;
    for (let dx = -band; dx <= band; dx++) {
      const lx = rx + dx;
      if (lx >= 0 && lx < img.width) {
        const o = (y * img.width + lx) * 4;
        if (pred(d[o], d[o + 1], d[o + 2])) leftHit = true;
      }
      const rxp = rx + rw - 1 + dx;
      if (rxp >= 0 && rxp < img.width) {
        const o = (y * img.width + rxp) * 4;
        if (pred(d[o], d[o + 1], d[o + 2])) rightHit = true;
      }
    }
    if (leftHit) hits++;
    if (rightHit) hits++;
    total += 2;
  }

  void checkPixel;
  return total > 0 ? hits / total : 0;
}

function boxPixelRatio(
  img: RgbaImage,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  pred: (r: number, g: number, b: number) => boolean,
): number {
  const cx1 = Math.max(0, Math.floor(x1));
  const cy1 = Math.max(0, Math.floor(y1));
  const cx2 = Math.min(img.width, Math.ceil(x2));
  const cy2 = Math.min(img.height, Math.ceil(y2));
  if (cx2 <= cx1 || cy2 <= cy1) return 0;
  let hits = 0;
  let total = 0;
  const d = img.data;
  for (let y = cy1; y < cy2; y++) {
    for (let x = cx1; x < cx2; x++) {
      const o = (y * img.width + x) * 4;
      if (pred(d[o], d[o + 1], d[o + 2])) hits++;
      total++;
    }
  }
  return total > 0 ? hits / total : 0;
}

export async function detectFormType(
  img: RgbaImage,
  ocr: OcrEngine,
  plotRects?: Array<[number, number, number, number]>,
): Promise<{ formType: FormType; confidence: number; reasons: string[]; headerText: string }> {
  const reasons: string[] = [];
  let scoreHca = 0;
  let scoreOto = 0;

  // 1. Header OCR (top 26%, or region above plots if tighter)
  const headerH =
    plotRects && plotRects.length >= 2 && plotRects[0][1] > 40
      ? Math.min(Math.floor(img.height * 0.28), plotRects[0][1])
      : Math.floor(img.height * 0.26);
  const headerCrop = cropRgba(img, 0, 0, img.width, Math.max(20, headerH));
  const { text: headerText } = await ocr.recognizeText(headerCrop, {
    psm: 6,
    targetHeight: 340,
    binarize: false,
  });
  const low = headerText.toLowerCase();

  if (low.includes('hearing-clinic') || low.includes('hearing clinic')) {
    scoreHca += 0.65;
    reasons.push("OCR matched 'Hearing-Clinic'");
  }
  if (low.includes('pure tone audiometry') || low.includes('session date')) {
    scoreHca += 0.35;
    reasons.push("OCR matched 'Pure Tone Audiometry'/'Session Date'");
  }

  if (low.includes('otosuite') || low.includes('ot0suite')) {
    scoreOto += 0.7;
    reasons.push("OCR matched 'OTOsuite'");
  }
  if (low.includes('report date') || low.includes('report comments')) {
    scoreOto += 0.35;
    reasons.push("OCR matched 'Report Date'/'Report Comments'");
  }
  if (low.includes('pta') && (low.includes('db hl') || low.includes('ai'))) {
    scoreOto += 0.3;
    reasons.push("OCR matched 'PTA (dB HL) / AI'");
  }

  // 2. Full-page visual signatures (when full A4 report is present)
  const navyTop = regionPixelRatio(
    img,
    0.08,
    0.015,
    0.92,
    0.055,
    (r, _g, b) => b > 70 && b > r + 25 && r < 75,
  );
  if (navyTop > 0.15) {
    scoreOto += 0.3;
    reasons.push(`Visual OTOsuite dark-navy top banner (${navyTop.toFixed(2)})`);
  }

  const navyMid = regionPixelRatio(
    img,
    0.08,
    0.24,
    0.92,
    0.29,
    (r, _g, b) => b > 70 && b > r + 25 && r < 75,
  );
  if (navyMid > 0.15) {
    scoreOto += 0.35;
    reasons.push(`Visual OTOsuite RIGHT/LEFT plot headers (${navyMid.toFixed(2)})`);
  }

  const beige = regionPixelRatio(
    img,
    0.45,
    0.045,
    0.77,
    0.135,
    (r, g, b) => r > 180 && g > 175 && b < 175 && r - b > 25,
  );
  if (beige > 0.5) {
    scoreOto += 0.25;
    reasons.push(`Visual OTOsuite beige banner (${beige.toFixed(2)})`);
  }

  const headerLogoBlue = regionPixelRatio(
    img,
    0.32,
    0.02,
    0.68,
    0.075,
    (r, g, b) => b > 110 && g > 65 && r < 70,
  );
  if (headerLogoBlue > 0.04) {
    scoreHca += 0.25;
    reasons.push(`Visual header blue logo (${headerLogoBlue.toFixed(3)})`);
  }

  const botRed = regionPixelRatio(
    img,
    0.04,
    0.8,
    0.49,
    0.94,
    (r, g, b) => r - Math.max(g, b) > 45,
  );
  const botBlue = regionPixelRatio(
    img,
    0.51,
    0.8,
    0.96,
    0.94,
    (r, g, b) => b - Math.max(g, r) > 45,
  );
  if (botRed > 0.005 && botBlue > 0.005) {
    scoreHca += 0.25;
    reasons.push('Visual side-by-side red/blue speech tables at bottom');
  }

  // 3. Crop-invariant visual signatures anchored directly to the detected plot frames
  if (plotRects && plotRects.length >= 2) {
    const [rRect, lRect] = plotRects;
    const [rx, ry, rw, rh] = rRect;
    const [lx, ly, lw, lh] = lRect;

    // OTOsuite draws a RED outer frame on the Right plot and a BLUE outer frame on the Left plot;
    // Hearing-Clinic A draws neutral GRAY outer frames on both plots.
    const rBorderRed = rectBorderPixelRatio(img, rRect, (r, g, b) => r - Math.max(g, b) > 35 && r > 120);
    const lBorderBlue = rectBorderPixelRatio(img, lRect, (r, g, b) => b - Math.max(g, r) > 35 && b > 120);
    if (rBorderRed > 0.3 && lBorderBlue > 0.3) {
      scoreOto += 0.55;
      reasons.push(`Plot frames colored red/blue (${rBorderRed.toFixed(2)}/${lBorderBlue.toFixed(2)})`);
    }

    // Dark-navy RIGHT/LEFT header banners directly above the plots
    const aboveY1 = Math.max(0, Math.min(ry, ly) - Math.round(rh * 0.22));
    const aboveY2 = Math.max(0, Math.min(ry, ly) - Math.round(rh * 0.04));
    const navyAbove = boxPixelRatio(
      img,
      rx,
      aboveY1,
      lx + lw,
      aboveY2,
      (r, _g, b) => b > 70 && b > r + 25 && r < 75,
    );
    if (navyAbove > 0.12) {
      scoreOto += 0.3;
      reasons.push(`Dark-navy banner directly above plots (${navyAbove.toFixed(2)})`);
    }

    // Below-plot speech table signatures (works regardless of top/bottom crop)
    const pyBot = Math.max(ry + rh, ly + lh);
    const slateBelow = boxPixelRatio(
      img,
      Math.max(0, rx - rw * 0.12),
      pyBot + rh * 0.14,
      Math.min(img.width, lx + lw + lw * 0.12),
      Math.min(img.height, pyBot + rh * 0.48),
      (r, _g, b) => b - r > 12 && b > 165 && r < 195,
    );
    if (slateBelow > 0.06) {
      scoreOto += 0.25;
      reasons.push(`OTOsuite slate-blue speech header below plots (${slateBelow.toFixed(2)})`);
    }

    // Cropped Hearing-Clinic A: neutral gray plot borders + side-by-side red/blue speech tables below plots
    if (rBorderRed < 0.12 && lBorderBlue < 0.12) {
      const midX = Math.round((rx + rw + lx) * 0.5);
      const spY1 = pyBot + rh * 0.24;
      const spY2 = Math.min(img.height, pyBot + rh * 0.95);
      const hcaRed = boxPixelRatio(img, Math.max(0, rx - rw * 0.2), spY1, midX, spY2, (r, g, b) => r - Math.max(g, b) > 45);
      const hcaBlue = boxPixelRatio(img, midX, spY1, Math.min(img.width, lx + lw + lw * 0.2), spY2, (r, g, b) => b - Math.max(g, r) > 45);
      if (hcaRed > 0.004 && hcaBlue > 0.004) {
        scoreHca += 0.55;
        reasons.push('Gray plot borders with side-by-side red/blue speech tables below');
      } else if (scoreOto < 0.2 && (low.includes('right ear') || low.includes('left ear'))) {
        scoreHca += 0.45;
        reasons.push("Gray plot borders with 'Right Ear'/'Left Ear' labels");
      }
    }
  }

  scoreHca = Math.min(1, scoreHca);
  scoreOto = Math.min(1, scoreOto);

  if (scoreHca >= 0.4 && scoreHca > scoreOto + 0.1) {
    return { formType: 'Hearing-Clinic A', confidence: Math.round(scoreHca * 1000) / 1000, reasons, headerText };
  }
  if (scoreOto >= 0.4 && scoreOto > scoreHca + 0.1) {
    return { formType: 'OTOsuite', confidence: Math.round(scoreOto * 1000) / 1000, reasons, headerText };
  }
  return { formType: 'Unknown', confidence: Math.max(scoreHca, scoreOto), reasons, headerText };
}
