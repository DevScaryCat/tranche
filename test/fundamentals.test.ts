import { describe, expect, it } from "vitest";
import type { FinRow, SecFinancials } from "../src/data/sec";
import {
  altmanZone,
  computeFundamentals,
  dcfValue,
  type FundamentalsInput,
  impliedGrowth,
  isFinancialSic,
} from "../src/engine/fundamentals";

// 손으로 검산할 수 있게 숫자를 단순하게 만든 재무제표예요 (금액은 백만 단위).

type Nums = Record<string, number>;
type Change = Record<string, number | null>;

/** 한 회계연도: 손익·현금흐름(income)과 그 해 말 재무상태표(balance) */
interface YearSpec {
  end: string;
  income?: Nums;
  balance?: Nums;
}

interface Extra {
  ttm?: FinRow | null;
  balanceLatest?: FinRow | null;
  balance?: FinRow[];
  quarterly?: FinRow[];
  currency?: string;
}

function financials(years: YearSpec[], extra: Extra = {}): SecFinancials {
  const period = (end: string) => `FY${end.slice(0, 4)}`;
  return {
    taxonomy: "us-gaap",
    currency: extra.currency ?? "USD",
    quarterly: extra.quarterly ?? [],
    annual: [],
    balance: extra.balance ?? [],
    long: {
      annual: years.map((y) => ({ period: period(y.end), end: y.end, ...y.income })),
      balanceAnnual: years.map((y) => ({ period: period(y.end), end: y.end, ...y.balance })),
      ttm: extra.ttm ?? null,
      balanceLatest: extra.balanceLatest ?? null,
    },
  };
}

/** 숫자 몇 개를 바꾸거나(값) 없애요(null) */
function tweak(base: Nums | undefined, change: Change = {}): Nums {
  const out: Nums = { ...base };
  for (const [key, v] of Object.entries(change)) {
    if (v === null) delete out[key];
    else out[key] = v;
  }
  return out;
}

function patch(year: YearSpec, change: { income?: Change; balance?: Change }): YearSpec {
  return { end: year.end, income: tweak(year.income, change.income), balance: tweak(year.balance, change.balance) };
}

/** 기본 입력: 현재가 100, 시가총액 2,000, 주가 자료 없음, 일반 기업(SIC 3571) */
function run(fin: SecFinancials, over: Partial<FundamentalsInput> = {}) {
  const out = computeFundamentals({ fin, price: 100, marketCapMillions: 2_000, closes: [], sic: "3571", ...over });
  if (!out) throw new Error("신호가 null 이에요");
  return out;
}

const hasNote = (notes: string[], part: string) => notes.some((n) => n.includes(part));

/** 재무가 좋아진 해: Piotroski 9개 항목을 모두 통과해요 */
const GOOD_2025: YearSpec = {
  end: "2025-12-31",
  income: {
    revenue: 1_200,
    gross_profit: 600,
    operating_income: 240,
    net_income: 150,
    operating_cash_flow: 200,
    capex: 50,
    diluted_shares: 100,
    interest_expense: 10,
    pretax_income: 200,
    income_tax: 50,
  },
  balance: {
    total_assets: 1_000,
    total_liabilities: 400,
    equity: 600,
    long_term_debt: 100,
    cash: 150,
    short_term_investments: 50,
    current_assets: 500,
    current_liabilities: 200,
    retained_earnings: 300,
  },
};

/** 비교 기준이 되는 직전 해 */
const BASE_2024: YearSpec = {
  end: "2024-12-31",
  income: { revenue: 1_000, gross_profit: 450, operating_income: 150, net_income: 80, operating_cash_flow: 120, capex: 40, diluted_shares: 100 },
  balance: {
    total_assets: 1_000,
    total_liabilities: 450,
    equity: 550,
    long_term_debt: 150,
    cash: 100,
    current_assets: 400,
    current_liabilities: 200,
    retained_earnings: 200,
  },
};

/** 재무가 나빠진 해: 9개 항목이 모두 탈락해요 */
const BAD_2025: YearSpec = {
  end: "2025-12-31",
  income: {
    revenue: 800,
    gross_profit: 280,
    operating_income: -40,
    net_income: -50,
    operating_cash_flow: -80,
    capex: 20,
    diluted_shares: 120,
    interest_expense: 20,
  },
  balance: {
    total_assets: 1_000,
    total_liabilities: 800,
    equity: 200,
    long_term_debt: 250,
    cash: 50,
    current_assets: 300,
    current_liabilities: 300,
    retained_earnings: -200,
  },
};

const good = (extra: Extra = {}) => financials([GOOD_2025, BASE_2024], extra);
const bad = () => financials([BAD_2025, BASE_2024]);

/** 12월 결산 11개 회계연도 (2025 → 2015). 재무상태표는 없어요 */
const ELEVEN_YEARS: YearSpec[] = [
  {
    end: "2025-12-31",
    income: {
      revenue: 2_000,
      gross_profit: 1_000,
      net_income: 200,
      operating_cash_flow: 300,
      capex: -100, // 설비투자를 음수로 적는 회사도 있어요
      diluted_shares: 110,
      buybacks: 30,
      dividends_paid: 15,
      stock_comp: 100,
    },
  },
  { end: "2024-12-31", income: { revenue: 1_500, gross_profit: 600, net_income: 150, operating_cash_flow: 250, capex: 50, buybacks: 20, dividends_paid: -15 } },
  { end: "2023-12-31", income: { revenue: 1_200, gross_profit: 360, net_income: -50, operating_cash_flow: 20, capex: 60, buybacks: 10 } },
  { end: "2022-12-31", income: { revenue: 1_000, gross_profit: 200, net_income: 100, diluted_shares: 100 } },
  { end: "2021-12-31", income: { revenue: 800, gross_profit: 80, net_income: 80 } },
  { end: "2020-12-31", income: { revenue: 500, gross_profit: 450, net_income: -20, diluted_shares: 88 } },
  { end: "2019-12-31", income: { revenue: 450, net_income: 30 } },
  { end: "2018-12-31", income: { revenue: 400, net_income: 20 } },
  { end: "2017-12-31", income: { revenue: 350, net_income: 10 } },
  { end: "2016-12-31", income: { revenue: 300, net_income: 5 } },
  { end: "2015-12-31", income: { revenue: 250, net_income: 1 } },
];

