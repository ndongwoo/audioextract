/** Result summary cards, editable PTA/Speech tables, and review findings renderer. */

import {
  type AudiogramResult,
  collectReviewItems,
  computePta3,
  computePta4,
  type EarResult,
  type EarSide,
  formatPta,
  INPUT_RANGES,
  type InputKind,
  parseInputValue,
  resolveSpeechReview,
  SPEECH_LABELS,
  type SpeechField,
  SUPPORTED_FREQUENCIES,
  type ThresholdPoint,
} from '../engine/models.ts';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function renderSummary(root: HTMLElement, res: AudiogramResult): void {
  root.replaceChildren();
  const cards = el('div', 'cards');

  // Right PTA card
  const rPta4 = computePta4(res.right);
  const rPta3 = computePta3(res.right);
  const rSp = res.right.speech;
  const rCard = el('div', 'stat RIGHT');
  rCard.append(
    el('span', 'n', formatPta(rPta4, '미산출')),
    el('span', '', 'Right PTA4 (우측)'),
    el(
      'span',
      'detail',
      `PTA3 ${formatPta(rPta3)} · SRT ${rSp.srt_db ?? '-'} · WRS ${rSp.wrs_percent !== null ? `${rSp.wrs_percent}%` : '-'}`,
    ),
  );
  cards.append(rCard);

  // Left PTA card
  const lPta4 = computePta4(res.left);
  const lPta3 = computePta3(res.left);
  const lSp = res.left.speech;
  const lCard = el('div', 'stat LEFT');
  lCard.append(
    el('span', 'n', formatPta(lPta4, '미산출')),
    el('span', '', 'Left PTA4 (좌측)'),
    el(
      'span',
      'detail',
      `PTA3 ${formatPta(lPta3)} · SRT ${lSp.srt_db ?? '-'} · WRS ${lSp.wrs_percent !== null ? `${lSp.wrs_percent}%` : '-'}`,
    ),
  );
  cards.append(lCard);

  // Form / Date / Reliability card
  const infoCard = el('div', 'stat INFO');
  infoCard.append(
    el('span', 'n', res.form_type),
    el('span', '', `검사일 ${res.test_date ?? '미확인'} · 신뢰도 ${res.reliability ?? '미확인'}`),
    el('span', 'detail', `${res.source_name} · ${Math.round(res.processing_time_ms)}ms`),
  );
  cards.append(infoCard);

  // Review status card
  const reviewItems = collectReviewItems(res);
  const revCard = el('div', reviewItems.length ? 'stat WARNING' : 'stat OK');
  revCard.append(
    el('span', 'n', reviewItems.length ? `${reviewItems.length}건` : '정상'),
    el('span', '', reviewItems.length ? '검토 필요 항목' : '자동 검증 통과'),
    el(
      'span',
      'detail',
      reviewItems.length ? '노란색 강조 항목을 원본과 대조하세요' : '불일치·저신뢰 항목 없음',
    ),
  );
  cards.append(revCard);

  root.append(cards);
}

/** Report a rejected value; the cell itself returns to the stored one. */
function invalidMessage(text: string, kind: InputKind): string {
  const [min, max] = INPUT_RANGES[kind];
  return `"${text.trim()}"은(는) 반영하지 않았습니다. ${min}~${max} 범위의 숫자를 입력하세요`;
}

