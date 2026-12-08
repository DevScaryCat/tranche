import { describe, expect, it } from "vitest";
import { buildTrackRecord } from "../src/engine/track-record";
import type { DecisionRecord } from "../src/state";

const now = new Date("2026-12-08T00:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

function rec(days: number, weights: Record<string, number>, prices: Record<string, number>, spy: number, extra: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    at: daysAgo(days),
    reason: "정기 판단",
    equity: 70,
    weights,
    prices,
    benchmark: { symbol: "SPY", price: spy },
    summary: `${days}일 전 판단`,
    ...extra,
  };
}

describe("지난 판단 복기", () => {
  it("기록이 없으면 null 이에요", () => {
    expect(buildTrackRecord(undefined, new Map(), null, now)).toBeNull();
    expect(buildTrackRecord([], new Map(), null, now)).toBeNull();
  });

  it("그때부터 지금까지의 수익률과 기준 지수 대비 초과 수익률을 계산해요", () => {
    const history = [
      rec(60, { AAA: 0.2, BBB: 0.3 }, { AAA: 100, BBB: 50 }, 400, { expected3y: { AAA: 0.5 } }),
      rec(10, { AAA: 0.4, BBB: 0.0 }, { AAA: 110, BBB: 40 }, 420),
    ];
    const prices = new Map([["AAA", 121], ["BBB", 30]]);
    const t = buildTrackRecord(history, prices, { symbol: "SPY", price: 440 }, now)!;

    expect(t.totalDecisions).toBe(2);
    expect(t.benchmark).toBe("SPY");
    expect(t.decisions.map((d) => d.daysAgo)).toEqual([10, 60]); // 최신이 먼저

    const [latest, first] = t.decisions as [(typeof t.decisions)[0], (typeof t.decisions)[0]];
    // 60일 전: SPY 400 → 440 = +10%
    expect(first.benchmarkReturn).toBeCloseTo(0.1, 4);
    const a = first.stocks.find((s) => s.symbol === "AAA")!;
    expect(a).toMatchObject({ weight: 0.2, change: null, priceThen: 100, expected3yThen: 0.5 });
    expect(a.returnSince).toBeCloseTo(0.21, 4);
    expect(a.excessReturn).toBeCloseTo(0.11, 4);
    const b = first.stocks.find((s) => s.symbol === "BBB")!;
    expect(b.returnSince).toBeCloseTo(-0.4, 4);
    // 0.2×(+21%) + 0.3×(−40%) = −7.8% (현금 몫은 0%)
    expect(first.portfolioReturn).toBeCloseTo(-0.078, 4);

    // 10일 전: AAA 를 0.2 → 0.4 로 올리고 BBB 를 0.3 → 0 으로 내림
    expect(latest.stocks.find((s) => s.symbol === "AAA")!.change).toBeCloseTo(0.2, 4);
    const cut = latest.stocks.find((s) => s.symbol === "BBB")!;
    expect(cut).toMatchObject({ weight: 0, priceThen: 40 });
    expect(cut.change).toBeCloseTo(-0.3, 4);
    expect(latest.portfolioReturn).toBeCloseTo(0.4 * 0.1, 4);
  });

  it("사지 않고 둔 후보가 그 뒤 어떻게 됐는지도 남기고, 지수를 이겼으면 '기다리다 놓친 것'으로 세요", () => {
    const history = [
      rec(60, { AAA: 0.3, BBB: 0, CCC: 0 }, { AAA: 100, BBB: 50, CCC: 20 }, 400),
      rec(10, { AAA: 0.3, BBB: 0, CCC: 0 }, { AAA: 100, BBB: 60, CCC: 20 }, 420),
    ];
    // SPY 400 → 440 (+10%). BBB 50 → 70 (+40%) 이라 놓쳤고, CCC 20 → 18 (−10%) 이라 잘 기다렸어요.
    const prices = new Map([["AAA", 110], ["BBB", 70], ["CCC", 18]]);
    const t = buildTrackRecord(history, prices, { symbol: "SPY", price: 440 }, now)!;
    const first = t.decisions[1]!;
    expect(first.passed.map((p) => p.symbol)).toEqual(["BBB", "CCC"]);
    expect(first.passed[0]!.returnSince).toBeCloseTo(0.4, 4);
    expect(first.passed[0]!.excessReturn).toBeCloseTo(0.3, 4);
    expect(first.passed[1]!.excessReturn).toBeCloseTo(-0.2, 4);
    expect(first.stocks.map((s) => s.symbol)).toEqual(["AAA"]);
    // 60일 전 판단만 30일이 지났어요: AAA 를 새로 담았고(지수와 같음 → 못 이김), BBB·CCC 는 0 으로 둠
    expect(t.scorecard).toEqual({ minDays: 30, adds: 1, addsBeat: 0, cuts: 0, cutsLagged: 0, passes: 2, passesBeat: 1 });
  });

  it("성적표는 충분히 지난 판단만 세요 (올린 판단이 지수를 이겼는지, 내린 판단이 지수에 뒤졌는지)", () => {
    const history = [
      rec(90, { AAA: 0.2, BBB: 0.3 }, { AAA: 100, BBB: 50 }, 400), // 첫 판단: 둘 다 새로 담음
      rec(45, { AAA: 0.4, BBB: 0.0 }, { AAA: 110, BBB: 40 }, 420), // AAA 올림, BBB 내림
      rec(5, { AAA: 0.0, BBB: 0.0 }, { AAA: 120, BBB: 30 }, 438), // 30일이 안 지나서 세지 않아요
    ];
    const prices = new Map([["AAA", 121], ["BBB", 30]]);
    const t = buildTrackRecord(history, prices, { symbol: "SPY", price: 440 }, now)!;
    // 90일 전: AAA +21% vs SPY +10% → 이김, BBB −40% → 짐
    // 45일 전: AAA +10% vs SPY +4.8% → 이김 / BBB 내린 뒤 −25% vs +4.8% → 잘 줄였어요
    expect(t.scorecard).toEqual({ minDays: 30, adds: 3, addsBeat: 2, cuts: 1, cutsLagged: 1, passes: 0, passesBeat: 0 });
  });

  it("가격을 모르는 종목은 수익률을 비워 두고, 그 종목을 담았던 판단의 포트폴리오 수익률도 비워요", () => {
    const history = [rec(40, { AAA: 0.2, GONE: 0.2 }, { AAA: 100, GONE: 10 }, 400)];
    const t = buildTrackRecord(history, new Map([["AAA", 110]]), { symbol: "QQQ", price: 500 }, now)!;
    const d = t.decisions[0]!;
    expect(d.benchmarkReturn).toBeNull(); // 그때와 다른 기준 지수
    expect(d.stocks.find((s) => s.symbol === "GONE")!.returnSince).toBeNull();
    expect(d.stocks.find((s) => s.symbol === "AAA")!.excessReturn).toBeNull();
    expect(d.portfolioReturn).toBeNull();
    expect(t.scorecard.adds).toBe(0);
  });

  it("최근 판단만 보여 줘요", () => {
    const history = Array.from({ length: 12 }, (_, i) => rec(120 - i * 10, { AAA: 0.2 }, { AAA: 100 }, 400));
    const t = buildTrackRecord(history, new Map([["AAA", 100]]), { symbol: "SPY", price: 400 }, now, { maxDecisions: 3 })!;
    expect(t.totalDecisions).toBe(12);
    expect(t.decisions.map((d) => d.daysAgo)).toEqual([10, 20, 30]);
  });
});
