/** Offline extraction Web Worker: keeps UI 100% responsive while running CV + WASM OCR. */

import { OcrEngine } from '../engine/ocr.ts';
import { extractAudiogram } from '../engine/pipeline.ts';
import type { FromWorker, ToWorker } from './protocol.ts';

let ocrEngine: OcrEngine | null = null;

function ensureOcr(baseUrl: string): OcrEngine {
  if (!ocrEngine) {
    const cleanBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    ocrEngine = new OcrEngine({
      workerPath: `${cleanBase}tesseract/worker.min.js`,
      corePath: `${cleanBase}tesseract/core`,
      langPath: `${cleanBase}tesseract/lang`,
      workerBlobURL: false,
    });
  }
  return ocrEngine;
}

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (msg.type !== 'extract') return;

  try {
    const ocr = ensureOcr(msg.baseUrl);
    const rgba = {
      width: msg.width,
      height: msg.height,
      data: new Uint8ClampedArray(msg.rgbaBuffer),
    };
    const result = await extractAudiogram(
      rgba,
      msg.fileName,
      ocr,
      (stage) => {
        const p: FromWorker = { type: 'progress', jobId: msg.jobId, stage };
        self.postMessage(p);
      },
      msg.forcedForm,
    );
    const out: FromWorker = { type: 'result', jobId: msg.jobId, result };
    self.postMessage(out);
  } catch (err) {
    const out: FromWorker = {
      type: 'error',
      jobId: msg.jobId,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(out);
  }
};
