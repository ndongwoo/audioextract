/**
 * Multi-scale template matching + structural stroke verification for audiogram symbols.
 * Exact TypeScript port of src/audioextract/symbols.py.
 */

import {
  cropRgba,
  distanceTransform2D,
  drawThickCircle,
  drawThickLine,
  type RgbaImage,
} from './image.ts';
import {
  type EarSide,
  type FormType,
  type GridCalibration,
  type ThresholdPoint,
  VALID_THRESHOLDS_DB,
} from './models.ts';

function extractEarColorMask(
  img: RgbaImage,
  grid: GridCalibration,
  formType: FormType,
  upscaleFactor = 1,
): { mask: Uint8Array; distMap: Float32Array; rw: number; rh: number } {
  const [x0, y0, rw, rh] = grid.plot_rect;
  const box = cropRgba(img, x0, y0, rw, rh);
  const mask = new Uint8Array(rw * rh);
  const d = box.data;
  const isRight = grid.ear === 'right';

  // When an image is upscaled from a low-res capture, antialiased halos around strokes widen:
  // use ~0.30*p95 for thick-stroke forms (Hearing-Clinic A) and a gentler ~0.18*p95 for
  // thin-stroke OTOsuite so hollow O centers clear without erasing 1px strokes.
  let domThresh = 11;
  if (upscaleFactor > 1.25) {
    const hist = new Uint32Array(256);
    let total = 0;
    for (let i = 0; i < rw * rh; i++) {
      const o = i * 4;
      const r = d[o];
      const g = d[o + 1];
      const b = d[o + 2];
      const dom = isRight ? r - Math.max(g, b) : b - Math.max(g, r);
      const primary = isRight ? r : b;
      if (dom > 11 && primary > 35) {
        hist[Math.min(255, dom)]++;
        total++;
      }
    }
    if (total > 40) {
      const target = Math.floor(total * 0.95);
      let acc = 0;
      let p95 = 11;
      for (let v = 12; v < 256; v++) {
        acc += hist[v];
        if (acc >= target) {
          p95 = v;
          break;
        }
      }
      if (formType === 'OTOsuite') {
        if (p95 >= 110) {
          domThresh = Math.max(11, Math.round(p95 * 0.18));
        }
      } else if (p95 >= 130) {
        domThresh = Math.max(11, Math.round(p95 * 0.3));
      }
    }
  }

  for (let i = 0; i < rw * rh; i++) {
    const o = i * 4;
    const r = d[o];
    const g = d[o + 1];
    const b = d[o + 2];
    const dom = isRight ? r - Math.max(g, b) : b - Math.max(g, r);
    const primary = isRight ? r : b;
    if (dom > domThresh && primary > 35) mask[i] = 1;
  }

  const border = Math.max(3, Math.round(Math.min(rw, rh) * 0.009));
  for (let y = 0; y < rh; y++) {
    const ro = y * rw;
    if (y < border || y >= rh - border) {
      mask.fill(0, ro, ro + rw);
    } else {
      for (let x = 0; x < border; x++) {
        mask[ro + x] = 0;
        mask[ro + rw - 1 - x] = 0;
      }
    }
  }

  const distMap = distanceTransform2D(mask, rw, rh);
  return { mask, distMap, rw, rh };
}

function sampleDistScore(
  distMap: Float32Array,
  w: number,
  h: number,
  pts: Array<[number, number]>,
  sigma: number,
  tol: number,
): [number, number] {
  let validCnt = 0;
  let chSum = 0;
  let recSum = 0;
  const sig = Math.max(0.8, sigma);
  const invSig2 = 1 / (sig * sig);

  for (let i = 0; i < pts.length; i++) {
    const xi = Math.round(pts[i][0]);
    const yi = Math.round(pts[i][1]);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h) {
      validCnt++;
      const dist = distMap[yi * w + xi];
      chSum += Math.exp(-(dist * dist) * invSig2);
      if (dist <= tol) recSum++;
    }
  }
  if (validCnt === 0) return [0, 0];
  const invN = 1 / pts.length;
  return [chSum * invN, recSum * invN];
}

function linePoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  n = 12,
): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const denom = Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const t = i / denom;
    pts.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t]);
  }
  return pts;
}

