import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

import { extractAudiogram } from '../src/engine/pipeline.ts';
import { formatEmrText } from '../src/engine/emr_formats.ts';
import { OcrEngine } from '../src/engine/ocr.ts';
import type { RgbaImage } from '../src/engine/image.ts';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AUDIOGRAM_DIR = path.join(REPO_ROOT, 'audiogram');
const GT_PATH = path.join(REPO_ROOT, 'data', 'ground_truth.json');
const LANG_DIR = path.resolve(__dirname, '..', 'public', 'tesseract', 'lang');

/** Decode WebP/PNG/JPG to raw RGBA in Node (uses sharp if available, else local Python PIL). */
async function decodeImageRgba(filePath: string): Promise<RgbaImage> {
  try {
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(filePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return {
      width: info.width,
      height: info.height,
      data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
    };
  } catch {
    const pyExe = path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe');
    const script = `import sys, struct; from PIL import Image; im=Image.open(sys.argv[1]).convert('RGBA'); sys.stdout.buffer.write(struct.pack('<II', im.width, im.height) + im.tobytes())`;
    const buf = execFileSync(pyExe, ['-c', script, filePath], { maxBuffer: 64 * 1024 * 1024 });
    const width = buf.readUInt32LE(0);
    const height = buf.readUInt32LE(4);
    const rgba = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, width * height * 4);
    return { width, height, data: rgba };
  }
}

const ocr = new OcrEngine({
  langPath: LANG_DIR,
});

afterAll(async () => {
  await ocr.terminate();
});

const HAS_LOCAL_FIXTURES = fs.existsSync(GT_PATH) && fs.existsSync(AUDIOGRAM_DIR);

describe.skipIf(!HAS_LOCAL_FIXTURES)('TypeScript AudioExtract Engine vs Ground Truth', () => {
  it('matches ground truth across all 3 real audiogram images', async () => {
    const gt = JSON.parse(fs.readFileSync(GT_PATH, 'utf8'));

    let totalGt = 0;
    let exactDb = 0;
    let symCorrect = 0;
    let maskLvlTotal = 0;
    let maskLvlCorrect = 0;
    let nrGtPos = 0;
    let nrTp = 0;
    let nrFp = 0;
    let speechTotal = 0;
    let speechCorrect = 0;
    const errors: string[] = [];

    for (const entry of gt.images) {
      const imgPath = path.join(AUDIOGRAM_DIR, entry.filename);
      const rgba = await decodeImageRgba(imgPath);
      const res = await extractAudiogram(rgba, entry.filename, ocr);

      const expectedBasic: Record<string, string> = {
        'ChatGPT Image Dec 30, 2026, 09_07_58 AM.webp': 's.o/110-0%, 31/31-100%',
        'ChatGPT Image Dec 30, 2026, 09_08_03 AM.webp': '8/8-100%, 3/3-100%',
        'ChatGPT Image Dec 30, 2026, 09_08_09 AM.webp': '23/23-100%, 20/20-100%',
      };
      expect(formatEmrText(res, 'basic')).toBe(expectedBasic[entry.filename]);

      expect(res.form_type).toBe(entry.form_type);
      expect(res.test_date).toBe(entry.test_date);
      expect((res.reliability ?? '').toLowerCase()).toBe(entry.reliability.toLowerCase());

      for (const earName of ['right', 'left'] as const) {
        const gtEar = entry[earName];
        const predEar = res[earName];
        for (const cond of ['ac', 'bc'] as const) {
          const gtMap = gtEar[cond] as Record<string, any>;
          const predMap = predEar[cond];
          const freqs = new Set([
            ...Object.keys(gtMap).map(Number),
            ...Object.keys(predMap).map(Number),
          ]);
          for (const f of [...freqs].sort((a, b) => a - b)) {
            const g = gtMap[String(f)];
            const p = predMap[f];
            if (g) totalGt++;
            if (g && !p) {
              if (g.no_response) nrGtPos++;
              errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz MISSED`);
              continue;
            }
            if (!g && p) {
              errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz FP (${p.threshold_db}dB ${p.symbol})`);
              continue;
            }
            if (p.threshold_db === g.threshold_db) exactDb++;
            else errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz dB pred=${p.threshold_db} gt=${g.threshold_db}`);

            if (p.symbol === g.symbol) symCorrect++;
            else errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz sym pred=${p.symbol} gt=${g.symbol}`);

            if (g.masking_level_db !== null || p.masking_level_db !== null) {
              maskLvlTotal++;
              if (p.masking_level_db === g.masking_level_db) maskLvlCorrect++;
              else errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz EM pred=${p.masking_level_db} gt=${g.masking_level_db}`);
            }

            if (g.no_response) {
              nrGtPos++;
              if (p.no_response) nrTp++;
              else errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz NR MISSED`);
            } else if (p.no_response) {
              nrFp++;
              errors.push(`[${entry.filename}] ${earName}.${cond} ${f}Hz NR FP`);
            }
          }
        }

        const gtSp = gtEar.speech;
        const pSp = predEar.speech;
        for (const key of ['srt_db', 'srt_masking_db', 'wrs_percent', 'wrs_level_db', 'wrs_masking_db'] as const) {
          speechTotal++;
          if (pSp[key] === gtSp[key]) speechCorrect++;
          else errors.push(`[${entry.filename}] ${earName}.speech.${key} pred=${pSp[key]} gt=${gtSp[key]}`);
        }
      }
      console.log(`Processed ${entry.filename} in ${res.processing_time_ms.toFixed(0)}ms`);
    }

    console.log(
      `TS Engine Metrics: exact=${exactDb}/${totalGt} (${((100 * exactDb) / totalGt).toFixed(2)}%), sym=${symCorrect}/${totalGt}, EM=${maskLvlCorrect}/${maskLvlTotal}, NR_TP=${nrTp}/${nrGtPos} FP=${nrFp}, speech=${speechCorrect}/${speechTotal}`,
    );
    if (errors.length) console.log('Errors:', errors);

    expect((100 * exactDb) / totalGt).toBeGreaterThanOrEqual(95);
    expect((100 * symCorrect) / totalGt).toBeGreaterThanOrEqual(92);
    expect((100 * nrTp) / nrGtPos).toBeGreaterThanOrEqual(90);
    expect((100 * speechCorrect) / speechTotal).toBeGreaterThanOrEqual(95);
  }, 60000);
});
