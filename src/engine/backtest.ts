// 백테스트: 봇의 코드 규칙을 과거 일봉 위에서 그대로 돌려 본다.
// 돌리는 규칙은 판단 주기와 큰 변동 때 앞당긴 판단, 시장 국면(하락장이면 나눠 사기 폭을 줄임), 변동성 상한, 나눠 사기,
// 오른 종목 덜 팔기, 최소 현금, 리밸런싱 문턱, 손실 한도다. 모두 봇이 실제 매매에서 부르는 함수를 그대로 부른다.
// AI 판단은 과거에 돌리지 않는다. AI 가 그 시절 결과를 이미 알아서 공정하지 않고, 비용도 크다.
// 대신 'AI 가 판단할 때마다 같은 목표 비중을 낸다'고 두고, 그 비중을 코드 규칙이 어떻게 사고파는지만 본다.
// 주문은 그날 종가에 체결된다고 보고 수수료·환율은 넣지 않는다. 시장 긴장도(FRED)는 빼고 VIX 만 쓴다.
// 계산만 하고 네트워크는 쓰지 않는다.

import type { Decision } from "../ai/analyst";
import type { Strategy } from "../config";
import { computePriceStats, type PriceStats } from "../data/indicators";
import { computeLongTermStats } from "../data/long-history";
import type { Candle } from "../toss/types";
import { roundTo } from "../util";
import { buyStepWithOrderFloor, normalizeDecision } from "./guardrails";
import { computeQuantSignals } from "./quant";
import { planOrders } from "./rebalance";
import { classifyRegime, regimeBuyStep, type MarketRegime, type RegimeKind } from "./regime";
import { findReviewTriggers } from "./triggers";

export interface DailyClose {
  /** YYYY-MM-DD */
  date: string;
  close: number;
}

export type BacktestRules = Pick<
  Strategy,
  | "budget"
  | "maxWeightPerStock"
  | "maxRiskPerStock"
  | "volatilityWindow"
  | "sellOnVolatilityCap"
  | "maxBuyStepPerDecision"
  | "bearMarketBuyStepFactor"
  | "minCashWeight"
  | "rebalanceEveryDays"
  | "reviewOnMove"
  | "rebalanceThreshold"
  | "minTradeAmount"
  | "maxOrderAmount"
  | "maxOrdersPerRun"
  | "stopIfEquityBelow"
  | "holdWinners"
>;

export interface BacktestInput {
  symbol: string;
  /** 오래된 것이 먼저. 지표를 계산하려면 시작일보다 1년 이상 앞선 일봉부터 있는 게 좋다 */
  closes: DailyClose[];
  /** 시장 국면을 매길 기준 지수 (SPY 등). 없으면 국면 없이 돌린다 */
  benchmark: { symbol: string; closes: DailyClose[] } | null;
  /** VIX 종가 (오래된 것이 먼저). 없으면 국면을 추세만으로 매긴다 */
  vix: DailyClose[] | null;
  from: string;
  to: string;
  /** AI 대신 쓰는 목표 비중. 판단할 때마다 이 값을 낸다고 본다 */
  targetWeight: number;
  /** 비교용 '매주 같은 금액'이 몇 주에 나눠 사는지 */
  dcaWeeks: number;
}

/** bot = 봇 규칙 그대로 / noStep = 나눠 사기만 끈 봇 / lump = 첫날 한 번에 사서 들고 있기 / dca = 매주 같은 금액 */
export type StrategyKind = "bot" | "noStep" | "lump" | "dca";

export interface BacktestTrade {
  date: string;
  side: "BUY" | "SELL";
  price: number;
  /** 산(판) 금액 */
  value: number;
  /** 주문 뒤 종목 비중 */
  weightAfter: number;
  /** 그날 판단에서 매긴 시장 국면 (봇 규칙만) */
  regime: RegimeKind | null;
}

