/**
 * Extensible EMR summary formatter registry.
 *
 * Built-in formats:
 * - 'basic' (default): 3-frequency average (500, 1k, 2k Hz), truncated integer,
 *   Right then Left, BC/AC-WRS% (or BC/AC when PTA only), 's.o' if any NR present.
 *   Example: "20/30-100%, 30/30-96%", "s.o/70-12%, 50/s.o-0%", "20/30, 30/30"
 * - 'full': Detailed multi-line clinical summary (all frequencies, masking, speech, review alerts).
 *
 * Future formats (e.g., 6-frequency disability/industrial compensation) can be added via
 * `registerEmrFormat(...)` using the shared weighted-average helper `calcWeightedAvg`.
 */

import {
  type AudiogramResult,
  collectReviewItems,
  computePta3,
  computePta4,
  type EarResult,
  SUPPORTED_FREQUENCIES,
  type ThresholdPoint,
} from './models.ts';

export interface EmrFormatDefinition {
  id: string;
  label: string;
  description: string;
  multiline: boolean;
  format: (result: AudiogramResult) => string;
}

export type AvgResult =
  | { kind: 'value'; value: number }
  | { kind: 'so' }
  | { kind: 'missing' };

/**
 * Compute weighted pure-tone average over given (frequency_hz, weight) pairs.
 * - If ANY constituent frequency has `no_response === true`, returns `{ kind: 'so' }`.
 * - If ANY constituent frequency is missing (and none is NR), returns `{ kind: 'missing' }`.
 * - Otherwise truncates decimal part (버림) and returns `{ kind: 'value', value }`.
 *
 * Supports:
 * - 3분법: [[500, 1], [1000, 1], [2000, 1]]
 * - 4분법: [[500, 1], [1000, 1], [2000, 1], [4000, 1]]
 * - 6분법 (장애진단/산재용): [[500, 1], [1000, 2], [2000, 2], [4000, 1]]
 */
export function calcWeightedAvg(
  points: Record<number, ThresholdPoint>,
  weights: ReadonlyArray<readonly [number, number]>,
): AvgResult {
  let hasNr = false;
  let missing = false;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const [freq, w] of weights) {
    const pt = points[freq];
    if (!pt || pt.threshold_db === null) {
      missing = true;
      continue;
    }
    if (pt.no_response) {
      hasNr = true;
    }
    weightedSum += pt.threshold_db * w;
    totalWeight += w;
  }

  if (hasNr) return { kind: 'so' };
  if (missing || totalWeight <= 0) return { kind: 'missing' };
  return { kind: 'value', value: Math.trunc(weightedSum / totalWeight) };
}

export const WEIGHTS_3FREQ: ReadonlyArray<readonly [number, number]> = [
  [500, 1],
  [1000, 1],
  [2000, 1],
];

export const WEIGHTS_4FREQ: ReadonlyArray<readonly [number, number]> = [
  [500, 1],
  [1000, 1],
  [2000, 1],
  [4000, 1],
];

export const WEIGHTS_6FREQ: ReadonlyArray<readonly [number, number]> = [
  [500, 1],
  [1000, 2],
  [2000, 2],
  [4000, 1],
];

export function formatAvgToken(avg: AvgResult): string {
  if (avg.kind === 'so') return 's.o';
  if (avg.kind === 'missing') return '-';
  return String(avg.value);
}

