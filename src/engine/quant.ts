import type { Benchmark } from "../data/dossier";
import type { BetaEstimate } from "./beta";
import type { PriceStats } from "../data/indicators";
import { pct, roundTo } from "../util";

/**
 * 코드로 계산하는 퀀트 신호. AI 에게 참고 자료로 넘기고, 변동성 상한(maxWeight)은 안전장치가 그대로 강제한다.
 * - 12-1 모멘텀: 12개월 전 → 1개월 전 수익률 (최근 1개월의 단기 되돌림은 뺀다)
 * - 200일 이동평균 대비 위치: 장기 추세
 * - 기준 지수(SPY 등) 대비 초과 수익률: 상대 강도
 * - 위험 대비 모멘텀: 6개월 수익률 ÷ 연 변동성
 * - 변동성 상한: 비중 × 연 변동성 ≤ maxRiskPerStock (흔들림이 큰 종목일수록 적게 담는다)
 */
export interface QuantSignals {
  momentum12_1: number | null;
  /** 0.1 = 200일 이동평균보다 10% 위, 음수 = 아래 */
  vsMa200: number | null;
  /** 종목 수익률 - 기준 지수 수익률 */
  excessReturn: { benchmark: string; m3: number | null; m6: number | null; y1: number | null } | null;
  riskAdjMomentum6m: number | null;
  /** 변동성 상한에 쓴 연 변동성 (0.4 = 40%). volatilityWindow 기간으로 계산한 값이다 */
  volatility: number | null;
  /** 변동성 계산에 쓴 거래일 수 */
  volatilityDays: number;
  /** 변동성을 계산한 기간: 최근 60거래일 또는 최근 1년 */
  volatilityWindow: "60d" | "1y";
  /** 변동성으로 정한 이 종목의 최대 비중 */
  maxWeight: number;
  maxWeightReason: string;
  /** 기준 지수 대비 베타 (run 에서 기준 지수 일봉을 받은 뒤 채운다). 모르면 null */
  beta?: BetaEstimate | null;
}

export interface RiskLimits {
  maxWeightPerStock: number;
  /** 비중 × 연 변동성 상한. 0 이면 변동성 상한을 쓰지 않는다 */
  maxRiskPerStock: number;
}

/** 거래일이 짧아 변동성을 모를 때(상장 직후 등) 종목당 최대 비중에 곱하는 값 */
export const UNKNOWN_VOLATILITY_FACTOR = 0.5;

/** 변동성으로 이 종목의 최대 비중을 정한다. 모르면 보수적으로 절반만 허용한다. */
export function volatilityCap(
  volatility: number | null,
  limits: RiskLimits,
  window: "60d" | "1y" = "60d",
): { max: number; reason: string } {
  const base = limits.maxWeightPerStock;
  if (!(limits.maxRiskPerStock > 0)) return { max: base, reason: "변동성 상한 꺼짐" };
  if (volatility === null || !Number.isFinite(volatility)) {
    return {
      max: roundTo(base * UNKNOWN_VOLATILITY_FACTOR, 4),
      reason: "거래일이 짧아 변동성을 몰라서 종목당 최대 비중의 절반",
    };
  }
  const label = `${window === "1y" ? "최근 1년 " : ""}연 변동성 ${pct(volatility, 0)}`;
  const byRisk = volatility > 0 ? limits.maxRiskPerStock / volatility : Infinity;
  if (byRisk >= base) return { max: base, reason: `${label}: 종목당 최대 비중 그대로` };
  return {
    max: roundTo(byRisk, 4),
    reason: `${label}라 비중 × 변동성 ≤ ${limits.maxRiskPerStock} 에 맞춰 줄임`,
  };
}

/** 최근 1년 변동성 (장기 일봉으로 계산한 값). 변동성 상한을 1년 기준으로 볼 때 쓴다. */
export interface LongVolatility {
  window: "60d" | "1y";
  volatility1y: number | null;
}

export function computeQuantSignals(
  price: PriceStats | null,
  benchmark: Benchmark | null,
  limits: RiskLimits,
  long?: LongVolatility,
): QuantSignals {
  // 1년 기준을 골랐는데 1년치 일봉이 없으면(상장 직후 등) 60거래일 값으로 계산한다.
  const useLong = long?.window === "1y" && long.volatility1y !== null && Number.isFinite(long.volatility1y);
  const volatility = useLong ? long!.volatility1y : (price?.volatility60d ?? null);
  const window = useLong ? "1y" : "60d";
  const cap = volatilityCap(volatility, limits, window);
  const base: QuantSignals = {
    momentum12_1: null,
    vsMa200: null,
    excessReturn: null,
    riskAdjMomentum6m: null,
    volatility,
    volatilityDays: useLong ? 252 : (price?.volatilityDays ?? 0),
    volatilityWindow: window,
    maxWeight: cap.max,
    maxWeightReason: cap.reason,
  };
  if (!price) return base;

  const r = price.returns;
  const excess = (a: number | null, b: number | null) => (a === null || b === null ? null : roundTo(a - b, 4));
  return {
    ...base,
    momentum12_1: r.y1 !== null && r.m1 !== null && r.m1 > -1 ? roundTo((1 + r.y1) / (1 + r.m1) - 1, 4) : null,
    vsMa200: price.ma200 ? roundTo(price.lastClose / price.ma200 - 1, 4) : null,
    excessReturn: benchmark
      ? {
          benchmark: benchmark.symbol,
          m3: excess(r.m3, benchmark.price.returns.m3),
          m6: excess(r.m6, benchmark.price.returns.m6),
          y1: excess(r.y1, benchmark.price.returns.y1),
        }
      : null,
    riskAdjMomentum6m: r.m6 !== null && volatility !== null && volatility > 0 ? roundTo(r.m6 / volatility, 3) : null,
  };
}
