import { describe, expect, it } from "vitest";
import { scenarioValue, type Scenario } from "../src/engine/scenarios";

const three = (pBull: number, pBase: number, pBear: number): Scenario[] => [
  { case: "bull", probability: pBull, price_in_3y: 200, story: "잘 풀려요" },
  { case: "base", probability: pBase, price_in_3y: 120, story: "그럭저럭이에요" },
  { case: "bear", probability: pBear, price_in_3y: 40, story: "안 풀려요" },
];

describe("시나리오 기대값", () => {
  it("확률로 가중한 3년 기대 주가와 수익률을 계산해요", () => {
    const v = scenarioValue(three(0.25, 0.5, 0.25), 100)!;
    // 0.25×200 + 0.5×120 + 0.25×40 = 120
    expect(v.expectedPrice).toBe(120);
    expect(v.expectedReturn).toBeCloseTo(0.2, 4);
    expect(v.annualized).toBeCloseTo(1.2 ** (1 / 3) - 1, 4);
    expect(v.bearReturn).toBeCloseTo(-0.6, 4);
    expect(v.bearProbability).toBe(0.25);
  });

  it("확률 합이 1 과 조금 다르면 비율을 맞춰서 계산해요", () => {
    const v = scenarioValue(three(0.3, 0.5, 0.25), 100)!; // 합 1.05
    expect(v.expectedPrice).toBeCloseTo((0.3 * 200 + 0.5 * 120 + 0.25 * 40) / 1.05, 2);
    expect(v.bearProbability).toBeCloseTo(0.25 / 1.05, 4);
  });

  it("믿을 수 없는 입력이면 null 을 돌려줘요", () => {
    expect(scenarioValue([], 100)).toBeNull();
    expect(scenarioValue(undefined, 100)).toBeNull();
    expect(scenarioValue(three(0.25, 0.5, 0.25), null)).toBeNull();
    expect(scenarioValue(three(0.25, 0.5, 0.25), 0)).toBeNull();
    expect(scenarioValue(three(0.5, 0.5, 0.5), 100)).toBeNull(); // 합 1.5
    expect(scenarioValue(three(0.2, 0.2, 0.2), 100)).toBeNull(); // 합 0.6
    expect(scenarioValue(three(-0.1, 0.6, 0.5), 100)).toBeNull();
    expect(scenarioValue(three(Number.NaN, 0.5, 0.5), 100)).toBeNull();
    expect(scenarioValue([{ case: "base", probability: 1, price_in_3y: 120, story: "" }], 100)).toBeNull(); // 하나뿐
  });

  it("약세 시나리오가 없으면 약세 수익률은 null 이에요", () => {
    const v = scenarioValue(
      [
        { case: "bull", probability: 0.5, price_in_3y: 150, story: "" },
        { case: "base", probability: 0.5, price_in_3y: 110, story: "" },
      ],
      100,
    )!;
    expect(v.expectedReturn).toBeCloseTo(0.3, 4);
    expect(v.bearReturn).toBeNull();
  });
});
