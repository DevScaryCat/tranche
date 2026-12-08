import type { Candle, InvestorTradingRecord } from "../toss/types";
import { num, roundTo } from "../util";

export interface PriceStats {
  asOf: string;
  lastClose: number;
  returns: { w1: number | null; m1: number | null; m3: number | null; m6: number | null; y1: number | null };
  high52w: number;
  low52w: number;
  /** 52주 고점 대비 (음수면 고점보다 아래) */
  fromHigh52w: number;
  fromLow52w: number;
  ma20: number | null;
  ma60: number | null;
  ma120: number | null;
  ma200: number | null;
  /** 최근 60거래일 일간 수익률 표준편차를 연율화. 상장한 지 얼마 안 됐으면 있는 만큼(최소 20거래일)으로 계산한다 */
  volatility60d: number | null;
  /** volatility60d 계산에 쓴 일간 수익률 수 (0 = 계산 못 함) */
  volatilityDays: number;
  /** 최근 1년 최대 낙폭 (음수) */
  maxDrawdown1y: number;
  /** 최근 20거래일 평균 거래대금 */
  avgTradedValue20d: number;
  bars: number;
}

/** 변동성을 계산하는 데 필요한 최소 일간 수익률 수 (이보다 짧으면 '모름'으로 둔다) */
const MIN_VOL_RETURNS = 20;

/** 최신 봉이 먼저 오는 일봉 목록으로 장기 판단에 쓸 지표를 계산한다. */
export function computePriceStats(candlesNewestFirst: Candle[]): PriceStats | null {
  const bars = [...candlesNewestFirst]
    .reverse()
    .map((c) => ({ t: c.timestamp, close: num(c.closePrice), volume: num(c.volume) }))
    .filter((b) => b.close > 0);
  if (bars.length < 2) return null;

  const closes = bars.map((b) => b.close);
  const last = closes[closes.length - 1]!;
  const ret = (n: number) => (closes.length > n ? roundTo(last / closes[closes.length - 1 - n]! - 1, 4) : null);
  const ma = (n: number) =>
    closes.length >= n ? Math.round(closes.slice(-n).reduce((a, b) => a + b, 0) / n * 100) / 100 : null;

  const year = closes.slice(-252);
  const high = Math.max(...year);
  const low = Math.min(...year);

  let peak = year[0]!;
  let mdd = 0;
  for (const c of year) {
    peak = Math.max(peak, c);
    mdd = Math.min(mdd, c / peak - 1);
  }

  let volatility: number | null = null;
  let volatilityDays = 0;
  if (closes.length > MIN_VOL_RETURNS) {
    const window = closes.slice(-61);
    const rets: number[] = [];
    for (let i = 1; i < window.length; i++) rets.push(Math.log(window[i]! / window[i - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
    volatility = roundTo(Math.sqrt(variance) * Math.sqrt(252), 4);
    volatilityDays = rets.length;
  }

  const recent = bars.slice(-20);
  const avgValue = recent.reduce((a, b) => a + b.close * b.volume, 0) / recent.length;

  return {
    asOf: bars[bars.length - 1]!.t.slice(0, 10),
    lastClose: last,
    returns: { w1: ret(5), m1: ret(21), m3: ret(63), m6: ret(126), y1: ret(252) },
    high52w: roundTo(high, 4),
    low52w: roundTo(low, 4),
    fromHigh52w: roundTo(last / high - 1, 4),
    fromLow52w: roundTo(last / low - 1, 4),
    ma20: ma(20),
    ma60: ma(60),
    ma120: ma(120),
    ma200: ma(200),
    volatility60d: volatility,
    volatilityDays,
    maxDrawdown1y: roundTo(mdd, 4),
    avgTradedValue20d: Math.round(avgValue),
    bars: bars.length,
  };
}

export interface InvestorFlowSummary {
  /** 순매수 수량 (주). 양수면 순매수, 음수면 순매도 */
  foreignerNet5d: number;
  foreignerNet20d: number;
  institutionNet5d: number;
  institutionNet20d: number;
  /** 외국인 보유율 (0.5089 = 50.89%) */
  foreignerHoldingRate: number | null;
  foreignerHoldingRateChange20d: number | null;
  days: number;
}

/** 최신순 일별 매매동향을 5일·20일 합계로 줄인다. */
export function summarizeInvestorFlows(recordsNewestFirst: InvestorTradingRecord[]): InvestorFlowSummary | null {
  if (recordsNewestFirst.length === 0) return null;
  const sum = (rows: InvestorTradingRecord[], pick: (r: InvestorTradingRecord) => string | undefined) =>
    rows.reduce((a, r) => a + num(pick(r)), 0);
  const d5 = recordsNewestFirst.slice(0, 5);
  const d20 = recordsNewestFirst.slice(0, 20);
  const rates = d20.map((r) => (r.foreignerHolding ? num(r.foreignerHolding.holdingRate) : null));
  const latestRate = rates.find((r) => r !== null) ?? null;
  const oldestRate = [...rates].reverse().find((r) => r !== null) ?? null;
  return {
    foreignerNet5d: sum(d5, (r) => r.foreigner?.netBuyVolume),
    foreignerNet20d: sum(d20, (r) => r.foreigner?.netBuyVolume),
    institutionNet5d: sum(d5, (r) => r.institution?.netBuyVolume),
    institutionNet20d: sum(d20, (r) => r.institution?.netBuyVolume),
    foreignerHoldingRate: latestRate,
    foreignerHoldingRateChange20d:
      latestRate !== null && oldestRate !== null ? roundTo(latestRate - oldestRate, 4) : null,
    days: d20.length,
  };
}