describe("computeFundamentals: 계산할 수 없는 입력", () => {
  it("장기 재무가 없거나 회계연도가 2개 미만이면 null 이에요", () => {
    const input = { price: 100, marketCapMillions: 2_000, closes: [], sic: "3571" };
    const noLong: SecFinancials = { taxonomy: "us-gaap", currency: "USD", quarterly: [], annual: [], balance: [] };
    expect(computeFundamentals({ ...input, fin: noLong })).toBeNull();
    expect(computeFundamentals({ ...input, fin: financials([]) })).toBeNull();
    expect(computeFundamentals({ ...input, fin: financials([GOOD_2025]) })).toBeNull();
    expect(computeFundamentals({ ...input, fin: good() })).not.toBeNull();
  });

  it("입력이 망가져 있어도 던지지 않아요", () => {
    expect(computeFundamentals({} as FundamentalsInput)).toBeNull();
    expect(computeFundamentals({ fin: null } as unknown as FundamentalsInput)).toBeNull();
    const junk = [{ date: "x", close: Number.NaN }, null, { date: "2025-12-31", close: -5 }, { close: 3 }] as unknown as FundamentalsInput["closes"];
    const out = run(good(), { closes: junk, price: Number.NaN });
    expect(out.valuation.history.ps).toEqual({ now: 1.6667, min: null, median: null, max: null, percentile: null, years: 0 });
    expect(hasNote(out.notes, "현재가를 몰라")).toBe(true);
  });

  it("숫자가 하나도 없으면 지어내지 않고 전부 null 로 둬요", () => {
    const out = run(financials([{ end: "2025-12-31" }, { end: "2024-12-31" }]));
    expect(out.growth).toMatchObject({ revenueCagr3y: null, positiveNetIncomeYears: 0, netIncomeYears: 0, positiveFcfYears: 0, fcfYears: 0 });
    expect(out.growth.years).toEqual([
      { end: "2025-12-31", revenue: null, netIncome: null, fcf: null },
      { end: "2024-12-31", revenue: null, netIncome: null, fcf: null },
    ]);
    expect(out.profitability.roic).toEqual({ latest: null, avg5y: null, years: 0 });
    expect(out.balance).toEqual({ asOf: "2025-12-31", netCash: null, debtToEquity: null, currentRatio: null, interestCoverage: null });
    expect(out.piotroski).toMatchObject({ score: 0, available: 0 });
    expect(out.altmanZ).toBeNull();
    expect(out.reverseDcf).toBeNull();
    expect(out.valuation.now).toEqual({ pe: null, ps: null, pb: null, pFcf: null, fcfYield: null, evEbit: null, basis: "fiscal_year", asOf: "2025-12-31" });
    expect(hasNote(out.notes, "최근 공시에 없는 항목: 매출")).toBe(true);
    expect(out.notes.every((n) => n.length > 0 && !n.includes("\n"))).toBe(true);
  });
});

describe("성장", () => {
  const out = run(financials(ELEVEN_YEARS));

  it("매출 연평균 성장률: 3년 2배, 5년 4배, 10년 8배", () => {
    expect(out.growth.revenueCagr3y).toBe(0.2599); // 2^(1/3) − 1
    expect(out.growth.revenueCagr5y).toBe(0.3195); // 4^(1/5) − 1
    expect(out.growth.revenueCagr10y).toBe(0.2311); // 8^(1/10) − 1
  });

  it("최근 10개 회계연도의 순이익과 FCF(영업현금흐름 − 설비투자)를 줘요", () => {
    expect(out.growth.years).toHaveLength(10);
    expect(out.growth.years[0]).toEqual({ end: "2025-12-31", revenue: 2_000, netIncome: 200, fcf: 200 }); // 300 − |−100|
    expect(out.growth.years[1]).toEqual({ end: "2024-12-31", revenue: 1_500, netIncome: 150, fcf: 200 }); // 250 − 50
    expect(out.growth.years[2]).toEqual({ end: "2023-12-31", revenue: 1_200, netIncome: -50, fcf: -40 }); // 20 − 60
    expect(out.growth.years[3]).toEqual({ end: "2022-12-31", revenue: 1_000, netIncome: 100, fcf: null });
    expect(out.growth.years[9]!.end).toBe("2016-12-31");
    expect(out.growth).toMatchObject({ positiveNetIncomeYears: 8, netIncomeYears: 10, positiveFcfYears: 2, fcfYears: 3 });
  });

  it("N년 전 회계연도가 없으면 그 성장률은 null 이고 빠진 해를 알려요", () => {
    const gap = run(financials(ELEVEN_YEARS.filter((y) => y.end !== "2022-12-31")));
    expect(gap.growth.revenueCagr3y).toBeNull();
    expect(gap.growth.revenueCagr5y).toBe(0.3195);
    expect(hasNote(gap.notes, "2021-12-31 과 2023-12-31 사이 회계연도 자료가 빠져 있어요")).toBe(true);
  });

  it("자료가 짧으면 계산하지 못한 지표를 알려요", () => {
    const short = run(good());
    expect(short.growth).toMatchObject({ revenueCagr3y: null, revenueCagr5y: null, revenueCagr10y: null });
    expect(hasNote(short.notes, "회계연도 자료가 2년치뿐")).toBe(true);
    expect(hasNote(out.notes, "년치")).toBe(false); // 11년치면 다 계산돼요
  });
});

