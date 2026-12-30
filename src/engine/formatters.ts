/** EMR summary text formatter and CSV / JSON exporters (matching Python AudioExtract). */

import {
  type AudiogramResult,
  type AvgResult,
  SUPPORTED_FREQUENCIES,
  collectReviewItems,
  computePta3,
  computePta4,
} from './models.ts';

export {
  DEFAULT_EMR_FORMAT_ID,
  WEIGHTS_3FREQ,
  WEIGHTS_4FREQ,
  WEIGHTS_6FREQ,
  calcWeightedAvg,
  fmtFreqShort,
  formatAvgToken,
  formatEmrBasic,
  formatEmrFull,
  formatEmrText,
  getEmrFormat,
  listEmrFormats,
  registerEmrFormat,
  type AvgResult,
  type EmrFormatDefinition,
} from './emr_formats.ts';

/** Blank when NR is included; the *_NR columns tell that apart from an unmeasured PTA. */
function ptaCell(avg: AvgResult): number | '' {
  return avg.kind === 'value' ? avg.value : '';
}

function csvEsc(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsvString(results: AudiogramResult[]): string {
  const headers: string[] = [
    'source_file',
    'form_type',
    'test_date',
    'reliability',
    'needs_review',
    'processing_time_ms',
    'R_PTA3',
    'R_PTA4',
    'R_SRT_dB',
    'R_SRT_EM',
    'R_WRS_pct',
    'R_WRS_level_dB',
    'R_WRS_EM',
    'L_PTA3',
    'L_PTA4',
    'L_SRT_dB',
    'L_SRT_EM',
    'L_WRS_pct',
    'L_WRS_level_dB',
    'L_WRS_EM',
  ];
  for (const side of ['R', 'L']) {
    for (const cond of ['AC', 'BC']) {
      for (const f of SUPPORTED_FREQUENCIES) {
        headers.push(`${side}_${cond}_${f}_dB`);
        headers.push(`${side}_${cond}_${f}_NR`);
        headers.push(`${side}_${cond}_${f}_Masked`);
        headers.push(`${side}_${cond}_${f}_EM`);
      }
    }
  }
  headers.push('review_reasons');
  // Appended last so that existing column positions do not move
  headers.push('R_PTA3_NR', 'R_PTA4_NR', 'L_PTA3_NR', 'L_PTA4_NR');

  const lines = [headers.map(csvEsc).join(',')];
  for (const r of results) {
    const reviewItems = collectReviewItems(r);
    const row: unknown[] = [
      r.source_name,
      r.form_type,
      r.test_date ?? '',
      r.reliability ?? '',
      r.needs_review || reviewItems.length ? 'YES' : 'NO',
      Math.round(r.processing_time_ms),
      ptaCell(computePta3(r.right)),
      ptaCell(computePta4(r.right)),
      r.right.speech.srt_db ?? '',
      r.right.speech.srt_masking_db ?? '',
      r.right.speech.wrs_percent ?? '',
      r.right.speech.wrs_level_db ?? '',
      r.right.speech.wrs_masking_db ?? '',
      ptaCell(computePta3(r.left)),
      ptaCell(computePta4(r.left)),
      r.left.speech.srt_db ?? '',
      r.left.speech.srt_masking_db ?? '',
      r.left.speech.wrs_percent ?? '',
      r.left.speech.wrs_level_db ?? '',
      r.left.speech.wrs_masking_db ?? '',
    ];
    for (const earRes of [r.right, r.left]) {
      for (const map of [earRes.ac, earRes.bc]) {
        for (const f of SUPPORTED_FREQUENCIES) {
          const pt = map[f];
          if (!pt) {
            row.push('', '', '', '');
          } else {
            row.push(
              pt.threshold_db ?? '',
              pt.no_response ? 'NR' : '',
              pt.masked ? 'M' : '',
              pt.masking_level_db ?? '',
            );
          }
        }
      }
    }
    row.push(reviewItems.map((it) => `${it.location}: ${it.message}`).join('; '));
    for (const avg of [
      computePta3(r.right),
      computePta4(r.right),
      computePta3(r.left),
      computePta4(r.left),
    ]) {
      row.push(avg.kind === 'so' ? 'NR' : '');
    }
    lines.push(row.map(csvEsc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

export function buildJsonString(results: AudiogramResult[]): string {
  const payload = results.length === 1 ? results[0] : results;
  return JSON.stringify(payload, null, 2);
}
