import { floorTo, formatMoney, pct, roundQty, type Market, type Side } from "../util";

export interface PlanInput {
  market: Market;
  /** 봇이 산 수량 (후보 종목만) */
  positions: { symbol: string; quantity: number }[];
  prices: Map<string, number>;
  /** 다듬어진 목표 비중 (후보 종목 전부) */
  weights: Map<string, number>;
  /** 봇이 새로 쓸 수 있는 현금 = min(예산 잔여분, 실제 매수 가능 금액) */
  botCash: number;
  buyBlocked: Set<string>;
  maxOrderAmount: number;
  minTradeAmount: number;
  maxOrdersPerRun: number;
  rebalanceThreshold: number;
  /**
   * 도전 몫 종목. 아직 하나도 없을 때(처음 담을 때)는 리밸런싱 문턱 대신 최소 주문 금액만 넘으면 산다.
   * 도전 몫은 일부러 작게 잡는 비중이라, 문턱(운용 금액의 몇 %)에 걸려 아예 안 사지는 일을 막는다.
   */
  smallEntry?: Set<string>;
}

export interface PlannedOrder {
  symbol: string;
  side: Side;
  /** 국내: 주 수(정수) / 미국 매도: 소수 수량. 미국 매수는 null */
  quantity: number | null;
  /** 미국 매수: 달러 금액. 그 외 null */
  amount: number | null;
  estPrice: number;
  estValue: number;
  fullExit: boolean;
  reason: string;
}

export interface Plan {
  sleeveEquity: number;
  orders: PlannedOrder[];
  skipped: { symbol: string; reason: string }[];
  /** 이번 계획이 팔기로 한 매도 전부 (주문 수 제한으로 다음 회차에 미룬 것도 포함). 다음 판단 때 다 팔렸는지 확인하는 데 쓴다 */
  wantedSells: PlannedOrder[];
}

/** 목표 비중과 현재 보유를 비교해 주문 목록을 만든다. (네트워크 호출 없는 순수 계산) */
export function planOrders(input: PlanInput): Plan {
  const { market } = input;
  const held = new Map(input.positions.map((p) => [p.symbol, p.quantity]));
  const priceOf = (s: string) => input.prices.get(s) ?? 0;

  const positionsValue = input.positions.reduce((a, p) => a + p.quantity * priceOf(p.symbol), 0);
  const equity = positionsValue + Math.max(0, input.botCash);
  const threshold = Math.max(input.minTradeAmount, input.rebalanceThreshold * equity);
  const money = (v: number) => formatMoney(v, market);

  const skipped: Plan["skipped"] = [];
  const sells: PlannedOrder[] = [];
  const buyWishes: { symbol: string; price: number; diff: number; reason: string }[] = [];

  const symbols = [...new Set([...input.weights.keys(), ...held.keys()])].sort();
  for (const symbol of symbols) {
    const target = input.weights.get(symbol);
    if (target === undefined) continue;
    const qty = held.get(symbol) ?? 0;
    const price = priceOf(symbol);
    if (!(price > 0)) {
      if (qty > 0 || target > 0) skipped.push({ symbol, reason: "현재가가 없어 이번엔 건너뛰어요" });
      continue;
    }
    const curValue = qty * price;
    const diff = target * equity - curValue;
    const why = `목표 ${pct(target)} / 지금 ${pct(equity > 0 ? curValue / equity : 0)}`;

    if (target === 0 && qty > 0) {
      sells.push({
        symbol,
        side: "SELL",
        quantity: qty,
        amount: null,
        estPrice: price,
        estValue: qty * price,
        fullExit: true,
        reason: `목표 비중 0 → 전량 매도`,
      });
    } else if (diff <= -threshold) {
      const sellQty = roundQty(market, Math.min(qty, -diff / price));
      if (sellQty <= 0) {
        skipped.push({ symbol, reason: `줄일 금액(${money(-diff)})이 1주 가격보다 작아 유지해요` });
        continue;
      }
      sells.push({
        symbol,
        side: "SELL",
        quantity: sellQty,
        amount: null,
        estPrice: price,
        estValue: sellQty * price,
        fullExit: sellQty >= qty,
        reason: why,
      });
    } else if (diff >= (qty === 0 && input.smallEntry?.has(symbol) ? Math.max(input.minTradeAmount, market === "US" ? 1 : 0) : threshold)) {
      if (input.buyBlocked.has(symbol)) {
        skipped.push({ symbol, reason: "매수 제한 종목(투자경고·거래정지 등)이라 사지 않아요" });
        continue;
      }
      buyWishes.push({ symbol, price, diff, reason: why });
    }
  }

  sells.sort((a, b) => b.estValue - a.estValue);
  const keptSells = sells.slice(0, input.maxOrdersPerRun);
  for (const o of sells.slice(input.maxOrdersPerRun)) {
    skipped.push({ symbol: o.symbol, reason: "한 번에 낼 수 있는 주문 수를 넘어 다음 회차로 미뤄요" });
  }

  // 매도 대금은 체결된다고 보고(비용 0.5% 여유) 매수 재원에 더한다. 실제 주문 직전에 매수 가능 금액을 다시 확인한다.
  let available = Math.max(0, input.botCash) + keptSells.reduce((a, o) => a + o.estValue, 0) * 0.995;
  let slots = input.maxOrdersPerRun - keptSells.length;
  const buys: PlannedOrder[] = [];

  for (const w of buyWishes.sort((a, b) => b.diff - a.diff)) {
    if (slots <= 0) {
      skipped.push({ symbol: w.symbol, reason: "한 번에 낼 수 있는 주문 수를 넘어 다음 회차로 미뤄요" });
      continue;
    }
    const spend = Math.min(w.diff, input.maxOrderAmount, available);
    if (market === "KR") {
      let qty = Math.floor(spend / w.price + 1e-9);
      // 수수료 때문에 목표 금액이 1주 가격에 살짝 못 미치는 경우(운용 금액의 0.5% 이내)는 1주를 더 산다.
      // 그래도 남은 현금과 1회 주문 한도는 넘지 않는다.
      const next = (qty + 1) * w.price;
      if (next <= spend + 0.005 * equity && next <= Math.min(available, input.maxOrderAmount)) qty += 1;
      if (qty <= 0) {
        skipped.push({
          symbol: w.symbol,
          reason:
            spend < Math.min(w.diff, input.maxOrderAmount)
              ? `남은 현금(${money(available)})으로는 1주(${money(w.price)})도 못 사요`
              : `1주 가격(${money(w.price)})이 사려는 금액(${money(spend)})보다 커요`,
        });
        continue;
      }
      const value = qty * w.price;
      available -= value;
      slots -= 1;
      buys.push({
        symbol: w.symbol,
        side: "BUY",
        quantity: qty,
        amount: null,
        estPrice: w.price,
        estValue: value,
        fullExit: false,
        reason: w.reason,
      });
    } else {
      const amount = floorTo(spend, 2);
      if (amount < Math.max(1, input.minTradeAmount)) {
        skipped.push({ symbol: w.symbol, reason: `살 수 있는 금액(${money(amount)})이 너무 작아요` });
        continue;
      }
      available -= amount;
      slots -= 1;
      buys.push({
        symbol: w.symbol,
        side: "BUY",
        quantity: null,
        amount,
        estPrice: w.price,
        estValue: amount,
        fullExit: false,
        reason: w.reason,
      });
    }
  }

  return { sleeveEquity: equity, orders: [...keptSells, ...buys], skipped, wantedSells: sells };
}
