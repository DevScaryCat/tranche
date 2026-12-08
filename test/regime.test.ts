import { describe, expect, it } from "vitest";
import type { PriceStats } from "../src/data/indicators";
import { classifyRegime, regimeBuyStep } from "../src/engine/regime";

function stats(over: Partial<PriceStats>): PriceStats {
  return {
    asOf: "2026-12-08",
    lastClose: 100,
    returns: { w1: 0, m1: 0, m3: 0.02, m6: 0, y1: 0 },
    high52w: 105,
    low52w: 80,
    fromHigh52w: -0.05,
    fromLow52w: 0.25,
    ma20: null,
    ma60: null,
    ma120: null,
    ma200: 95,
    volatility60d: null,
    volatilityDays: 0,
    maxDrawdown1y: -0.1,
    avgTradedValue20d: 0,
    bars: 260,
    ...over,
  };
}

const spy = (over: Partial<PriceStats>) => ({ symbol: "SPY", price: stats(over) });

describe("시장 국면", () => {
  it("200일선 위이고 공포 지표가 높지 않으면 상승장이에요", () => {
    const g = classifyRegime(spy({ lastClose: 100, ma200: 95 }), { vix: 16, stress: 25 })!;
    expect(g).toMatchObject({ kind: "bull", label: "상승장", benchmark: "SPY", vsMa200: 0.0526, fromHigh52w: -0.05, vix: 16, stress: 25 });
    expect(g.reasons.join(" ")).toContain("SPY 가 200일선보다 5.3% 위");
    expect(g.reasons.join(" ")).toContain("공포 지표는 높지 않아요");
  });

  it("200일선을 살짝 밑돌고 공포 지표가 높지 않으면 조정장이에요 (지금 같은 상황)", () => {
    const g = classifyRegime(spy({ lastClose: 722.18, ma200: 735.01, fromHigh52w: -0.06 }), { vix: 23.26, stress: 32.1 })!;
    expect(g.kind).toBe("correction");
    expect(g.label).toBe("조정장");
    expect(g.vsMa200).toBeCloseTo(-0.0175, 4);
  });

  it("200일선 위라도 공포 지표가 높으면 조정장이에요", () => {
    expect(classifyRegime(spy({ lastClose: 100, ma200: 95 }), { vix: 32 })!.kind).toBe("correction");
    expect(classifyRegime(spy({ lastClose: 100, ma200: 95 }), { stress: 65 })!.kind).toBe("correction");
  });

  it("200일선 아래에서 많이 빠졌거나, 고점에서 20% 넘게 빠졌거나, 공포가 크면 하락장이에요", () => {
    expect(classifyRegime(spy({ lastClose: 90, ma200: 100, fromHigh52w: -0.12 }), { vix: 22 })!.kind).toBe("bear");
    expect(classifyRegime(spy({ lastClose: 97, ma200: 100, fromHigh52w: -0.21 }), { vix: 22 })!.kind).toBe("bear");
    const scared = classifyRegime(spy({ lastClose: 98, ma200: 100, fromHigh52w: -0.1 }), { vix: 35, stress: 70 })!;
    expect(scared.kind).toBe("bear");
    expect(scared.reasons.join(" ")).toContain("공포 지표가 높아요: VIX 35 (30 이상), 시장 긴장도 70/100 (60 이상)");
  });

  it("공포 지표를 못 받아도 추세만으로 매겨요", () => {
    const g = classifyRegime(spy({ lastClose: 100, ma200: 95 }))!;
    expect(g.kind).toBe("bull");
    expect(g).toMatchObject({ vix: null, stress: null });
    expect(g.reasons.join(" ")).not.toContain("공포");
  });

  it("기준 지수나 200일선이 없으면 매기지 않아요", () => {
    expect(classifyRegime(null)).toBeNull();
    expect(classifyRegime(spy({ ma200: null }))).toBeNull();
  });

  it("하락장에서만 나눠 사기 폭을 줄이고, 나눠 사기를 끈 설정은 그대로 둬요", () => {
    const bear = classifyRegime(spy({ lastClose: 80, ma200: 100 }))!;
    const bull = classifyRegime(spy({ lastClose: 100, ma200: 95 }))!;
    expect(regimeBuyStep(0.15, bear, 0.5)).toBeCloseTo(0.075, 6);
    expect(regimeBuyStep(0.15, bull, 0.5)).toBe(0.15);
    expect(regimeBuyStep(0.15, null, 0.5)).toBe(0.15);
    expect(regimeBuyStep(1, bear, 0.5)).toBe(1);
    expect(regimeBuyStep(0.15, bear, 1)).toBe(0.15);
  });
});
