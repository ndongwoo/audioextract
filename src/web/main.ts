/**
 * AudioExtract standalone browser entrypoint (ResiScreen-inspired KORL-HNS UI).
 * - Zero external server calls; all CV + WASM OCR runs inside a local Web Worker.
 * - Supports Drag & Drop anywhere, File Picker (multi-file batch), and global Ctrl+V paste.
 */

import {
  DEFAULT_EMR_FORMAT_ID,
  buildCsvString,
  buildJsonString,
  formatEmrText,
  getEmrFormat,
  listEmrFormats,
} from '../engine/formatters.ts';
import {
  AMBIGUOUS_DATE_REASON,
  collectReviewItems,
  type AudiogramResult,
  type FormType,
} from '../engine/models.ts';
import type { ProgressStage } from '../engine/pipeline.ts';
import { renderAudiogramCanvas } from './overlay.ts';
import type { FromWorker, ToWorker } from './protocol.ts';
import { renderFindings, renderPtaTable, renderSpeechTable, renderSummary } from './ui.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fileInput = $<HTMLInputElement>('file');
const drop = $<HTMLLabelElement>('drop');
const fileNameEl = $<HTMLSpanElement>('file-name');
const pasteBtn = $<HTMLButtonElement>('paste-btn');
const startBtn = $<HTMLButtonElement>('start');
const autoRunChk = $<HTMLInputElement>('auto-run');
const inputStatus = $<HTMLSpanElement>('input-status');

const progressCard = $<HTMLElement>('progress-card');
const batchProgressEl = $<HTMLSpanElement>('batch-progress');
const barFill = $<HTMLDivElement>('bar');

const resultCard = $<HTMLElement>('result-card');
const batchBar = $<HTMLDivElement>('batch-bar');
const summaryRoot = $<HTMLDivElement>('summary');
const emrFormatSelect = $<HTMLSelectElement>('emr-format');
const emrFormatDesc = $<HTMLSpanElement>('emr-format-desc');
const emrText = $<HTMLTextAreaElement>('emr-text');
const emrDraftRow = $<HTMLDivElement>('emr-draft');
const emrDraftStatus = $<HTMLSpanElement>('emr-draft-status');
const emrResetBtn = $<HTMLButtonElement>('emr-reset');
const editStatus = $<HTMLParagraphElement>('edit-status');
const copyEmrBtn = $<HTMLButtonElement>('copy-emr');
const copyStatus = $<HTMLSpanElement>('copy-status');
const dlCsvBtn = $<HTMLButtonElement>('dl-csv');
const dlJsonBtn = $<HTMLButtonElement>('dl-json');
const printBtn = $<HTMLButtonElement>('print');
const clearBtn = $<HTMLButtonElement>('clear-result');

const toggleOverlay = $<HTMLInputElement>('toggle-overlay');
const zoomInBtn = $<HTMLButtonElement>('zoom-in');
const zoomOutBtn = $<HTMLButtonElement>('zoom-out');
const zoomFitBtn = $<HTMLButtonElement>('zoom-fit');
const canvasScroll = $<HTMLDivElement>('canvas-scroll');
const previewCanvas = $<HTMLCanvasElement>('preview-canvas');

const metaForm = $<HTMLSelectElement>('meta-form');
const metaDate = $<HTMLInputElement>('meta-date');
const metaRel = $<HTMLInputElement>('meta-rel');

const tabRight = $<HTMLDivElement>('tab-right');
const tabLeft = $<HTMLDivElement>('tab-left');
const tabSpeech = $<HTMLDivElement>('tab-speech');
const findingsRoot = $<HTMLDivElement>('findings');
const appVersionEl = $<HTMLSpanElement>('app-version');

if (appVersionEl) {
  appVersionEl.textContent = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';
}

interface ProcessedRecord {
  id: number;
  name: string;
  sourceCanvas: HTMLCanvasElement;
  result: AudiogramResult;
  /** The user changed a value by hand. */
  edited: boolean;
  /** Hand-edited EMR text per format id, with the generated text it was based on. */
  emrDrafts: Record<string, { text: string; base: string }>;
}

