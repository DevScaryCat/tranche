import { describe, expect, it } from "vitest";
import type { Benchmark } from "../src/data/dossier";
import { computePriceStats, type PriceStats } from "../src/data/indicators";
import { computeQuantSignals, volatilityCap } from "../src/engine/quant";
import type { Candle } from "../src/toss/types";

const limits = { maxWeightPerStock: 0.4, maxRiskPerStock: 0.15 };

/** 최신 봉이 먼저 오는 일봉 (closesOldestFirst 를 뒤집어서) */
function candles(closesOldestFirst: number[]): Candle[] {
  return closesOldestFirst
    .map((c, i) => ({
      timestamp: `2026-01-01T00:00:00Z#${i}`,
      openPrice: String(c),
      highPrice: String(c),
      lowPrice: String(c),
      closePrice: String(c),
      volume: "1000",
      currency: "USD",
    }))
    .reverse();
}

function stats(returns: Partial<PriceStats["returns"]>, extra: Partial<PriceStats> = {}): PriceStats {
  return {
    asOf: "2026-12-07",
    lastClose: 110,
    returns: { w1: null, m1: null, m3: null, m6: null, y1: null, ...returns },
    high52w: 120,
    low52w: 80,
    fromHigh52w: -0.08,
    fromLow52w: 0.375,
    ma20: null,
    ma60: null,
    ma120: null,
    ma200: null,
    volatility60d: null,
    volatilityDays: 0,
    maxDrawdown1y: -0.1,
    avgTradedValue20d: 1,
    bars: 300,
    ...extra,
  };
}

describe("변동성 상한", () => {
  it("변동성이 낮으면 종목당 최대 비중을 그대로 쓴다", () => {
    expect(volatilityCap(0.3, limits).max).toBe(0.4);
  });

  it("변동성이 크면 비중 × 변동성 ≤ maxRiskPerStock 이 되게 줄인다", () => {
    expect(volatilityCap(0.6, limits).max).toBeCloseTo(0.25, 6);
    expect(volatilityCap(1.0, limits).max).toBeCloseTo(0.15, 6);
  });

  it("변동성을 모르면(상장 직후) 절반만 허용한다", () => {
    const cap = volatilityCap(null, limits);
    expect(cap.max).toBe(0.2);
    expect(cap.reason).toMatch(/변동성을 몰라서/);
  });

  it("maxRiskPerStock 이 0 이면 변동성 상한을 쓰지 않는다", () => {
    expect(volatilityCap(2, { maxWeightPerStock: 0.4, maxRiskPerStock: 0 }).max).toBe(0.4);
    expect(volatilityCap(null, { maxWeightPerStock: 0.4, maxRiskPerStock: 0 }).max).toBe(0.4);
  });
});

describe("퀀트 지표", () => {
  it("12-1 모멘텀·200일선·기준 대비 초과 수익률·위험 대비 모멘텀을 계산한다", () => {
    const price = stats(
      { m1: 0.1, m3: 0.2, m6: 0.3, y1: 0.65 },
      { ma200: 100, volatility60d: 0.5, volatilityDays: 60 },
    );
    const spy: Benchmark = { symbol: "SPY", name: "SPY", price: stats({ m3: 0.05, m6: 0.1, y1: 0.15 }) };
    const q = computeQuantSignals(price, spy, limits);
    // 12개월 +65%, 최근 1개월 +10% → 1개월 전까지는 1.65 / 1.1 - 1 = +50%
    expect(q.momentum12_1).toBeCloseTo(0.5, 4);
    expect(q.vsMa200).toBeCloseTo(0.1, 4);
    expect(q.excessReturn).toEqual({ benchmark: "SPY", m3: 0.15, m6: 0.2, y1: 0.5 });
    expect(q.riskAdjMomentum6m).toBeCloseTo(0.6, 3);
    expect(q.maxWeight).toBeCloseTo(0.3, 6);
  });

  it("변동성 기간을 1년으로 고르면 1년 변동성으로 상한을 정하고, 1년치가 없으면 60거래일 값을 쓴다", () => {
    // 급락 직후: 최근 60거래일 변동성은 100%, 1년 변동성은 50%
    const price = stats({ m6: 0.3 }, { volatility60d: 1.0, volatilityDays: 60 });

    const short = computeQuantSignals(price, null, limits);
    expect(short).toMatchObject({ volatility: 1.0, volatilityWindow: "60d", volatilityDays: 60 });
    expect(short.maxWeight).toBeCloseTo(0.15, 6);

    const long = computeQuantSignals(price, null, limits, { window: "1y", volatility1y: 0.5 });
    expect(long).toMatchObject({ volatility: 0.5, volatilityWindow: "1y", volatilityDays: 252 });
    expect(long.maxWeight).toBeCloseTo(0.3, 6);
    expect(long.maxWeightReason).toContain("최근 1년 연 변동성 50%");
    expect(long.riskAdjMomentum6m).toBeCloseTo(0.6, 3);

    // 1년치 일봉이 없는 종목(상장 직후 등)은 60거래일 값으로 계산한다
    const fallback = computeQuantSignals(price, null, limits, { window: "1y", volatility1y: null });
    expect(fallback).toMatchObject({ volatility: 1.0, volatilityWindow: "60d" });
    // 60일 기준을 고르면 1년 값이 있어도 쓰지 않는다
    expect(computeQuantSignals(price, null, limits, { window: "60d", volatility1y: 0.5 }).volatility).toBe(1.0);
  });

  it("상장한 지 얼마 안 된 종목은 지표를 비워 두고 최대 비중을 낮춘다", () => {
    const short = computePriceStats(candles(Array.from({ length: 12 }, (_, i) => 100 + i)))!;
    expect(short.volatility60d).toBeNull();
    expect(short.ma200).toBeNull();
    const q = computeQuantSignals(short, null, limits);
    expect(q).toMatchObject({ momentum12_1: null, vsMa200: null, excessReturn: null, volatility: null, maxWeight: 0.2 });
  });

  it("거래일이 20일을 넘으면 있는 만큼으로 변동성을 계산하고, 200일이 넘으면 200일선도 계산한다", () => {
    const zigzag = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 100 : 105));
    const s30 = computePriceStats(candles(zigzag(30)))!;
    expect(s30.volatilityDays).toBe(29);
    expect(s30.volatility60d).toBeGreaterThan(0.5);
    const s300 = computePriceStats(candles(zigzag(300)))!;
    expect(s300.volatilityDays).toBe(60);
    expect(s300.ma200).toBeCloseTo(102.5, 2);
  });
});
