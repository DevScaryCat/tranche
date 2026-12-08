<p align="center">
  <img src="docs/assets/banner.svg" alt="Tranche — 떨어질 때 나눠 사는 AI 미국 주식 장기투자 봇" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="Claude Fable 5.2" src="https://img.shields.io/badge/Claude-Fable_5.2-D97757?logo=claude&logoColor=white">
  <img alt="Toss Securities Open API" src="https://img.shields.io/badge/Toss_Securities-Open_API-0064FF">
  <img alt="515 tests passing" src="https://img.shields.io/badge/tests-515_passing-2ea44f">
</p>

<p align="center">
  <a href="#빠른-시작"><b>빠른 시작</b></a> ·
  <a href="#동작-방식"><b>동작 방식</b></a> ·
  <a href="#안전장치"><b>안전장치</b></a> ·
  <a href="#비용"><b>비용</b></a> ·
  <a href="docs/GUIDE.md"><b>설명서</b></a>
</p>

---

**Tranche** 는 미국 주식을 **오래 들고 갈 생각으로** 사는 자동매매 봇입니다. 좋은 회사가 크게 떨어졌을 때 한 번에 몰아 사지 않고, 자료를 다시 확인하면서 **여러 번에 나눠** 담게 됩니다.

판단은 Claude 로 꾸린 작은 투자팀이 맡게 됩니다. 리서처가 웹에서 최신 소식을 조사하고, 강세 연구원과 약세 연구원이 서로 반박한 뒤, 포트폴리오 매니저가 비중을 정합니다. 코드는 그 비중이 위험 한도를 넘지 않게 보정한 다음, [토스증권](https://tossinvest.com) Open API 로 주문을 내게 됩니다.

<p align="center">
  <img src="docs/assets/check-terminal.svg" alt="npm run check 실행 화면" width="88%">
  <br>
  <sub>서버에서 돌린 실제 점검 화면입니다. 계좌 정보와 일부 항목은 가렸습니다.</sub>
</p>

## 만든 이유

제 투자 원칙은 단순합니다. **이름값이 있고 나중에 더 커질 회사라면, 폭락했을 때 더 사게 됩니다. 다만 한 번에 다 사지 않고 차근차근 나눠서 사게 됩니다.**

원칙은 단순한데 지키기가 어렵습니다. 떨어질 때는 나쁜 뉴스가 쏟아지고, 오를 때는 마음이 급해집니다. 게다가 "이번 하락이 일시적인지, 회사가 망가지는 중인지"를 가르려면 공시·재무제표·추정치·뉴스를 매번 다시 읽게 됩니다.

그래서 역할을 나눴습니다. **원칙은 사람이 정하고, 자료 읽기는 AI 가, 원칙 지키기는 코드가** 맡게 됩니다.

## 주요 기능

- **자료를 최대한 많이** — SEC 공시와 XBRL 재무제표, 애널리스트 추정치 변화, 실적 설명회 원문, 내부자 거래, 공매도 잔고, 거시 지표 17개, VIX 구조, 최대 30년 가격 흐름까지 종목마다 모으게 됩니다.
- **판단 전에 웹 조사** — 실적 발표를 기다리지 않고, 지난 2주 사이의 새 소식·경영진 발언·선행 신호를 먼저 찾아 메모로 정리합니다.
- **AI 투자팀 토론** — 강세 연구원 → 약세 연구원(반박) → 포트폴리오 매니저 순서로 진행됩니다. 3년 뒤 시나리오와 "이렇게 되면 판다"는 조건도 살 때 미리 적어 두게 됩니다.
- **나눠 사기** — 판단 한 번에 종목당 최대 +15%p 까지만 올립니다. 하락장에서는 그 절반만 올려서, 더 떨어질 때 살 현금을 남기게 됩니다.
- **스스로 복기** — 지난 판단이 지수보다 나았는지, 사지 않고 기다리다 놓친 건 없는지 따져 봅니다. 매니저 AI 는 그 결과로 교훈 메모를 고쳐 쓰고, 다음 판단 때 다시 읽게 됩니다.
- **코드가 지키는 안전장치** — 변동성 상한, 최소 현금, 손실 한도, 예산 한도, 월 AI 비용 한도, 실전 스위치, `STOP` 파일
- **알아서 돌아갑니다** — 무료 클라우드 VM 에서 미국 장이 열리는 날마다 cron 으로 실행되고, 매번 리포트를 남긴 뒤 텔레그램으로 알려 주게 됩니다.

## 동작 방식

```mermaid
flowchart TD
  A(["미국 장 여는 날<br/>00:35"]) --> B{{"판단할 날?<br/>7일·감시 가격·±15%"}}
  B -->|아니요| Z(["손실 한도만 확인<br/>AI 비용 없음"])
  B -->|예| C["자료 수집<br/>출처 7곳"]
  C --> D["코드 계산<br/>퀀트·재무·국면"]
  D --> E["AI 투자팀<br/>조사→토론→결정"]
  E --> F["코드 안전장치<br/>상한·나눠 사기"]
  F --> G(["토스증권 주문<br/>리포트·알림"])
```

투자팀 회의는 아래 순서로 진행됩니다. 웹을 읽는 리서처는 메모만 쓸 수 있고, 비중과 주문에는 손댈 수 없습니다.

```mermaid
sequenceDiagram
  autonumber
  participant R as 리서처
  participant B as 강세 연구원
  participant S as 약세 연구원
  participant M as 포트폴리오 매니저
  participant C as 코드
  R->>B: 종목마다 웹 조사 메모
  Note over B,S: 자료 묶음 + 지난 판단 복기 + 교훈 메모
  B->>S: 살 이유와 제안 비중
  S->>M: 반박과 팔 이유
  M->>C: 최종 비중 · 시나리오 · 매도 조건 · 새 교훈
  C->>C: 상한 · 나눠 사기 · 최소 현금으로 보정
  C-->>M: 다음 판단 때 복기할 기록
```

<details>
<summary><b>단계별로 자세히 보기</b></summary>

```
미국 장 열리는 날 한국 시간 00:35 (서버나 Mac 이 자동 실행)
  └─ 멈춤 조건·장 시간 확인 → 지난 주문 정리 → 계좌·시세 → 손실 한도 확인 (매번, AI 비용 없음)
       └─ 판단할 날인지 확인: 7일 주기 · 감시 가격 도달 · 마지막 판단보다 ±15% 움직임 (아니면 여기서 쉼)
            └─ 종목별 자료 수집 (시세·퀀트 지표, 최대 약 30년 가격 흐름, 영문 뉴스, SEC 공시·실적 발표문·재무제표,
               재무 체력·밸류에이션, 애널리스트 추정치, 실적 설명회 원문, 내부자 거래, 공매도 잔고, 경쟁사 흐름)
               + 시장 자료 (거시 지표·시장 긴장도, 변동성 지수 구조, 시장 뉴스, SPY·QQQ) + 지난 판단 복기
                 └─ AI 웹 조사: 종목마다(+ 시장 전체) 웹을 검색해 최신 사건·경영진 발언·선행 신호·일정을 메모로 정리
                      └─ Claude 투자팀: 강세 측 연구원 → 약세 측 연구원(반박) → 포트폴리오 매니저(최종 비중·시나리오·매도 조건)
                           └─ 코드 안전장치(종목당·변동성 상한, 나눠 사기, 최소 현금) → 주문 계획 → 주문 → 리포트·알림
```

</details>

## 안전장치

AI 는 비중을 **제안**만 합니다. 아래 규칙은 코드가 강제하기 때문에, 웹에서 어떤 글을 읽든 AI 가 넘을 수 없습니다.

<p align="center">
  <img src="docs/assets/tranche-steps.svg" alt="나눠 사기 계단 차트" width="88%">
</p>

AI 가 처음부터 40% 를 원해도 이번 판단에는 15%p 만 사게 됩니다. 더 사는 건 다음 판단 때 근거를 다시 확인한 뒤입니다.

<p align="center">
  <img src="docs/assets/volatility-cap.svg" alt="변동성 상한 곡선" width="88%">
</p>

많이 흔들리는 종목일수록 적게 담게 됩니다. 이미 가진 종목이 떨어져 변동성이 커졌다고 해서 바닥에서 기계적으로 팔지는 않습니다.

<p align="center">
  <img src="docs/assets/market-regime.svg" alt="시장 국면 지도" width="88%">
</p>

AI 투자 전략이 상승장에선 지나치게 조심하고 하락장에선 위험 관리가 약했다는 연구([FINSABER](https://arxiv.org/abs/2505.07078))가 있어서, 시장 국면은 코드가 직접 판단해서 AI 에게 알려 주게 됩니다.

| 그 밖의 장치 | 내용 |
|---|---|
| 실전 스위치 | `.env` 의 `LIVE_TRADING=true` 가 아니면 판단·리포트까지만 하고 주문은 내지 않습니다 |
| 봇 몫만 관리 | 봇이 낸 주문만 장부에 적고 관리합니다. 원래 갖고 있던 주식은 건드리지 않습니다 |
| 손실 한도 | 봇 평가 금액이 예산의 70% 아래로 내려가면 멈추고 알려 줍니다 |
| 주문 한도 | 1회 주문 최대 $35, 한 번에 최대 6건, 현금은 최소 5% |
| AI 비용 한도 | 한 달 AI 비용이 $90 에 닿으면 그달은 판단을 쉬게 됩니다 |
| 멈춤 | 프로젝트 폴더에 `STOP` 파일을 만들면 바로 쉬고, 지우면 다시 돌아갑니다 |

전체 목록은 [설명서의 안전장치](docs/GUIDE.md#안전장치)에 있습니다.

## 데이터 출처

| 출처 | 받는 자료 | 키 |
|---|---|---|
| 토스증권 | 시세·일봉·잔고·주문 | 필수 |
| [SEC EDGAR](https://www.sec.gov/edgar) | 공시, 실적 발표문, XBRL 재무제표, 상장 투자설명서 | 없음 (연락처만) |
| [Finnhub](https://finnhub.io) | 영문 뉴스, 투자 지표, 애널리스트 의견, 내부자 거래, 경쟁사 | 무료 |
| [Alpha Vantage](https://www.alphavantage.co) | 추정치 변화, 실적 설명회 원문, 기관 보유(13F) | 무료 (하루 25번) |
| [FRED](https://fred.stlouisfed.org) | 금리·스프레드·물가·고용 등 거시 지표 17개 | 없어도 됨 |
| [CBOE](https://www.cboe.com) | VIX·3개월 VIX·SKEW, 풋/콜 비율 | 없음 |
| [FINRA](https://www.finra.org) | 공매도 잔고 | 없음 |
| [Claude API](https://docs.claude.com) | 웹 검색·페이지 읽기, 투자팀 | 필수 |

받다가 실패한 자료는 AI 에게 "수집 실패"로 따로 알려 줍니다. 빈 자료를 '나쁜 소식 없음'으로 오해하지 않게 하기 위해서입니다.

## 빠른 시작

**준비물:** Node.js 22 이상, 토스증권 Open API 키(허용 IP 등록 필요), Claude API 키

```bash
git clone https://github.com/DevScaryCat/tranche.git
cd tranche
npm install
cp .env.example .env          # 키 입력
```

`config/strategy.json` 의 `universe` 에 후보 종목을 넣고 먼저 점검합니다. 주문을 내지 않고 AI 비용도 들지 않습니다.

```bash
npm run check
```

한 번 판단을 돌려 봅니다. 실전 스위치를 끈 상태라 주문은 나가지 않지만, AI 비용은 듭니다.

```bash
npm run bot -- run --dry-run --anytime --force
```

`reports/` 에 생긴 리포트를 읽어 보고 납득되면 `.env` 에서 `LIVE_TRADING=true` 로 켜면 됩니다. 컴퓨터를 꺼도 돌게 하려면 [서버로 옮기기](docs/GUIDE.md#5-서버로-옮기기-컴퓨터를-꺼도-돌게)를 참고하세요.

| 자주 쓰는 명령 | 하는 일 |
|---|---|
| `npm run status` | 상태와 봇이 산 종목 보기 |
| `npm run bot -- run` | 지금 한 번 돌리기 (주기·장 시간 지킴) |
| `npm run deploy` | 서버에 올리기 |
| `npm run server -- npm run check` | 서버에서 점검 |
| `npm run telegram` | 텔레그램 알림 연결 |

## 비용

<p align="center">
  <img src="docs/assets/cost.svg" alt="판단 한 번 AI 비용 구성" width="88%">
</p>

비용 대부분은 AI 웹 조사입니다. 후보가 하나 늘 때마다 웹 조사도 한 건씩 늘어서, 판단 한 번에 약 $1.3 이 더 들게 됩니다. 모델·토론·웹 조사 설정으로 줄이는 방법은 [설명서의 비용](docs/GUIDE.md#비용)에 있습니다.

## 프로젝트 구조

```
config/strategy.json   운용 설정 (후보 종목, 한도, AI 모델)
src/run.ts             한 번 실행의 전체 흐름
src/ai/                투자팀 지시문·응답 형식(analyst.ts), 웹 조사(research.ts)
src/data/              토스·SEC·Finnhub·Alpha Vantage·FRED·CBOE·FINRA 자료
src/engine/            나눠 사기·상한(guardrails.ts), 퀀트, 재무 체력, 시장 국면, 복기, 주문 계획
src/toss/              토스증권 Open API 클라이언트
scripts/               서버 준비·올리기·명령 보내기
test/                  가짜 증권사·가짜 AI 로 하는 테스트 (네트워크 안 씀)
docs/                  설명서와 README 그림
```

## 개발

```bash
npm test             # 테스트 515개, 네트워크 없이 몇 초
npm run typecheck    # 타입 검사
```

## 로드맵

- [x] 강세·약세 토론과 판단 전 웹 조사
- [x] 반성 메모와 시장 국면
- [x] 사지 않고 기다리다 놓친 경우까지 세는 복기
- [ ] 나눠 사기 규칙을 과거 하락장에 돌려 보는 백테스트

## 참고한 프로젝트와 논문

- [TradingAgents](https://github.com/TauricResearch/TradingAgents) — 강세·약세 연구원 토론 구조
- [ai-hedge-fund](https://github.com/virattt/ai-hedge-fund) — AI 는 제안, 위험 한도는 코드가
- [FinCon](https://arxiv.org/abs/2407.06567) · [FinMem](https://arxiv.org/abs/2311.13743) · [Reflexion](https://arxiv.org/abs/2303.11366) — 반성 메모
- [FINSABER](https://arxiv.org/abs/2505.07078) — 시장 국면별로 다시 본 AI 투자 전략

## 기여하기

이슈와 PR 모두 환영합니다. 큰 변경은 이슈로 먼저 이야기해 주세요. PR 전에 `npm test` 와 `npm run typecheck` 를 통과시켜 주세요.

## 라이선스

[MIT](LICENSE) © DevScaryCat

---

<p align="center">
  <b>투자 권유가 아닙니다.</b> 개인 계좌로 해 보는 실험 프로젝트입니다. AI 판단은 틀릴 수 있고, 손실은 본인 책임입니다.<br>
  AI 가 시장을 이긴다는 검증된 증거는 아직 없습니다. 이 봇은 더 많은 자료를 빠짐없이 보고 원칙을 지키게 해 주는 장치입니다.
</p>
