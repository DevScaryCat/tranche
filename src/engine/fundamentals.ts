// SEC 재무제표(최대 12개 회계연도)로 재무 체력·주주 환원·밸류에이션 신호를 계산해요.
// 좋은 회사가 싸진 것인지, 싼 데 이유가 있는 회사(밸류 트랩)인지 AI 가 가려 보는 데 쓰는 참고 자료예요.
// 전부 공시 숫자로 계산해요. 자료가 없으면 지어내지 않고 null 로 둔 뒤 notes 에 이유를 적어요.
// 단위: 비율·배수는 소수 넷째 자리까지(0.05 = 5%, 12.5 = 12.5배), 금액은 백만 단위(재무제표 통화) 소수 첫째 자리까지.

import type { FinRow, SecFinancials } from "../data/sec";
import { roundTo } from "../util";

export interface FundamentalsInput {
  /** SEC 재무제표. long(장기 재무)이 있어야 해요 */
  fin: SecFinancials;
  /** 현재가 */
  price: number;
  /** 현재 시가총액 (백만, 재무제표 통화). 모르면 null */
  marketCapMillions: number | null;
  /** 일별 종가, 오래된 날짜가 먼저. 과거 회계연도 말 주가를 찾는 데 써요 */
  closes: { date: string; close: number }[];
  /** SEC SIC 코드. 6000~6799(금융·보험·부동산)면 일부 지표를 계산하지 않아요 */
  sic: string | null;
}

export interface GrowthYear {
  /** 회계연도 말일 */
  end: string;
  revenue: number | null;
  netIncome: number | null;
  /** 잉여현금흐름 = 영업현금흐름 − 설비투자 */
  fcf: number | null;
}

export interface GrowthSignals {
  /** 매출 연평균 성장률: N년 전 회계연도 → 최근 회계연도 */
  revenueCagr3y: number | null;
  revenueCagr5y: number | null;
  revenueCagr10y: number | null;
  /** 최근 회계연도부터 최대 10년 (최신이 먼저) */
  years: GrowthYear[];
  /** years 중 순이익이 흑자인 해 수 */
  positiveNetIncomeYears: number;
  /** years 중 순이익 자료가 있는 해 수 */
  netIncomeYears: number;
  /** years 중 FCF 가 흑자인 해 수 */
  positiveFcfYears: number;
  /** years 중 FCF 자료가 있는 해 수 */
  fcfYears: number;
}

/** 최근 회계연도 값과 최근 5개 회계연도 평균 */
export interface TrendMetric {
  latest: number | null;
  /** 자료가 있는 해가 2년 미만이면 null */
  avg5y: number | null;
  /** 평균에 들어간 회계연도 수 (최대 5) */
  years: number;
}

export interface ProfitabilitySignals {
  grossMargin: TrendMetric;
  operatingMargin: TrendMetric;
  netMargin: TrendMetric;
  /** 순이익 ÷ 회계연도 말 자기자본. 자기자본이 0 이하면 null */
  roe: TrendMetric;
  /** 순이익 ÷ 회계연도 말 자산 총계 */
  roa: TrendMetric;
  /**
   * 투하자본이익률 근사값 = 영업이익 × (1 − 유효세율) ÷ (자기자본 + 장기부채 − 현금 − 단기투자).
   * 유효세율을 모르거나 0~50% 밖이면 21%를 쓰고, 분모가 0 이하면 null 이에요.
   */
  roic: TrendMetric;
}

export interface BalanceSignals {
  /** 재무상태표 기준일 (가장 최근 분기 말, 없으면 최근 회계연도 말) */
  asOf: string | null;
  /** 현금 + 단기투자 − 장기부채. 음수면 순부채예요 (단기 차입금은 빠져 있어요) */
  netCash: number | null;
  /** 장기부채 ÷ 자기자본 */
  debtToEquity: number | null;
  /** 유동자산 ÷ 유동부채 */
  currentRatio: number | null;
  /** 최근 회계연도 영업이익 ÷ 이자비용 */
  interestCoverage: number | null;
}

export interface ShareholderSignals {
  /** 희석 주식 수 변화 (양수 = 희석, 음수 = 자사주 소각 등으로 감소) */
  dilutedSharesChange3y: number | null;
  dilutedSharesChange5y: number | null;
  /** 최근 3개 회계연도 자사주 매입 합계 */
  buybacks3y: number | null;
  /** 최근 3개 회계연도 배당 지급 합계 */
  dividends3y: number | null;
  /** 같은 3개 회계연도의 FCF 합계 */
  fcf3y: number | null;
  /** (자사주 매입 + 배당) ÷ FCF. FCF 합계가 0 이하면 null */
  payoutToFcf3y: number | null;
  /** 최근 회계연도 주식 보상 비용 ÷ 매출 */
  stockCompToRevenue: number | null;
}

export interface PiotroskiSignals {
  /** 통과한 항목 수 */
  score: number;
  /** 계산할 수 있었던 항목 수 (최대 9) */
  available: number;
  /** 최근 회계연도를 직전 회계연도와 비교해요. null 은 자료가 없어 계산하지 못한 항목이에요 */
  components: {
    positiveNetIncome: boolean | null;
    positiveOperatingCashFlow: boolean | null;
    /** 순이익 ÷ 자산 총계가 직전 해보다 높아요 */
    roaImproved: boolean | null;
    /** 영업현금흐름이 순이익보다 커요 (이익의 질) */
    cashFlowExceedsNetIncome: boolean | null;
    /** 장기부채 ÷ 자산 총계가 낮아졌어요 (두 해 모두 장기부채가 0 이어도 통과) */
    lowerLeverage: boolean | null;
    /** 금융·보험·부동산 업종은 null */
    higherCurrentRatio: boolean | null;
    /** 희석 주식 수가 늘지 않았어요 */
    noDilution: boolean | null;
    /** 금융·보험·부동산 업종은 null */
    higherGrossMargin: boolean | null;
    /** 매출 ÷ 자산 총계가 높아졌어요 */
    higherAssetTurnover: boolean | null;
  };
}

export type AltmanZone = "safe" | "grey" | "distress";

export interface AltmanSignals {
  /** 1.2·운전자본/자산 + 1.4·이익잉여금/자산 + 3.3·영업이익/자산 + 0.6·시가총액/부채 + 1.0·매출/자산 */
  z: number;
  /** safe: 2.99 초과, grey: 1.81~2.99, distress: 1.81 미만 */
  zone: AltmanZone;
  /** 재무상태표 기준일 */
  asOf: string;
  workingCapitalToAssets: number;
  retainedEarningsToAssets: number;
  ebitToAssets: number;
  marketCapToLiabilities: number;
  salesToAssets: number;
}

