# AudioExtract — 이비인후과 청력검사 결과 자동 추출 웹앱

EMR에 저장된 청력검사 결과 이미지(**Hearing-Clinic A**, **OTOsuite**)에서 순음청력검사(AC/BC 역치, Masking 여부, No Response, Masking Level dB EM) 및 어음청력검사(SRT, WRS, 제시 강도), 검사일, 신뢰도(Reliability)를 **브라우저 안에서 100% 오프라인**으로 추출하는 정적 웹앱입니다.

- **배포 주소**: https://nam.md/audioextract/
- **서버가 없습니다**: 이미지와 추출 결과는 브라우저의 Web Worker 메모리 안에서만 처리되며 외부 서버로 전송되지 않습니다(`Content-Security-Policy: connect-src 'self'`).
- **설치 불필요**: EMR 화면을 캡처한 뒤 **`Ctrl+V`** 로 붙여넣거나, 저장된 이미지 파일을 드래그 앤 드롭하면 1초 이내로 즉시 추출됩니다.

---

## 주요 기능

- **지원 양식 자동 식별**: `Hearing-Clinic A`, `OTOsuite` (해상도·크기 변화에 독립적인 형태학적 격자 보정)
- **추출 항목 (우측·좌측 귀별)**:
  - 주파수별 AC / BC 역치 (125 ~ 12,000 Hz 중 실제 측정된 주파수만 추출, 정확한 $\log_2$ 옥타브 격자 반영)
  - Masking 여부 (`O`/`Δ`/`X`/`□`/`<`/`[`/`>`/`]`) 및 그래프 하단 Masking Level (dB EM) 분리 추출
  - No Response (`↙`/`↘`) 화살표 판별 (잔여 마스크 기반)
  - AC·BC 기호 중첩 및 BC 좌우 오프셋 처리, 연결선·격자선 오인식 방지
  - 어음청력검사: SRT (dB HL), WRS (%), WRS 제시 강도 (dB HL), 차폐 강도 (dB EM)
  - 검사일 및 검사 신뢰도 (Reliability)
  - 양식을 판별하지 못하면 추출을 중단하며, 결과 화면에서 양식을 선택하면 다시 추출
  - 500·1k·2k Hz 역치가 비어 있거나(미측정·검출 실패), OCR 신뢰도가 낮거나, 불확실하거나 기호-차폐표가 불일치하는 항목은 임의로 채우지 않고 **검토 필요(`WARNING`)** 로 강조 표시
- **EMR 입력용 요약 텍스트 (확장형 포맷 레지스트리)**:
  - **`basic` (기본)**: 500, 1k, 2k Hz **3분법**(소수점 버림), 우측→좌측 순서, `BC/AC-WRS%` 형식 (예: `20/30-100%, 30/30-96%`). 구성 주파수에 NR이 하나라도 포함되면 `s.o` 표기 (예: `s.o/70-12%, 50/s.o-0%`), PTA 단독 검사 시 `WRS` 생략 (예: `20/30, 30/30`).
  - **`full`**: 전 주파수 AC/BC, 차폐(dB EM), SRT/WRS, 검토 필요 항목 포함 상세 텍스트. PTA3/PTA4는 소수점 첫째 자리까지 표시하고, 구성 주파수에 NR이 있으면 `s.o`로 표기합니다(CSV는 PTA를 비우고 `*_PTA3_NR`/`*_PTA4_NR` 열에 `NR` 표시).
  - [src/engine/emr_formats.ts](src/engine/emr_formats.ts)의 `registerEmrFormat()`과 `calcWeightedAvg()`(`WEIGHTS_3FREQ`, `WEIGHTS_4FREQ`, `WEIGHTS_6FREQ` 6분법 등)를 통해 장애진단·산재용 6분법 등 신규 포맷을 쉽게 추가할 수 있습니다.
- **검토 및 내보내기**:
  - 원본 이미지 ↔ 인식 디버깅 Overlay 전환 뷰어(확대·축소·맞춤)
  - 순음·어음·기본 정보 표 직접 수정 (EMR 요약 텍스트 실시간 반영)
  - EMR 텍스트 원클릭 복사, CSV(UTF-8-SIG, Excel 호환) 및 JSON 내려받기, 인쇄(PDF 저장), 다중 이미지 일괄 처리

---

## 기술 구조

```text
├── index.html                        # 진입 HTML (strict CSP, 외부 CDN 없음)
├── scripts/
│   └── copy_tesseract_assets.mjs     # Tesseract.js WASM 코어·eng 학습데이터 로컬 번들링
├── src/
│   ├── engine/                       # 순수 TypeScript CV + OCR 엔진 (브라우저 & Node 공용)
│   │   ├── models.ts                 # 데이터 모델, PTA3/PTA4, 검토 항목 집계
│   │   ├── image.ts                  # 형태학적 직선 추출, 2D 유클리드 거리변환, PNG 인코더
│   │   ├── form_detector.ts          # Hearing-Clinic A / OTOsuite 자동 판별
│   │   ├── grid_detector.ts          # 그래프 프레임 검출 및 log2/dB 격자 보정
│   │   ├── symbols.ts                # 다중 스케일 AC/BC 기호 매칭 및 잔여 마스크 NR 검출
│   │   ├── tables.ts                 # 메타데이터, 차폐표(dB EM), 어음표 추출
│   │   ├── ocr.ts                    # 로컬 번들 Tesseract.js WASM 래퍼
│   │   ├── pipeline.ts               # 전체 파이프라인 및 기호-차폐표 교차 검증
│   │   ├── emr_formats.ts            # 확장형 EMR 요약 포맷 레지스트리 (basic / full)
│   │   └── formatters.ts             # CSV / JSON 내보내기
│   └── web/                          # 브라우저 UI (Web Worker + Canvas Overlay)
│       ├── korl.css                  # 학회 공통 디자인 v1 스타일 기반
│       ├── style.css                 # 앱 전용 스타일
│       ├── main.ts                   # 드래그/붙여넣기/편집/내보내기 컨트롤러
│       ├── ui.ts                     # 요약 카드·편집 표·검토 항목 렌더러
│       ├── overlay.ts                # 원본 + 검출 결과 Overlay 캔버스 렌더러
│       ├── protocol.ts               # Main ↔ Worker 메시지 프로토콜
│       └── worker.ts                 # 오프라인 추출 Web Worker
└── tests/                            # Vitest 자동화 테스트
```

---

## 로컬 개발 및 빌드

Node.js 20 이상이 필요합니다.

```bash
npm install
npm run dev        # 개발 서버 (http://127.0.0.1:5173/)
npm run typecheck  # TypeScript 타입 검사
npm test           # Vitest 자동화 테스트
npm run build      # 로컬 Tesseract WASM 포함 정적 번들 빌드 → dist/
npm run preview    # 프로덕션 번들 로컬 실행 (http://127.0.0.1:4173/)
```

`main` 브랜치에 push하면 [.github/workflows/pages.yml](.github/workflows/pages.yml)이 자동으로 `dist/`를 빌드해 GitHub Pages에 배포합니다.

---

## 주의사항 (Disclaimer)

- 본 소프트웨어는 **진단·판정용 의료기기가 아닌 EMR 기록 입력 보조 도구(참고용)** 입니다.
- 모든 자동 추출 결과—특히 노란색으로 강조된 검토 필요 항목—는 반드시 의료진이 원본 검사지와 대조하여 최종 확인해야 합니다.
- 라이선스: [MIT License](LICENSE)
