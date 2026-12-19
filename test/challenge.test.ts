import { describe, expect, it } from "vitest";
import { buildUserMessage, SYSTEM_PROMPT, type AnalystInput } from "../src/ai/analyst";
import { normalizeDecision, type DecisionLimits } from "../src/engine/guardrails";
import { planOrders, type PlanInput } from "../src/engine/rebalance";
import type { Decision } from "../src/ai/analyst";
import { decision, testStrategy } from "./fakes";

const chal = { maxPerStock: 0.05, maxTotal: 0.15 };
const limits: DecisionLimits = { maxWeightPerStock: 0.4, minCashWeight: 0.05, challenge: chal };

/** weights 로 결정을 만들고, challenge 에 적은 종목만 도전 몫으로 표시한다 */
function withChallenge(weights: [string, number][], challenge: string[]): Decision {
  const d = decision(weights);
  for (const p of d.positions) p.challenge = challenge.includes(p.symbol);
  return d;
}

describe("도전 몫 (normalizeDecision)", () => {
  it("도전 몫으로 표시한 종목은 종목당 한도까지만 담는다", () => {
    const t = normalizeDecision(withChallenge([["AAA", 0.3], ["HOOD", 0.2]], ["HOOD"]), ["AAA", "HOOD"], new Map(), limits);
    expect(t.weights.get("HOOD")).toBe(0.05);
    expect(t.weights.get("AAA")).toBe(0.3);
    expect([...t.challenge!]).toEqual(["HOOD"]);
    expect(t.notes).toContain("HOOD 은(는) 도전 몫이라 0.2 대신 0.05 까지만 담아요 (도전 몫은 종목당 최대 0.05)");
  });

  it("도전 몫을 끄면 표시가 있어도 보통 비중으로 다룬다", () => {
    const off = { maxWeightPerStock: 0.4, minCashWeight: 0.05 };
    const t = normalizeDecision(withChallenge([["HOOD", 0.2]], ["HOOD"]), ["HOOD"], new Map(), off);
    expect(t.weights.get("HOOD")).toBe(0.2);
    expect(t.challenge).toBeUndefined();
    // 한도 중 하나가 0 이어도 꺼진 것이다
    const half = normalizeDecision(withChallenge([["HOOD", 0.2]], ["HOOD"]), ["HOOD"], new Map(), {
      ...off,
      challenge: { maxPerStock: 0.05, maxTotal: 0 },
    });
    expect(half.weights.get("HOOD")).toBe(0.2);
  });

  it("이미 한도보다 많이 가진 도전 몫 종목은 팔지 않고 더 사지만 않는다", () => {
    const now = new Map([["HOOD", 0.08]]);
    const more = normalizeDecision(withChallenge([["HOOD", 0.12]], ["HOOD"]), ["HOOD"], now, limits);
    expect(more.weights.get("HOOD")).toBe(0.08);
    expect(more.notes).toContain("HOOD 은(는) 도전 몫이라 지금 비중 0.08 보다 더 사지 않아요 (도전 몫은 종목당 최대 0.05)");
    // AI 가 스스로 낮추면 그 비중을 따른다
    const lower = normalizeDecision(withChallenge([["HOOD", 0.06]], ["HOOD"]), ["HOOD"], now, limits);
    expect(lower.weights.get("HOOD")).toBe(0.06);
  });

  it("도전 몫 합이 한도를 넘으면 새로 담는 만큼만 비율대로 줄인다", () => {
    const u = ["A", "B", "C", "D"];
    const fresh = normalizeDecision(withChallenge(u.map((s) => [s, 0.05]), u), u, new Map(), limits);
    for (const s of u) expect(fresh.weights.get(s)).toBeCloseTo(0.0375, 9);
    expect(fresh.notes).toContain("도전 몫 합(0.2)이 한도(0.15)를 넘어서 새로 담는 만큼을 비율대로 줄였어요");

    // A 는 이미 5% 를 가졌다: 그대로 두고 나머지 셋이 남은 10% 를 나눈다
    const held = normalizeDecision(withChallenge(u.map((s) => [s, 0.05]), u), u, new Map([["A", 0.05]]), limits);
    expect(held.weights.get("A")).toBeCloseTo(0.05, 9);
    for (const s of ["B", "C", "D"]) expect(held.weights.get(s)).toBeCloseTo(0.1 / 3, 9);
    const sum = u.reduce((a, s) => a + held.weights.get(s)!, 0);
    expect(sum).toBeCloseTo(0.15, 9);
  });

  it("가진 도전 몫만으로 합계 한도가 찼으면 더 사지 않고, 가진 것도 팔지 않는다", () => {
    const u = ["A", "B", "C", "D"];
    const now = new Map([["A", 0.06], ["B", 0.05], ["C", 0.05]]);
    const t = normalizeDecision(withChallenge(u.map((s) => [s, 0.05]), u), u, now, limits);
    expect(t.weights.get("A")).toBeCloseTo(0.05, 9); // AI 가 0.05 를 적었으니 그 비중까지 (AI 의 뜻)
    expect(t.weights.get("B")).toBeCloseTo(0.05, 9);
    expect(t.weights.get("C")).toBeCloseTo(0.05, 9);
    expect(t.weights.get("D")).toBe(0);
    expect(t.notes).toContain("도전 몫 합(0.2)이 한도(0.15)를 넘어서 도전 몫은 가진 만큼만 두고 더 사지 않아요");
    expect([...t.challenge!].sort()).toEqual(["A", "B", "C"]);
  });

  it("도전 몫이 아닌 종목과 비중 0 인 종목은 도전 몫 목록에 넣지 않는다", () => {
    const t = normalizeDecision(withChallenge([["AAA", 0.3], ["HOOD", 0]], ["HOOD"]), ["AAA", "HOOD"], new Map(), limits);
    expect(t.challenge!.size).toBe(0);
    expect(t.weights.get("AAA")).toBe(0.3);
  });

  it("변동성 상한이 도전 몫 한도보다 낮으면 그 값이 먼저다", () => {
    const t = normalizeDecision(withChallenge([["HOOD", 0.2]], ["HOOD"]), ["HOOD"], new Map(), {
      ...limits,
      caps: new Map([["HOOD", { max: 0.03, reason: "변동성 높음" }]]),
    });
    expect(t.weights.get("HOOD")).toBe(0.03);
  });
});