function evalCircleO(
  dm: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
): number {
  const sigma = Math.max(1.15, r * 0.15);
  const tol = Math.max(1.4, r * 0.22);
  const ring: Array<[number, number]> = [];
  for (let i = 0; i < 32; i++) {
    const ang = (2 * Math.PI * i) / 32;
    ring.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
  }
  const [chamfer, recall] = sampleDistScore(dm, w, h, ring, sigma, tol);
  if (recall < 0.72) return 0;

  let minSector = 1;
  for (let k = 0; k < 8; k++) {
    const [sc] = sampleDistScore(dm, w, h, ring.slice(k * 4, (k + 1) * 4), sigma, tol);
    if (sc < minSector) minSector = sc;
  }
  if (minSector < 0.45) return 0;

  const ir = r * 0.45;
  const innerPts: Array<[number, number]> = [
    [cx - ir, cy - ir],
    [cx + ir, cy - ir],
    [cx - ir, cy + ir],
    [cx + ir, cy + ir],
  ];
  let emptyCnt = 0;
  for (const [ix, iy] of innerPts) {
    const xi = Math.round(ix);
    const yi = Math.round(iy);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h && mask[yi * w + xi] === 0) emptyCnt++;
  }
  if (emptyCnt < 2) return 0;

  const [triC] = sampleDistScore(
    dm,
    w,
    h,
    [
      [cx - r * 0.98, cy + r * 0.94],
      [cx + r * 0.98, cy + r * 0.94],
    ],
    sigma * 0.75,
    tol * 0.75,
  );
  return Math.max(0, 0.55 * chamfer + 0.35 * minSector + 0.1 * (emptyCnt / 4) - 0.14 * triC);
}

function evalTriangle(
  dm: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
): number {
  const sigma = Math.max(1.0, r * 0.14);
  const tol = Math.max(1.4, r * 0.22);
  const top: [number, number] = [cx, cy - r * 1.12];
  const bl: [number, number] = [cx - r, cy + r * 0.92];
  const br: [number, number] = [cx + r, cy + r * 0.92];

  const [sL, rL] = sampleDistScore(dm, w, h, linePoints(top[0], top[1], bl[0], bl[1], 14), sigma, tol);
  const [sR, rR] = sampleDistScore(dm, w, h, linePoints(top[0], top[1], br[0], br[1], 14), sigma, tol);
  const [sB, rB] = sampleDistScore(dm, w, h, linePoints(bl[0], bl[1], br[0], br[1], 14), sigma, tol);
  if (Math.min(rL, rR, rB) < 0.75) return 0;

  const [sBc, rBc] = sampleDistScore(dm, w, h, [bl, br, top], sigma * 0.85, tol * 0.85);
  if (rBc < 1.0 || sBc < 0.65) return 0;

  let outEmpty = 0;
  for (const [ox, oy] of [
    [cx - r * 0.85, cy - r * 0.75],
    [cx + r * 0.85, cy - r * 0.75],
  ]) {
    const xi = Math.round(ox);
    const yi = Math.round(oy);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > Math.max(1.3, r * 0.2)) {
      outEmpty++;
    }
  }
  if (outEmpty < 1) return 0;

  const xi = Math.round(cx);
  const yi = Math.round(cy + r * 0.15);
  const cEmpty = xi >= 0 && xi < w && yi >= 0 && yi < h && mask[yi * w + xi] === 0 ? 1 : 0;

  const meanS = (sL + sR + sB) / 3;
  const minS = Math.min(sL, sR, sB);
  return Math.max(0, 0.46 * meanS + 0.34 * minS + 0.1 * sBc + 0.06 * (outEmpty / 2) + 0.04 * cEmpty);
}

function evalCrossX(
  dm: Float32Array,
  _mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
): number {
  const sigma = Math.max(1.1, r * 0.16);
  const tol = Math.max(1.5, r * 0.24);
  const arms = [
    linePoints(cx, cy, cx - r, cy - r, 9).slice(2), // TL
    linePoints(cx, cy, cx + r, cy - r, 9).slice(2), // TR
    linePoints(cx, cy, cx - r, cy + r, 9).slice(2), // BL
    linePoints(cx, cy, cx + r, cy + r, 9).slice(2), // BR
  ];

  const armScores: number[] = [];
  const armRecs: number[] = [];
  for (const arm of arms) {
    const [s, rec] = sampleDistScore(dm, w, h, arm, sigma, tol);
    armScores.push(s);
    armRecs.push(rec);
  }

  // Require BOTH diagonals (\ and /) to have solid support (rejects any single straight connecting line,
  // while remaining robust when 1 of 4 antialiased 1px arms in OTOsuite is faint!)
  const diag1Rec = (armRecs[0] + armRecs[3]) * 0.5; // TL + BR (\)
  const diag2Rec = (armRecs[1] + armRecs[2]) * 0.5; // TR + BL (/)
  const minRec = Math.min(...armRecs);
  const sortedRecs = [...armRecs].sort((a, b) => a - b);
  if (Math.min(diag1Rec, diag2Rec) < 0.55) return 0;
  if (sortedRecs[1] < 0.55) return 0; // at least 3 of 4 arms must have >= 0.55 recall
  if (minRec < 0.25) return 0;

  const [centerS] = sampleDistScore(dm, w, h, [[cx, cy]], sigma, tol);
  if (centerS < 0.45) return 0;

  const emptyThr = Math.max(1.1, r * 0.2);
  let emptyMids = 0;
  for (const [mx, my] of [
    [cx, cy - r],
    [cx, cy + r],
    [cx - r, cy],
    [cx + r, cy],
  ]) {
    const xi = Math.round(mx);
    const yi = Math.round(my);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > emptyThr) emptyMids++;
  }
  if (emptyMids < 2) return 0;

  const meanS = (armScores[0] + armScores[1] + armScores[2] + armScores[3]) * 0.25;
  const diag1S = (armScores[0] + armScores[3]) * 0.5;
  const diag2S = (armScores[1] + armScores[2]) * 0.5;
  const minDiagS = Math.min(diag1S, diag2S);
  return Math.max(0, 0.45 * meanS + 0.35 * minDiagS + 0.1 * centerS + 0.1 * (emptyMids / 4));
}