export function renderPtaTable(
  root: HTMLElement,
  earRes: EarResult,
  ear: EarSide,
  onMutated: () => void,
  onInvalid: (message: string) => void,
): void {
  root.replaceChildren();
  const table = el('table', 'data-tbl');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of [
    '주파수(Hz)',
    'AC(dB)',
    'AC차폐',
    'AC NR',
    'AC EM',
    'BC(dB)',
    'BC차폐',
    'BC NR',
    'BC EM',
    '상태',
  ]) {
    hr.append(el('th', '', h));
  }
  thead.append(hr);
  table.append(thead);

  const tbody = el('tbody');
  for (const freq of SUPPORTED_FREQUENCIES) {
    const tr = el('tr');
    const statusBadge = el('span');
    // Inputs are updated in place (not rebuilt) so that focus and an in-progress click survive
    const syncs: Array<() => void> = [];

    const syncRow = () => {
      for (const sync of syncs) sync();
      const ac = earRes.ac[freq];
      const bc = earRes.bc[freq];
      const rowReview = Boolean(ac?.needs_review || bc?.needs_review);
      const reasons: string[] = [];
      if (ac?.review_reasons.length) reasons.push(`AC: ${ac.review_reasons.join('; ')}`);
      if (bc?.review_reasons.length) reasons.push(`BC: ${bc.review_reasons.join('; ')}`);
      tr.className = rowReview ? 'row-review' : '';
      tr.title = reasons.join('\n');
      statusBadge.className = rowReview ? 'lvl WARNING' : 'lvl OK';
      statusBadge.textContent = rowReview ? '검토' : '정상';
    };

    tr.append(el('td', '', String(freq)));

    const makeNumInput = (
      kind: InputKind,
      get: () => number | undefined | null,
      onChange: (num: number | null) => void,
    ): HTMLTableCellElement => {
      const td = el('td');
      const inp = el('input', 'cell-num');
      inp.type = 'text';
      inp.inputMode = 'numeric';
      syncs.push(() => {
        inp.value = String(get() ?? '');
      });
      inp.addEventListener('change', () => {
        const text = inp.value;
        const n = parseInputValue(text, kind);
        if (n !== undefined) onChange(n);
        syncRow();
        if (n === undefined) onInvalid(invalidMessage(text, kind));
        else onMutated();
      });
      td.append(inp);
      return td;
    };

    const makeCheck = (
      cond: 'AC' | 'BC',
      field: 'masked' | 'no_response',
    ): HTMLTableCellElement => {
      const map = cond === 'AC' ? earRes.ac : earRes.bc;
      const td = el('td');
      const cb = el('input');
      cb.type = 'checkbox';
      syncs.push(() => {
        const pt = map[freq];
        cb.checked = Boolean(pt?.[field]);
        cb.disabled = !pt;
      });
      cb.addEventListener('change', () => {
        const pt = map[freq];
        if (pt) pt[field] = cb.checked;
        syncRow();
        onMutated();
      });
      td.append(cb);
      return td;
    };

    const ensurePoint = (cond: 'AC' | 'BC', val: number): ThresholdPoint => {
      const map = cond === 'AC' ? earRes.ac : earRes.bc;
      let pt = map[freq];
      if (!pt) {
        const sym =
          cond === 'AC' ? (ear === 'right' ? 'O' : 'X') : ear === 'right' ? '<' : '>';
        pt = {
          frequency_hz: freq,
          threshold_db: val,
          conduction: cond,
          ear,
          masked: false,
          no_response: false,
          symbol: sym,
          masking_level_db: null,
          confidence: 1,
          nr_confidence: 0,
          needs_review: false,
          review_reasons: [],
          pixel_x: null,
          pixel_y: null,
          bbox: null,
        };
        map[freq] = pt;
      } else {
        pt.threshold_db = val;
        pt.needs_review = false;
        pt.review_reasons = [];
      }
      return pt;
    };

    const addColumns = (cond: 'AC' | 'BC') => {
      const map = cond === 'AC' ? earRes.ac : earRes.bc;
      const maskTable = cond === 'AC' ? earRes.masking_table_ac : earRes.masking_table_bc;
      tr.append(
        makeNumInput(
          'threshold',
          () => map[freq]?.threshold_db,
          (n) => {
            if (n === null) delete map[freq];
            else ensurePoint(cond, n);
          },
        ),
        makeCheck(cond, 'masked'),
        makeCheck(cond, 'no_response'),
        makeNumInput(
          'masking',
          () => map[freq]?.masking_level_db ?? maskTable[freq],
          (n) => {
            if (n === null) delete maskTable[freq];
            else maskTable[freq] = n;
            const pt = map[freq];
            if (!pt) return;
            pt.masking_level_db = n;
            pt.review_reasons = pt.review_reasons.filter((r) => !r.startsWith('EM 판독'));
            pt.needs_review = pt.review_reasons.length > 0;
          },
        ),
      );
    };
    addColumns('AC');
    addColumns('BC');

    const statusTd = el('td');
    statusTd.append(statusBadge);
    tr.append(statusTd);
    syncRow();
    tbody.append(tr);
  }

  table.append(tbody);
  root.append(table);
}