export interface StrategyOutcome {
  kind: StrategyKind;
  /** 기간 끝 자산 / 예산 - 1 */
  finalReturn: number;
  /** 예산 대비 가장 낮았던 자산 (-0.2 = 원금의 20% 손실). 원금 아래로 간 적이 없으면 0 이상 */
  worstVsBudget: number;
  worstDate: string;
  /** 자산 고점 대비 최대 낙폭 (0 이하) */
  maxDrawdown: number;
  /** 가장 낮았던 날 뒤로 자산이 예산을 처음 되찾은 날. 원금 아래로 간 적이 없거나 기간 안에 못 되찾았으면 null */
  recoveredOn: string | null;
  /** 산 금액 합 / 산 주식 수 합. 산 적이 없으면 null */
  avgCost: number | null;
  buyCount: number;
  sellCount: number;
  /** 기간 끝 종목 비중 */
  endWeight: number;
  /** 손실 한도(stopIfEquityBelow)에 걸려 봇이 멈춘 날. 그 뒤로는 사고팔지 않고 들고만 있다 (봇 규칙만) */
  haltedOn: string | null;
  trades: BacktestTrade[];
}

export interface BacktestResult {
  symbol: string;
  /** 실제로 쓴 첫 거래일과 마지막 거래일 */
  from: string;
  to: string;
  tradingDays: number;
  startPrice: number;
  endPrice: number;
  /** 종목 자체의 기간 수익률 */
  stockReturn: number;
  /** 기간 중 가장 낮았던 종가 / 시작가 - 1 */
  stockWorst: number;
  stockWorstDate: string;
  /** 봇 규칙이 판단한 횟수 */
  decisions: number;
  /** 봇 규칙이 판단한 날의 국면 (기준 지수가 없거나 200일선을 못 구하면 unknown) */
  regimeCount: Record<RegimeKind | "unknown", number>;
  outcomes: StrategyOutcome[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** 판단 주기 여유 (run.ts 의 CADENCE_TOLERANCE 와 같은 값) */
const CADENCE_TOLERANCE_MS = 6 * 60 * 60 * 1000;
/** 지표 계산에 넘기는 최근 일봉 수. 200일선·52주 고저·1년 변동성에 충분하다 */
const LOOKBACK_BARS = 300;
/** '매주 같은 금액'은 7일마다 산다. 봇처럼 거래일 수가 아니라 달력 날짜로 센다 */
const WEEK_DAYS = 7;

export function runBacktest(input: BacktestInput, rules: BacktestRules): BacktestResult {
  const closes = tidy(input.closes);
  if (!(input.targetWeight > 0 && input.targetWeight <= 1)) throw new Error("목표 비중은 0 보다 크고 1 이하여야 해요");
  if (!(input.dcaWeeks >= 1)) throw new Error("매주 나눠 사는 주 수는 1 이상이어야 해요");
  const startIdx = closes.findIndex((c) => c.date >= input.from);
  let endIdx = -1;
  for (let i = closes.length - 1; i >= 0; i--) {
    if (closes[i]!.date <= input.to) {
      endIdx = i;
      break;
    }
  }
  if (startIdx < 0 || endIdx < startIdx) {
    throw new Error(`${input.symbol}: ${input.from} ~ ${input.to} 사이에 일봉이 없어요`);
  }

  const ctx = new Context(input.symbol, closes, input.benchmark, input.vix);
  const window = { startIdx, endIdx };
  const bot = simulateRules(ctx, window, rules, input.targetWeight, true);
  const noStep = simulateRules(ctx, window, rules, input.targetWeight, false);
  const outcomes = [
    bot.outcome,
    noStep.outcome,
    simulateSchedule(ctx, window, rules.budget, "lump", input.targetWeight, 1),
    simulateSchedule(ctx, window, rules.budget, "dca", input.targetWeight, input.dcaWeeks),
  ];

  const start = closes[startIdx]!;
  const end = closes[endIdx]!;
  let worst = start;
  for (let i = startIdx; i <= endIdx; i++) if (closes[i]!.close < worst.close) worst = closes[i]!;
  return {
    symbol: input.symbol,
    from: start.date,
    to: end.date,
    tradingDays: endIdx - startIdx + 1,
    startPrice: start.close,
    endPrice: end.close,
    stockReturn: ratio(end.close / start.close - 1),
    stockWorst: ratio(worst.close / start.close - 1),
    stockWorstDate: worst.date,
    decisions: bot.decisions,
    regimeCount: bot.regimeCount,
    outcomes,
  };
}

/** 같은 날 지표를 두 번 계산하지 않게 모아 두는 곳 */
class Context {
  private readonly regimes = new Map<string, MarketRegime | null>();
  private readonly caps = new Map<string, { max: number; reason: string }>();

  constructor(
    readonly symbol: string,
    readonly closes: DailyClose[],
    private readonly benchmark: { symbol: string; closes: DailyClose[] } | null,
    private readonly vix: DailyClose[] | null,
  ) {
    if (benchmark) this.benchmark = { symbol: benchmark.symbol, closes: tidy(benchmark.closes) };
    if (vix) this.vix = tidy(vix);
  }

  /** 그날까지의 기준 지수 추세와 VIX 로 매긴 국면 (봇의 classifyRegime 그대로) */
  regimeOn(date: string): MarketRegime | null {
    if (this.regimes.has(date)) return this.regimes.get(date)!;
    let regime: MarketRegime | null = null;
    if (this.benchmark) {
      const idx = lastIndexOnOrBefore(this.benchmark.closes, date);
      const price = idx >= 0 ? priceStatsAt(this.benchmark.closes, idx) : null;
      const vixIdx = this.vix ? lastIndexOnOrBefore(this.vix, date) : -1;
      regime = classifyRegime(price ? { symbol: this.benchmark.symbol, price } : null, {
        vix: vixIdx >= 0 ? this.vix![vixIdx]!.close : null,
      });
    }
    this.regimes.set(date, regime);
    return regime;
  }

  /** 그날까지의 일봉으로 정한 변동성 상한 (봇의 computeQuantSignals 그대로) */
  capAt(idx: number, rules: BacktestRules): { max: number; reason: string } {
    const key = this.closes[idx]!.date;
    const hit = this.caps.get(key);
    if (hit) return hit;
    const candles = candlesUpTo(this.closes, idx);
    const quant = computeQuantSignals(
      computePriceStats(candles),
      null,
      { maxWeightPerStock: rules.maxWeightPerStock, maxRiskPerStock: rules.maxRiskPerStock },
      { window: rules.volatilityWindow, volatility1y: computeLongTermStats(candles)?.volatility1y ?? null },
    );
    const cap = { max: quant.maxWeight, reason: quant.maxWeightReason };
    this.caps.set(key, cap);
    return cap;
  }
}

/** 봇 규칙으로 매일 돌린다. withStep = false 면 나눠 사기만 끈다 (나머지 규칙은 그대로). */
function simulateRules(
  ctx: Context,
  window: { startIdx: number; endIdx: number },
  rules: BacktestRules,
  targetWeight: number,
  withStep: boolean,
): { outcome: StrategyOutcome; decisions: number; regimeCount: BacktestResult["regimeCount"] } {
  const { symbol, closes } = ctx;
  const book = new Book(rules.budget);
  const regimeCount: BacktestResult["regimeCount"] = { bull: 0, correction: 0, bear: 0, unknown: 0 };
  let decisions = 0;
  let last: { date: string; price: number } | null = null;
  let haltedOn: string | null = null;

  for (let i = window.startIdx; i <= window.endIdx; i++) {
    const { date, close: price } = closes[i]!;
    const equity = book.equity(price);

    // 손실 한도: 판단하는 날이 아니어도 돌 때마다 확인하고, 걸리면 멈춘다 (사람이 다시 켜기 전까지 들고만 있다).
    if (!haltedOn && equity < rules.stopIfEquityBelow * rules.budget) haltedOn = date;
    if (!haltedOn && shouldDecide(rules, symbol, date, price, last)) {
      decisions += 1;
      const regime = ctx.regimeOn(date);
      regimeCount[regime?.kind ?? "unknown"] += 1;
      const step = withStep ? regimeBuyStep(rules.maxBuyStepPerDecision, regime, rules.bearMarketBuyStepFactor) : 1;
      const targets = normalizeDecision(
        standInDecision(symbol, targetWeight),
        [symbol],
        new Map([[symbol, book.weight(price)]]),
        {
          maxWeightPerStock: rules.maxWeightPerStock,
          minCashWeight: rules.minCashWeight,
          caps: new Map([[symbol, ctx.capAt(i, rules)]]),
          sellOnVolatilityCap: rules.sellOnVolatilityCap,
          maxBuyStep: buyStepWithOrderFloor(step, equity, {
            market: "US",
            minTradeAmount: rules.minTradeAmount,
            rebalanceThreshold: rules.rebalanceThreshold,
          }),
          // AI 대신 쓰는 판단은 늘 같은 목표라서, 두 번째 판단부터는 '지난번보다 낮추지 않음'이 된다.
          ...(rules.holdWinners && last ? { holdWinners: { previousTargets: new Map([[symbol, targetWeight]]) } } : {}),
        },
      );
      const plan = planOrders({
        market: "US",
        positions: book.shares > 0 ? [{ symbol, quantity: book.shares }] : [],
        prices: new Map([[symbol, price]]),
        weights: targets.weights,
        botCash: book.cash,
        buyBlocked: new Set(),
        maxOrderAmount: rules.maxOrderAmount,
        minTradeAmount: rules.minTradeAmount,
        maxOrdersPerRun: rules.maxOrdersPerRun,
        rebalanceThreshold: rules.rebalanceThreshold,
      });
      for (const o of plan.orders) {
        if (o.side === "BUY") book.buy(date, price, o.amount ?? o.estValue, regime?.kind ?? null);
        else book.sell(date, price, o.quantity ?? 0, regime?.kind ?? null);
      }
      last = { date, price };
    }
    book.mark(date, price);
  }
  return { outcome: book.outcome(withStep ? "bot" : "noStep", haltedOn), decisions, regimeCount };
}

/** 정한 날짜에 정한 금액만 사고 들고 있는다. lump = 첫날 한 번, dca = 7일마다 같은 금액을 times 번. */
function simulateSchedule(
  ctx: Context,
  window: { startIdx: number; endIdx: number },
  budget: number,
  kind: "lump" | "dca",
  targetWeight: number,
  times: number,
): StrategyOutcome {
  const book = new Book(budget);
  const amount = (budget * targetWeight) / times;
  let bought = 0;
  let lastBuy: string | null = null;
  for (let i = window.startIdx; i <= window.endIdx; i++) {
    const { date, close: price } = ctx.closes[i]!;
    const due = lastBuy === null || Date.parse(date) - Date.parse(lastBuy) >= WEEK_DAYS * DAY_MS - CADENCE_TOLERANCE_MS;
    if (bought < times && due) {
      book.buy(date, price, amount, null);
      bought += 1;
      lastBuy = date;
    }
    book.mark(date, price);
  }
  return book.outcome(kind, null);
}

/** 봇의 판단 조건: 첫 판단, 판단 주기가 지남, 마지막 판단 때보다 크게 움직임 (findReviewTriggers 그대로) */
function shouldDecide(
  rules: BacktestRules,
  symbol: string,
  date: string,
  price: number,
  last: { date: string; price: number } | null,
): boolean {
  if (!last) return true;
  if (Date.parse(date) >= Date.parse(last.date) + rules.rebalanceEveryDays * DAY_MS - CADENCE_TOLERANCE_MS) return true;
  const mode = {
    lastDecision: {
      at: last.date,
      summary: "",
      positions: [{ symbol, target_weight: 0, thesis: "", price_at_decision: last.price }],
    },
  };
  const triggers = findReviewTriggers(
    { priceAlerts: [], reviewOnMove: rules.reviewOnMove, universe: [symbol] },
    new Map([[symbol, price]]),
    mode,
    "US",
  );
  return triggers.length > 0;
}

/** AI 대신 쓰는 판단: 이 종목을 targetWeight 만큼 들고 싶다 */
function standInDecision(symbol: string, targetWeight: number): Decision {
  return {
    market_view: "",
    positions: [
      {
        symbol,
        target_weight: targetWeight,
        conviction: "medium",
        challenge: false,
        thesis: "",
        risks: "",
        evidence: [],
        scenarios: [],
        sell_triggers: [],
        watch: [],
      },
    ],
    cash_weight: 1 - targetWeight,
    summary: "",
    lessons: [],
  };
}

/** 현금과 주식 수, 매매 기록, 날마다의 자산을 들고 다닌다. */
class Book {
  cash: number;
  shares = 0;
  private boughtValue = 0;
  private boughtShares = 0;
  private readonly trades: BacktestTrade[] = [];
  private readonly path: { date: string; equity: number; weight: number }[] = [];

  constructor(private readonly budget: number) {
    this.cash = budget;
  }

  equity(price: number): number {
    return this.cash + this.shares * price;
  }

  weight(price: number): number {
    const equity = this.equity(price);
    return equity > 0 ? (this.shares * price) / equity : 0;
  }

  buy(date: string, price: number, amount: number, regime: RegimeKind | null): void {
    const value = Math.min(amount, this.cash);
    if (!(value > 0) || !(price > 0)) return;
    const qty = value / price;
    this.cash -= value;
    this.shares += qty;
    this.boughtValue += value;
    this.boughtShares += qty;
    this.trades.push({ date, side: "BUY", price, value: roundTo(value, 2), weightAfter: ratio(this.weight(price)), regime });
  }

  sell(date: string, price: number, quantity: number, regime: RegimeKind | null): void {
    const qty = Math.min(quantity, this.shares);
    if (!(qty > 0) || !(price > 0)) return;
    this.shares -= qty;
    this.cash += qty * price;
    this.trades.push({ date, side: "SELL", price, value: roundTo(qty * price, 2), weightAfter: ratio(this.weight(price)), regime });
  }

  mark(date: string, price: number): void {
    this.path.push({ date, equity: this.equity(price), weight: this.weight(price) });
  }

  outcome(kind: StrategyKind, haltedOn: string | null): StrategyOutcome {
    const path = this.path;
    let worstIdx = 0;
    let peak = this.budget;
    let maxDrawdown = 0;
    path.forEach((p, i) => {
      if (p.equity < path[worstIdx]!.equity) worstIdx = i;
      peak = Math.max(peak, p.equity);
      maxDrawdown = Math.min(maxDrawdown, p.equity / peak - 1);
    });
    const worst = path[worstIdx]!;
    let recoveredOn: string | null = null;
    if (worst.equity < this.budget) {
      for (let i = worstIdx + 1; i < path.length; i++) {
        if (path[i]!.equity >= this.budget) {
          recoveredOn = path[i]!.date;
          break;
        }
      }
    }
    const end = path[path.length - 1]!;
    return {
      kind,
      finalReturn: ratio(end.equity / this.budget - 1),
      worstVsBudget: ratio(worst.equity / this.budget - 1),
      worstDate: worst.date,
      maxDrawdown: ratio(maxDrawdown),
      recoveredOn,
      avgCost: this.boughtShares > 0 ? roundTo(this.boughtValue / this.boughtShares, 4) : null,
      buyCount: this.trades.filter((t) => t.side === "BUY").length,
      sellCount: this.trades.filter((t) => t.side === "SELL").length,
      endWeight: ratio(end.weight),
      haltedOn,
      trades: this.trades,
    };
  }
}

/** 날짜순으로 맞추고, 같은 날짜는 마지막 값만, 종가가 0 이하인 날은 뺀다. */
function tidy(rows: DailyClose[]): DailyClose[] {
  const byDate = new Map<string, number>();
  for (const r of rows) if (r.close > 0 && Number.isFinite(r.close)) byDate.set(r.date.slice(0, 10), r.close);
  return [...byDate].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, close]) => ({ date, close }));
}

function lastIndexOnOrBefore(rows: DailyClose[], date: string): number {
  let lo = 0;
  let hi = rows.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.date <= date) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** idx 까지의 최근 일봉을 봇이 받는 모양(최신이 먼저)으로 바꾼다. */
function candlesUpTo(rows: DailyClose[], idx: number): Candle[] {
  const out: Candle[] = [];
  for (let i = idx; i >= Math.max(0, idx - LOOKBACK_BARS + 1); i--) {
    const close = String(rows[i]!.close);
    out.push({
      timestamp: rows[i]!.date,
      openPrice: close,
      highPrice: close,
      lowPrice: close,
      closePrice: close,
      volume: "0",
      currency: "USD",
    });
  }
  return out;
}

function priceStatsAt(rows: DailyClose[], idx: number): PriceStats | null {
  return computePriceStats(candlesUpTo(rows, idx));
}

function ratio(value: number): number {
  const r = roundTo(value, 4);
  return r === 0 ? 0 : r;
}
