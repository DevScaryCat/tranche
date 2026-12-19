import type { Decision } from "../ai/analyst";
import { roundTo, type Market } from "../util";

export interface Targets {
  /** 종목별 목표 비중 (운용 금액 대비, 0~1) */
  weights: Map<string, number>;
  cashWeight: number;
  /** 사람에게 보여줄 보정 내역 */
  notes: string[];
  /**
   * 코드가 지금 비중을 그대로 둔 종목 (오른 종목 덜 팔기로 둔 종목, AI 가 빠뜨려서 유지한 종목).
   * 이 종목에 매도가 나오면 AI 가 비중을 낮춰서가 아니라 상한이나 최소 현금 때문이다.
   */
  kept: Set<string>;
  /** AI 가 도전 몫으로 표시했고 비중이 남은 종목 (도전 몫을 켰을 때만) */
  challenge?: Set<string>;
}

export interface DecisionLimits {
  maxWeightPerStock: number;
  minCashWeight: number;
  /** 종목별 최대 비중 (변동성 상한). 없는 종목은 maxWeightPerStock */
  caps?: Map<string, { max: number; reason: string }>;
  /**
   * 변동성 상한을 넘은 보유 종목을 팔아서 맞출지 (기본 true).
   * false 면 변동성 상한은 더 사는 것만 막는다: 이미 상한보다 많이 들고 있으면 그 비중까지는 그대로 둘 수 있다.
   * 급락해서 변동성이 커진 종목을 바닥에서 억지로 파는 일을 막는다. 종목당 최대 비중은 어느 쪽이든 지킨다
   * (계좌 현금이 남은 예산보다 적을 때는 예산만큼 현금이 있었다고 치고 따진다. weightInflation 참고).
   */
  sellOnVolatilityCap?: boolean;
  /** 나눠 사기: 한 번 판단에서 한 종목 비중을 올릴 수 있는 최대 폭. 없거나 1 이상이면 제한 없음 */
  maxBuyStep?: number;
  /**
   * 오른 종목 덜 팔기 (config 의 holdWinners).
   * AI 가 목표 비중을 지난 판단에서 원한 비중(previousTargets)보다 낮추지 않았으면, 주가가 올라 목표를 넘은 만큼은 팔지 않고 둔다.
   * 종목당 최대 비중(변동성 상한 포함)과 최소 현금은 그래도 지킨다. 지난 목표가 없는 종목과 AI 가 0 을 적은 종목에는 쓰지 않는다.
   * AI 가 낮춘 비중만큼 아직 팔지 못한 종목은, 부르는 쪽이 낮추기 전 비중을 넣거나 빼서 다시 팔리게 한다 (run.ts 의 pendingCuts).
   */
  holdWinners?: { previousTargets: Map<string, number> };
  /**
   * 계좌 현금이 남은 예산보다 적을 때, 비중이 '예산만큼 현금이 있었다면'보다 몇 배 크게 잡혔는지 (1 이상. 없거나 1 이하면 1).
   * 운용 금액은 '보유 평가액 + 쓸 수 있는 현금'이라, 계좌 현금이 줄면 주가가 그대로여도 비중이 커진다.
   * 그것만으로 팔지 않게, 파는 쪽 기준(상한을 넘은 만큼 줄이기, 최소 현금을 채우려고 줄이기)은 이 배수만큼 넉넉하게 본다.
   * 더 사는 것은 지금 비중 기준 그대로 막고, AI 가 스스로 낮춘 비중은 그대로 따른다.
   */
  weightInflation?: number;
  /**
   * 도전 몫 (config 의 challengeMaxWeightPerStock·challengeMaxTotalWeight). 둘 다 0 보다 커야 켜진다.
   * AI 가 challenge 로 표시한 종목은 종목당 maxPerStock, 모두 합쳐 maxTotal 까지만 산다.
   * 이미 그보다 많이 가진 것은 팔지 않고 더 사지만 않는다.
   */
  challenge?: { maxPerStock: number; maxTotal: number };
}