function formatWrsPercent(wrs: number): string {
  // Drop trailing .0 cleanly (e.g., 100.0 -> "100%", 96.0 -> "96%", 92.5 -> "92.5%")
  const rounded = Math.round(wrs * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded}%`;
}

function formatBasicEar(ear: EarResult): string {
  const bcAvg = calcWeightedAvg(ear.bc, WEIGHTS_3FREQ);
  const acAvg = calcWeightedAvg(ear.ac, WEIGHTS_3FREQ);
  const base = `${formatAvgToken(bcAvg)}/${formatAvgToken(acAvg)}`;
  if (ear.speech.wrs_percent !== null) {
    return `${base}-${formatWrsPercent(ear.speech.wrs_percent)}`;
  }
  return base;
}

export function formatEmrBasic(result: AudiogramResult): string {
  return `${formatBasicEar(result.right)}, ${formatBasicEar(result.left)}`;
}

function fmtPt(pt: ThresholdPoint | undefined): string {
  if (!pt || pt.threshold_db === null) return '-';
  let s = `${pt.threshold_db}`;
  if (pt.no_response) s += '(NR)';
  if (pt.masked) s += 'm';
  if (pt.needs_review) s += '?';
  return s;
}

export function fmtFreqShort(freq: number): string {
  if (freq >= 1000) {
    return freq % 1000 === 0 ? `${freq / 1000}k` : `${(freq / 1000).toFixed(1)}k`;
  }
  return String(freq);
}

function fmtEarBlockFull(title: string, ear: EarResult): string[] {
  const lines: string[] = [];
  const pta4 = computePta4(ear);
  const pta3 = computePta3(ear);
  const ptaParts: string[] = [];
  if (pta4 !== null) ptaParts.push(`PTA4 ${pta4.toFixed(1)} dB`);
  if (pta3 !== null) ptaParts.push(`PTA3 ${pta3.toFixed(1)} dB`);
  lines.push(`[${title}]${ptaParts.length ? ` (${ptaParts.join(', ')})` : ''}`);

  const acParts = SUPPORTED_FREQUENCIES.filter((f) => ear.ac[f]).map(
    (f) => `${fmtFreqShort(f)}:${fmtPt(ear.ac[f])}`,
  );
  const bcParts = SUPPORTED_FREQUENCIES.filter((f) => ear.bc[f]).map(
    (f) => `${fmtFreqShort(f)}:${fmtPt(ear.bc[f])}`,
  );
  lines.push(`  AC: ${acParts.length ? acParts.join(', ') : '미측정'}`);
  lines.push(`  BC: ${bcParts.length ? bcParts.join(', ') : '미측정'}`);

  const mAc = SUPPORTED_FREQUENCIES.filter((f) => ear.masking_table_ac[f] !== undefined).map(
    (f) => `${fmtFreqShort(f)}:${ear.masking_table_ac[f]}`,
  );
  const mBc = SUPPORTED_FREQUENCIES.filter((f) => ear.masking_table_bc[f] !== undefined).map(
    (f) => `${fmtFreqShort(f)}:${ear.masking_table_bc[f]}`,
  );
  if (mAc.length || mBc.length) {
    const mp: string[] = [];
    if (mAc.length) mp.push(`AC(${mAc.join(', ')})`);
    if (mBc.length) mp.push(`BC(${mBc.join(', ')})`);
    lines.push(`  Masking(dB EM): ${mp.join(' / ')}`);
  }

  const sp = ear.speech;
  const spParts: string[] = [];
  if (sp.srt_db !== null) {
    let s = `SRT ${sp.srt_db} dB HL`;
    if (sp.srt_masking_db !== null) s += ` (EM ${sp.srt_masking_db})`;
    spParts.push(s);
  }
  if (sp.wrs_percent !== null || sp.wrs_level_db !== null) {
    const pct = sp.wrs_percent !== null ? formatWrsPercent(sp.wrs_percent) : '-';
    const lvl = sp.wrs_level_db !== null ? `at ${sp.wrs_level_db} dB HL` : '';
    let s = `WRS ${pct} ${lvl}`.trim();
    if (sp.wrs_masking_db !== null) s += ` (EM ${sp.wrs_masking_db})`;
    spParts.push(s);
  }
  lines.push(`  Speech: ${spParts.length ? spParts.join(', ') : '미측정'}`);
  return lines;
}

export function formatEmrFull(result: AudiogramResult): string {
  const lines: string[] = [];
  const dateS = result.test_date || '미확인';
  const relS = result.reliability || '미확인';
  lines.push(`PTA / Speech Audiometry (${dateS}, ${result.form_type}, Reliability: ${relS})`);
  lines.push(...fmtEarBlockFull('Right', result.right));
  lines.push(...fmtEarBlockFull('Left', result.left));

  const reviewItems = collectReviewItems(result);
  if (reviewItems.length) {
    lines.push('[검토 필요 항목]');
    for (const it of reviewItems) {
      lines.push(`  - ${it.location}: ${it.message}`);
    }
  }
  return lines.join('\n');
}

export const DEFAULT_EMR_FORMAT_ID = 'basic';

const FORMAT_REGISTRY = new Map<string, EmrFormatDefinition>();

export function registerEmrFormat(def: EmrFormatDefinition): void {
  FORMAT_REGISTRY.set(def.id, def);
}

export function getEmrFormat(id: string): EmrFormatDefinition {
  const found = FORMAT_REGISTRY.get(id);
  if (!found) {
    throw new Error(`Unknown EMR format: ${id}`);
  }
  return found;
}

export function listEmrFormats(): EmrFormatDefinition[] {
  return [...FORMAT_REGISTRY.values()];
}

export function formatEmrText(
  result: AudiogramResult,
  formatId: string = DEFAULT_EMR_FORMAT_ID,
): string {
  return getEmrFormat(formatId).format(result);
}

// Register default built-in formats
registerEmrFormat({
  id: 'basic',
  label: 'basic (EMR 기본 · 3분법 BC/AC-WRS%)',
  description: '우측→좌측 순서 · 500/1k/2kHz 3분법(소수점 버림) · NR 포함 시 s.o · 어음 미측정 시 WRS 생략',
  multiline: false,
  format: formatEmrBasic,
});

registerEmrFormat({
  id: 'full',
  label: 'full (상세 요약 · 전 주파수/차폐/어음)',
  description: '전 주파수 AC/BC 역치, 차폐 레벨(dB EM), SRT/WRS, 검토 필요 항목 포함 상세 텍스트',
  multiline: true,
  format: formatEmrFull,
});