interface QueuedFile {
  name: string;
  blob: Blob;
}

let worker: Worker | null = null;
let jobSeq = 0;
let pendingFiles: QueuedFile[] = [];
let records: ProcessedRecord[] = [];
let activeIdx = -1;
let running = false;
/** Files still to extract; files that arrive during a run are added here. */
let queue: QueuedFile[] = [];
/** Files whose extraction has begun, to tell the user about selected files that were not run. */
const startedFiles = new WeakSet<QueuedFile>();
/** Bumped when results are cleared, so that a run in progress stops and discards its output. */
let runId = 0;
let currentZoom = 1.0;
let pasteCounter = 0;
let activeEmrFormatId: string = DEFAULT_EMR_FORMAT_ID;

function initEmrFormatSelector(): void {
  emrFormatSelect.replaceChildren();
  for (const def of listEmrFormats()) {
    const opt = document.createElement('option');
    opt.value = def.id;
    opt.textContent = def.label;
    emrFormatSelect.append(opt);
  }
  emrFormatSelect.value = activeEmrFormatId;
  updateEmrFormatMeta();
}

function updateEmrFormatMeta(): void {
  const def = getEmrFormat(activeEmrFormatId);
  emrFormatDesc.textContent = def.description;
  emrText.rows = def.multiline ? 9 : 2;
  emrText.classList.toggle('compact', !def.multiline);
}

emrFormatSelect.addEventListener('change', () => {
  activeEmrFormatId = emrFormatSelect.value || DEFAULT_EMR_FORMAT_ID;
  updateEmrFormatMeta();
  const rec = records[activeIdx];
  if (rec) renderEmrText(rec);
});

initEmrFormatSelector();

function baseUrlForAssets(): string {
  return new URL('./', window.location.href).href;
}

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  }
  return worker;
}

/** Drop the worker together with the image and OCR state it holds; the next job starts a new one. */
function disposeWorker(): void {
  worker?.terminate();
  worker = null;
}

const STAGE_ORDER: ProgressStage[] = ['read', 'grid', 'symbols', 'ocr', 'done'];
const STAGE_FRAC: Record<ProgressStage, number> = {
  read: 0.12,
  grid: 0.3,
  symbols: 0.55,
  ocr: 0.8,
  done: 1.0,
};

function setStage(stage: ProgressStage, batchDone = 0, batchTotal = 1) {
  const idx = STAGE_ORDER.indexOf(stage);
  document.querySelectorAll<HTMLLIElement>('#steps li').forEach((li, i) => {
    li.classList.toggle('done', i < idx || stage === 'done');
    li.classList.toggle('active', i === idx && stage !== 'done');
  });
  const itemFrac = STAGE_FRAC[stage];
  const overall = (batchDone + itemFrac) / Math.max(1, batchTotal);
  barFill.style.width = `${Math.round(Math.min(1, overall) * 100)}%`;
  batchProgressEl.textContent =
    batchTotal > 1 ? `(${Math.min(batchTotal, batchDone + 1)} / ${batchTotal})` : '';
}

async function decodeBlobToCanvas(blob: Blob): Promise<{
  canvas: HTMLCanvasElement;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
}> {
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D 컨텍스트를 생성할 수 없습니다.');
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return {
    canvas,
    rgbaBuffer: imgData.data.buffer.slice(0),
    width: canvas.width,
    height: canvas.height,
  };
}

