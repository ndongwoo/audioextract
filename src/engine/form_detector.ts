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

export async function detectFormType(
  img: RgbaImage,
  ocr: OcrEngine,
): Promise<{ formType: FormType; confidence: number; reasons: string[]; headerText: string }> {
  const reasons: string[] = [];
  let scoreHca = 0;
  let scoreOto = 0;

  // 1. Header OCR (top 26%)
  const headerCrop = cropRgba(img, 0, 0, img.width, Math.floor(img.height * 0.26));
  const { text: headerText } = await ocr.recognizeText(headerCrop, {
    psm: 6,
    targetHeight: Math.min(340, headerCrop.height),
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

  // 2. Resolution-independent visual signatures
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
