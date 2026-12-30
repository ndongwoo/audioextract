/**
 * Copy Tesseract.js worker, WASM core, and English traineddata into public/tesseract/
 * so the built static web app runs 100% offline with zero CDN requests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const outDir = path.join(webRoot, 'public', 'tesseract');
const coreOut = path.join(outDir, 'core');
const langOut = path.join(outDir, 'lang');

fs.mkdirSync(coreOut, { recursive: true });
fs.mkdirSync(langOut, { recursive: true });

// 1. Tesseract.js worker script
const workerSrc = path.join(webRoot, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js');
if (fs.existsSync(workerSrc)) {
  fs.copyFileSync(workerSrc, path.join(outDir, 'worker.min.js'));
}

// 2. Tesseract.js WASM core files
const coreDir = path.join(webRoot, 'node_modules', 'tesseract.js-core');
if (fs.existsSync(coreDir)) {
  for (const name of fs.readdirSync(coreDir)) {
    if (name.startsWith('tesseract-core') && (name.endsWith('.js') || name.endsWith('.wasm'))) {
      fs.copyFileSync(path.join(coreDir, name), path.join(coreOut, name));
    }
  }
}

// 3. Bundled English traineddata (fast 4.0.0)
const engCandidates = [
  path.join(webRoot, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'),
  path.join(webRoot, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0', 'eng.traineddata.gz'),
];
let copiedLang = false;
for (const src of engCandidates) {
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(langOut, 'eng.traineddata.gz'));
    copiedLang = true;
    break;
  }
}

if (!copiedLang) {
  console.warn('Warning: eng.traineddata.gz not found in @tesseract.js-data/eng');
} else {
  console.log('Copied local offline Tesseract.js assets to public/tesseract/');
}