describe("수익성", () => {
  it("이익률과 ROE·ROA: 최근 값과 평균", () => {
    const p = run(good()).profitability;
    expect(p.grossMargin).toEqual({ latest: 0.5, avg5y: 0.475, years: 2 }); // 600/1200, 450/1000
    expect(p.operatingMargin).toEqual({ latest: 0.2, avg5y: 0.175, years: 2 }); // 240/1200, 150/1000
    expect(p.netMargin).toEqual({ latest: 0.125, avg5y: 0.1025, years: 2 }); // 150/1200, 80/1000
    expect(p.roe).toEqual({ latest: 0.25, avg5y: 0.1977, years: 2 }); // 150/600, 80/550
    expect(p.roa).toEqual({ latest: 0.15, avg5y: 0.115, years: 2 }); // 150/1000, 80/1000
  });

  it("5년 평균은 최근 5개 회계연도만 써요", () => {
    const p = run(financials(ELEVEN_YEARS)).profitability;
    // 매출총이익률 0.5, 0.4, 0.3, 0.2, 0.1 (2020년의 0.9 는 들어가지 않아요)
    expect(p.grossMargin).toEqual({ latest: 0.5, avg5y: 0.3, years: 5 });
    expect(p.netMargin.latest).toBe(0.1);
    expect(p.operatingMargin).toEqual({ latest: null, avg5y: null, years: 0 });
  });

  it("ROIC = 영업이익 × (1 − 유효세율) ÷ (자기자본 + 장기부채 − 현금 − 단기투자)", () => {
    const out = run(good());
    // 240 × (1 − 50/200) ÷ (600 + 100 − 150 − 50) = 180 ÷ 500
    expect(out.profitability.roic.latest).toBe(0.36);
    // 직전 해는 세금 자료가 없어 21%: 150 × 0.79 ÷ (550 + 150 − 100) = 0.1975
    expect(out.profitability.roic.avg5y).toBeCloseTo((0.36 + 0.1975) / 2, 3);
    expect(hasNote(out.notes, "세율 21%")).toBe(false);
  });

  it("유효세율이 0~50% 밖이거나 없으면 21%를 써요", () => {
    // 세율 60%, 세전 적자, 세금 환급(음수), 세전이익 자료 없음
    const cases: Change[] = [{ income_tax: 120 }, { pretax_income: -10 }, { income_tax: -30 }, { pretax_income: null }];
    for (const income of cases) {
      const out = run(financials([patch(GOOD_2025, { income }), BASE_2024]));
      expect(out.profitability.roic.latest).toBe(0.3792); // 240 × 0.79 ÷ 500
      expect(hasNote(out.notes, "세율 21%")).toBe(true);
    }
  });

  it("투하자본이 0 이하면 ROIC 는 null 이에요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { cash: 800 } }), BASE_2024])); // 600 + 100 − 800 − 50 < 0
    expect(out.profitability.roic.latest).toBeNull();
    expect(hasNote(out.notes, "투하자본")).toBe(true);
  });

  it("자기자본이 0 이하면 ROE·PBR·부채비율은 null 이에요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { equity: -20 } }), BASE_2024]));
    expect(out.profitability.roe.latest).toBeNull();
    expect(out.valuation.now.pb).toBeNull();
    expect(out.balance.debtToEquity).toBeNull();
    expect(hasNote(out.notes, "자기자본이 0 이하")).toBe(true);
  });

  it("매출총이익이 없으면 매출 − 매출원가로 계산하고 알려요", () => {
    const out = run(financials([patch(GOOD_2025, { income: { gross_profit: null, cost_of_revenue: 720 } }), BASE_2024]));
    expect(out.profitability.grossMargin.latest).toBe(0.4); // (1200 − 720) / 1200
    expect(hasNote(out.notes, "매출 − 매출원가")).toBe(true);
  });

  it("영업이익이 없으면 세전이익 + 이자비용으로 대신해요 (금융업은 대신하지 않아요)", () => {
    const fin = financials([patch(GOOD_2025, { income: { operating_income: null } }), BASE_2024]);
    const out = run(fin);
    expect(out.profitability.operatingMargin.latest).toBe(0.175); // (200 + 10) / 1200
    expect(hasNote(out.notes, "세전이익 + 이자비용")).toBe(true);
    expect(run(fin, { sic: "6211" }).profitability.operatingMargin.latest).toBeNull();
  });
});