export function renderSpeechTable(
  root: HTMLElement,
  res: AudiogramResult,
  onMutated: () => void,
  onInvalid: (message: string) => void,
): void {
  root.replaceChildren();
  const table = el('table', 'data-tbl');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of [
    '귀',
    'SRT (dB HL)',
    'SRT 차폐 (dB EM)',
    'WRS (%)',
    'WRS 제시강도 (dB HL)',
    'WRS 차폐 (dB EM)',
  ]) {
    hr.append(el('th', '', h));
  }
  thead.append(hr);
  table.append(thead);

  const tbody = el('tbody');
  for (const [label, earRes] of [
    ['Right (우측)', res.right],
    ['Left (좌측)', res.left],
  ] as const) {
    const sp = earRes.speech;
    const tr = el('tr');
    const syncRow = () => {
      tr.className = sp.needs_review ? 'row-review' : '';
      tr.title = sp.review_reasons.join('\n');
    };
    syncRow();
    tr.append(el('td', '', label));

    for (const [field, kind] of [
      ['srt_db', 'srt'],
      ['srt_masking_db', 'masking'],
      ['wrs_percent', 'wrsPercent'],
      ['wrs_level_db', 'wrsLevel'],
      ['wrs_masking_db', 'masking'],
    ] as const satisfies ReadonlyArray<readonly [SpeechField, InputKind]>) {
      const td = el('td');
      const inp = el('input', 'cell-num wide');
      inp.type = 'text';
      inp.inputMode = kind === 'wrsPercent' ? 'decimal' : 'numeric';
      inp.setAttribute('aria-label', `${label} ${SPEECH_LABELS[field]}`);
      inp.value = String(sp[field] ?? '');
      inp.addEventListener('change', () => {
        const text = inp.value;
        const n = parseInputValue(text, kind);
        if (n !== undefined) {
          sp[field] = n;
          resolveSpeechReview(sp, field);
        }
        inp.value = String(sp[field] ?? '');
        syncRow();
        if (n === undefined) onInvalid(invalidMessage(text, kind));
        else onMutated();
      });
      td.append(inp);
      tr.append(td);
    }
    tbody.append(tr);
  }

  table.append(tbody);
  root.append(table);
}

export function renderFindings(root: HTMLElement, res: AudiogramResult): void {
  root.replaceChildren();
  const items = collectReviewItems(res);
  root.append(el('h3', '', `검토 필요 항목 (${items.length}건)`));
  if (!items.length) {
    root.append(el('p', 'empty', '자동 교차 검증에서 특이 사항이 발견되지 않았습니다.'));
    return;
  }

  const wrap = el('div', 'table-wrap');
  const t = el('table', 'findings');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['단계', '위치', '내용']) hr.append(el('th', '', h));
  thead.append(hr);
  t.append(thead);

  const tbody = el('tbody');
  for (const it of items) {
    const tr = el('tr');
    const tdLv = el('td');
    tdLv.append(el('span', `lvl ${it.level}`, it.level));
    tr.append(tdLv, el('td', '', it.location), el('td', '', it.message));
    tbody.append(tr);
  }
  t.append(tbody);
  wrap.append(t);
  root.append(wrap);
}
