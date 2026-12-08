import { roundTo } from "../util";

/** AI 가 적은 시나리오 한 개 (강세·기본·약세) */
export interface Scenario {
  case: "bull" | "base" | "bear";
  probability: number;
  price_in_3y: number;
  story: string;
}

export interface ScenarioValue {
  /** 확률로 가중한 3년 뒤 기대 주가 */
  expectedPrice: number;
  /** 지금 가격 대비 3년 기대 수익률 (0.5 = +50%) */
  expectedReturn: number;
  /** 연 환산 기대 수익률 */
  annualized: number;
  /** 약세 시나리오의 수익률 (음수면 손실). 약세 시나리오가 없으면 null */
  bearReturn: number | null;
  bearProbability: number | null;
}

/**
 * 시나리오의 확률 가중 기대값을 코드로 계산해요 (AI 가 암산하지 않게).
 * 확률 합이 1 에서 많이 벗어나거나(0.9~1.1 밖) 가격이 0 이하면 믿을 수 없다고 보고 null 을 돌려줘요.
 * 확률 합이 1 과 조금 다르면 합이 1 이 되게 비율을 맞춰요.
 */
export function scenarioValue(scenarios: Scenario[] | undefined | null, price: number | null | undefined): ScenarioValue | null {
  if (!scenarios || scenarios.length < 2 || !(price && price > 0)) return null;
  let total = 0;
  for (const s of scenarios) {
    if (!Number.isFinite(s.probability) || s.probability < 0) return null;
    if (!Number.isFinite(s.price_in_3y) || s.price_in_3y < 0) return null;
    total += s.probability;
  }
  if (total < 0.9 || total > 1.1) return null;
  const expectedPrice = scenarios.reduce((a, s) => a + (s.probability / total) * s.price_in_3y, 0);
  if (!(expectedPrice > 0)) return null;
  const bear = scenarios.find((s) => s.case === "bear");
  return {
    expectedPrice: roundTo(expectedPrice, 2),
    expectedReturn: roundTo(expectedPrice / price - 1, 4),
    annualized: roundTo((expectedPrice / price) ** (1 / 3) - 1, 4),
    bearReturn: bear ? roundTo(bear.price_in_3y / price - 1, 4) : null,
    bearProbability: bear ? roundTo(bear.probability / total, 4) : null,
  };
}