/** 배수 하나의 지금 값과 과거 회계연도 말 값들의 분포 */
export interface MultipleRange {
  now: number | null;
  min: number | null;
  median: number | null;
  max: number | null;
  /** 과거 회계연도 중 지금보다 낮았던 해의 비율 (0.1 = 과거 대부분보다 싸요). now 나 과거 값이 없으면 null */
  percentile: number | null;
  /** 분포에 들어간 과거 회계연도 수 */
  years: number;
}

export interface ValuationSignals {
  now: {
    /** 시가총액 ÷ 순이익. 적자면 null */
    pe: number | null;
    /** 시가총액 ÷ 매출 */
    ps: number | null;
    /** 시가총액 ÷ 가장 최근 자기자본 */
    pb: number | null;
    /** 시가총액 ÷ 최근 회계연도 FCF. FCF 가 0 이하면 null */
    pFcf: number | null;
    /** 최근 회계연도 FCF ÷ 시가총액 (음수일 수 있어요) */
    fcfYield: number | null;
    /** (시가총액 + 장기부채 − 현금 − 단기투자) ÷ 영업이익 */
    evEbit: number | null;
    /** 순이익·매출·영업이익의 기준: 최근 12개월(ttm) 또는 최근 회계연도(fiscal_year) */
    basis: "ttm" | "fiscal_year";
    /** 그 기간의 말일 */
    asOf: string;
  };
  /**
   * 과거 회계연도 말의 같은 배수와 비교한 위치.
   * 그때 시가총액은 지금 시가총액 × (그때 주가 ÷ 지금 주가) × (그때 주식 수 ÷ 지금 주식 수)로 추정해요.
   */
  history: { pe: MultipleRange; ps: MultipleRange; pb: MultipleRange };
}

export interface ReverseDcfSignals {
  /** 할인율 8%일 때 지금 가격이 정당해지는 10년 FCF 연 성장률. 계산 범위(−50%~+100%) 밖이면 null */
  impliedGrowth8: number | null;
  /** 할인율 10%일 때 */
  impliedGrowth10: number | null;
  /** 계산에 쓴 가정 (한국어) */
  assumptions: string;
}

export interface FundamentalSignals {
  growth: GrowthSignals;
  profitability: ProfitabilitySignals;
  balance: BalanceSignals;
  shareholders: ShareholderSignals;
  piotroski: PiotroskiSignals;
  /** 금융·보험·부동산 업종이거나 자료가 모자라면 null */
  altmanZ: AltmanSignals | null;
  valuation: ValuationSignals;
  /** 최근 회계연도 FCF 가 0 이하이거나 시가총액을 모르면 null */
  reverseDcf: ReverseDcfSignals | null;
  /** 빠진 자료, 업종 때문에 건너뛴 지표, 근사 계산 같은 주의할 점 */
  notes: string[];
}

const DAY_MS = 86_400_000;
const YEAR_DAYS = 365.25;
/** 유효세율을 모를 때 쓰는 세율 (미국 연방 법인세율) */
export const DEFAULT_TAX_RATE = 0.21;
/** reverseDcf 가정 */
export const TERMINAL_GROWTH = 0.025;
const DCF_YEARS = 10;
const DCF_GROWTH_MIN = -0.5;
const DCF_GROWTH_MAX = 1.0;
/** 회계연도 말 주가로 쓸 수 있는 종가는 결산일 전 이 날 수 안에 있어야 해요 */
const CLOSE_MAX_GAP_DAYS = 10;

/** 한 회계연도의 숫자 (금액은 백만). 없는 값은 null */
interface Year {
  end: string;
  day: number;
  revenue: number | null;
  grossProfit: number | null;
  /** 영업이익. 공시에 없으면 세전이익 + 이자비용 (금융업 제외) */
  ebit: number | null;
  netIncome: number | null;
  ocf: number | null;
  capex: number | null;
  fcf: number | null;
  /** 주식 수 (백만). 보통 희석 가중평균 주식 수이고, 그게 없는 회사는 회계연도 말 발행 주식 수예요 (한 회사 안에서는 한 가지만 써요) */
  shares: number | null;
  interest: number | null;
  /** 0~50% 사이일 때만 */
  taxRate: number | null;
  stockComp: number | null;
  buybacks: number | null;
  dividends: number | null;
  bal: Snapshot;
  balRow: FinRow | null;
}

/** 한 시점의 재무상태표 */
interface Snapshot {
  end: string | null;
  cash: number | null;
  /** 단기투자. 공시에 없으면 0 으로 봐요 (현금을 적게 잡는 쪽) */
  investments: number;
  /** 단기투자 항목이 공시에 있었는지 */
  hasInvestments: boolean;
  debt: number | null;
  equity: number | null;
  assets: number | null;
  liabilities: number | null;
  currentAssets: number | null;
  currentLiabilities: number | null;
  retained: number | null;
  sharesOutstanding: number | null;
}

class Notes {
  private readonly seen = new Set<string>();
  add(text: string): void {
    this.seen.add(text);
  }
  list(): string[] {
    return [...this.seen];
  }
}

/** SIC 6000~6799: 은행·증권·보험·부동산(리츠 포함) */
export function isFinancialSic(sic: string | null): boolean {
  if (!sic) return false;
  const n = Number(String(sic).trim());
  return Number.isInteger(n) && n >= 6000 && n <= 6799;
}

export function altmanZone(z: number): AltmanZone {
  if (z > 2.99) return "safe";
  if (z < 1.81) return "distress";
  return "grey";
}

/**
 * 장기 재무제표로 신호를 계산해요. fin.long 이 없거나 회계연도가 2개 미만이면 null.
 * 던지지 않아요: 일부 자료가 없으면 그 지표만 null 이 되고 notes 에 이유가 남아요.
 */
