import type { Strategy } from "../config";
import type { ModeState } from "../state";
import { formatMoney, type Market } from "../util";

/** 판단 주기 전이라도 다시 판단할 이유 */
export interface ReviewTrigger {
  /** alert = 투자자가 정한 감시 가격에 닿음, move = 마지막 판단 때보다 크게 움직임 */
  kind: "alert" | "move";
  symbol: string;
  price: number;
  text: string;
}

/** 감시 가격보다 이만큼 위로 돌아가면 알림을 다시 켜요 (가격이 경계에서 오르내릴 때 매일 울리지 않게) */
export const ALERT_REARM = 1.03;

/**
 * 판단 주기 전이라도 다시 판단할 이유를 찾아요. AI 를 부르지 않아 비용이 없어요.
 * - 가격 감시(priceAlerts): 현재가가 감시 가격 이하이고 아직 알리지 않았으면
 * - 큰 변동(reviewOnMove): 마지막 판단 때 가격보다 그 비율 이상 오르거나 내렸으면
 * 가격이 감시 가격 위로 충분히 돌아간 알림은 mode.alertsFired 에서 지워 다시 켜요.
 */
export function findReviewTriggers(
  strategy: Pick<Strategy, "priceAlerts" | "reviewOnMove" | "universe">,
  prices: Map<string, number>,
  mode: ModeState,
  market: Market,
): ReviewTrigger[] {
  const money = (v: number) => formatMoney(v, market);
  const out: ReviewTrigger[] = [];
  const fired = mode.alertsFired ?? {};

  for (const a of strategy.priceAlerts) {
    const price = prices.get(a.symbol);
    if (!(price && price > 0)) continue;
    if (fired[a.symbol] && price > a.below * ALERT_REARM) delete fired[a.symbol];
    if (price <= a.below && !fired[a.symbol]) {
      out.push({
        kind: "alert",
        symbol: a.symbol,
        price,
        text: `${a.symbol} 현재가 ${money(price)}가 감시 가격 ${money(a.below)} 이하예요`,
      });
    }
  }
  if (Object.keys(fired).length > 0) mode.alertsFired = fired;
  else delete mode.alertsFired;

  if (strategy.reviewOnMove > 0 && mode.lastDecision) {
    const universe = new Set(strategy.universe);
    const alerted = new Set(out.map((t) => t.symbol));
    for (const p of mode.lastDecision.positions) {
      const then = p.price_at_decision;
      const now = prices.get(p.symbol);
      if (!universe.has(p.symbol) || alerted.has(p.symbol) || !then || !(now && now > 0)) continue;
      const change = now / then - 1;
      if (Math.abs(change) >= strategy.reviewOnMove) {
        out.push({
          kind: "move",
          symbol: p.symbol,
          price: now,
          text: `${p.symbol} 가 마지막 판단 때(${money(then)})보다 ${change >= 0 ? "+" : ""}${(change * 100).toFixed(1)}% 움직였어요`,
        });
      }
    }
  }
  return out;
}

/** 판단을 마친(또는 알림을 보낸) 감시 가격은 다시 오르기 전까지 또 울리지 않게 표시해요. */
export function markAlertsFired(mode: ModeState, triggers: ReviewTrigger[], now: Date): void {
  for (const t of triggers) {
    if (t.kind !== "alert") continue;
    mode.alertsFired ??= {};
    mode.alertsFired[t.symbol] = { at: now.toISOString(), price: t.price };
  }
}