describe("도전 몫 첫 주문 (planOrders)", () => {
  const us: PlanInput = {
    market: "US",
    positions: [],
    prices: new Map([["HOOD", 70], ["AAA", 100]]),
    weights: new Map(),
    botCash: 70,
    buyBlocked: new Set(),
    maxOrderAmount: 35,
    minTradeAmount: 1,
    maxOrdersPerRun: 6,
    rebalanceThreshold: 0.05,
  };

  it("처음 담는 도전 몫은 리밸런싱 문턱보다 작아도 최소 주문 금액을 넘으면 산다", () => {
    const weights = new Map([["HOOD", 0.0375], ["AAA", 0.0375]]);
    const plain = planOrders({ ...us, weights });
    expect(plain.orders).toEqual([]);
    const small = planOrders({ ...us, weights, smallEntry: new Set(["HOOD"]) });
    expect(small.orders).toEqual([expect.objectContaining({ symbol: "HOOD", side: "BUY", amount: 2.62 })]);
  });

  it("이미 가진 도전 몫을 조금 더 사는 것은 보통 문턱을 따른다", () => {
    const plan = planOrders({
      ...us,
      positions: [{ symbol: "HOOD", quantity: 0.02 }],
      weights: new Map([["HOOD", 0.05]]),
      smallEntry: new Set(["HOOD"]),
    });
    expect(plan.orders).toEqual([]);
  });

  it("최소 주문 금액보다 작은 첫 주문은 내지 않는다", () => {
    const plan = planOrders({ ...us, minTradeAmount: 5, weights: new Map([["HOOD", 0.05]]), smallEntry: new Set(["HOOD"]) });
    expect(plan.orders).toEqual([]);
  });
});

describe("도전 몫 설정과 AI 에게 주는 설명", () => {
  it("한도는 둘 다 정하거나 둘 다 0 이어야 하고, 합계 한도가 종목당 한도보다 작을 수 없다", () => {
    expect(() => testStrategy({ challengeMaxWeightPerStock: 0.05 })).toThrow(/둘 다/);
    expect(() => testStrategy({ challengeMaxWeightPerStock: 0.1, challengeMaxTotalWeight: 0.05 })).toThrow(/합계 한도/);
    const s = testStrategy({ challengeMaxWeightPerStock: 0.05, challengeMaxTotalWeight: 0.15 });
    expect([s.challengeMaxWeightPerStock, s.challengeMaxTotalWeight]).toEqual([0.05, 0.15]);
    expect(testStrategy().challengeMaxWeightPerStock).toBe(0);
  });

  it("도전 몫을 켜면 constraints 에 한도를 넣고, 지시문에 쓰는 법을 적는다", () => {
    const input = {
      now: new Date("2026-12-22T15:35:00Z"),
      market: "US",
      portfolio: { currency: "USD", sleeveEquity: 70, cash: 67, budget: 70, netInvested: 3, positions: [] },
      constraints: {
        maxWeightPerStock: 0.4,
        minCashWeight: 0.05,
        rebalanceEveryDays: 7,
        minTradeAmount: 1,
        challenge: { maxPerStock: 0.05, maxTotal: 0.15 },
      },
      dossiers: [],
      previous: null,
    } as unknown as AnalystInput;
    expect(buildUserMessage(input)).toContain('"challenge":{"max_per_stock":0.05,"max_total":0.15}');
    const off = { ...input, constraints: { ...input.constraints, challenge: undefined } } as AnalystInput;
    expect(buildUserMessage(off)).not.toContain('"challenge"');
    expect(SYSTEM_PROMPT).toContain("도전 몫 (constraints.challenge 가 있을 때만)");
    expect(SYSTEM_PROMPT).toContain("현금을 절반 넘게 두려면 그 이유를 summary 에 분명히 적으세요");
  });
});