describe("재무 안정성", () => {
  it("순현금·부채비율·유동비율·이자보상배율", () => {
    // 현금 150 + 단기투자 50 − 장기부채 100, 100/600, 500/200, 240/10
    expect(run(good()).balance).toEqual({ asOf: "2025-12-31", netCash: 100, debtToEquity: 0.1667, currentRatio: 2.5, interestCoverage: 24 });
    // 50 − 250, 250/200, 300/300, −40/20
    expect(run(bad()).balance).toEqual({ asOf: "2025-12-31", netCash: -200, debtToEquity: 1.25, currentRatio: 1, interestCoverage: -2 });
  });

  it("회계연도 말보다 새 분기 재무상태표가 있으면 그걸 써요", () => {
    const latest = { period: "2026Q3", end: "2026-09-30", cash: 300.26, short_term_investments: 100, long_term_debt: 80, equity: 640, total_assets: 1_100 };
    const fin = good({ balance: [latest], balanceLatest: { ...latest, current_assets: 660, current_liabilities: 220 } });
    const out = run(fin);
    // 300.26 + 100 − 80, 80/640, 660/220. 이자보상배율은 회계연도 숫자 그대로
    expect(out.balance).toEqual({ asOf: "2026-09-30", netCash: 320.3, debtToEquity: 0.125, currentRatio: 3, interestCoverage: 24 });
    expect(out.valuation.now.pb).toBe(3.125); // 2000 / 640
  });

  it("더 오래된 분기 재무상태표는 쓰지 않아요", () => {
    const old = { period: "2025Q3", end: "2025-09-30", cash: 1, long_term_debt: 999, equity: 1 };
    expect(run(good({ balance: [old], balanceLatest: old })).balance).toMatchObject({ asOf: "2025-12-31", netCash: 100 });
  });

  it("장기부채 자료가 없으면 0 으로 치지 않고 null 로 둬요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { long_term_debt: null } }), BASE_2024]));
    expect(out.balance).toMatchObject({ netCash: null, debtToEquity: null, currentRatio: 2.5 });
    expect(out.valuation.now.evEbit).toBeNull();
    expect(out.profitability.roic.latest).toBeNull();
    expect(hasNote(out.notes, "장기부채")).toBe(true);
  });

  it("단기투자가 없으면 0 으로 보고(현금을 적게 잡는 쪽), 이자비용이 0 이면 이자보상배율은 null 이에요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { short_term_investments: null }, income: { interest_expense: 0 } }), BASE_2024]));
    expect(out.balance.netCash).toBe(50); // 150 − 100
    expect(out.balance.interestCoverage).toBeNull();
    expect(hasNote(out.notes, "이자비용이 0 이하")).toBe(true);
    // 0 으로 본 사실을 알려요 (회사가 흔치 않은 이름으로 공시하면 현금이 적게 잡히니까요). 있으면 알리지 않아요.
    expect(hasNote(out.notes, "단기투자 항목이 없어 0 으로 보고")).toBe(true);
    expect(hasNote(run(financials([GOOD_2025, BASE_2024])).notes, "단기투자 항목이 없어")).toBe(false);
  });
});

describe("주주 환원", () => {
  it("주식 수 변화(양수 = 희석)와 3년 자사주 매입·배당을 FCF 와 견줘요", () => {
    const s = run(financials(ELEVEN_YEARS)).shareholders;
    expect(s).toEqual({
      dilutedSharesChange3y: 0.1, // 110 / 100 − 1
      dilutedSharesChange5y: 0.25, // 110 / 88 − 1
      buybacks3y: 60, // 30 + 20 + 10
      dividends3y: 30, // 15 + |−15| (2023년은 자료 없음)
      fcf3y: 360, // 200 + 200 − 40
      payoutToFcf3y: 0.25, // (60 + 30) / 360
      stockCompToRevenue: 0.05, // 100 / 2000
    });
  });

  it("자사주 매입·배당 자료가 없으면 0 이 아니라 null 이에요", () => {
    const out = run(good());
    expect(out.shareholders).toEqual({
      dilutedSharesChange3y: null,
      dilutedSharesChange5y: null,
      buybacks3y: null,
      dividends3y: null,
      fcf3y: null, // 회계연도가 2개뿐이에요
      payoutToFcf3y: null,
      stockCompToRevenue: null,
    });
    expect(hasNote(out.notes, "자사주 매입·배당 공시 숫자가 없어요")).toBe(true);
  });
});

describe("Piotroski F-score", () => {
  it("9개 항목을 모두 통과해요", () => {
    expect(run(good()).piotroski).toEqual({
      score: 9,
      available: 9,
      components: {
        positiveNetIncome: true, // 150 > 0
        positiveOperatingCashFlow: true, // 200 > 0
        roaImproved: true, // 0.15 > 0.08
        cashFlowExceedsNetIncome: true, // 200 > 150
        lowerLeverage: true, // 100/1000 < 150/1000
        higherCurrentRatio: true, // 2.5 > 2
        noDilution: true, // 100 ≤ 100
        higherGrossMargin: true, // 0.5 > 0.45
        higherAssetTurnover: true, // 1.2 > 1.0
      },
    });
  });

  it("9개 항목이 모두 탈락해요", () => {
    expect(run(bad()).piotroski).toEqual({
      score: 0,
      available: 9,
      components: {
        positiveNetIncome: false, // −50
        positiveOperatingCashFlow: false, // −80
        roaImproved: false, // −0.05 < 0.08
        cashFlowExceedsNetIncome: false, // −80 < −50
        lowerLeverage: false, // 0.25 > 0.15
        higherCurrentRatio: false, // 1 < 2
        noDilution: false, // 120 > 100
        higherGrossMargin: false, // 0.35 < 0.45
        higherAssetTurnover: false, // 0.8 < 1.0
      },
    });
  });

  it("자료가 없는 항목은 null 이고 available 에서 빠져요", () => {
    const fin = financials([
      patch(GOOD_2025, { income: { diluted_shares: null }, balance: { current_assets: null } }),
      patch(BASE_2024, { income: { gross_profit: null }, balance: { long_term_debt: null } }),
    ]);
    const { score, available, components } = run(fin).piotroski;
    expect({ score, available }).toEqual({ score: 5, available: 5 });
    expect(components).toMatchObject({ lowerLeverage: null, higherCurrentRatio: null, noDilution: null, higherGrossMargin: null });
    expect(components.higherAssetTurnover).toBe(true);
  });

  it("직전 회계연도가 빠져 있으면 전년 비교 항목은 null 이에요", () => {
    const out = run(financials([GOOD_2025, { ...BASE_2024, end: "2023-12-31" }]));
    expect(out.piotroski).toMatchObject({ score: 3, available: 3 });
    expect(out.piotroski.components).toMatchObject({ positiveNetIncome: true, roaImproved: null, noDilution: null, higherAssetTurnover: null });
    expect(hasNote(out.notes, "직전 회계연도 자료가 없어")).toBe(true);
  });

  it("두 해 모두 장기부채가 0 이면 부채 항목은 통과예요", () => {
    const fin = financials([patch(GOOD_2025, { balance: { long_term_debt: 0 } }), patch(BASE_2024, { balance: { long_term_debt: 0 } })]);
    expect(run(fin).piotroski.components.lowerLeverage).toBe(true);
  });

  it("금융업(SIC 6000~6799)은 유동비율·매출총이익률 항목을 계산하지 않아요", () => {
    const out = run(good(), { sic: "6021" });
    expect(out.piotroski).toMatchObject({ score: 7, available: 7 });
    expect(out.piotroski.components).toMatchObject({ higherCurrentRatio: null, higherGrossMargin: null, lowerLeverage: true });
    expect(hasNote(out.notes, "금융·보험·부동산 업종(SIC 6021)")).toBe(true);
  });
});

