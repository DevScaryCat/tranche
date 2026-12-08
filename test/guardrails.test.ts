import { describe, expect, it } from "vitest";
import { normalizeDecision } from "../src/engine/guardrails";
import { decision } from "./fakes";

const limits = { maxWeightPerStock: 0.4, minCashWeight: 0.05 };

describe("normalizeDecision", () => {
  it("후보에 없는 종목·중복은 버리고, 소문자 심볼은 맞춰요", () => {
    const t = normalizeDecision(
      decision([["aaa", 0.2], ["ZZZ", 0.3], ["AAA", 0.1]]),
      ["AAA"],
      new Map(),
      limits,
    );
    expect([...t.weights]).toEqual([["AAA", 0.2]]);
    expect(t.notes.join(" ")).toContain("ZZZ");
  });

  it("음수는 0, 종목당 한도를 넘으면 한도로 잘라요", () => {
    const t = normalizeDecision(decision([["AAA", -0.1], ["BBB", 0.9]]), ["AAA", "BBB"], new Map(), limits);
    expect(t.weights.get("AAA")).toBe(0);
    expect(t.weights.get("BBB")).toBe(0.4);
  });

  it("AI 가 빠뜨린 종목은 지금 비중을 유지해요", () => {
    const t = normalizeDecision(decision([["AAA", 0.2]]), ["AAA", "BBB"], new Map([["BBB", 0.3]]), limits);
    expect(t.weights.get("BBB")).toBe(0.3);
  });

  it("변동성 상한이 있으면 그 값까지만 담고, 줄인 만큼은 다른 종목에 나누지 않고 현금으로 둬요", () => {
    const caps = new Map([
      ["AAA", { max: 0.2, reason: "연 변동성 75%" }],
      ["BBB", { max: 0.4, reason: "그대로" }],
      ["CCC", { max: 0.1, reason: "모름" }],
    ]);
    const t = normalizeDecision(decision([["AAA", 0.35], ["BBB", 0.3]]), ["AAA", "BBB", "CCC"], new Map([["CCC", 0.3]]), {
      ...limits,
      caps,
    });
    expect(t.weights.get("AAA")).toBe(0.2);
    expect(t.weights.get("BBB")).toBe(0.3);
    // AI 가 빠뜨린 CCC 도 지금 비중(0.3)이 아니라 상한(0.1)까지만 유지해요
    expect(t.weights.get("CCC")).toBe(0.1);
    expect(t.cashWeight).toBeCloseTo(0.4, 6);
    expect(t.notes.join(" ")).toContain("AAA 비중 0.35 을 변동성 기준 최대 0.2 (연 변동성 75%) 로 줄였어요");
  });

  it("sellOnVolatilityCap 을 끄면 변동성 상한은 더 사는 것만 막고, 이미 가진 비중은 그대로 둘 수 있어요", () => {
    const caps = new Map([["AAA", { max: 0.15, reason: "연 변동성 100%" }]]);
    const held = new Map([["AAA", 0.3]]);
    const off = { ...limits, caps, sellOnVolatilityCap: false };

    // 더 사려고 하면 지금 비중(0.3)에서 멈춰요. 상한(0.15)까지 팔지는 않아요.
    const more = normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], held, off);
    expect(more.weights.get("AAA")).toBe(0.3);
    expect(more.notes.join(" ")).toMatch(/AAA 비중 0.4 을 지금 비중 0.3 .*더 사지 않아요/);

    // AI 가 스스로 줄이겠다고 하면 그대로 따라요.
    expect(normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], held, off).weights.get("AAA")).toBe(0.2);
    // AI 가 빠뜨려도 지금 비중을 유지해요.
    expect(normalizeDecision(decision([]), ["AAA"], held, off).weights.get("AAA")).toBe(0.3);
    // 아직 상한보다 적게 들고 있으면 상한까지만 살 수 있어요.
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], new Map([["AAA", 0.05]]), off).weights.get("AAA")).toBe(0.15);
    // 기본값(켜짐)은 예전처럼 상한까지 줄여요.
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], held, { ...limits, caps }).weights.get("AAA")).toBe(0.15);
  });

  it("sellOnVolatilityCap 을 꺼도 종목당 최대 비중은 지켜요", () => {
    const caps = new Map([["AAA", { max: 0.15, reason: "연 변동성 100%" }]]);
    const t = normalizeDecision(decision([["AAA", 0.6]]), ["AAA"], new Map([["AAA", 0.55]]), {
      ...limits,
      caps,
      sellOnVolatilityCap: false,
    });
    expect(t.weights.get("AAA")).toBe(0.4);
  });

  it("나눠 사기: 한 번에 올릴 수 있는 폭까지만 올려요 (줄이는 건 제한하지 않아요)", () => {
    const step = { ...limits, maxBuyStep: 0.15 };
    const t = normalizeDecision(
      decision([["AAA", 0.4], ["BBB", 0.1], ["CCC", 0.0]]),
      ["AAA", "BBB", "CCC"],
      new Map([["AAA", 0.1], ["CCC", 0.3]]),
      step,
    );
    expect(t.weights.get("AAA")).toBeCloseTo(0.25, 9); // 0.1 → 최대 +0.15
    expect(t.weights.get("BBB")).toBe(0.1); // 폭 안이라 그대로
    expect(t.weights.get("CCC")).toBe(0); // 파는 건 한 번에
    expect(t.cashWeight).toBeCloseTo(0.65, 6);
    expect(t.notes.join(" ")).toContain("AAA 은(는) 나눠 사요: 목표 0.4 중 이번엔 0.25 까지만 올려요 (한 번에 최대 +0.15)");
    // 1 이상이면 제한이 없어요
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], new Map(), { ...limits, maxBuyStep: 1 }).weights.get("AAA")).toBe(0.4);
  });

  it("합이 (1 - 최소 현금)을 넘으면 비율대로 줄여요", () => {
    const t = normalizeDecision(decision([["A", 0.4], ["B", 0.4], ["C", 0.4]]), ["A", "B", "C"], new Map(), limits);
    const sum = [...t.weights.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(0.95, 9);
    expect(t.weights.get("A")).toBeCloseTo(0.95 / 3, 9);
    expect(t.cashWeight).toBeCloseTo(0.05, 6);
  });
});
