import { describe, expect, it } from "vitest";
import type { Dossier } from "../src/data/dossier";
import { renderReport, type ReportInput } from "../src/report";
import { testStrategy } from "./fakes";

// 리포트의 '코드 계산' 표들(재무 체력·밸류에이션, 내부자 거래·공매도, 추정치 변화)이 숫자를 제대로 옮기는지 본다.

const now = new Date("2026-12-08T00:35:00+09:00");

function dossier(symbol: string, name: string, us: Record<string, unknown> | null): Dossier {
  return {
    symbol,
    name,
    market: "NASDAQ",
    securityType: "STOCK",
    currency: "USD",
    leverageFactor: null,
    flags: [],
    buyBlocked: false,
    lastPrice: 20,
    price: null,
    investorFlows: null,
    news: [],
    disclosures: [],
    financials: [],
    us,
    dataIssues: [],
  } as unknown as Dossier;
}

function report(dossiers: Dossier[], over: Partial<ReportInput> = {}): string {
  return renderReport({
    now,
    live: false,
    strategy: testStrategy({ market: "US", budget: 100, universe: dossiers.map((d) => d.symbol), maxOrderAmount: 50, minTradeAmount: 1 }),
    sleeveEquity: 100,
    performanceEquity: 100,
    botCash: 100,
    positions: [],
    dossiers,
    analysis: null,
    targets: null,
    plan: null,
    execution: null,
    notes: [],
    usdKrw: null,
    ...over,
  });
}

const trend = (latest: number | null, avg5y: number | null) => ({ latest, avg5y, years: 5 });
const range = (percentile: number | null, years = 10) => ({ now: 1, min: 0.5, median: 1.5, max: 3, percentile, years });

const fundamentals = {
  growth: { revenueCagr3y: -0.02, revenueCagr5y: -0.0612, revenueCagr10y: 0.01, years: [], positiveNetIncomeYears: 8, netIncomeYears: 10, positiveFcfYears: 6, fcfYears: 10 },
  profitability: {
    grossMargin: trend(0.4, 0.5),
    operatingMargin: trend(0.0312, 0.1876),
    netMargin: trend(-0.02, 0.1),
    roe: trend(-0.01, 0.12),
    roa: trend(-0.005, 0.06),
    roic: trend(0.0234, 0.09),
  },
  balance: { asOf: "2026-09-26", netCash: -24_500, debtToEquity: 0.45, currentRatio: 1.3, interestCoverage: 2.1 },
  shareholders: { dilutedSharesChange3y: 0.0821, dilutedSharesChange5y: 0.1, buybacks3y: 0, dividends3y: 5_000, fcf3y: -20_000, payoutToFcf3y: null, stockCompToRevenue: 0.05 },
  piotroski: { score: 4, available: 9, components: {} },
  altmanZ: { z: 1.6543, zone: "distress", asOf: "2026-09-26", workingCapitalToAssets: 0.1, retainedEarningsToAssets: 0.3, ebitToAssets: 0.01, marketCapToLiabilities: 0.9, salesToAssets: 0.3 },
  valuation: {
    now: { pe: null, ps: 1.84, pb: 0.9312, pFcf: null, fcfYield: -0.0312, evEbit: 55.2, basis: "ttm", asOf: "2026-09-26" },
    history: { pe: range(null, 0), ps: range(0.2), pb: range(0.1) },
  },
  reverseDcf: null,
  notes: ["단기 차입금은 순현금 계산에서 빠져 있어요", "FCF 가 적자라 가격에 담긴 성장은 계산하지 않았어요"],
};

const healthy = {
  ...fundamentals,
  growth: { ...fundamentals.growth, revenueCagr5y: null, revenueCagr3y: 0.1512 },
  balance: { ...fundamentals.balance, netCash: 1_234.5 },
  shareholders: { ...fundamentals.shareholders, dilutedSharesChange3y: -0.031 },
  piotroski: { score: 8, available: 9, components: {} },
  altmanZ: null,
  valuation: {
    now: { pe: 33.123, ps: 8.2, pb: 12.04, pFcf: 30, fcfYield: 0.0333, evEbit: 25, basis: "ttm", asOf: "2026-09-26" },
    history: { pe: range(0.9), ps: range(0.8), pb: range(0.7) },
  },
  reverseDcf: { impliedGrowth8: 0.1234, impliedGrowth10: 0.1567, assumptions: "10년 성장 뒤 연 2.5% 성장" },
  notes: [],
};