describe("Altman Z-score", () => {
  it("구간 경계: 2.99 초과는 안전, 1.81 미만은 위험, 그 사이는 회색", () => {
    expect(altmanZone(2.9901)).toBe("safe");
    expect(altmanZone(2.99)).toBe("grey");
    expect(altmanZone(1.81)).toBe("grey");
    expect(altmanZone(1.8099)).toBe("distress");
    expect(altmanZone(-3)).toBe("distress");
  });

  it("1.2·운전자본/자산 + 1.4·이익잉여금/자산 + 3.3·영업이익/자산 + 0.6·시가총액/부채 + 매출/자산", () => {
    // 1.2×0.3 + 1.4×0.3 + 3.3×0.24 + 0.6×(2000/400) + 1.2 = 0.36 + 0.42 + 0.792 + 3 + 1.2
    expect(run(good()).altmanZ).toEqual({
      z: 5.772,
      zone: "safe",
      asOf: "2025-12-31",
      workingCapitalToAssets: 0.3,
      retainedEarningsToAssets: 0.3,
      ebitToAssets: 0.24,
      marketCapToLiabilities: 5,
      salesToAssets: 1.2,
    });
  });

  it("시가총액이 작아지면 회색 구간으로, 재무가 나쁘면 위험 구간으로 가요", () => {
    // 2.772 + 0.6×(100/400)
    expect(run(good(), { marketCapMillions: 100 }).altmanZ).toMatchObject({ z: 2.922, zone: "grey" });
    // 1.2×0 + 1.4×(−0.2) + 3.3×(−0.04) + 0.6×(100/800) + 0.8 = −0.28 − 0.132 + 0.075 + 0.8
    expect(run(bad(), { marketCapMillions: 100 }).altmanZ).toMatchObject({ z: 0.463, zone: "distress" });
  });

  it("금융업이거나 시가총액·재무 항목이 없으면 null 이에요", () => {
    const financial = run(good(), { sic: "6331" });
    expect(financial.altmanZ).toBeNull();
    expect(hasNote(financial.notes, "altmanZ")).toBe(true);

    const noCap = run(good(), { marketCapMillions: null });
    expect(noCap.altmanZ).toBeNull();
    expect(hasNote(noCap.notes, "시가총액을 몰라")).toBe(true);

    const noRetained = run(financials([patch(GOOD_2025, { balance: { retained_earnings: null } }), BASE_2024]));
    expect(noRetained.altmanZ).toBeNull();
    expect(hasNote(noRetained.notes, "altmanZ 에 필요한 항목")).toBe(true);
  });

  it("부채 총계가 공시되지 않으면 자산 − 자본으로 구하고 알려요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { total_liabilities: null } }), BASE_2024]));
    expect(out.altmanZ).toMatchObject({ z: 5.772, marketCapToLiabilities: 5 }); // 1000 − 600 = 400
    expect(hasNote(out.notes, "자산 총계 − 자본 총계")).toBe(true);
  });

  it("새 분기 재무상태표와 같은 날 끝나는 최근 12개월 숫자가 있으면 그걸로 계산해요", () => {
    const latest = {
      period: "2026Q3",
      end: "2026-09-30",
      cash: 300,
      long_term_debt: 80,
      equity: 640,
      total_assets: 1_100,
      total_liabilities: 460,
      current_assets: 660,
      current_liabilities: 220,
      retained_earnings: 340,
    };
    const ttm = { period: "TTM", end: "2026-09-30", revenue: 1_600, operating_income: 380, net_income: 250 };
    // 1.2×(440/1100) + 1.4×(340/1100) + 3.3×(380/1100) + 0.6×(2000/460) + 1600/1100
    const aligned = run(good({ balance: [latest], balanceLatest: latest, ttm })).altmanZ!;
    expect(aligned.asOf).toBe("2026-09-30");
    expect(aligned.z).toBeCloseTo(6.116, 3);
    // 최근 12개월 숫자가 없으면 최근 회계연도의 매출 1200·영업이익 240 을 써요
    const fiscal = run(good({ balance: [latest], balanceLatest: latest })).altmanZ!;
    expect(fiscal.z).toBeCloseTo(5.3323, 3);
    expect(fiscal.salesToAssets).toBe(1.0909);
  });
});