export function computeFundamentals(input: FundamentalsInput): FundamentalSignals | null {
  try {
    const long = input?.fin?.long;
    if (!long || !Array.isArray(long.annual)) return null;
    const notes = new Notes();
    const financial = isFinancialSic(input.sic);
    const { years, useOutstanding } = buildYears(input.fin, financial, notes);
    if (years.length < 2) return null;

    const marketCap = positive(input.marketCapMillions);
    const price = positive(input.price);
    const latest = years[0]!;
    const snapshot = latestSnapshot(input.fin, latest, notes);
    const ttm = ttmOf(input.fin, latest);
    const sharesNow = currentShares(input.fin, latest, snapshot, useOutstanding);

    if (financial) {
      notes.add(
        `금융·보험·부동산 업종(SIC ${input.sic})이라 altmanZ 와 Piotroski 의 유동비율·매출총이익률 항목은 계산하지 않았어요. 영업현금흐름에 고객 자금·보험 부채 변동이 섞여 있어 FCF 로 만든 값(FCF 수익률, reverseDcf)과 EV 는 조심해서 보세요`,
      );
    } else if (!input.sic) notes.add("업종 코드(SIC)를 몰라 일반 기업 기준으로 계산했어요");
    if (input.fin.currency && input.fin.currency !== "USD") {
      notes.add(`재무제표 통화가 ${input.fin.currency} 예요. 시가총액이 같은 통화가 아니면 valuation·altmanZ·reverseDcf 는 맞지 않아요`);
    }
    if (marketCap === null) notes.add("시가총액을 몰라 valuation·altmanZ·reverseDcf 를 계산하지 못했어요");
    historyNotes(years, notes);
    missingNotes(latest, snapshot, financial, notes);
    staleNote(input.closes, snapshot.end ?? latest.end, notes);

    const fallback = emptySignals(latest.end);
    const signals: FundamentalSignals = {
      growth: section("growth", notes, fallback.growth, () => growth(years)),
      profitability: section("profitability", notes, fallback.profitability, () => profitability(years, notes)),
      balance: section("balance", notes, fallback.balance, () => balance(latest, snapshot, notes)),
      shareholders: section("shareholders", notes, fallback.shareholders, () => shareholders(years, notes)),
      piotroski: section("piotroski", notes, fallback.piotroski, () => piotroski(years, financial, notes)),
      altmanZ: section("altmanZ", notes, null, () => altman(latest, snapshot, ttm, marketCap, financial, notes)),
      valuation: section("valuation", notes, fallback.valuation, () =>
        valuation(input.closes, years, snapshot, ttm, marketCap, price, sharesNow, notes),
      ),
      reverseDcf: section("reverseDcf", notes, null, () => reverseDcf(latest, snapshot, marketCap, notes)),
      notes: [],
    };
    signals.notes = notes.list();
    return signals;
  } catch {
    // 여기까지 오면 입력 자체가 망가진 거예요. 호출한 쪽(자료 모으기)을 멈추지 않도록 null 로 답해요.
    return null;
  }
}

/** 한 부분의 계산이 실패해도 나머지는 살려요. */
function section<T>(name: string, notes: Notes, fallback: T, compute: () => T): T {
  try {
    return compute();
  } catch {
    notes.add(`${name} 계산 중 오류가 나서 건너뛰었어요`);
    return fallback;
  }
}

function emptySignals(asOf: string): Omit<FundamentalSignals, "altmanZ" | "reverseDcf" | "notes"> {
  const trend = (): TrendMetric => ({ latest: null, avg5y: null, years: 0 });
  const range = (): MultipleRange => ({ now: null, min: null, median: null, max: null, percentile: null, years: 0 });
  return {
    growth: {
      revenueCagr3y: null,
      revenueCagr5y: null,
      revenueCagr10y: null,
      years: [],
      positiveNetIncomeYears: 0,
      netIncomeYears: 0,
      positiveFcfYears: 0,
      fcfYears: 0,
    },
    profitability: { grossMargin: trend(), operatingMargin: trend(), netMargin: trend(), roe: trend(), roa: trend(), roic: trend() },
    balance: { asOf: null, netCash: null, debtToEquity: null, currentRatio: null, interestCoverage: null },
    shareholders: {
      dilutedSharesChange3y: null,
      dilutedSharesChange5y: null,
      buybacks3y: null,
      dividends3y: null,
      fcf3y: null,
      payoutToFcf3y: null,
      stockCompToRevenue: null,
    },
    piotroski: {
      score: 0,
      available: 0,
      components: {
        positiveNetIncome: null,
        positiveOperatingCashFlow: null,
        roaImproved: null,
        cashFlowExceedsNetIncome: null,
        lowerLeverage: null,
        higherCurrentRatio: null,
        noDilution: null,
        higherGrossMargin: null,
        higherAssetTurnover: null,
      },
    },
    valuation: {
      now: { pe: null, ps: null, pb: null, pFcf: null, fcfYield: null, evEbit: null, basis: "fiscal_year", asOf },
      history: { pe: range(), ps: range(), pb: range() },
    },
  };
}

// ── 입력 정리 ───────────────────────────────────────────