function runWorkerJob(
  fileName: string,
  width: number,
  height: number,
  rgbaBuffer: ArrayBuffer,
  batchDone: number,
  batchTotal: number,
  forcedForm?: FormType,
): Promise<AudiogramResult> {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    const jobId = ++jobSeq;
    const onMessage = (ev: MessageEvent<FromWorker>) => {
      const msg = ev.data;
      if (msg.jobId !== jobId) return;
      if (msg.type === 'progress') {
        setStage(msg.stage, batchDone, batchTotal);
      } else if (msg.type === 'result') {
        w.removeEventListener('message', onMessage);
        w.removeEventListener('error', onError);
        resolve(msg.result);
      } else if (msg.type === 'error') {
        w.removeEventListener('message', onMessage);
        w.removeEventListener('error', onError);
        disposeWorker();
        reject(new Error(msg.message));
      }
    };
    const onError = (ev: ErrorEvent) => {
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onError);
      disposeWorker();
      reject(new Error(ev.message || 'Worker 실행 오류'));
    };
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onError);

    const payload: ToWorker = {
      type: 'extract',
      jobId,
      fileName,
      width,
      height,
      rgbaBuffer,
      baseUrl: baseUrlForAssets(),
      forcedForm,
    };
    w.postMessage(payload, [rgbaBuffer]);
  });
}

function setBusy(busy: boolean): void {
  running = busy;
  startBtn.disabled = busy || pendingFiles.length === 0;
  pasteBtn.disabled = busy;
  metaForm.disabled = busy;
}