function evalSquare(
  dm: Float32Array,
  _mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
): number {
  const sigma = Math.max(1.0, r * 0.14);
  const tol = Math.max(1.4, r * 0.22);
  const edges = [
    linePoints(cx - r, cy - r, cx + r, cy - r, 12),
    linePoints(cx - r, cy + r, cx + r, cy + r, 12),
    linePoints(cx - r, cy - r, cx - r, cy + r, 12),
    linePoints(cx + r, cy - r, cx + r, cy + r, 12),
  ];
  let minRec = 1;
  let minS = 1;
  let sumS = 0;
  for (const e of edges) {
    const [s, rec] = sampleDistScore(dm, w, h, e, sigma, tol);
    if (rec < minRec) minRec = rec;
    if (s < minS) minS = s;
    sumS += s;
  }
  if (minRec < 0.75) return 0;

  const xi = Math.round(cx);
  const yi = Math.round(cy);
  const cClear = xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > Math.max(1.4, r * 0.26) ? 1 : 0;
  if (cClear < 0.5) return 0;
  return 0.5 * (sumS / 4) + 0.4 * minS + 0.1 * cClear;
}

function evalBcBracket(
  dm: Float32Array,
  w: number,
  h: number,
  xSpine: number,
  cy: number,
  halfH: number,
  serifW: number,
  ear: EarSide,
): number {
  const sigma = Math.max(1.0, halfH * 0.16);
  const tol = Math.max(1.5, halfH * 0.25);
  const sign = ear === 'right' ? 1 : -1;
  const topCorner: [number, number] = [xSpine, cy - halfH];
  const botCorner: [number, number] = [xSpine, cy + halfH];
  const topTip: [number, number] = [xSpine + sign * serifW, cy - halfH];
  const botTip: [number, number] = [xSpine + sign * serifW, cy + halfH];

  const spine = linePoints(topCorner[0], topCorner[1], botCorner[0], botCorner[1], 14);
  const [sSp, rSp] = sampleDistScore(dm, w, h, spine, sigma, tol);
  const [sTb, rTb] = sampleDistScore(dm, w, h, linePoints(topCorner[0], topCorner[1], topTip[0], topTip[1], 8), sigma, tol);
  const [sBb, rBb] = sampleDistScore(dm, w, h, linePoints(botCorner[0], botCorner[1], botTip[0], botTip[1], 8), sigma, tol);
  if (rSp < 0.8 || Math.min(rTb, rBb) < 0.7) return 0;

  const [sCorners, rCorners] = sampleDistScore(dm, w, h, [topCorner, botCorner], sigma * 0.9, tol * 0.95);
  if (rCorners < 1.0 || sCorners < 0.6) return 0;
  const [, rMidSp] = sampleDistScore(dm, w, h, spine.slice(4, 10), sigma, tol);
  if (rMidSp < 0.8) return 0;

  let backClear = 0;
  for (const [bx, by] of [
    [xSpine - sign * Math.max(3, serifW * 0.6), cy - halfH],
    [xSpine - sign * Math.max(3, serifW * 0.6), cy],
  ]) {
    const xi = Math.round(bx);
    const yi = Math.round(by);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > Math.max(1.3, serifW * 0.22)) {
      backClear++;
    }
  }
  if (backClear === 0) return 0;

  let openClear = 0;
  for (const openFrac of [0.55, 0.85]) {
    const openX = xSpine + sign * Math.max(2.2, serifW * openFrac);
    for (const oy of [cy - halfH * 0.35, cy, cy + halfH * 0.35]) {
      const xi = Math.round(openX);
      const yi = Math.round(oy);
      if (xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > Math.max(1.1, serifW * 0.16)) {
        openClear++;
      }
    }
  }
  if (openClear === 0) return 0;

  return Math.max(
    0,
    0.38 * sSp +
      0.24 * sTb +
      0.24 * sBb +
      0.06 * sCorners +
      0.04 * (backClear / 2) +
      0.04 * Math.min(1, openClear / 3),
  );
}

