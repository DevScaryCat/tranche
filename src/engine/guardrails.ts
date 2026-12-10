import type { Decision } from "../ai/analyst";
import { roundTo, type Market } from "../util";

export interface Targets {
  /** 종목별 목표 비중 (운용 금액 대비, 0~1) */
  weights: Map<string, number>;
  cashWeight: number;
  /** 사람에게 보여줄 보정 내역 */
  notes: string[];
}

export interface DecisionLimits {
  maxWeightPerStock: number;
  minCashWeight: number;
  /** 종목별 최대 비중 (변동성 상한). 없는 종목은 maxWeightPerStock */
  caps?: Map<string, { max: number; reason: string }>;
  /**
   * 변동성 상한을 넘은 보유 종목을 팔아서 맞출지 (기본 true).
   * false 면 변동성 상한은 더 사는 것만 막는다: 이미 상한보다 많이 들고 있으면 그 비중까지는 그대로 둘 수 있다.
   * 급락해서 변동성이 커진 종목을 바닥에서 억지로 파는 일을 막는다. 종목당 최대 비중은 어느 쪽이든 지킨다.
   */
  sellOnVolatilityCap?: boolean;
  /** 나눠 사기: 한 번 판단에서 한 종목 비중을 올릴 수 있는 최대 폭. 없거나 1 이상이면 제한 없음 */
  maxBuyStep?: number;
  /**
   * 오른 종목 덜 팔기 (config 의 holdWinners).
   * AI 가 목표 비중을 지난 판단에서 원한 비중(previousTargets)보다 낮추지 않았으면, 주가가 올라 목표를 넘은 만큼은 팔지 않고 둔다.
   * 종목당 최대 비중(변동성 상한 포함)과 최소 현금은 그래도 지킨다. 지난 목표가 없는 종목에는 쓰지 않는다.
   */
  holdWinners?: { previousTargets: Map<string, number> };
}

/**
 * 나눠 사기 폭을 이번 판단에 쓸 값으로 정한다. 1 이상이면 나눠 사기를 끈 것이라 undefined 다.
 * 계좌가 작아서 그 폭이 최소 주문 금액에도 못 미치면 아무것도 못 사게 되니까, 최소 주문 금액만큼은 올릴 수 있게 한다.
 */
export function buyStepWithOrderFloor(
  buyStep: number,
  sleeveEquity: number,
  opts: { market: Market; minTradeAmount: number; rebalanceThreshold: number },
): number | undefined {
  if (buyStep >= 1) return undefined;
  const orderFloor = Math.max(opts.minTradeAmount, opts.market === "US" ? 1 : 0, opts.rebalanceThreshold * sleeveEquity);
  return Math.min(1, Math.max(buyStep, sleeveEquity > 0 ? (orderFloor * 1.1) / sleeveEquity : 1));
}

/**
 * AI 결정을 그대로 믿지 않고 기계적으로 다듬는다.
 * - 후보 목록에 없는 종목은 버린다
 * - 비중은 0~종목당 최대 비중(변동성 상한이 있으면 그 값) 사이로 자르고. 줄인 만큼은 다른 종목에 나누지 않고 현금으로 둔다
 * - 나눠 사기(maxBuyStep)가 있으면 지금 비중보다 그 폭까지만 올린다
 * - 비중 합이 (1 - 최소 현금 비중)을 넘으면 비율대로 줄인다
 * - AI 가 빠뜨린 후보는 '판단 없음'으로 보고 지금 비중을 유지한다 (실수로 파는 일 방지)
 */
export function normalizeDecision(
  decision: Decision,
  universe: string[],
  currentWeights: Map<string, number>,
  limits: DecisionLimits,
): Targets {
  const allowed = new Set(universe);
  const weights = new Map<string, number>();
  const notes: string[] = [];
  const hard = limits.maxWeightPerStock;
  const step = limits.maxBuyStep !== undefined && limits.maxBuyStep < 1 ? limits.maxBuyStep : null;
  const currentOf = (symbol: string) => Math.max(0, currentWeights.get(symbol) ?? 0);
  const capOf = (symbol: string) => {
    const c = limits.caps?.get(symbol);
    if (!c || c.max >= hard) return { max: hard, label: `최대 ${hard}` };
    const current = currentOf(symbol);
    if (limits.sellOnVolatilityCap === false && current > c.max) {
      const keep = Math.min(current, hard);
      return {
        max: keep,
        label: `지금 비중 ${roundTo(keep, 3)} (변동성 기준 최대 ${roundTo(c.max, 3)}을 이미 넘어서 더 사지 않아요. ${c.reason})`,
      };
    }
    return { max: c.max, label: `변동성 기준 최대 ${roundTo(c.max, 3)} (${c.reason})` };
  };

  for (const p of decision.positions) {
    const symbol = p.symbol.trim().toUpperCase();
    if (!allowed.has(symbol)) {
      notes.push(`후보에 없는 종목 ${p.symbol} 은(는) 무시했어요`);
      continue;
    }
    if (weights.has(symbol)) {
      notes.push(`${symbol} 이(가) 두 번 나와서 처음 값만 썼어요`);
      continue;
    }
    let w = Number.isFinite(p.target_weight) ? p.target_weight : 0;
    if (w < 0) {
      notes.push(`${symbol} 비중이 음수(${w})라 0 으로 바꿨어요`);
      w = 0;
    }
    const wanted = w;
    const cap = capOf(symbol);
    if (w > cap.max) {
      notes.push(`${symbol} 비중 ${roundTo(w, 3)} 을 ${cap.label} 로 줄였어요`);
      w = cap.max;
    }
    if (step !== null && w > currentOf(symbol) + step + 1e-9) {
      const limited = currentOf(symbol) + step;
      notes.push(
        `${symbol} 은(는) 나눠 사요: 목표 ${roundTo(w, 3)} 중 이번엔 ${roundTo(limited, 3)} 까지만 올려요 (한 번에 최대 +${roundTo(step, 3)})`,
      );
      w = limited;
    }
    const prev = limits.holdWinners?.previousTargets.get(symbol);
    const current = currentOf(symbol);
    if (prev !== undefined && wanted >= prev - 1e-9 && current > w + 1e-9) {
      const keep = Math.min(current, cap.max);
      if (keep > w) {
        notes.push(`${symbol} 은(는) 올라서 목표 ${roundTo(w, 3)} 를 넘었지만 AI 가 비중을 낮추지 않아 ${roundTo(keep, 3)} 그대로 둬요`);
        w = keep;
      }
    }
    weights.set(symbol, w);
  }

  for (const symbol of universe) {
    if (!weights.has(symbol)) {
      const keep = Math.min(currentOf(symbol), capOf(symbol).max);
      weights.set(symbol, keep);
      notes.push(`AI 가 ${symbol} 을(를) 빠뜨려서 지금 비중(${roundTo(keep, 3)})을 유지해요`);
    }
  }

  const maxInvested = 1 - limits.minCashWeight;
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  if (total > maxInvested + 1e-9) {
    const scale = maxInvested / total;
    for (const [s, w] of weights) weights.set(s, w * scale);
    notes.push(`종목 비중 합(${roundTo(total, 3)})이 한도(${roundTo(maxInvested, 3)})를 넘어서 비율대로 줄였어요`);
  }

  const invested = [...weights.values()].reduce((a, b) => a + b, 0);
  return { weights, cashWeight: roundTo(1 - invested, 6), notes };
}