describe("리포트: 재무 체력·밸류에이션", () => {
  const text = report([dossier("INTC", "인텔", { fundamentals }), dossier("AAPL", "애플", { fundamentals: healthy }), dossier("VOO", "VOO", null)]);

  it("체력 표에 성장·이익률·순현금·주식 수 변화·재무 점수·Z 점수를 적는다", () => {
    expect(text).toContain("## 재무 체력·밸류에이션 (코드 계산)");
    expect(text).toContain("| 인텔 (INTC) | -6.1% (5년) | 3.1% · 18.8% | 2.3% | -$24.5B | +8.2% | 4/9 | 1.65 (위험) |");
    // 5년 성장률이 없으면 3년으로, 금융업처럼 Z 가 없으면 빈칸으로
    expect(text).toContain("| 애플 (AAPL) | +15.1% (3년) | 3.1% · 18.8% | 2.3% | $1.2B | -3.1% | 8/9 | - |");
  });

  it("가격 표에 배수, 과거와 견준 위치, 가격에 담긴 성장을 적는다", () => {
    // 적자면 PER 대신 '적자', 과거 위치는 PER 이 없으면 PSR 로 본다
    expect(text).toContain("| 인텔 (INTC) | 적자 | 1.8배 | 0.9배 | -3.1% | PSR 기준 10년 중 20% | - |");
    expect(text).toContain("| 애플 (AAPL) | 33.1배 | 8.2배 | 12배 | +3.3% | PER 기준 10년 중 90% | 연 +12.3% · +15.7% |");
  });

  it("계산의 한계는 접어 두고, 자료가 없는 종목은 표에서 뺀다", () => {
    expect(text).toContain("<details><summary>계산할 때 주의한 점</summary>");
    expect(text).toContain("- 인텔 (INTC): 단기 차입금은 순현금 계산에서 빠져 있어요 / FCF 가 적자라 가격에 담긴 성장은 계산하지 않았어요");
    expect(text).not.toContain("| VOO |");
    expect(report([dossier("VOO", "VOO", null)])).not.toContain("재무 체력");
  });
});

const totals = (count: number, people: number, value: number) => ({ count, shares: count * 1000, value, people });

describe("리포트: 내부자 거래·공매도", () => {
  const insiderTrades = {
    last90d: { buys: totals(1, 1, 250_000), sells: totals(0, 0, 0), otherCount: 3 },
    last365d: { buys: totals(4, 3, 1_250_000), sells: totals(12, 5, 2_340_000_000), otherCount: 40 },
    clusterBuy: true,
    largest: [],
    lastOpenMarketBuy: "2026-11-03",
  };
  const shortInterest = {
    asOf: "2026-11-13",
    shortShares: 120_000_000,
    daysToCover: 2.345,
    pctOfShares: 0.0391,
    changePrev: 0.05,
    change3m: 0.1123,
    change1y: -0.2,
    percentile2y: 0.875,
    recent: [],
    note: "주식 분할이 있어서 그 뒤 보고만 견줬어요",
  };

  it("내부자 장내 매수·매도와 공매도 잔고를 한 표에 적는다", () => {
    const text = report([dossier("INTC", "인텔", { insiderTrades, shortInterest })]);
    expect(text).toContain("## 내부자 거래·공매도 (코드 계산)");
    expect(text).toContain(
      "| 인텔 (INTC) | 4건 · 3명 · $1.3M · 여러 명이 비슷한 때 삼 | 12건 · 5명 · $2.3B | 발행 주식의 3.9% * | +11.2% | 88% | 2.35일 | 2026-11-13 |",
    );
    expect(text).toContain("_* 인텔 (INTC): 주식 분할이 있어서 그 뒤 보고만 견줬어요_");
  });

  it("한쪽 자료만 있어도 나오고, 거래가 없으면 '없음', 발행 주식 수를 모르면 주식 수로 적는다", () => {
    const quiet = { ...insiderTrades, last365d: { buys: totals(0, 0, 0), sells: totals(2, 1, 0), otherCount: 0 }, clusterBuy: false };
    const text = report([
      dossier("AAA", "AAA", { insiderTrades: quiet, shortInterest: null }),
      dossier("BBB", "BBB", { insiderTrades: null, shortInterest: { ...shortInterest, pctOfShares: null, change3m: null, percentile2y: null, daysToCover: null, note: undefined } }),
      dossier("CCC", "CCC", { insiderTrades: null, shortInterest: null }),
    ]);
    // 단가를 몰라 금액이 0 이면 금액은 적지 않는다
    expect(text).toContain("| AAA | 없음 | 2건 · 1명 | - | - | - | - | - |");
    expect(text).toContain("| BBB | - | - | 120,000,000주 | - | - | - | 2026-11-13 |");
    expect(text).not.toContain("| CCC |");
  });
});