function evalBcChevron(
  dm: Float32Array,
  w: number,
  h: number,
  xTip: number,
  cy: number,
  halfH: number,
  chevW: number,
  ear: EarSide,
): number {
  const sigma = Math.max(1.0, halfH * 0.16);
  const tol = Math.max(1.5, halfH * 0.25);
  const sign = ear === 'right' ? 1 : -1;
  const topEnd: [number, number] = [xTip + sign * chevW, cy - halfH];
  const botEnd: [number, number] = [xTip + sign * chevW, cy + halfH];

  const [sT, rT] = sampleDistScore(dm, w, h, linePoints(xTip, cy, topEnd[0], topEnd[1], 12), sigma, tol);
  const [sB, rB] = sampleDistScore(dm, w, h, linePoints(xTip, cy, botEnd[0], botEnd[1], 12), sigma, tol);
  if (Math.min(rT, rB) < 0.78) return 0;

  // Reject if a straight vertical bracket spine ('[' or ']') sits at or just inside xTip!
  for (const dxSp of [0, sign * 1.1, sign * 2.1]) {
    const [, spRec] = sampleDistScore(
      dm,
      w,
      h,
      linePoints(xTip + dxSp, cy - halfH, xTip + dxSp, cy + halfH, 10),
      sigma * 0.9,
      tol * 0.9,
    );
    if (spRec >= 0.75) return 0;
  }

  // Corners directly above/below tip MUST be empty (separates '<'/'>' cleanly from '['/']'!)
  let emptyCnt = 0;
  for (const [ex, ey] of [
    [xTip, cy - halfH * 0.88],
    [xTip, cy + halfH * 0.88],
  ]) {
    const xi = Math.round(ex);
    const yi = Math.round(ey);
    if (xi >= 0 && xi < w && yi >= 0 && yi < h && dm[yi * w + xi] > Math.max(1.4, chevW * 0.22)) {
      emptyCnt++;
    }
  }
  if (emptyCnt < 2) return 0;

  return Math.max(0, 0.43 * sT + 0.43 * sB + 0.14 * (emptyCnt / 2));
}

function buildErasureMask(
  w: number,
  h: number,
  acGeom: Map<number, { sym: string; cx: number; cy: number; r: number }>,
  bcGeom: Map<number, { sym: string; xf: number; yf: number; hh: number; sw: number }>,
  ear: EarSide,
  db10: number,
): Uint8Array {
  const erase = new Uint8Array(w * h);
  const thickSym = Math.max(5, Math.round(db10 * 0.22));
  const thickLine = Math.max(5, Math.round(db10 * 0.18));

  for (const { sym, cx, cy, r } of acGeom.values()) {
    if (sym === 'O') {
      drawThickCircle(erase, w, h, cx, cy, r, thickSym);
    } else if (sym === 'triangle') {
      const top: [number, number] = [cx, cy - r * 1.12];
      const bl: [number, number] = [cx - r * 1.02, cy + r * 0.94];
      const br: [number, number] = [cx + r * 1.02, cy + r * 0.94];
      drawThickLine(erase, w, h, top[0], top[1], bl[0], bl[1], thickSym);
      drawThickLine(erase, w, h, top[0], top[1], br[0], br[1], thickSym);
      drawThickLine(erase, w, h, bl[0], bl[1], br[0], br[1], thickSym);
    } else if (sym === 'X') {
      drawThickLine(erase, w, h, cx - r, cy - r, cx + r, cy + r, thickSym);
      drawThickLine(erase, w, h, cx - r, cy + r, cx + r, cy - r, thickSym);
    } else if (sym === 'square') {
      drawThickLine(erase, w, h, cx - r, cy - r, cx + r, cy - r, thickSym);
      drawThickLine(erase, w, h, cx - r, cy + r, cx + r, cy + r, thickSym);
      drawThickLine(erase, w, h, cx - r, cy - r, cx - r, cy + r, thickSym);
      drawThickLine(erase, w, h, cx + r, cy - r, cx + r, cy + r, thickSym);
    }
  }

  const acSorted = [...acGeom.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < acSorted.length - 1; i++) {
    const a = acSorted[i][1];
    const b = acSorted[i + 1][1];
    drawThickLine(erase, w, h, a.cx, a.cy, b.cx, b.cy, thickLine);
  }

  const signOpen = ear === 'right' ? 1 : -1;
  for (const { sym, xf, yf, hh, sw } of bcGeom.values()) {
    if (sym === '[' || sym === ']') {
      drawThickLine(erase, w, h, xf + signOpen * sw, yf - hh, xf, yf - hh, thickSym);
      drawThickLine(erase, w, h, xf, yf - hh, xf, yf + hh, thickSym);
      drawThickLine(erase, w, h, xf, yf + hh, xf + signOpen * sw, yf + hh, thickSym);
    } else {
      drawThickLine(erase, w, h, xf + signOpen * sw, yf - hh, xf, yf, thickSym);
      drawThickLine(erase, w, h, xf, yf, xf + signOpen * sw, yf + hh, thickSym);
    }
  }

  const bcSorted = [...bcGeom.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < bcSorted.length - 1; i++) {
    const a = bcSorted[i][1];
    const b = bcSorted[i + 1][1];
    drawThickLine(erase, w, h, a.xf, a.yf, b.xf, b.yf, thickLine);
  }

  return erase;
}