describe("밸류에이션: 지금", () => {
  it("최근 12개월 숫자가 없으면 최근 회계연도 숫자로 계산하고 알려요", () => {
    const out = run(good());
    expect(out.valuation.now).toEqual({
      pe: 13.3333, // 2000 / 150
      ps: 1.6667, // 2000 / 1200
      pb: 3.3333, // 2000 / 600
      pFcf: 13.3333, // 2000 / (200 − 50)
      fcfYield: 0.075,
      evEbit: 7.9167, // (2000 + 100 − 150 − 50) / 240
      basis: "fiscal_year",
      asOf: "2025-12-31",
    });
    expect(hasNote(out.notes, "최근 12개월(TTM) 숫자를 만들지 못해")).toBe(true);
  });

  it("최근 12개월 숫자가 있으면 PER·PSR·EV/EBIT 에 써요 (FCF 는 최근 회계연도)", () => {
    const ttm = { period: "TTM", end: "2026-09-30", revenue: 1_600, operating_income: 380, net_income: 250 };
    expect(run(good({ ttm })).valuation.now).toEqual({
      pe: 8, // 2000 / 250
      ps: 1.25, // 2000 / 1600
      pb: 3.3333,
      pFcf: 13.3333,
      fcfYield: 0.075,
      evEbit: 5, // 1900 / 380
      basis: "ttm",
      asOf: "2026-09-30",
    });
    // 최근 회계연도보다 앞선 날짜의 숫자는 쓰지 않아요
    expect(run(good({ ttm: { ...ttm, end: "2025-06-30" } })).valuation.now.basis).toBe("fiscal_year");
  });

  it("적자면 PER·P/FCF·EV/EBIT 는 null 이고 FCF 수익률은 음수예요", () => {
    const out = run(bad());
    expect(out.valuation.now).toMatchObject({ pe: null, ps: 2.5, pb: 10, pFcf: null, fcfYield: -0.05, evEbit: null });
    expect(hasNote(out.notes, "순이익이 적자라 PER")).toBe(true);
    expect(hasNote(out.notes, "영업이익이 적자라 EV/EBIT")).toBe(true);
  });

  it("현금이 시가총액과 부채보다 많으면(EV 0 이하) EV/EBIT 는 null 이에요", () => {
    const out = run(good(), { marketCapMillions: 50 }); // 50 + 100 − 200 < 0
    expect(out.valuation.now.evEbit).toBeNull();
    expect(out.reverseDcf).toBeNull();
    expect(hasNote(out.notes, "EV 0 이하")).toBe(true);
  });

  it("시가총액을 모르면 배수는 전부 null 이에요", () => {
    const out = run(good(), { marketCapMillions: null });
    expect(out.valuation.now).toMatchObject({ pe: null, ps: null, pb: null, pFcf: null, fcfYield: null, evEbit: null });
    expect(out.reverseDcf).toBeNull();
    expect(out.balance.netCash).toBe(100); // 시가총액이 필요 없는 지표는 그대로 계산돼요
  });
});