describe("리포트: 애널리스트 추정치 변화", () => {
  const period = (date: string, horizon: string, over: Record<string, unknown> = {}) => ({
    date,
    horizon,
    epsAvg: 0.1234,
    epsHigh: 0.3,
    epsLow: -0.1,
    epsAnalysts: 28,
    eps7dAgo: 0.12,
    eps30dAgo: 0.11,
    eps60dAgo: 0.1,
    eps90dAgo: 0.15,
    epsRevision30d: 0.1218,
    epsRevision90d: -0.1773,
    revisionsUp7d: 1,
    revisionsDown7d: 0,
    revisionsUp30d: 6,
    revisionsDown30d: 2,
    revenueAvg: 13_000_000_000,
    revenueHigh: null,
    revenueLow: null,
    revenueAnalysts: 25,
    ...over,
  });

  it("가까운 분기 하나와 회계연도 하나를 적는다", () => {
    const estimates = {
      asOf: "2026-12-07",
      periods: [
        period("2026-12-31", "next fiscal quarter"),
        period("2026-12-31", "current fiscal year", { epsAvg: -0.5, epsRevision30d: null, epsRevision90d: null, revisionsUp30d: null, revisionsDown30d: null, epsAnalysts: null }),
        period("2027-03-31", "next fiscal quarter"),
        period("2027-12-31", "next fiscal year"),
      ],
    };
    const text = report([dossier("INTC", "인텔", { estimates }), dossier("VOO", "VOO", { estimates: null })]);
    expect(text).toContain("## 애널리스트 추정치 변화");
    expect(text).toContain("| 인텔 (INTC) | 분기 (~2026-12-31) | $0.12 | +12.2% | -17.7% | ▲6 ▼2 | 28명 |");
    expect(text).toContain("| 인텔 (INTC) | 회계연도 (~2026-12-31) | -$0.5 | - | - | - | - |");
    expect(text).not.toContain("2027-03-31");
    expect(text).not.toContain("| VOO |");
  });

  it("자료가 없으면 표를 만들지 않는다", () => {
    expect(report([dossier("INTC", "인텔", { estimates: { asOf: "2026-12-07", periods: [] } })])).not.toContain("애널리스트 추정치 변화");
  });
});

describe("리포트: AI 웹 조사 비용 줄", () => {
  it("캐시로 읽고 쓴 토큰을 따로 적는다", () => {
    const text = report([], {
      research: {
        memos: [],
        issues: [],
        model: "claude-fable-5-2",
        usage: { inputTokens: 38, outputTokens: 11_059, cacheReadTokens: 352_797, cacheWriteTokens: 28_784 },
        searches: 6,
        estimatedCostUsd: 0.861,
        calls: 1,
      },
    });
    expect(text).toContain("- AI 웹 조사: 0건 · 검색 6회 · 입력 38 (캐시 읽기 352,797 · 캐시 쓰기 28,784 별도) / 출력 11,059 토큰 · 약 $0.861");
  });
});

describe("리포트: 시장 환경", () => {
  const series = (over: Record<string, unknown>) => ({
    id: "X",
    label: "X",
    unit: "%",
    asOf: "2026-12-04",
    value: 1,
    change1m: null,
    change3m: null,
    change1y: null,
    percentile5y: null,
    ...over,
  });
  const macro = {
    asOf: "2026-12-07",
    series: [
      series({ id: "DGS10", label: "미국 10년물 국채 금리", value: 5.01, change1m: 0.11, change1y: 0.9, percentile5y: 0.97 }),
      series({
        id: "CPIAUCSL",
        label: "소비자물가지수 (CPI)",
        unit: "지수",
        asOf: "2026-10-01",
        value: 337.476,
        change1m: 1.178,
        percentile5y: 0.6271,
        yoy: 0.0376,
        yoyChange1m: 0.0005,
        yoyChange1y: null,
        note: "1년 전 달의 값이 발표되지 않아 2025-09-01 값과 견줘 1년 기준으로 환산한 상승률이에요",
      }),
      series({ id: "PCEPILFE", label: "근원 PCE 물가지수", unit: "지수", asOf: "2026-10-01", value: 131.312, change1m: 0.383, change1y: 4.147, percentile5y: 0.5667, yoy: 0.0326, yoyChange1m: 0.0012, yoyChange1y: 0.0056 }),
    ],
    stress: { level: "normal", score: 32.1, components: {}, note: "VIX 23.26 (50점)을 합친 점수가 32.1점이어서 '보통' 단계예요." },
    issues: [],
  } as unknown as NonNullable<ReportInput["macro"]>;

  it("물가 지수는 지수 값이 아니라 전년 대비 상승률과 그 변화를 적는다", () => {
    const text = report([], { macro });
    expect(text).toContain("- 시장 긴장도: **32.1/100 (보통)** — VIX 23.26 (50점)");
    expect(text).toContain("| 미국 10년물 국채 금리 | 5.01% | +0.11%p | +0.9%p | 97% | 2026-12-04 |");
    // 상승률 3.76%, 한 달 전보다 +0.05%p, 1년 전 값은 없어서 빈칸. 주석이 있으면 * 를 붙인다
    expect(text).toContain("| 소비자물가지수 (CPI) | 전년 대비 +3.8% | +0.05%p | - | 63% * | 2026-10-01 |");
    expect(text).toContain("| 근원 PCE 물가지수 | 전년 대비 +3.3% | +0.12%p | +0.56%p | 57% | 2026-10-01 |");
    expect(text).toContain("물가 지수는 지수 값이 아니라 전년 대비 상승률로 견줘요");
    expect(text).toContain("_* 소비자물가지수 (CPI): 1년 전 달의 값이 발표되지 않아 2025-09-01 값과 견줘");
  });
});