function detectNrFromResidual(
  residualMask: Uint8Array,
  fullDm: Float32Array,
  w: number,
  h: number,
  anchorX: number,
  anchorY: number,
  ear: EarSide,
  db10: number,
): [boolean, number] {
  const sign = ear === 'right' ? -1 : 1;
  const xA = anchorX - sign * db10 * 0.08;
  const xB = anchorX + sign * db10 * 0.42;
  const x1 = Math.max(0, Math.round(Math.min(xA, xB)));
  const x2 = Math.min(w, Math.round(Math.max(xA, xB)));
  const y1 = Math.max(0, Math.round(anchorY - db10 * 0.06));
  const y2 = Math.min(h, Math.round(anchorY + db10 * 0.42));
  if (x2 <= x1 + 2 || y2 <= y1 + 2) return [false, 0];

  let resPixels = 0;
  let bestProj = -Infinity;
  let tipX = anchorX;
  let tipY = anchorY;

  for (let y = y1; y < y2; y++) {
    const ro = y * w;
    for (let x = x1; x < x2; x++) {
      if (residualMask[ro + x]) {
        resPixels++;
        const proj = sign * (x - anchorX) + (y - anchorY);
        if (proj > bestProj) {
          bestProj = proj;
          tipX = x;
          tipY = y;
        }
      }
    }
  }

  const minPixels = Math.max(10, Math.round(db10 * 0.35));
  if (resPixels < minPixels) return [false, 0];
  // A true NR arrow must extend distinctly outward past the symbol corner (prevents 1-2px bracket edge leftovers!)
  if (
    sign * (tipX - anchorX) < db10 * 0.11 ||
    tipY - anchorY < db10 * 0.10 ||
    sign * (tipX - anchorX) + (tipY - anchorY) < db10 * 0.26
  ) {
    return [false, 0];
  }

  const sigma = Math.max(1.2, db10 * 0.04);
  const tol = Math.max(1.6, db10 * 0.06);
  let bestSc = 0;

  for (const headLen of [db10 * 0.13, db10 * 0.18, db10 * 0.23]) {
    const shaftLen = headLen * 1.35;
    const [sHb, rHb] = sampleDistScore(
      fullDm,
      w,
      h,
      linePoints(tipX, tipY, tipX - sign * headLen, tipY, 6),
      sigma,
      tol,
    );
    const [sVb, rVb] = sampleDistScore(
      fullDm,
      w,
      h,
      linePoints(tipX, tipY, tipX, tipY - headLen, 6),
      sigma,
      tol,
    );
    const [sSh, rSh] = sampleDistScore(
      fullDm,
      w,
      h,
      linePoints(tipX, tipY, tipX - sign * shaftLen, tipY - shaftLen, 7),
      sigma,
      tol,
    );
    if (Math.min(rHb, rVb, rSh) >= 0.7) {
      const sc = 0.34 * sHb + 0.33 * sVb + 0.33 * sSh;
      if (sc > bestSc) bestSc = sc;
    }
  }

  const inkFactor = Math.min(1, resPixels / Math.max(1, db10 * 0.75));
  const finalConf = bestSc * (0.65 + 0.35 * inkFactor);
  return [finalConf >= 0.72, finalConf];
}

function patchSum(mask: Uint8Array, w: number, h: number, cx: number, cy: number, wx: number, wy: number): number {
  const x1 = Math.max(0, Math.floor(cx) - wx);
  const x2 = Math.min(w - 1, Math.floor(cx) + wx);
  const y1 = Math.max(0, Math.floor(cy) - wy);
  const y2 = Math.min(h - 1, Math.floor(cy) + wy);
  let sum = 0;
  for (let y = y1; y <= y2; y++) {
    const ro = y * w;
    for (let x = x1; x <= x2; x++) sum += mask[ro + x];
  }
  return sum;
}