describe("밸류에이션: 과거 회계연도 말과 비교", () => {
  // 현재가 120, 시가총액 12,000 (= 1억 주)
  const YEARS: YearSpec[] = [
    { end: "2025-12-31", income: { revenue: 2_000, net_income: 500, diluted_shares: 100 }, balance: { equity: 2_500 } },
    { end: "2024-12-31", income: { revenue: 2_000, net_income: 200, diluted_shares: 100 }, balance: { equity: 2_000 } },
    { end: "2023-12-31", income: { revenue: 2_500, net_income: -100, diluted_shares: 100 }, balance: { equity: 1_000 } },
    { end: "2022-12-31", income: { revenue: 4_000, net_income: 400, diluted_shares: 80 }, balance: { equity: 2_000 } },
    { end: "2021-12-31", income: { revenue: 1_000, net_income: 100, diluted_shares: 80 }, balance: { equity: 500 } },
  ];
  // 주가 자료는 2022-06-01 부터라 2021 회계연도 말(2021-12-31)에는 닿지 않아요
  const CLOSES = [
    { date: "2022-06-01", close: 30 },
    { date: "2022-12-30", close: 40 }, // 12-31 은 토요일
    { date: "2023-12-29", close: 50 }, // 12-31 은 일요일
    { date: "2024-12-31", close: 80 },
    { date: "2025-12-31", close: 100 },
    { date: "2026-12-07", close: 120 },
  ];
  const valued = (years: YearSpec[] = YEARS, over: Partial<FundamentalsInput> = {}, extra: Extra = {}) =>
    run(financials(years, extra), { price: 120, marketCapMillions: 12_000, closes: CLOSES, ...over });
  const scaleShares = (k: number) => YEARS.map((y) => patch(y, { income: { diluted_shares: y.income!.diluted_shares! * k } }));

  it("그때 시가총액 = 지금 시가총액 × (그때 주가 ÷ 지금 주가) × (그때 주식 수 ÷ 지금 주식 수)", () => {
    const out = valued();
    // 추정 시가총액: 2025년 10,000 · 2024년 8,000 · 2023년 5,000 · 2022년 12,000 × (40/120) × (80/100) = 3,200
    // PSR: 5, 4, 2, 0.8 → 지금 6 은 네 해 모두보다 높아요
    expect(out.valuation.history.ps).toEqual({ now: 6, min: 0.8, median: 3, max: 5, percentile: 1, years: 4 });
    // PER: 20, 40, (2023년 적자라 제외), 8 → 지금 24 보다 낮았던 해는 3년 중 2년
    expect(out.valuation.history.pe).toEqual({ now: 24, min: 8, median: 20, max: 40, percentile: 0.6667, years: 3 });
    // PBR: 4, 4, 5, 1.6 → 지금 4.8 보다 낮았던 해는 4년 중 3년
    expect(out.valuation.history.pb).toEqual({ now: 4.8, min: 1.6, median: 4, max: 5, percentile: 0.75, years: 4 });
  });

  it("주가 자료가 닿지 않는 회계연도는 빼고 알려요", () => {
    expect(hasNote(valued().notes, "주가 자료가 닿지 않는 회계연도 1개는 valuation.history 에서 뺐어요 (주가 자료 시작: 2022-06-01)")).toBe(true);
    // 결산일 앞 10일 안에 종가가 없어도 닿지 않는 걸로 봐요 (2023-12-29 를 빼면 2023 회계연도도 빠져요)
    const holed = valued(YEARS, { closes: CLOSES.filter((c) => c.date !== "2023-12-29") });
    expect(holed.valuation.history.ps).toMatchObject({ min: 0.8, median: 4, max: 5, years: 3 });
    expect(hasNote(holed.notes, "회계연도 2개는")).toBe(true);
  });

  it("주가 자료가 없으면 과거 분포 없이 지금 값만 줘요", () => {
    const out = valued(YEARS, { closes: [] });
    expect(out.valuation.history.ps).toEqual({ now: 6, min: null, median: null, max: null, percentile: null, years: 0 });
    expect(hasNote(out.notes, "과거 주가가 없어")).toBe(true);
  });

  it("지금과 같은 배수였던 해는 '낮았던 해'로 세지 않아요", () => {
    const flat = financials([
      { end: "2025-12-31", income: { revenue: 500, diluted_shares: 10 } },
      { end: "2024-12-31", income: { revenue: 500, diluted_shares: 10 } },
    ]);
    const closes = [
      { date: "2024-12-31", close: 50 },
      { date: "2025-12-31", close: 100 },
    ];
    // PSR: 2025년 2 (지금과 같음), 2024년 1
    expect(run(flat, { price: 100, marketCapMillions: 1_000, closes }).valuation.history.ps).toEqual({
      now: 2,
      min: 1,
      median: 1.5,
      max: 2,
      percentile: 0.5,
      years: 2,
    });
  });

  it("주식 수의 단위가 달라도(예: 모든 주식 수 × 1500) 결과가 같아요", () => {
    const base = valued();
    const scaled = valued(scaleShares(1_500));
    expect(scaled.valuation).toEqual(base.valuation);
    expect(scaled.shareholders.dilutedSharesChange3y).toBe(base.shareholders.dilutedSharesChange3y);
  });

  it("종가가 날짜순이 아니어도 같은 결과예요", () => {
    expect(valued(YEARS, { closes: [...CLOSES].reverse() }).valuation).toEqual(valued().valuation);
  });

  it("회계연도 뒤에 나온 분기의 주식 수가 있으면 지금 주식 수로 써요", () => {
    const quarterly = [{ period: "2026Q3", end: "2026-09-30", diluted_shares: 110 }];
    // 2025년 추정 시가총액 12,000 × (100/120) × (100/110) = 9,090.9 → PSR 4.5455
    expect(valued(YEARS, {}, { quarterly }).valuation.history.ps.max).toBe(4.5455);
    // 1.5배 넘게 다르면(분할 전후 기준이 섞인 경우) 회계연도 주식 수를 그대로 써요
    const mixed = [{ period: "2026Q3", end: "2026-09-30", diluted_shares: 1_000 }];
    expect(valued(YEARS, {}, { quarterly: mixed }).valuation.history.ps.max).toBe(5);
  });

  it("주식 수가 한 해 만에 1.5배 넘게 달라진 해보다 앞선 회계연도는 빼요", () => {
    const jumped = YEARS.map((y) => (y.end <= "2022-12-31" ? patch(y, { income: { diluted_shares: 40 } }) : y));
    const out = valued(jumped);
    expect(out.valuation.history.ps).toMatchObject({ min: 2, median: 4, max: 5, years: 3 });
    expect(hasNote(out.notes, "2023-12-31 회계연도에 주식 수가 한 해 만에 1.5배 넘게 달라졌어요")).toBe(true);
  });

  it("희석 주식 수가 없는 회사는 회계연도 말 발행 주식 수로 대신하고 알려요", () => {
    const outstanding = YEARS.map((y) =>
      patch(y, { income: { diluted_shares: null }, balance: { shares_outstanding: y.income!.diluted_shares! } }),
    );
    const out = valued(outstanding);
    expect(out.valuation.history).toEqual(valued().valuation.history);
    expect(hasNote(out.notes, "회계연도 말 발행 주식 수를 썼어요")).toBe(true);
  });

  it("재무 자료가 주가보다 많이 오래됐으면 알려요", () => {
    expect(hasNote(valued().notes, "가장 최근 재무 자료가 2025-12-31 기준이라 11개월쯤 지났어요")).toBe(true);
    const fresh = [...CLOSES.slice(0, -1), { date: "2026-03-02", close: 120 }];
    expect(hasNote(valued(YEARS, { closes: fresh }).notes, "개월쯤 지났어요")).toBe(false);
  });
});