/**
 * 오른 종목 덜 팔기에서 'AI 가 비중을 낮추지 않았다'로 볼 여유.
 * 지난 판단의 비중은 소수 넷째 자리로 반올림해 저장하므로, 그 반올림 차이(최대 0.00005)는 낮춘 것으로 보지 않는다.
 */
export const NOT_LOWERED_TOLERANCE = 5e-5 + 1e-9;

/** AI 결정에서 종목별로 처음 나온 항목만 남긴다 (normalizeDecision 도 같은 종목이 두 번 나오면 처음 값을 쓴다) */
export function firstBySymbol<T extends { symbol: string }>(positions: T[]): Map<string, T> {
  const out = new Map<string, T>();
  for (const p of positions) {
    const symbol = p.symbol.trim().toUpperCase();
    if (!out.has(symbol)) out.set(symbol, p);
  }
  return out;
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
 * - 계좌 현금이 남은 예산보다 적으면(weightInflation > 1) 그 때문에 커 보이는 비중은 팔지 않는다:
 *   상한과 최소 현금을 '예산만큼 현금이 있었다면'의 비중으로 따져서 그 기준으로도 넘는 만큼만 팔고, 더 사는 것은 지금 비중 기준으로 막는다
 * - 도전 몫(limits.challenge)을 켰으면, AI 가 도전 몫으로 표시한 종목은 종목당·합계 한도까지만 산다 (가진 것은 팔지 않는다)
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
  const kept = new Set<string>();
  const challenge = new Set<string>();
  const chal =
    limits.challenge && limits.challenge.maxPerStock > 0 && limits.challenge.maxTotal > 0 ? limits.challenge : null;
  const hard = limits.maxWeightPerStock;
  const step = limits.maxBuyStep !== undefined && limits.maxBuyStep < 1 ? limits.maxBuyStep : null;
  const shortOfCash =
    limits.weightInflation !== undefined && Number.isFinite(limits.weightInflation) && limits.weightInflation > 1 + 1e-9;
  const inflation = shortOfCash ? limits.weightInflation! : 1;
  const currentOf = (symbol: string) => Math.max(0, currentWeights.get(symbol) ?? 0);
  const capOf = (symbol: string): { max: number; label: string; budgetBasis?: string } => {
    const c = limits.caps?.get(symbol);
    const vol = c && c.max < hard ? c : null;
    // 더 사는 것을 막는 상한
    const buyCap = vol ? vol.max : hard;
    const buyLabel = vol ? `변동성 기준 최대 ${roundTo(vol.max, 3)} (${vol.reason})` : `최대 ${hard}`;
    const current = currentOf(symbol);
    if (!(current > buyCap)) return { max: buyCap, label: buyLabel };
    // 이미 상한보다 많이 들고 있을 때 어디까지 그대로 둘지. 그 위로는 판다.
    const sellCap = vol && limits.sellOnVolatilityCap !== false ? vol.max : hard;
    const keep = Math.min(current, sellCap * inflation);
    if (keep > Math.min(current, sellCap)) {
      const basis = `${vol && limits.sellOnVolatilityCap !== false ? `변동성 기준 최대 ${roundTo(vol.max, 3)}` : `최대 ${hard}`} 를 예산만큼 현금이 있었다고 쳐서 따진 값`;
      return {
        max: keep,
        budgetBasis: keep < current - 1e-9 ? basis : undefined,
        label:
          keep < current - 1e-9
            ? `예산 기준 상한 ${roundTo(keep, 3)} (${basis}이에요. 계좌 현금이 남은 예산보다 적어 비중이 크게 잡혀 있어서, 그 위로 넘는 만큼만 팔아요)`
            : `지금 비중 ${roundTo(keep, 3)} (계좌 현금이 남은 예산보다 적어서 비중이 크게 잡힌 것이라 팔지 않고, 더 사지만 않아요)`,
      };
    }
    if (vol && keep > buyCap) {
      return {
        max: keep,
        label: `지금 비중 ${roundTo(keep, 3)} (변동성 기준 최대 ${roundTo(vol.max, 3)}을 이미 넘어서 더 사지 않아요. ${vol.reason})`,
      };
    }
    return { max: buyCap, label: buyLabel };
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
    // 도전 몫: 종목당 한도까지만 산다. 이미 그보다 많이 가졌으면(본 비중으로 샀다가 바꿨거나 올라서) 팔지 않고 더 사지만 않는다.
    if (chal && p.challenge === true && w > 0) {
      const held = Math.min(currentOf(symbol), cap.max);
      const limit = Math.max(chal.maxPerStock, held);
      if (w > limit + 1e-9) {
        notes.push(
          held > chal.maxPerStock + 1e-9
            ? `${symbol} 은(는) 도전 몫이라 지금 비중 ${roundTo(held, 3)} 보다 더 사지 않아요 (도전 몫은 종목당 최대 ${roundTo(chal.maxPerStock, 3)})`
            : `${symbol} 은(는) 도전 몫이라 ${roundTo(w, 3)} 대신 ${roundTo(limit, 3)} 까지만 담아요 (도전 몫은 종목당 최대 ${roundTo(chal.maxPerStock, 3)})`,
        );
        w = limit;
      }
      challenge.add(symbol);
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
    // AI 가 0 을 적은 종목은 붙잡지 않는다. 다 팔라는 뜻이라, 지난번에도 0 이었는데 주식이 남아 있으면(매도가 덜 끝남) 남은 것을 판다.
    if (prev !== undefined && wanted > 0 && wanted >= prev - NOT_LOWERED_TOLERANCE && current > w + 1e-9) {
      const keep = Math.min(current, cap.max);
      if (keep > w) {
        const over = `${symbol} 은(는) 비중이 목표 ${roundTo(w, 3)} 를 넘었지만(주가가 올랐거나 계좌 현금이 줄어서) AI 가 비중을 낮추지 않아`;
        notes.push(
          !shortOfCash
            ? `${symbol} 은(는) 올라서 목표 ${roundTo(w, 3)} 를 넘었지만 AI 가 비중을 낮추지 않아 ${roundTo(keep, 3)} 그대로 둬요`
            : keep < current - 1e-9
              ? `${over}, 예산 기준 상한 ${roundTo(keep, 3)} 까지만 줄여요 (${cap.budgetBasis ?? "종목당 최대 비중을 예산만큼 현금이 있었다고 쳐서 따진 값"})`
              : `${over} ${roundTo(keep, 3)} 그대로 둬요`,
        );
        w = keep;
        kept.add(symbol);
      }
    }
    weights.set(symbol, w);
  }

  for (const symbol of universe) {
    if (!weights.has(symbol)) {
      const keep = Math.min(currentOf(symbol), capOf(symbol).max);
      weights.set(symbol, keep);
      kept.add(symbol);
      notes.push(`AI 가 ${symbol} 을(를) 빠뜨려서 지금 비중(${roundTo(keep, 3)})을 유지해요`);
    }
  }

  // 도전 몫 합계 한도: 넘으면 새로 담는 만큼만 비율대로 줄인다 (가진 만큼은 그대로 둔다).
  if (chal && challenge.size > 0) {
    let sum = 0;
    let held = 0;
    for (const s of challenge) {
      const w = weights.get(s) ?? 0;
      sum += w;
      held += Math.min(w, currentOf(s));
    }
    if (sum > chal.maxTotal + 1e-9) {
      const extra = sum - held;
      const factor = extra > 1e-12 ? Math.max(0, Math.min(1, (chal.maxTotal - held) / extra)) : 1;
      if (factor < 1) {
        for (const s of challenge) {
          const w = weights.get(s) ?? 0;
          const h = Math.min(w, currentOf(s));
          weights.set(s, h + (w - h) * factor);
        }
        const over = `도전 몫 합(${roundTo(sum, 3)})이 한도(${roundTo(chal.maxTotal, 3)})를 넘어서`;
        notes.push(factor > 0 ? `${over} 새로 담는 만큼을 비율대로 줄였어요` : `${over} 도전 몫은 가진 만큼만 두고 더 사지 않아요`);
      }
    }
  }

  const maxInvested = 1 - limits.minCashWeight;
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  if (total > maxInvested + 1e-9) {
    // 파는 쪽 기준: 계좌 현금이 모자라면 '예산만큼 현금이 있었다면'의 한도(maxInvested × inflation)까지만 비율대로 줄인다.
    // 현금이 넉넉하면(inflation 1) 한도까지 비율대로 줄이는 예전 계산 그대로다.
    const scale = Math.min(1, (maxInvested * inflation) / total);
    for (const [s, w] of weights) weights.set(s, w * scale);
    // 사는 쪽 기준: 그래도 합이 한도를 넘으면(계좌 현금이 모자랄 때만 그렇다) 가진 주식은 팔지 않고 새로 사는 쪽만 더 줄인다.
    // 비율대로 줄이되, 그러면 가진 주식을 팔게 되는 종목은 가진 만큼(지금 비중과 목표 중 작은 값)에서 멈추고 나머지를 더 줄인다.
    const stopped = new Set<string>();
    if (total * scale > maxInvested + 1e-9) {
      const heldOf = (s: string, w: number) => Math.min(w, currentOf(s));
      let rate = 0;
      for (;;) {
        let fixed = 0;
        let free = 0;
        for (const [s, w] of weights) {
          if (stopped.has(s)) fixed += heldOf(s, w);
          else free += w;
        }
        rate = free > 1e-12 ? Math.min(1, Math.max(0, (maxInvested - fixed) / free)) : 0;
        let more = false;
        for (const [s, w] of weights) {
          if (!stopped.has(s) && w * rate < heldOf(s, w) - 1e-12) {
            stopped.add(s);
            more = true;
          }
        }
        if (!more) break;
      }
      for (const [s, w] of weights) weights.set(s, stopped.has(s) ? heldOf(s, w) : w * rate);
    }
    const over = `종목 비중 합(${roundTo(total, 3)})이 한도(${roundTo(maxInvested, 3)})를 넘어서`;
    const after = [...weights.values()].reduce((a, b) => a + b, 0);
    if (stopped.size === 0) {
      notes.push(`${over} 비율대로 줄였어요`);
    } else if (!(after > maxInvested + 1e-9)) {
      notes.push(
        `${over} 비율대로 줄였어요. 계좌 현금이 남은 예산보다 적을 때는 현금을 채우려고 가진 주식을 팔지 않아서, ${[...stopped].join(", ")} 은(는) 더 줄이지 않고 나머지를 더 줄였어요`,
      );
    } else if (scale < 1) {
      notes.push(`${over} 새로 사지 않고, 가진 비중은 예산만큼 현금이 있을 때의 한도에 맞춰 합 ${roundTo(after, 3)} 까지만 줄였어요`);
    } else {
      notes.push(
        `${over} 새로 사지 않아요. 계좌 현금이 남은 예산보다 적어서 비중이 크게 잡힌 것이라, 현금을 채우려고 가진 주식을 팔지는 않아요 (가진 비중 합 ${roundTo(after, 3)})`,
      );
    }
  }

  const invested = [...weights.values()].reduce((a, b) => a + b, 0);
  for (const s of challenge) if (!((weights.get(s) ?? 0) > 1e-9)) challenge.delete(s);
  return { weights, cashWeight: roundTo(1 - invested, 6), notes, kept, ...(chal ? { challenge } : {}) };
}