export function detectSymbolsForEar(
  img: RgbaImage,
  grid: GridCalibration,
  formType: FormType,
  upscaleFactor = 1,
): { ac: Record<number, ThresholdPoint>; bc: Record<number, ThresholdPoint> } {
  const { mask, distMap, rw, rh } = extractEarColorMask(img, grid, formType, upscaleFactor);
  const [x0, y0] = grid.plot_rect;
  const db10 = grid.db10_px;
  const acScales =
    formType === 'OTOsuite'
      ? [0.16, 0.19, 0.22]
      : formType === 'Hearing-Clinic A'
        ? [0.32, 0.35]
        : [0.16, 0.22, 0.33];

  const acResults: Record<number, ThresholdPoint> = {};
  const bcResults: Record<number, ThresholdPoint> = {};
  const acGeom = new Map<number, { sym: string; cx: number; cy: number; r: number }>();
  const bcGeom = new Map<number, { sym: string; xf: number; yf: number; hh: number; sw: number }>();

  const jit = Math.max(1.5, db10 * 0.05);
  // Thin 1px OTOsuite symbols have sigma ~1.1px; a 3-point step of ~2.2px can straddle a +1px center shift.
  const acJits =
    formType === 'OTOsuite' ? [-jit, -jit * 0.5, 0, jit * 0.5, jit] : [-jit, 0, jit];

  // Stage 1: Air Conduction (AC)
  for (const freq of grid.frequencies) {
    const fx = grid.freq_x[freq] - x0;
    const candidates: Array<{
      score: number;
      db: number;
      sym: string;
      masked: boolean;
      cx: number;
      cy: number;
      r: number;
    }> = [];

    for (const db of VALID_THRESHOLDS_DB) {
      const fy = grid.db_y[db] - y0;
      if (fy < 2 || fy >= rh - 2 || fx < 2 || fx >= rw - 2) continue;
      const win = Math.max(6, Math.round(db10 * 0.4));
      if (patchSum(mask, rw, rh, fx, fy, win, win) < Math.max(10, Math.floor(db10 * 0.3))) continue;

      let bestSc = 0;
      let bestInfo: { sym: string; masked: boolean; cx: number; cy: number; r: number } | null = null;

      for (const sr of acScales) {
        const r = db10 * sr;
        for (const dx of acJits) {
          for (const dy of acJits) {
            const cx = fx + dx;
            const cy = fy + dy;
            if (grid.ear === 'right') {
              const scO = evalCircleO(distMap, mask, rw, rh, cx, cy, r);
              if (scO > bestSc) {
                bestSc = scO;
                bestInfo = { sym: 'O', masked: false, cx, cy, r };
              }
              const scT = evalTriangle(distMap, mask, rw, rh, cx, cy, r);
              if (scT > bestSc) {
                bestSc = scT;
                bestInfo = { sym: 'triangle', masked: true, cx, cy, r };
              }
            } else {
              const scX = evalCrossX(distMap, mask, rw, rh, cx, cy, r);
              if (scX > bestSc) {
                bestSc = scX;
                bestInfo = { sym: 'X', masked: false, cx, cy, r };
              }
              const scSq = evalSquare(distMap, mask, rw, rh, cx, cy, r);
              if (scSq > bestSc) {
                bestSc = scSq;
                bestInfo = { sym: 'square', masked: true, cx, cy, r };
              }
            }
          }
        }
      }

      if (bestInfo && bestSc >= 0.6) {
        candidates.push({ score: bestSc, db, ...bestInfo });
      }
    }

    if (!candidates.length) continue;
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const reviewReasons: string[] = [];
    let needsReview = false;
    if (best.score < 0.63) {
      needsReview = true;
      reviewReasons.push(`AC 기호 신뢰도 낮음 (${best.score.toFixed(2)})`);
    }
    for (const alt of candidates.slice(1)) {
      if (Math.abs(alt.db - best.db) >= 15 && alt.score > best.score - 0.06 && alt.score >= 0.78) {
        needsReview = true;
        reviewReasons.push(`인접 역치 후보 경합: ${alt.db}dB (${alt.sym}, ${alt.score.toFixed(2)})`);
        break;
      }
    }

    acGeom.set(freq, { sym: best.sym, cx: best.cx, cy: best.cy, r: best.r });
    acResults[freq] = {
      frequency_hz: freq,
      threshold_db: best.db,
      conduction: 'AC',
      ear: grid.ear,
      masked: best.masked,
      no_response: false,
      symbol: best.sym,
      masking_level_db: null,
      confidence: best.score,
      nr_confidence: 0,
      needs_review: needsReview,
      review_reasons: reviewReasons,
      pixel_x: x0 + best.cx,
      pixel_y: y0 + best.cy,
      bbox: [
        Math.round(x0 + best.cx - best.r * 1.15),
        Math.round(y0 + best.cy - best.r * 1.15),
        Math.round(best.r * 2.3),
        Math.round(best.r * 2.3),
      ],
    };
  }

  // Stage 2: Bone Conduction (BC)
  const bcHalfHRatios =
    formType === 'OTOsuite'
      ? [0.14, 0.17, 0.20]
      : formType === 'Hearing-Clinic A'
        ? [0.31, 0.35]
        : [0.15, 0.23, 0.33];
  const bcWRatios =
    formType === 'OTOsuite'
      ? [0.18, 0.21, 0.24]
      : formType === 'Hearing-Clinic A'
        ? [0.26, 0.31]
        : [0.17, 0.23, 0.3];
  const bcOffsetRatios =
    formType === 'OTOsuite'
      ? [0.22, 0.3, 0.38, 0.46, 0.54, 0.6]
      : formType === 'Hearing-Clinic A'
        ? [0.2, 0.25, 0.32, 0.58, 0.65, 0.72, 0.78]
        : [0.2, 0.28, 0.38, 0.48, 0.6, 0.7, 0.76];

  const bcFreqs = grid.frequencies.filter((f) => f >= 250 && f <= 6000);
  const dirSign = grid.ear === 'right' ? -1 : 1;

  const collidesWithAcPart = (xFeat: number, yFeat: number, isBracket: boolean): boolean => {
    for (const { sym, cx, cy, r } of acGeom.values()) {
      if (Math.abs(yFeat - cy) < r * 0.65) {
        if (sym === 'square') {
          if (Math.abs(xFeat - (cx - r)) < db10 * 0.08 || Math.abs(xFeat - (cx + r)) < db10 * 0.08) {
            return true;
          }
        }
        if (sym === 'X' && !isBracket && Math.abs(xFeat - cx) < r * 0.28) {
          return true;
        }
      }
    }
    return false;
  };

  interface BcCand {
    score: number;
    freq: number;
    db: number;
    sym: string;
    masked: boolean;
    xf: number;
    yf: number;
    hh: number;
    sw: number;
  }
  const allBcCands: BcCand[] = [];
  const jitY = Math.max(1.5, db10 * 0.05);
  const jitX = Math.max(1.5, db10 * 0.04);
  const bcJitXs = formType === 'OTOsuite' ? [-jitX, -jitX * 0.5, 0, jitX * 0.5, jitX] : [-jitX, 0, jitX];
  const bcJitYs = formType === 'OTOsuite' ? [-jitY, -jitY * 0.5, 0, jitY * 0.5, jitY] : [-jitY, 0, jitY];

  for (const freq of bcFreqs) {
    const fx = grid.freq_x[freq] - x0;
    for (const db of VALID_THRESHOLDS_DB) {
      if (db > 90) continue;
      const fy = grid.db_y[db] - y0;
      if (fy < 2 || fy >= rh - 2) continue;

      const acAtFreq = acResults[freq];
      const acDiff =
        acAtFreq && acAtFreq.threshold_db !== null ? Math.abs(acAtFreq.threshold_db - db) : Infinity;
      const sameDbAc = acDiff === 0;
      const nearDbAc = acDiff === 5;

      let bestScore = 0;
      let bestInfo: Omit<BcCand, 'score' | 'freq' | 'db'> | null = null;

      for (const offR of bcOffsetRatios) {
        if (sameDbAc && offR < 0.34) continue;
        if (!sameDbAc && !nearDbAc && formType === 'Hearing-Clinic A' && offR > 0.45) continue;

        const xFeat = fx + dirSign * (offR * db10);
        if (xFeat < 2 || xFeat >= rw - 2) continue;
        const wx = Math.max(4, Math.round(db10 * 0.22));
        const wy = Math.max(5, Math.round(db10 * 0.35));
        if (patchSum(mask, rw, rh, xFeat, fy, wx, wy) < Math.max(8, Math.floor(db10 * 0.22))) continue;

        for (let si = 0; si < bcHalfHRatios.length; si++) {
          const hh = db10 * bcHalfHRatios[si];
          const sw = db10 * bcWRatios[si];
          for (const dx of bcJitXs) {
            for (const dy of bcJitYs) {
              const xf = xFeat + dx;
              const yf = fy + dy;
              if (!collidesWithAcPart(xf, yf, true)) {
                const scBr = evalBcBracket(distMap, rw, rh, xf, yf, hh, sw, grid.ear);
                if (scBr > bestScore) {
                  bestScore = scBr;
                  bestInfo = {
                    sym: grid.ear === 'right' ? '[' : ']',
                    masked: true,
                    xf,
                    yf,
                    hh,
                    sw,
                  };
                }
              }
              if (!collidesWithAcPart(xf, yf, false)) {
                const scCh = evalBcChevron(distMap, rw, rh, xf, yf, hh, sw, grid.ear);
                if (
                  scCh - 0.05 > bestScore ||
                  (scCh > bestScore && (!bestInfo || !bestInfo.masked))
                ) {
                  bestScore = scCh;
                  bestInfo = {
                    sym: grid.ear === 'right' ? '<' : '>',
                    masked: false,
                    xf,
                    yf,
                    hh,
                    sw,
                  };
                }
              }
            }
          }
        }
      }

      if (bestInfo && bestScore >= (bestInfo.masked ? 0.78 : 0.83)) {
        allBcCands.push({ score: bestScore, freq, db, ...bestInfo });
      }
    }
  }

  allBcCands.sort((a, b) => b.score + (b.masked ? 0.04 : 0) - (a.score + (a.masked ? 0.04 : 0)));
  const claimed: Array<[number, number]> = [];
  const signOpen = grid.ear === 'right' ? 1 : -1;

  for (const c of allBcCands) {
    if (bcResults[c.freq]) continue;
    let tooClose = false;
    for (const [px, py] of claimed) {
      if (Math.abs(c.xf - px) < db10 * 0.28 && Math.abs(c.yf - py) < db10 * 0.35) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    claimed.push([c.xf, c.yf]);
    bcGeom.set(c.freq, { sym: c.sym, xf: c.xf, yf: c.yf, hh: c.hh, sw: c.sw });

    const reviewReasons: string[] = [];
    let needsReview = false;
    if (c.score < 0.84) {
      needsReview = true;
      reviewReasons.push(`BC 기호 신뢰도 낮음 (${c.score.toFixed(2)})`);
    }

    const cxBox = c.xf + signOpen * c.sw * 0.5;
    bcResults[c.freq] = {
      frequency_hz: c.freq,
      threshold_db: c.db,
      conduction: 'BC',
      ear: grid.ear,
      masked: c.masked,
      no_response: false,
      symbol: c.sym,
      masking_level_db: null,
      confidence: c.score,
      nr_confidence: 0,
      needs_review: needsReview,
      review_reasons: reviewReasons,
      pixel_x: x0 + cxBox,
      pixel_y: y0 + c.yf,
      bbox: [
        Math.round(x0 + Math.min(c.xf, c.xf + signOpen * c.sw) - 3),
        Math.round(y0 + c.yf - c.hh - 3),
        Math.round(c.sw + 6),
        Math.round(c.hh * 2 + 6),
      ],
    };
  }

  // Stage 3: Residual-Mask No Response (NR) Detection
  const eraseMask = buildErasureMask(rw, rh, acGeom, bcGeom, grid.ear, db10);
  const residualMask = new Uint8Array(rw * rh);
  for (let i = 0; i < rw * rh; i++) {
    if (mask[i] && !eraseMask[i]) residualMask[i] = 1;
  }

  const padNr = Math.max(3, Math.round(db10 * 0.08));
  const acResidual = residualMask.slice();
  for (const { xf, yf, hh, sw } of bcGeom.values()) {
    const bx1 = Math.max(0, Math.round(Math.min(xf, xf + signOpen * sw)) - padNr);
    const bx2 = Math.min(rw, Math.round(Math.max(xf, xf + signOpen * sw)) + padNr);
    const by1 = Math.max(0, Math.round(yf - hh) - padNr);
    const by2 = Math.min(rh, Math.round(yf + hh) + padNr);
    for (let y = by1; y < by2; y++) acResidual.fill(0, y * rw + bx1, y * rw + bx2);
  }

  const bcResidual = residualMask.slice();
  for (const { cx, cy, r } of acGeom.values()) {
    const ax1 = Math.max(0, Math.round(cx - r) - padNr);
    const ax2 = Math.min(rw, Math.round(cx + r) + padNr);
    const ay1 = Math.max(0, Math.round(cy - r * 1.15) - padNr);
    const ay2 = Math.min(rh, Math.round(cy + r * 1.05) + padNr);
    for (let y = ay1; y < ay2; y++) bcResidual.fill(0, y * rw + ax1, y * rw + ax2);
  }

  const nrSign = grid.ear === 'right' ? -1 : 1;
  for (const [freqStr, pt] of Object.entries(acResults)) {
    const freq = Number(freqStr);
    const g = acGeom.get(freq);
    if (!g) continue;
    // Physical audiometer output floor: AC scale-out (NR) cannot occur at mild/moderate levels
    const minAcNrDb = freq <= 250 ? 60 : 80;
    if (pt.threshold_db === null || pt.threshold_db < minAcNrDb) continue;
    let nrAx: number;
    let nrAy: number;
    if (g.sym === 'triangle') {
      nrAx = g.cx + nrSign * g.r * 0.78;
      nrAy = g.cy + g.r * 0.55;
    } else if (g.sym === 'O') {
      nrAx = g.cx + nrSign * g.r * 0.68;
      nrAy = g.cy + g.r * 0.68;
    } else {
      nrAx = g.cx + nrSign * g.r * 0.85;
      nrAy = g.cy + g.r * 0.85;
    }
    const [isNr, nrConf] = detectNrFromResidual(acResidual, distMap, rw, rh, nrAx, nrAy, grid.ear, db10);
    pt.no_response = isNr;
    pt.nr_confidence = nrConf;
    if (nrConf >= 0.55 && nrConf < 0.72) {
      pt.needs_review = true;
      pt.review_reasons.push(`NR 화살표 경계 점수 (${nrConf.toFixed(2)})`);
    }
  }

  for (const [freqStr, pt] of Object.entries(bcResults)) {
    const freq = Number(freqStr);
    const g = bcGeom.get(freq);
    if (!g) continue;
    // Physical audiometer output floor: BC scale-out (NR) cannot occur below 35 dB (250Hz) / 50 dB (>=500Hz)
    const minBcNrDb = freq <= 250 ? 35 : 50;
    if (pt.threshold_db === null || pt.threshold_db < minBcNrDb) continue;
    const nrAx = g.xf;
    const nrAy = g.yf + g.hh * (pt.masked ? 0.9 : 0.5);
    const [isNr, nrConf] = detectNrFromResidual(bcResidual, distMap, rw, rh, nrAx, nrAy, grid.ear, db10);
    pt.no_response = isNr;
    pt.nr_confidence = nrConf;
    if (nrConf >= 0.55 && nrConf < 0.72) {
      pt.needs_review = true;
      pt.review_reasons.push(`BC NR 화살표 경계 점수 (${nrConf.toFixed(2)})`);
    }
  }

  return { ac: acResults, bc: bcResults };
}
