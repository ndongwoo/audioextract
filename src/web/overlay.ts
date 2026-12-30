/** HTML5 Canvas renderer for original audiogram + debugging verification overlay. */

import type { AudiogramResult, ThresholdPoint } from '../engine/models.ts';

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bg: string,
  fontPx: number,
): void {
  ctx.font = `600 ${fontPx}px ui-monospace, Consolas, monospace`;
  const m = ctx.measureText(text);
  const padX = 4;
  const padY = 2;
  const w = m.width + padX * 2;
  const h = fontPx + padY * 2;
  const bx = Math.max(2, Math.min(ctx.canvas.width - w - 2, x));
  const by = Math.max(2, Math.min(ctx.canvas.height - h - 2, y));
  ctx.fillStyle = bg;
  ctx.fillRect(bx, by, w, h);
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'top';
  ctx.fillText(text, bx + padX, by + padY);
}

export function renderAudiogramCanvas(
  canvas: HTMLCanvasElement,
  sourceCanvas: HTMLCanvasElement,
  result: AudiogramResult,
  showOverlay: boolean,
): void {
  canvas.width = sourceCanvas.width;
  canvas.height = sourceCanvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.drawImage(sourceCanvas, 0, 0);
  if (!showOverlay) return;

  const w = canvas.width;
  const fontPx = Math.max(11, Math.min(16, Math.round(w / 105)));

  // 1. Calibrated grids
  for (const [earKey, grid] of Object.entries(result.grids)) {
    if (!grid) continue;
    const [px, py, pw, ph] = grid.plot_rect;
    ctx.strokeStyle = earKey === 'right' ? '#f97316' : '#0284c7';
    ctx.lineWidth = 2;
    ctx.strokeRect(px, py, pw, ph);

    ctx.strokeStyle = '#16a34a';
    ctx.lineWidth = 2;
    for (const fx of Object.values(grid.freq_x)) {
      ctx.beginPath();
      ctx.moveTo(fx, py);
      ctx.lineTo(fx, py + 8);
      ctx.moveTo(fx, py + ph - 8);
      ctx.lineTo(fx, py + ph);
      ctx.stroke();
    }
    for (let db = -10; db <= 120; db += 10) {
      const fy = grid.db_y[db];
      if (fy !== undefined) {
        ctx.beginPath();
        ctx.moveTo(px, fy);
        ctx.lineTo(px + 8, fy);
        ctx.stroke();
      }
    }
  }

  // 2. Detected AC & BC symbols
  const drawPoint = (pt: ThresholdPoint, isBc: boolean) => {
    if (pt.bbox) {
      const [bx, by, bw, bh] = pt.bbox;
      ctx.strokeStyle = pt.needs_review ? '#f59e0b' : isBc ? '#a21caf' : '#15803d';
      ctx.lineWidth = pt.needs_review ? 3 : 2;
      ctx.strokeRect(bx, by, bw, bh);
    }
    if (pt.pixel_x !== null && pt.pixel_y !== null) {
      const cx = pt.pixel_x;
      const cy = pt.pixel_y;
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy);
      ctx.lineTo(cx + 5, cy);
      ctx.moveTo(cx, cy - 5);
      ctx.lineTo(cx, cy + 5);
      ctx.stroke();

      const tag = `${isBc ? 'BC' : 'AC'}:${pt.threshold_db ?? '-'}${pt.masked ? 'M' : ''}${pt.no_response ? 'NR' : ''}`;
      const bg = pt.needs_review ? '#d97706' : isBc ? '#86198f' : '#15803d';
      drawBadge(ctx, tag, cx - 22, isBc ? cy - fontPx - 14 : cy + 12, bg, fontPx);
    }
  };

  for (const earRes of [result.right, result.left]) {
    for (const pt of Object.values(earRes.ac)) drawPoint(pt, false);
    for (const pt of Object.values(earRes.bc)) drawPoint(pt, true);
  }

  // 3. OCR debug boxes (masking, speech, reliability)
  for (const reg of result.debug_regions) {
    const [rx, ry, rw, rh] = reg.bbox;
    ctx.strokeStyle = reg.color;
    ctx.lineWidth = 2;
    ctx.strokeRect(rx, ry, rw, rh);
    if (reg.value) {
      drawBadge(ctx, reg.value, rx, Math.max(4, ry - fontPx - 5), reg.color, Math.max(10, fontPx - 1));
    }
  }

  // 4. Top status banner
  const banner = `Form: ${result.form_type} (${result.form_confidence.toFixed(2)}) | Date: ${result.test_date ?? '-'} | Rel: ${result.reliability ?? '-'} | ${Math.round(result.processing_time_ms)}ms`;
  drawBadge(ctx, banner, 10, 10, result.needs_review ? '#d97706' : '#15803d', fontPx + 2);
}