async function processQueue(files: QueuedFile[], append: boolean): Promise<void> {
  if (!files.length || running) return;
  const run = runId;
  queue = [...files];
  setBusy(true);
  inputStatus.textContent = '';
  inputStatus.className = 'status';
  progressCard.classList.remove('hidden');

  if (!append) {
    records = [];
    activeIdx = -1;
  }

  const errors: string[] = [];
  let shown = false;

  // `queue` can grow while this loop runs
  for (let i = 0; i < queue.length; i++) {
    const q = queue[i];
    startedFiles.add(q);
    setStage('read', i, queue.length);
    try {
      const decoded = await decodeBlobToCanvas(q.blob);
      if (run !== runId) return;
      const res = await runWorkerJob(
        q.name,
        decoded.width,
        decoded.height,
        decoded.rgbaBuffer,
        i,
        queue.length,
      );
      if (run !== runId) return;
      records.push({
        id: jobSeq,
        name: q.name,
        sourceCanvas: decoded.canvas,
        result: res,
        edited: false,
        emrDrafts: {},
      });
      if (shown) {
        // Keep the patient on screen: the user may already be checking or editing it
        renderBatchBar();
      } else {
        shown = true;
        activeIdx = records.length - 1;
        renderActive();
      }
    } catch (err) {
      if (run !== runId) return;
      errors.push(`${q.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  setStage('done', queue.length - 1, queue.length);
  const notStarted = pendingFiles.filter((f) => !startedFiles.has(f)).length;
  queue = [];
  setBusy(false);

  const waiting = notStarted
    ? ` · 새로 선택한 ${notStarted}건은 아직 추출하지 않았습니다('다시 추출'을 누르세요)`
    : '';
  if (errors.length) {
    inputStatus.textContent = `일부 오류 발생: ${errors.join(' / ')}${waiting}`;
    inputStatus.className = 'status bad';
  } else {
    inputStatus.textContent = `총 ${records.length}건 추출 완료${waiting}`;
    inputStatus.className = waiting ? 'status bad' : 'status ok';
  }
}

function handleIncomingFiles(files: QueuedFile[]): void {
  if (!files.length) return;
  const joinRun = running && autoRunChk.checked;
  pendingFiles = joinRun ? [...pendingFiles, ...files] : files;
  fileNameEl.textContent =
    pendingFiles.length === 1
      ? `${files[0].name} (${(files[0].blob.size / 1024).toFixed(0)} KB)`
      : `${pendingFiles.length}개 이미지 선택됨 (${pendingFiles.map((f) => f.name).slice(0, 3).join(', ')}${pendingFiles.length > 3 ? '…' : ''})`;

  if (joinRun) {
    queue.push(...files);
    inputStatus.textContent = `${files.length}건을 대기열에 추가했습니다`;
    inputStatus.className = 'status';
    return;
  }
  startBtn.disabled = running;

  if (autoRunChk.checked) {
    void processQueue(files, records.length > 0 && files.length === 1 && files[0].name.startsWith('Clipboard_'));
  }
}

// ---------- File picker & Drag/Drop ----------
fileInput.addEventListener('change', () => {
  const list = Array.from(fileInput.files ?? []).filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name));
  handleIncomingFiles(list.map((f) => ({ name: f.name, blob: f })));
  fileInput.value = '';
});

for (const ev of ['dragenter', 'dragover'] as const) {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
}
for (const ev of ['dragleave', 'drop'] as const) {
  drop.addEventListener(ev, () => drop.classList.remove('over'));
}
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  const list = Array.from(e.dataTransfer?.files ?? []).filter(
    (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name),
  );
  handleIncomingFiles(list.map((f) => ({ name: f.name, blob: f })));
});

// Allow dropping anywhere on the window cleanly
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) drop.classList.remove('over');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (e.target === drop || drop.contains(e.target as Node)) return;
  const list = Array.from(e.dataTransfer?.files ?? []).filter(
    (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name),
  );
  handleIncomingFiles(list.map((f) => ({ name: f.name, blob: f })));
});

// ---------- Global Ctrl+V Clipboard Paste ----------
window.addEventListener('paste', (e: ClipboardEvent) => {
  // Don't hijack normal text paste inside text inputs/textareas
  const active = document.activeElement;
  const items = Array.from(e.clipboardData?.items ?? []);
  const imgItem = items.find((it) => it.type.startsWith('image/'));
  if (!imgItem) return;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && !imgItem) return;

  const blob = imgItem.getAsFile();
  if (!blob) return;
  e.preventDefault();
  pasteCounter++;
  const ext = blob.type.split('/')[1] || 'png';
  handleIncomingFiles([{ name: `Clipboard_${pasteCounter}.${ext}`, blob }]);
});

pasteBtn.addEventListener('click', async () => {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    inputStatus.textContent = '이 브라우저에서는 키보드 Ctrl+V를 바로 눌러 이미지를 붙여넣으세요.';
    inputStatus.className = 'status';
    return;
  }
  try {
    const clipItems = await navigator.clipboard.read();
    for (const ci of clipItems) {
      const imgType = ci.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        const blob = await ci.getType(imgType);
        pasteCounter++;
        const ext = imgType.split('/')[1] || 'png';
        handleIncomingFiles([{ name: `Clipboard_${pasteCounter}.${ext}`, blob }]);
        return;
      }
    }
    inputStatus.textContent = '클립보드에 이미지가 없습니다. 화면을 캡처한 뒤 Ctrl+V를 누르세요.';
    inputStatus.className = 'status bad';
  } catch {
    inputStatus.textContent = '클립보드 권한이 차단되었습니다. 키보드 Ctrl+V로 바로 붙여넣을 수 있습니다.';
    inputStatus.className = 'status';
  }
});

startBtn.addEventListener('click', () => {
  if (pendingFiles.length) void processQueue(pendingFiles, false);
});

// ---------- Rendering & Interactive Editing ----------
function renderBatchBar() {
  batchBar.replaceChildren();
  if (records.length <= 1) {
    batchBar.classList.add('hidden');
    return;
  }
  batchBar.classList.remove('hidden');
  records.forEach((rec, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = idx === activeIdx ? 'batch-pill active' : 'batch-pill';
    btn.textContent = `${idx + 1}. ${rec.name}`;
    if (collectReviewItems(rec.result).length > 0) {
      const dot = document.createElement('span');
      dot.className = 'dot-warn';
      dot.title = '검토 필요 항목 있음';
      btn.append(dot);
    }
    btn.addEventListener('click', () => {
      activeIdx = idx;
      renderActive();
    });
    batchBar.append(btn);
  });
}

function applyCanvasZoom() {
  const rec = records[activeIdx];
  if (!rec) return;
  const baseW = rec.sourceCanvas.width;
  previewCanvas.style.width = `${Math.round(baseW * currentZoom)}px`;
  previewCanvas.style.height = 'auto';
}

function fitCanvas() {
  const rec = records[activeIdx];
  if (!rec) return;
  const avail = Math.max(280, canvasScroll.clientWidth - 20);
  currentZoom = Math.min(1.0, avail / Math.max(1, rec.sourceCanvas.width));
  applyCanvasZoom();
}

function refreshCanvas() {
  const rec = records[activeIdx];
  if (!rec) return;
  renderAudiogramCanvas(previewCanvas, rec.sourceCanvas, rec.result, toggleOverlay.checked);
  applyCanvasZoom();
}

/** Show the generated text, or the user's own version of it when there is one. */
function renderEmrText(rec: ProcessedRecord): void {
  const generated = formatEmrText(rec.result, activeEmrFormatId);
  const draft = rec.emrDrafts[activeEmrFormatId];
  const text = draft?.text ?? generated;
  if (emrText.value !== text) emrText.value = text;
  emrDraftRow.classList.toggle('hidden', !draft);
  if (!draft) return;
  const stale = draft.base !== generated;
  emrDraftStatus.textContent = stale
    ? '주의: 표의 값이 바뀌었지만 직접 수정한 문구에는 반영되지 않았습니다'
    : '직접 수정한 문구입니다';
  emrDraftStatus.className = stale ? 'status bad' : 'status';
}

emrText.addEventListener('input', () => {
  const rec = records[activeIdx];
  if (!rec) return;
  const base = formatEmrText(rec.result, activeEmrFormatId);
  if (emrText.value === base) delete rec.emrDrafts[activeEmrFormatId];
  else {
    rec.emrDrafts[activeEmrFormatId] = { text: emrText.value, base };
    rec.edited = true;
  }
  renderEmrText(rec);
});

emrResetBtn.addEventListener('click', () => {
  const rec = records[activeIdx];
  if (!rec) return;
  delete rec.emrDrafts[activeEmrFormatId];
  renderEmrText(rec);
});

function refreshDerivedViews() {
  const rec = records[activeIdx];
  if (!rec) return;
  editStatus.textContent = '';
  rec.result.needs_review = collectReviewItems(rec.result).length > 0;
  renderSummary(summaryRoot, rec.result);
  renderFindings(findingsRoot, rec.result);
  renderEmrText(rec);
  renderBatchBar();
  refreshCanvas();
}

function renderActive() {
  if (activeIdx < 0 || activeIdx >= records.length) return;
  resultCard.classList.remove('hidden');
  const rec = records[activeIdx];
  const res = rec.result;

  metaForm.value = res.form_type;
  metaDate.value = res.test_date ?? '';
  metaRel.value = res.reliability ?? '';

  const onMutated = () => {
    rec.edited = true;
    refreshDerivedViews();
  };
  const onInvalid = (message: string) => {
    editStatus.textContent = message;
  };
  editStatus.textContent = '';
  renderPtaTable(tabRight, res.right, 'right', onMutated, onInvalid);
  renderPtaTable(tabLeft, res.left, 'left', onMutated, onInvalid);
  renderSpeechTable(tabSpeech, res, onMutated, onInvalid);
  renderSummary(summaryRoot, res);
  renderFindings(findingsRoot, res);
  renderEmrText(rec);
  renderBatchBar();

  renderAudiogramCanvas(previewCanvas, rec.sourceCanvas, res, toggleOverlay.checked);
  fitCanvas();
}

/** Symbol sizes and table layout depend on the form, so a new form means a new extraction. */
async function reextractWithForm(rec: ProcessedRecord, form: FormType): Promise<void> {
  if (
    running ||
    (rec.edited &&
      !window.confirm('양식을 바꾸면 다시 추출하며, 직접 수정한 값은 사라집니다. 계속할까요?'))
  ) {
    metaForm.value = rec.result.form_type;
    return;
  }
  const run = runId;
  queue = [];
  setBusy(true);
  inputStatus.textContent = '선택한 양식으로 다시 추출하는 중입니다';
  inputStatus.className = 'status';
  progressCard.classList.remove('hidden');
  try {
    const { sourceCanvas: canvas } = rec;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D 컨텍스트를 생성할 수 없습니다.');
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const res = await runWorkerJob(
      rec.name,
      canvas.width,
      canvas.height,
      data.buffer,
      0,
      1,
      form,
    );
    if (run !== runId) return;
    rec.result = res;
    rec.edited = false;
    rec.emrDrafts = {};
    inputStatus.textContent = `${form} 양식으로 다시 추출했습니다`;
    inputStatus.className = 'status ok';
  } catch (err) {
    if (run !== runId) return;
    inputStatus.textContent = `다시 추출 실패: ${err instanceof Error ? err.message : String(err)}`;
    inputStatus.className = 'status bad';
  }
  setBusy(false);
  renderActive();
  // Files that arrived meanwhile
  if (queue.length) void processQueue(queue, true);
}

// Metadata edits
metaForm.addEventListener('change', () => {
  const rec = records[activeIdx];
  if (rec) void reextractWithForm(rec, metaForm.value as FormType);
});
metaDate.addEventListener('input', () => {
  const rec = records[activeIdx];
  if (!rec) return;
  rec.edited = true;
  rec.result.test_date = metaDate.value.trim() || null;
  rec.result.review_reasons = rec.result.review_reasons.filter(
    (r) => !r.startsWith(AMBIGUOUS_DATE_REASON),
  );
  refreshDerivedViews();
});
metaRel.addEventListener('input', () => {
  const rec = records[activeIdx];
  if (!rec) return;
  rec.edited = true;
  rec.result.reliability = metaRel.value.trim() || null;
  refreshDerivedViews();
});

// Ear tabs
document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.ear;
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((b) =>
      b.classList.toggle('active', b === btn),
    );
    tabRight.classList.toggle('hidden', target !== 'right');
    tabLeft.classList.toggle('hidden', target !== 'left');
    tabSpeech.classList.toggle('hidden', target !== 'speech');
  });
});

// Viewer controls
toggleOverlay.addEventListener('change', refreshCanvas);
zoomInBtn.addEventListener('click', () => {
  currentZoom = Math.min(2.5, currentZoom * 1.25);
  applyCanvasZoom();
});
zoomOutBtn.addEventListener('click', () => {
  currentZoom = Math.max(0.15, currentZoom / 1.25);
  applyCanvasZoom();
});
zoomFitBtn.addEventListener('click', fitCanvas);

// Export & Copy actions
function downloadText(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

copyEmrBtn.addEventListener('click', async () => {
  const txt = emrText.value.trim();
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    copyStatus.textContent = 'EMR 텍스트를 클립보드에 복사했습니다';
    setTimeout(() => {
      copyStatus.textContent = '';
    }, 3000);
  } catch {
    emrText.select();
    document.execCommand('copy');
    copyStatus.textContent = '복사 완료';
  }
});

dlCsvBtn.addEventListener('click', () => {
  if (!records.length) return;
  const csv = buildCsvString(records.map((r) => r.result));
  downloadText(csv, 'audiogram_results.csv', 'text/csv;charset=utf-8');
});

dlJsonBtn.addEventListener('click', () => {
  if (!records.length) return;
  const json = buildJsonString(records.map((r) => r.result));
  downloadText(json, 'audiogram_results.json', 'application/json;charset=utf-8');
});

printBtn.addEventListener('click', () => window.print());

clearBtn.addEventListener('click', () => {
  runId++;
  disposeWorker();
  records = [];
  pendingFiles = [];
  queue = [];
  activeIdx = -1;
  setBusy(false);

  // Hiding the card is not enough: remove patient data from the page itself
  resultCard.classList.add('hidden');
  progressCard.classList.add('hidden');
  for (const root of [summaryRoot, findingsRoot, batchBar, tabRight, tabLeft, tabSpeech]) {
    root.replaceChildren();
  }
  previewCanvas.width = 0;
  previewCanvas.height = 0;
  emrText.value = '';
  emrDraftRow.classList.add('hidden');
  metaDate.value = '';
  metaRel.value = '';
  editStatus.textContent = '';
  copyStatus.textContent = '';
  fileNameEl.textContent = 'PNG · JPG · WebP · BMP 지원 · 여러 이미지를 한 번에 끌어 놓으면 일괄 처리됩니다';
  inputStatus.textContent = '';
});