describe("리포트: 성적표·칼날 거르기·베타", () => {
  it("첫 판단에는 기록을 시작했다고만 적고, 그 뒤엔 가상 계좌별 누적 수익률과 차이를 적는다", () => {
    const d = dossier("AAA", "에이", null);
    const first = report([d], {
      scorecard: { since: now.toISOString(), decisions: 1, benchmarkSymbol: "SPY", returns: { bot: 0, equalRules: 0, equalPlain: 0, benchmark: 0, noChallenge: 0 } },
    });
    expect(first).toContain("## 성적표 (가상 계좌와 비교, 코드 계산)");
    expect(first).toContain("이번 판단부터 기록을 시작했어요");
    const later = report([d], {
      scorecard: { since: now.toISOString(), decisions: 5, benchmarkSymbol: "SPY", returns: { bot: 0.05, equalRules: 0.08, equalPlain: 0.1, benchmark: 0.06, noChallenge: 0.04 } },
    });
    expect(later).toContain("| 1종목 똑같이, 봇과 같은 규칙 | +8.0% |");
    expect(later).toContain("| SPY 그대로 들고 있기 | +6.0% |");
    expect(later).toContain("AI 가 종목과 현금 비중을 고른 효과 (봇 − 같은 규칙): -3.0%");
    expect(later).toContain("나눠 사기·상한의 효과 (같은 규칙 − 바로 다 담기): -2.0%");
    expect(later).toContain("| 봇에서 도전 몫만 뺀 계좌 | +4.0% |");
    expect(later).toContain("도전 몫의 효과 (봇 − 도전 몫 뺀 계좌): +1.0%");
    expect(report([d])).not.toContain("## 성적표");
  });

  it("칼날 거르기는 기록만 한다고 밝히고 매긴 결과와 막았을 비중을 적는다", () => {
    const text = report([dossier("HOOD", "로빈후드", null)], {
      gates: [{ symbol: "HOOD", mode: "hold", residual: { m1: -0.2, m3: -0.31 }, reasons: ["시장 몫을 빼고도 빠졌어요", "추정치 하향"], raised: 0.05, wouldBlock: 0.05 }],
    });
    expect(text).toContain("## 칼날 거르기 (기록만, 아직 매매에 쓰지 않아요)");
    expect(text).toContain("| 로빈후드 (HOOD) | 더 사지 않음 | +5.0% | 5.0% | 시장 몫을 빼고도 빠졌어요 / 추정치 하향 |");
  });

  it("퀀트 표에 베타 칸을 두고 Finnhub 값에는 * 를 붙이며, 봇 몫 전체의 베타를 적는다", () => {
    const quant = (beta: unknown) => ({
      momentum12_1: null,
      vsMa200: null,
      excessReturn: null,
      riskAdjMomentum6m: null,
      volatility: 0.3,
      volatilityDays: 250,
      volatilityWindow: "1y",
      maxWeight: 0.4,
      maxWeightReason: "",
      beta,
    });
    const a = { ...dossier("AAA", "에이", null), quant: quant({ value: 1.234, source: "daily", days: 252 }) } as Dossier;
    const b = { ...dossier("BBB", "비", null), quant: quant({ value: 2.5, source: "finnhub" }) } as Dossier;
    const c = { ...dossier("CCC", "씨", null), quant: quant(null) } as Dossier;
    const text = report([a, b, c], { portfolioBeta: { benchmark: "SPY", now: 0.4, target: 0.9, unknown: ["CCC"] } });
    expect(text).toContain("| 에이 (AAA) | - | - | - | 30% (1년) | 40% | 1.23 |");
    expect(text).toContain("| 비 (BBB) | - | - | - | 30% (1년) | 40% | 2.50* |");
    expect(text).toContain("| 씨 (CCC) | - | - | - | 30% (1년) | 40% | - |");
    expect(text).toContain("봇 몫 전체(현금은 0): 판단 전 0.4 → 목표 비중 0.9 (베타를 모르는 CCC 은(는) 빼고 계산)");
  });
});