describe("역산 DCF (지금 가격에 담긴 FCF 성장률)", () => {
  it("성장률이 영구 성장률(2.5%)과 같으면 현재가치는 FCF × 1.025 ÷ (할인율 − 0.025) 예요", () => {
    expect(dcfValue(100, 0.025, 0.08)).toBeCloseTo((100 * 1.025) / 0.055, 6);
    expect(dcfValue(100, 0.025, 0.1)).toBeCloseTo((100 * 1.025) / 0.075, 6);
    expect(dcfValue(100, 0.1, 0.08)).toBeGreaterThan(dcfValue(100, 0.05, 0.08));
  });

  it("이분법으로 성장률을 되찾고, 범위(−50%~+100%) 밖이면 null 이에요", () => {
    expect(impliedGrowth(100, (100 * 1.025) / 0.055, 0.08)).toBeCloseTo(0.025, 6);
    expect(impliedGrowth(100, dcfValue(100, 0.12, 0.1), 0.1)).toBeCloseTo(0.12, 6);
    expect(impliedGrowth(100, dcfValue(100, -0.2, 0.08), 0.08)).toBeCloseTo(-0.2, 6);
    expect(impliedGrowth(100, 1e12, 0.08)).toBeNull(); // 해마다 100% 넘게 자라야 해요
    expect(impliedGrowth(100, 1, 0.08)).toBeNull(); // 해마다 50% 넘게 줄어도 남아요
    expect(impliedGrowth(0, 1_000, 0.08)).toBeNull();
    expect(impliedGrowth(-5, 1_000, 0.08)).toBeNull();
  });

  it("기업가치(시가총액 + 장기부채 − 현금·단기투자)에 맞는 성장률을 할인율 8%와 10%로 줘요", () => {
    // FCF 150, EV = 시가총액 − 100. EV 가 150 × 1.025 ÷ 0.075 = 2,050 이면 할인율 10% 기준 성장률은 정확히 2.5%
    const at10 = run(good(), { marketCapMillions: 2_150 }).reverseDcf!;
    expect(at10.impliedGrowth10).toBe(0.025);
    expect(at10.impliedGrowth8!).toBeLessThan(0.025);
    // EV 가 150 × 1.025 ÷ 0.055 면 할인율 8% 기준 성장률이 2.5%
    const at8 = run(good(), { marketCapMillions: (150 * 1.025) / 0.055 + 100 }).reverseDcf!;
    expect(at8.impliedGrowth8).toBe(0.025);
    expect(at8.assumptions).toContain("2.5%");
    expect(at8.assumptions).toContain("할인율 8%와 10%");
    expect(at8.assumptions).toContain("FCF 150백만");
  });

  it("가격이 높을수록 더 높은 성장이 필요하고, 할인율이 높을수록 더 높은 성장이 필요해요", () => {
    const cheap = run(good(), { marketCapMillions: 2_000 }).reverseDcf!;
    const pricey = run(good(), { marketCapMillions: 4_000 }).reverseDcf!;
    expect(pricey.impliedGrowth8!).toBeGreaterThan(cheap.impliedGrowth8!);
    expect(pricey.impliedGrowth10!).toBeGreaterThan(cheap.impliedGrowth10!);
    expect(cheap.impliedGrowth10!).toBeGreaterThan(cheap.impliedGrowth8!);
    expect(pricey.impliedGrowth10!).toBeGreaterThan(pricey.impliedGrowth8!);
  });

  it("FCF 가 0 이하이거나 없으면 null 이고 이유를 적어요", () => {
    const negative = run(bad()); // −80 − 20
    expect(negative.reverseDcf).toBeNull();
    expect(hasNote(negative.notes, "FCF 가 0 이하라 reverseDcf")).toBe(true);

    const zero = run(financials([patch(GOOD_2025, { income: { operating_cash_flow: 50 } }), BASE_2024])); // 50 − 50
    expect(zero.reverseDcf).toBeNull();
    expect(zero.valuation.now.pFcf).toBeNull();

    const unknown = run(financials([patch(GOOD_2025, { income: { capex: null } }), BASE_2024]));
    expect(unknown.reverseDcf).toBeNull();
    expect(hasNote(unknown.notes, "FCF 를 계산할 자료")).toBe(true);
  });

  it("장기부채·현금 자료가 없으면 시가총액에 맞춰 계산하고 알려요", () => {
    const out = run(financials([patch(GOOD_2025, { balance: { long_term_debt: null } }), BASE_2024]), { marketCapMillions: 2_050 });
    expect(out.reverseDcf!.impliedGrowth10).toBe(0.025);
    expect(out.reverseDcf!.assumptions).toContain("시가총액 2050백만");
    expect(hasNote(out.notes, "시가총액에 맞춰 계산했어요")).toBe(true);
  });

  it("성장률이 계산 범위를 벗어나면 그 값만 null 이에요", () => {
    const out = run(good(), { marketCapMillions: 1e9 });
    expect(out.reverseDcf).toMatchObject({ impliedGrowth8: null, impliedGrowth10: null });
    expect(hasNote(out.notes, "100% 넘게 자라야")).toBe(true);
  });
});

describe("업종과 통화", () => {
  it("SIC 6000~6799 만 금융·보험·부동산으로 봐요", () => {
    expect(["6000", "6211", "6331", "6798", "6799"].every(isFinancialSic)).toBe(true);
    expect(["5999", "6800", "3674", "0100", "", "abc"].some(isFinancialSic)).toBe(false);
    expect(isFinancialSic(null)).toBe(false);
  });

  it("업종 코드를 모르면 일반 기업으로 계산하고 알려요", () => {
    const out = run(good(), { sic: null });
    expect(out.altmanZ).not.toBeNull();
    expect(out.piotroski.available).toBe(9);
    expect(hasNote(out.notes, "업종 코드(SIC)를 몰라")).toBe(true);
  });

  it("재무제표 통화가 달러가 아니면 시가총액과 통화가 맞는지 확인하라고 알려요", () => {
    expect(hasNote(run(good({ currency: "TWD" })).notes, "재무제표 통화가 TWD")).toBe(true);
    expect(hasNote(run(good()).notes, "재무제표 통화가")).toBe(false);
  });
});