function value(row: FinRow | null | undefined, key: string): number | null {
  const v = row?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function positive(x: number | null | undefined): number | null {
  return typeof x === "number" && Number.isFinite(x) && x > 0 ? x : null;
}

function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

const validRow = (r: FinRow | null | undefined): r is FinRow =>
  Boolean(r) && typeof r!.end === "string" && Number.isFinite(dayNumber(r!.end));

function ratio(x: number | null): number | null {
  return x === null || !Number.isFinite(x) ? null : roundTo(x, 4);
}

function money(x: number | null): number | null {
  return x === null || !Number.isFinite(x) ? null : roundTo(x, 1);
}

/** a ÷ b. 둘 중 하나라도 없거나 분모가 0 이하면 null (분모가 음수인 비율은 뜻이 없어요) */
function over(a: number | null, b: number | null): number | null {
  return a === null || b === null || !(b > 0) ? null : a / b;
}

function snapshotOf(row: FinRow | null | undefined, notes: Notes): Snapshot {
  const assets = value(row, "total_assets");
  let liabilities = value(row, "total_liabilities");
  if (liabilities === null && assets !== null) {
    const equityAll = value(row, "total_equity") ?? value(row, "equity");
    if (equityAll !== null) {
      liabilities = assets - equityAll;
      notes.add("부채 총계가 공시되지 않은 시점은 자산 총계 − 자본 총계로 계산했어요");
    }
  }
  return {
    end: validRow(row) ? row.end : null,
    cash: value(row, "cash"),
    investments: value(row, "short_term_investments") ?? 0,
    hasInvestments: value(row, "short_term_investments") !== null,
    debt: value(row, "long_term_debt"),
    equity: value(row, "equity"),
    assets,
    liabilities,
    currentAssets: value(row, "current_assets"),
    currentLiabilities: value(row, "current_liabilities"),
    retained: value(row, "retained_earnings"),
    sharesOutstanding: positive(value(row, "shares_outstanding")),
  };
}

/** 회계연도별 숫자 (최신이 먼저). 재무상태표는 같은 결산일의 것을 붙여요. */
function buildYears(fin: SecFinancials, financial: boolean, notes: Notes): { years: Year[]; useOutstanding: boolean } {
  const long = fin.long!;
  const balances = (Array.isArray(long.balanceAnnual) ? long.balanceAnnual : []).filter(validRow);
  const rows = long.annual.filter(validRow).sort((a, b) => b.end.localeCompare(a.end));
  const balanceFor = (row: FinRow): FinRow | null =>
    balances.find((b) => b.end === row.end) ?? balances.find((b) => Math.abs(dayNumber(b.end) - dayNumber(row.end)) <= 7) ?? null;
  // 주식 수 기준: 최근 회계연도에 희석 주식 수가 있으면 그걸로, 없으면 회계연도 말 발행 주식 수로 통일해요.
  const newest = rows[0];
  const useOutstanding =
    newest !== undefined &&
    positive(value(newest, "diluted_shares")) === null &&
    positive(value(balanceFor(newest), "shares_outstanding")) !== null;
  if (useOutstanding) notes.add("희석 주식 수 공시가 없어 주식 수 변화와 과거 시가총액 추정에 회계연도 말 발행 주식 수를 썼어요");
  const years: Year[] = [];
  for (const row of rows) {
    const day = dayNumber(row.end);
    if (years.some((y) => Math.abs(y.day - day) < 200)) continue; // 같은 회계연도가 두 번 들어오면 최신 것만
    const balRow = balanceFor(row);

    const revenue = value(row, "revenue");
    let grossProfit = value(row, "gross_profit");
    const cost = value(row, "cost_of_revenue");
    if (grossProfit === null && revenue !== null && cost !== null) {
      grossProfit = revenue - cost;
      notes.add("매출총이익이 공시되지 않은 해는 매출 − 매출원가로 계산했어요");
    }
    const pretax = value(row, "pretax_income");
    const tax = value(row, "income_tax");
    const interest = value(row, "interest_expense");
    let ebit = value(row, "operating_income");
    if (ebit === null && !financial && pretax !== null && interest !== null) {
      ebit = pretax + interest;
      notes.add("영업이익이 공시되지 않은 해는 세전이익 + 이자비용으로 대신했어요 (영업외 손익이 섞여 있어요)");
    }
    const rate = pretax !== null && tax !== null && pretax > 0 ? tax / pretax : null;
    const ocf = value(row, "operating_cash_flow");
    const capexRaw = value(row, "capex");
    const capex = capexRaw === null ? null : Math.abs(capexRaw);
    years.push({
      end: row.end,
      day,
      revenue,
      grossProfit,
      ebit,
      netIncome: value(row, "net_income"),
      ocf,
      capex,
      fcf: ocf !== null && capex !== null ? ocf - capex : null,
      shares: positive(value(useOutstanding ? balRow : row, useOutstanding ? "shares_outstanding" : "diluted_shares")),
      interest,
      taxRate: rate !== null && rate >= 0 && rate <= 0.5 ? rate : null,
      stockComp: value(row, "stock_comp"),
      buybacks: value(row, "buybacks"),
      dividends: value(row, "dividends_paid"),
      bal: snapshotOf(balRow, notes),
      balRow,
    });
    if (row.split_factor !== undefined) notes.add("주식 분할을 반영해 옛 회계연도의 주식 수를 지금 기준으로 맞췄어요");
  }
  return { years, useOutstanding };
}

/** 가장 최근 재무상태표: 최근 회계연도 말보다 새 분기 자료가 있으면 그걸 써요. */
function latestSnapshot(fin: SecFinancials, latest: Year, notes: Notes): Snapshot {
  const short = (Array.isArray(fin.balance) ? fin.balance : []).filter(validRow)[0] ?? null;
  const full = validRow(fin.long?.balanceLatest) ? fin.long!.balanceLatest! : null;
  let end = latest.end;
  for (const row of [short, full]) if (row && row.end > end) end = row.end;
  // 같은 날짜의 표를 합쳐요: 추가 항목(유동자산 등)은 balanceLatest 에, 기본 항목은 balance[0] 에 있어요.
  const merged: FinRow = { period: "", end };
  let found = false;
  for (const row of [end === latest.end ? latest.balRow : null, full, short]) {
    if (!row || (row.end !== end && row !== latest.balRow)) continue;
    found = true;
    for (const [key, v] of Object.entries(row)) if (typeof v === "number") merged[key] = v;
  }
  return found ? snapshotOf(merged, notes) : latest.bal;
}

interface Ttm {
  end: string;
  revenue: number | null;
  ebit: number | null;
  netIncome: number | null;
}

/** 최근 12개월 숫자. 최근 회계연도보다 앞선 날짜면(자료가 꼬인 경우) 쓰지 않아요. */
function ttmOf(fin: SecFinancials, latest: Year): Ttm | null {
  const row = fin.long?.ttm;
  if (!validRow(row) || dayNumber(row.end) < latest.day) return null;
  const ttm = { end: row.end, revenue: value(row, "revenue"), ebit: value(row, "operating_income"), netIncome: value(row, "net_income") };
  return ttm.revenue === null && ttm.netIncome === null ? null : ttm;
}

/** N년 전 회계연도 (결산일이 45일 안으로 맞는 해) */
function yearsBefore(years: Year[], n: number): Year | null {
  const target = years[0]!.day - Math.round(YEAR_DAYS * n);
  return years.find((y) => Math.abs(y.day - target) <= 45) ?? null;
}

/** 최근 5개 회계연도 (중간에 빠진 해가 있어도 기간은 5년을 넘기지 않아요) */
function lastFive(years: Year[]): Year[] {
  return years.filter((y) => years[0]!.day - y.day <= YEAR_DAYS * 4 + 45).slice(0, 5);
}

/**
 * 주식 수가 한 해 만에 1.5배 넘게 달라진 가장 최근 회계연도의 위치 (없으면 -1).
 * 상장 직후·대규모 발행·합병이거나, 공시에서 찾아내지 못한 주식 분할이에요. 그 앞 해는 주식 수 기준이 다를 수 있어요.
 */
function shareJumpIndex(years: Year[]): number {
  for (let i = 0; i + 1 < years.length; i++) {
    const a = years[i]!.shares;
    const b = years[i + 1]!.shares;
    if (a === null || b === null) continue;
    if (a / b > 1.5 || b / a > 1.5) return i;
  }
  return -1;
}

function historyNotes(years: Year[], notes: Notes): void {
  const n = years.length;
  if (n < 4) notes.add(`회계연도 자료가 ${n}년치뿐이라 3년·5년·10년 지표는 계산하지 못했어요`);
  else if (n < 6) notes.add(`회계연도 자료가 ${n}년치뿐이라 5년·10년 지표는 계산하지 못했어요`);
  else if (n < 11) notes.add(`회계연도 자료가 ${n}년치라 10년 매출 성장률은 계산하지 못했어요`);
  for (let i = 1; i < years.length; i++) {
    if (years[i - 1]!.day - years[i]!.day > 400) {
      notes.add(`${years[i]!.end} 과 ${years[i - 1]!.end} 사이 회계연도 자료가 빠져 있어요`);
    }
  }
  const jump = shareJumpIndex(years);
  if (jump >= 0) {
    notes.add(
      `${years[jump]!.end} 회계연도에 주식 수가 한 해 만에 1.5배 넘게 달라졌어요 (상장·대규모 발행·합병이거나 반영되지 않은 주식 분할). 그 앞 해와 비교한 주식 수 변화는 조심해서 보세요. 그 앞 회계연도는 valuation.history 에서 뺐어요`,
    );
  }
}

function missingNotes(latest: Year, snapshot: Snapshot, financial: boolean, notes: Notes): void {
  const missing: string[] = [];
  const check = (v: number | null, name: string) => {
    if (v === null) missing.push(name);
  };
  check(latest.revenue, "매출");
  if (!financial) check(latest.grossProfit, "매출총이익");
  check(latest.ebit, "영업이익");
  check(latest.netIncome, "순이익");
  check(latest.ocf, "영업현금흐름");
  check(latest.capex, "설비투자");
  check(latest.interest, "이자비용");
  check(latest.shares, "주식 수");
  check(latest.stockComp, "주식 보상");
  check(snapshot.cash, "현금");
  check(snapshot.debt, "장기부채");
  check(snapshot.equity, "자기자본");
  check(snapshot.assets, "자산 총계");
  check(snapshot.liabilities, "부채 총계");
  if (!financial) {
    check(snapshot.currentAssets, "유동자산");
    check(snapshot.currentLiabilities, "유동부채");
    check(snapshot.retained, "이익잉여금");
  }
  if (missing.length > 0) notes.add(`최근 공시에 없는 항목: ${missing.join(", ")}. 이 숫자가 필요한 지표는 null 이에요`);
  if (snapshot.equity !== null && snapshot.equity <= 0) {
    notes.add(`가장 최근 재무상태표(${snapshot.end ?? latest.end})의 자기자본이 0 이하라 PBR 과 부채비율(debtToEquity)은 계산하지 않았어요`);
  }
  if (latest.bal.equity !== null && latest.bal.equity <= 0) notes.add("최근 회계연도 말 자기자본이 0 이하라 그 해 ROE 는 계산하지 않았어요");
}

/** 주가 자료의 마지막 날보다 재무 자료가 많이 오래됐으면 알려요 (연 1회만 공시하는 외국 기업 등). */
function staleNote(closes: FundamentalsInput["closes"], asOf: string, notes: Notes): void {
  if (!Array.isArray(closes) || closes.length === 0) return;
  let last = "";
  for (const c of closes) if (c && typeof c.date === "string" && c.date > last) last = c.date;
  const gap = dayNumber(last) - dayNumber(asOf);
  if (Number.isFinite(gap) && gap > 270) notes.add(`가장 최근 재무 자료가 ${asOf} 기준이라 ${Math.round(gap / 30)}개월쯤 지났어요`);
}

// ── 성장 ────────────────────────────────────────────────

function growth(years: Year[]): GrowthSignals {
  const latest = years[0]!;
  const cagr = (n: number): number | null => {
    const past = yearsBefore(years, n);
    if (!past || latest.revenue === null || past.revenue === null || latest.revenue <= 0 || past.revenue <= 0) return null;
    return ratio((latest.revenue / past.revenue) ** (1 / n) - 1);
  };
  const list = years.slice(0, 10);
  const netIncomes = list.map((y) => y.netIncome).filter((v): v is number => v !== null);
  const fcfs = list.map((y) => y.fcf).filter((v): v is number => v !== null);
  return {
    revenueCagr3y: cagr(3),
    revenueCagr5y: cagr(5),
    revenueCagr10y: cagr(10),
    years: list.map((y) => ({ end: y.end, revenue: money(y.revenue), netIncome: money(y.netIncome), fcf: money(y.fcf) })),
    positiveNetIncomeYears: netIncomes.filter((v) => v > 0).length,
    netIncomeYears: netIncomes.length,
    positiveFcfYears: fcfs.filter((v) => v > 0).length,
    fcfYears: fcfs.length,
  };
}

// ── 수익성 ──────────────────────────────────────────────

function trend(years: Year[], metric: (y: Year) => number | null): TrendMetric {
  const values = lastFive(years)
    .map(metric)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avg = values.length >= 2 ? values.reduce((a, b) => a + b, 0) / values.length : null;
  return { latest: ratio(metric(years[0]!)), avg5y: ratio(avg), years: values.length };
}

function investedCapital(bal: Snapshot): number | null {
  if (bal.equity === null || bal.debt === null || bal.cash === null) return null;
  const capital = bal.equity + bal.debt - bal.cash - bal.investments;
  return capital > 0 ? capital : null;
}

function roicOf(y: Year): number | null {
  const capital = investedCapital(y.bal);
  if (y.ebit === null || capital === null) return null;
  return (y.ebit * (1 - (y.taxRate ?? DEFAULT_TAX_RATE))) / capital;
}

function profitability(years: Year[], notes: Notes): ProfitabilitySignals {
  const latest = years[0]!;
  const b = latest.bal;
  if (latest.ebit !== null && b.equity !== null && b.debt !== null && b.cash !== null && investedCapital(b) === null) {
    notes.add("투하자본(자기자본 + 장기부채 − 현금·단기투자)이 0 이하라 최근 회계연도 ROIC 는 계산하지 않았어요");
  }
  if (roicOf(latest) !== null && latest.taxRate === null) {
    notes.add(`최근 회계연도의 유효세율을 구할 수 없어(세전 적자 등) ROIC 에 세율 ${DEFAULT_TAX_RATE * 100}%를 썼어요`);
  }
  const roe = over(latest.netIncome, b.equity);
  if (roe !== null && Math.abs(roe) > 1) {
    notes.add("최근 회계연도 말 자기자본이 순이익(손실)보다 작아 ROE 가 100%를 넘어요. 자본이 얇은 회사의 ROE 는 크게 튀어요");
  }
  return {
    grossMargin: trend(years, (y) => over(y.grossProfit, y.revenue)),
    operatingMargin: trend(years, (y) => over(y.ebit, y.revenue)),
    netMargin: trend(years, (y) => over(y.netIncome, y.revenue)),
    roe: trend(years, (y) => over(y.netIncome, y.bal.equity)),
    roa: trend(years, (y) => over(y.netIncome, y.bal.assets)),
    roic: trend(years, roicOf),
  };
}

// ── 재무 안정성 ─────────────────────────────────────────

function netCashOf(bal: Snapshot): number | null {
  return bal.cash === null || bal.debt === null ? null : bal.cash + bal.investments - bal.debt;
}

function balance(latest: Year, snapshot: Snapshot, notes: Notes): BalanceSignals {
  const coverage = latest.ebit !== null && latest.interest !== null && latest.interest > 0 ? latest.ebit / latest.interest : null;
  if (latest.interest !== null && latest.interest <= 0) notes.add("최근 회계연도 이자비용이 0 이하라 이자보상배율은 계산하지 않았어요");
  if (!snapshot.hasInvestments && netCashOf(snapshot) !== null) {
    notes.add(
      "가장 최근 재무상태표에 단기투자 항목이 없어 0 으로 보고 순현금(netCash)을 계산했어요. 회사가 흔치 않은 이름으로 공시하면 현금이 실제보다 적게 잡혀요",
    );
  }
  return {
    asOf: snapshot.end,
    netCash: money(netCashOf(snapshot)),
    debtToEquity: ratio(over(snapshot.debt, snapshot.equity)),
    currentRatio: ratio(over(snapshot.currentAssets, snapshot.currentLiabilities)),
    interestCoverage: ratio(coverage),
  };
}

// ── 주주 환원 ───────────────────────────────────────────

function shareholders(years: Year[], notes: Notes): ShareholderSignals {
  const latest = years[0]!;
  const change = (n: number): number | null => {
    const past = yearsBefore(years, n);
    if (!past || latest.shares === null || past.shares === null) return null;
    return ratio(latest.shares / past.shares - 1);
  };
  const three = years.filter((y) => latest.day - y.day <= YEAR_DAYS * 2 + 45).slice(0, 3);
  /** 세 해 중 자료가 있는 해만 더해요. 한 해도 없으면 null (0 으로 지어내지 않아요) */
  const sum = (pick: (y: Year) => number | null): number | null => {
    const values = three.map(pick).filter((v): v is number => v !== null);
    return values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
  };
  const buybacks = sum((y) => (y.buybacks === null ? null : Math.abs(y.buybacks)));
  const dividends = sum((y) => (y.dividends === null ? null : Math.abs(y.dividends)));
  const fcfComplete = three.length === 3 && three.every((y) => y.fcf !== null);
  const fcf = fcfComplete ? sum((y) => y.fcf) : null;
  if (three.length < 3) notes.add("최근 3개 회계연도가 다 있지 않아 3년 주주 환원 합계는 있는 해만 더했어요");
  if (buybacks === null && dividends === null) notes.add("최근 3개 회계연도에 자사주 매입·배당 공시 숫자가 없어요");
  const paid = buybacks === null && dividends === null ? null : (buybacks ?? 0) + (dividends ?? 0);
  return {
    dilutedSharesChange3y: change(3),
    dilutedSharesChange5y: change(5),
    buybacks3y: money(buybacks),
    dividends3y: money(dividends),
    fcf3y: money(fcf),
    payoutToFcf3y: ratio(over(paid, fcf)),
    stockCompToRevenue: ratio(over(latest.stockComp, latest.revenue)),
  };
}

// ── Piotroski F-score ───────────────────────────────────

function piotroski(years: Year[], financial: boolean, notes: Notes): PiotroskiSignals {
  const cur = years[0]!;
  const prev = years.find((y) => cur.day - y.day >= 330 && cur.day - y.day <= 400) ?? null;
  if (!prev) notes.add("직전 회계연도 자료가 없어 Piotroski 의 전년 비교 항목은 계산하지 못했어요");
  const roa = (y: Year) => over(y.netIncome, y.bal.assets);
  const leverage = (y: Year) => over(y.bal.debt, y.bal.assets);
  const currentRatio = (y: Year) => over(y.bal.currentAssets, y.bal.currentLiabilities);
  const grossMargin = (y: Year) => over(y.grossProfit, y.revenue);
  const turnover = (y: Year) => over(y.revenue, y.bal.assets);
  const higher = (metric: (y: Year) => number | null): boolean | null => {
    if (!prev) return null;
    const a = metric(cur);
    const b = metric(prev);
    return a === null || b === null ? null : a > b;
  };
  const lowerLeverage = (): boolean | null => {
    if (!prev) return null;
    const a = leverage(cur);
    const b = leverage(prev);
    if (a === null || b === null) return null;
    return a < b || (a === 0 && b === 0);
  };
  const noDilution = (): boolean | null => {
    if (!prev || cur.shares === null || prev.shares === null) return null;
    return cur.shares <= prev.shares;
  };
  const components: PiotroskiSignals["components"] = {
    positiveNetIncome: cur.netIncome === null ? null : cur.netIncome > 0,
    positiveOperatingCashFlow: cur.ocf === null ? null : cur.ocf > 0,
    roaImproved: higher(roa),
    cashFlowExceedsNetIncome: cur.ocf === null || cur.netIncome === null ? null : cur.ocf > cur.netIncome,
    lowerLeverage: lowerLeverage(),
    higherCurrentRatio: financial ? null : higher(currentRatio),
    noDilution: noDilution(),
    higherGrossMargin: financial ? null : higher(grossMargin),
    higherAssetTurnover: higher(turnover),
  };
  const results = Object.values(components);
  return {
    score: results.filter((v) => v === true).length,
    available: results.filter((v) => v !== null).length,
    components,
  };
}

// ── Altman Z-score ──────────────────────────────────────

function altman(
  latest: Year,
  snapshot: Snapshot,
  ttm: Ttm | null,
  marketCap: number | null,
  financial: boolean,
  notes: Notes,
): AltmanSignals | null {
  if (financial || marketCap === null) return null; // 이유는 위에서 적었어요
  const complete = (b: Snapshot) =>
    b.assets !== null &&
    b.assets > 0 &&
    b.liabilities !== null &&
    b.liabilities > 0 &&
    b.currentAssets !== null &&
    b.currentLiabilities !== null &&
    b.retained !== null;
  // 재무상태표는 가장 최근 것을 쓰되, 항목이 모자라면 최근 회계연도 말 것으로 계산해요.
  const bal = complete(snapshot) ? snapshot : complete(latest.bal) ? latest.bal : null;
  // 매출·영업이익은 재무상태표와 같은 날 끝나는 최근 12개월 값이 있으면 그걸, 아니면 최근 회계연도 값을 써요.
  const aligned = ttm !== null && bal !== null && bal.end !== null && Math.abs(dayNumber(ttm.end) - dayNumber(bal.end)) <= 7;
  const sales = aligned && ttm.revenue !== null && ttm.ebit !== null ? ttm.revenue : latest.revenue;
  const ebit = aligned && ttm.revenue !== null && ttm.ebit !== null ? ttm.ebit : latest.ebit;
  if (!bal || sales === null || ebit === null) {
    notes.add("altmanZ 에 필요한 항목(유동자산·유동부채·이익잉여금·자산·부채·매출·영업이익)이 다 있지 않아 계산하지 못했어요");
    return null;
  }
  const assets = bal.assets!;
  const parts = {
    workingCapitalToAssets: (bal.currentAssets! - bal.currentLiabilities!) / assets,
    retainedEarningsToAssets: bal.retained! / assets,
    ebitToAssets: ebit / assets,
    marketCapToLiabilities: marketCap / bal.liabilities!,
    salesToAssets: sales / assets,
  };
  const z =
    1.2 * parts.workingCapitalToAssets +
    1.4 * parts.retainedEarningsToAssets +
    3.3 * parts.ebitToAssets +
    0.6 * parts.marketCapToLiabilities +
    1.0 * parts.salesToAssets;
  if (!Number.isFinite(z)) return null;
  return {
    z: roundTo(z, 4),
    zone: altmanZone(z),
    asOf: bal.end ?? latest.end,
    workingCapitalToAssets: roundTo(parts.workingCapitalToAssets, 4),
    retainedEarningsToAssets: roundTo(parts.retainedEarningsToAssets, 4),
    ebitToAssets: roundTo(parts.ebitToAssets, 4),
    marketCapToLiabilities: roundTo(parts.marketCapToLiabilities, 4),
    salesToAssets: roundTo(parts.salesToAssets, 4),
  };
}

// ── 밸류에이션 ──────────────────────────────────────────

function enterpriseValue(marketCap: number, bal: Snapshot): number | null {
  return bal.debt === null || bal.cash === null ? null : marketCap + bal.debt - bal.cash - bal.investments;
}

function valuation(
  rawCloses: FundamentalsInput["closes"],
  years: Year[],
  snapshot: Snapshot,
  ttm: Ttm | null,
  marketCap: number | null,
  price: number | null,
  sharesNow: number | null,
  notes: Notes,
): ValuationSignals {
  const latest = years[0]!;
  if (!ttm) notes.add("최근 12개월(TTM) 숫자를 만들지 못해 valuation.now 는 최근 회계연도 숫자로 계산했어요");
  const netIncome = ttm ? (ttm.netIncome ?? latest.netIncome) : latest.netIncome;
  const revenue = ttm ? (ttm.revenue ?? latest.revenue) : latest.revenue;
  const ebit = ttm ? (ttm.ebit ?? latest.ebit) : latest.ebit;
  const ev = marketCap === null ? null : enterpriseValue(marketCap, snapshot);

  const now: ValuationSignals["now"] = {
    pe: ratio(over(marketCap, netIncome)),
    ps: ratio(over(marketCap, revenue)),
    pb: ratio(over(marketCap, snapshot.equity)),
    pFcf: ratio(over(marketCap, latest.fcf)),
    fcfYield: ratio(marketCap === null || latest.fcf === null ? null : latest.fcf / marketCap),
    evEbit: ratio(ev !== null && ev > 0 ? over(ev, ebit) : null),
    basis: ttm ? "ttm" : "fiscal_year",
    asOf: ttm ? ttm.end : latest.end,
  };
  if (marketCap !== null) {
    if (netIncome !== null && netIncome <= 0) notes.add("순이익이 적자라 PER 은 계산하지 않았어요");
    if (ebit !== null && ebit <= 0) notes.add("영업이익이 적자라 EV/EBIT 는 계산하지 않았어요");
    if (ev !== null && ev <= 0) notes.add("현금이 시가총액과 부채를 합친 것보다 많아(EV 0 이하) EV/EBIT 는 계산하지 않았어요");
  }

  return { now, history: valuationHistory(rawCloses, years, now, marketCap, price, sharesNow, notes) };
}

/**
 * 지금 시가총액에 대응하는 주식 수. 최근 회계연도 뒤에 나온 분기 숫자가 있으면 그걸 써요
 * (회계연도 평균보다 지금 주식 수에 가까워요). 1.5배 넘게 다르면 주식 분할 전후 기준이 섞인 거라 회계연도 값을 써요.
 */
function currentShares(fin: SecFinancials, latest: Year, snapshot: Snapshot, useOutstanding: boolean): number | null {
  if (latest.shares === null) return null;
  let recent: number | null = null;
  if (useOutstanding) {
    recent = snapshot.end !== null && dayNumber(snapshot.end) > latest.day ? snapshot.sharesOutstanding : null;
  } else {
    const quarter = (Array.isArray(fin.quarterly) ? fin.quarterly : []).filter(validRow).sort((a, b) => b.end.localeCompare(a.end))[0];
    recent = quarter && dayNumber(quarter.end) > latest.day ? positive(value(quarter, "diluted_shares")) : null;
  }
  if (recent === null) return latest.shares;
  const change = recent / latest.shares;
  return change > 1.5 || change < 1 / 1.5 ? latest.shares : recent;
}

function valuationHistory(
  rawCloses: FundamentalsInput["closes"],
  years: Year[],
  now: ValuationSignals["now"],
  marketCap: number | null,
  price: number | null,
  shares: number | null,
  notes: Notes,
): ValuationSignals["history"] {
  const pe: number[] = [];
  const ps: number[] = [];
  const pb: number[] = [];
  const closes = cleanCloses(rawCloses);
  if (marketCap !== null) {
    if (price === null) notes.add("현재가를 몰라 valuation.history 를 계산하지 못했어요");
    else if (closes.length === 0) notes.add("과거 주가가 없어 valuation.history 를 계산하지 못했어요");
    else if (shares === null) notes.add("주식 수 공시가 없어 과거 시가총액을 추정하지 못했어요 (valuation.history 없음)");
  }
  if (marketCap !== null && price !== null && closes.length > 0 && shares !== null) {
    let uncovered = 0;
    // 주식 수 기준이 달라졌을 수 있는 해(shareJumpIndex)보다 앞선 회계연도는 쓰지 않아요.
    const jump = shareJumpIndex(years);
    const usable = jump >= 0 ? years.slice(0, jump + 1) : years;
    for (const y of usable) {
      const close = closeOnOrBefore(closes, y.end);
      if (close === null) {
        uncovered += 1;
        continue;
      }
      if (y.shares === null) continue;
      // 그때 시가총액 추정: 주가와 주식 수의 "비율"만 써서, 주식 종류가 여러 개여도(예: BRK.A/B) 단위에 영향받지 않아요.
      const cap = marketCap * (close / price) * (y.shares / shares);
      const add = (list: number[], base: number | null) => {
        const multiple = over(cap, base);
        if (multiple !== null && Number.isFinite(multiple)) list.push(multiple);
      };
      add(pe, y.netIncome);
      add(ps, y.revenue);
      add(pb, y.bal.equity);
    }
    if (uncovered > 0) notes.add(`주가 자료가 닿지 않는 회계연도 ${uncovered}개는 valuation.history 에서 뺐어요 (주가 자료 시작: ${closes[0]!.date})`);
  }
  return { pe: range(now.pe, pe), ps: range(now.ps, ps), pb: range(now.pb, pb) };
}

function range(now: number | null, values: number[]): MultipleRange {
  if (values.length === 0) return { now, min: null, median: null, max: null, percentile: null, years: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    now,
    min: roundTo(sorted[0]!, 4),
    median: roundTo(median, 4),
    max: roundTo(sorted.at(-1)!, 4),
    percentile: now === null ? null : roundTo(sorted.filter((v) => v < now).length / sorted.length, 4),
    years: sorted.length,
  };
}

function cleanCloses(closes: FundamentalsInput["closes"]): { date: string; close: number }[] {
  if (!Array.isArray(closes)) return [];
  const list = closes.filter((c) => c && typeof c.date === "string" && typeof c.close === "number" && Number.isFinite(c.close) && c.close > 0);
  for (let i = 1; i < list.length; i++) {
    if (list[i]!.date < list[i - 1]!.date) return [...list].sort((a, b) => a.date.localeCompare(b.date)); // 순서가 틀렸을 때만 정렬
  }
  return list;
}

/** day 또는 그 전의 마지막 종가. 자료가 그 날짜까지 닿지 않거나 너무 떨어져 있으면 null */
function closeOnOrBefore(closes: { date: string; close: number }[], day: string): number | null {
  let lo = 0;
  let hi = closes.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (closes[mid]!.date <= day) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const hit = closes[found]!;
  return dayNumber(day) - dayNumber(hit.date) <= CLOSE_MAX_GAP_DAYS ? hit.close : null;
}

// ── 역산 DCF ────────────────────────────────────────────

/** FCF 가 10년 동안 해마다 growth 씩 자라고 그 뒤로 TERMINAL_GROWTH 로 자랄 때의 현재가치 */
export function dcfValue(fcf: number, growth: number, discountRate: number): number {
  let cash = fcf;
  let total = 0;
  for (let t = 1; t <= DCF_YEARS; t++) {
    cash *= 1 + growth;
    total += cash / (1 + discountRate) ** t;
  }
  const terminal = (cash * (1 + TERMINAL_GROWTH)) / (discountRate - TERMINAL_GROWTH);
  return total + terminal / (1 + discountRate) ** DCF_YEARS;
}

/** 현재가치가 target 과 같아지는 성장률을 이분법으로 찾아요. −50%~+100% 밖이면 null */
export function impliedGrowth(fcf: number, target: number, discountRate: number): number | null {
  if (!(fcf > 0) || !(target > 0) || !(discountRate > TERMINAL_GROWTH)) return null;
  let lo = DCF_GROWTH_MIN;
  let hi = DCF_GROWTH_MAX;
  if (dcfValue(fcf, lo, discountRate) > target || dcfValue(fcf, hi, discountRate) < target) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (dcfValue(fcf, mid, discountRate) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function reverseDcf(latest: Year, snapshot: Snapshot, marketCap: number | null, notes: Notes): ReverseDcfSignals | null {
  if (marketCap === null) return null; // 이유는 위에서 적었어요
  if (latest.fcf === null) {
    notes.add("최근 회계연도 FCF 를 계산할 자료(영업현금흐름·설비투자)가 없어 reverseDcf 를 계산하지 못했어요");
    return null;
  }
  if (latest.fcf <= 0) {
    notes.add("최근 회계연도 FCF 가 0 이하라 reverseDcf 와 P/FCF 는 계산하지 않았어요");
    return null;
  }
  const ev = enterpriseValue(marketCap, snapshot);
  const target = ev ?? marketCap;
  if (!(target > 0)) {
    notes.add("현금이 시가총액과 부채를 합친 것보다 많아(EV 0 이하) reverseDcf 를 계산하지 않았어요");
    return null;
  }
  if (ev === null) notes.add("장기부채나 현금 자료가 없어 reverseDcf 는 기업가치(EV) 대신 시가총액에 맞춰 계산했어요");
  const g8 = impliedGrowth(latest.fcf, target, 0.08);
  const g10 = impliedGrowth(latest.fcf, target, 0.1);
  if (g8 === null || g10 === null) {
    const tooHigh = dcfValue(latest.fcf, DCF_GROWTH_MAX, 0.1) < target || dcfValue(latest.fcf, DCF_GROWTH_MAX, 0.08) < target;
    notes.add(
      tooHigh
        ? "지금 가격은 FCF 가 10년 동안 해마다 100% 넘게 자라야 설명돼요 (reverseDcf 계산 범위 밖)"
        : "지금 가격은 FCF 가 10년 동안 해마다 50% 넘게 줄어도 설명돼요 (reverseDcf 계산 범위 밖)",
    );
  }
  const goal = ev === null ? `시가총액 ${roundTo(target, 1)}백만` : `기업가치(EV = 시가총액 + 장기부채 − 현금·단기투자) ${roundTo(target, 1)}백만`;
  return {
    impliedGrowth8: ratio(g8),
    impliedGrowth10: ratio(g10),
    assumptions: `최근 회계연도(${latest.end}) FCF ${roundTo(latest.fcf, 1)}백만이 ${DCF_YEARS}년 동안 해마다 같은 비율로 자라고 그 뒤로는 연 ${TERMINAL_GROWTH * 100}%씩 자란다고 볼 때, 현재가치가 지금 ${goal}과 같아지는 성장률이에요. 할인율 8%와 10% 기준이에요`,
  };
}
