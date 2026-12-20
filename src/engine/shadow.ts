// 정직한 성적표: 봇과 같은 돈으로 굴리는 가상 계좌들과 수익률을 견준다. 매매에는 쓰지 않고 리포트·알림에만 보여 준다.
// - 같은 규칙 1/N: 후보 종목을 똑같이 나눠 담되 봇과 같은 안전장치(변동성 상한, 나눠 사기, 오른 종목 덜 팔기, 최소 현금, 주문 문턱)를 거친다.
//   봇 − 같은 규칙 1/N = AI 가 종목·현금 비중을 고른 효과.
// - 바로 1/N: 판단할 때마다 후보 종목을 똑같이(최소 현금만 남기고) 맞춘다. 같은 규칙 1/N − 바로 1/N = 나눠 사기·상한의 효과.
// - 기준 지수 그대로: 처음에 기준 지수(SPY)를 다 사서 그대로 둔다.
// - 도전 몫 뺀 봇: 처음엔 봇과 똑같이 들고 시작해서, 판단마다 봇의 최종 목표 비중을 따르되 도전 몫으로 표시된 종목만 0 으로 둔다.
//   봇 − 도전 몫 뺀 봇 = 도전 몫의 효과 (도전 몫 한도를 올릴지 정할 때 본다).
// 근거: 14가지 최적화 방법 중 어느 것도 1/N 을 꾸준히 이기지 못했다 (DeMiguel·Garlappi·Uppal 2009, RFS).
// AI 투자 전략은 상승장에서 지나치게 보수적이라 단순 보유보다 뒤처지기 쉽다 (FINSABER, KDD 2026).
// 판단할 때만(그때 가격으로) 값을 매기고 이어 붙인다. 수수료·배당은 넣지 않는다.
import type { Decision } from "../ai/analyst";
import type { Market } from "../util";
import { roundTo } from "../util";
import { normalizeDecision, type DecisionLimits } from "./guardrails";
import { planOrders, type PlanInput } from "./rebalance";

export interface ShadowBook {
  /** 종목별 가상 보유 수량 */
  units: Record<string, number>;
  cash: number;
}

export type ShadowKey = "bot" | "equalRules" | "equalPlain" | "benchmark" | "noChallenge";
type BookKey = Exclude<ShadowKey, "bot">;

export interface ShadowState {
  startedAt: string;
  lastAt: string;
  /** 지난번 예산과 봇이 넣은 돈. 예산이 바뀌거나 판 돈이 예산 밖으로 나가 봇 평가 금액이 바뀐 만큼은 넣고 뺀 돈으로 보고 수익률에서 뺀다 */
  budget: number;
  netInvested?: number;
  /** 기준 지수 계좌가 산 종목 */
  benchmarkSymbol: string;
  /** 시작 대비 누적 배수 (1 = 시작과 같음) */
  index: Record<ShadowKey, number>;
  /** 지난번 잰 금액 (다음 수익률을 이어 붙이는 기준) */
  last: Record<ShadowKey, number>;
  books: Record<BookKey, ShadowBook>;
  /** 지난번 쓴 가격 (이번에 현재가를 못 받은 종목은 이 값으로 잰다) */
  prices: Record<string, number>;
  /** 같은 규칙 1/N 의 지난 목표 비중 (오른 종목 덜 팔기 비교용) */
  equalTargets: Record<string, number>;
  /** 성적표를 갱신한 판단 수 */
  decisions: number;
}

export interface ShadowView {
  since: string;
  decisions: number;
  benchmarkSymbol: string;
  /** 시작 뒤 누적 수익률 (0.05 = +5%) */
  returns: Record<ShadowKey, number>;
}

export interface ShadowInput {
  now: Date;
  /** 봇 평가 금액 = 장부상 보유 평가액 + 예산 잔여분 (예산 대비 성과를 보는 금액) */
  botEquity: number;
  budget: number;
  /** 봇이 넣은 돈 (산 금액 − 판 금액). 예산이 바뀌었을 때 봇 평가 금액이 실제로 얼마나 바뀌는지 계산하는 데 쓴다 */
  netInvested: number;
  /** 봇 장부의 수량, 후보에서 빠진 종목 포함 (도전 몫 뺀 봇 계좌를 봇과 똑같이 시작하는 데 쓴다) */
  botHoldings: Map<string, number>;
  /**
   * 똑같이 나눠 담기·기준 지수 계좌가 굴릴 수 있는 비율 (0~1, 1 = 제약 없음) = (장부 평가액 + 쓸 수 있는 현금) ÷ 봇 평가 금액.
   * 계좌 달러가 남은 예산보다 적으면 1 보다 작다. 봇이 쓰지 못한 돈을 가상 계좌만 쓰면 비교가 기울어서, 같은 비율만큼만 굴린다.
   */
  investable: number;
  /**
   * 도전 몫 뺀 계좌용 비율 = 봇이 실제로 굴린 금액(후보 종목 보유 + 쓸 수 있는 현금) ÷ 예산만큼 달러가 있었다면 굴렸을 금액.
   * 봇의 목표 비중은 굴린 금액 대비라, 이 비율을 곱해 가상 계좌(후보 종목 보유 + 현금) 대비로 바꾼다.
   */
  sleeveInvestable: number;
  universe: string[];
  /** 현재가 (후보 종목과 가상 계좌가 들고 있는 종목) */
  prices: Map<string, number>;
  benchmarkSymbol: string;
  benchmarkPrice: number | null;
  market: Market;
  /** 봇이 이번 판단에 쓴 안전장치 그대로 (도전 몫·계좌 현금 부족 보정은 빼고 넘긴다) */
  limits: Pick<DecisionLimits, "maxWeightPerStock" | "minCashWeight" | "caps" | "sellOnVolatilityCap" | "maxBuyStep">;
  holdWinners: boolean;
  /** 봇이 이번 판단에서 정한 최종 목표 비중과 그중 도전 몫으로 표시된 종목 */
  botTargets: Map<string, number>;
  challenge: Set<string>;
  buyBlocked: Set<string>;
  maxOrderAmount: number;
  minTradeAmount: number;
  maxOrdersPerRun: number;
  rebalanceThreshold: number;
}

const KEYS: ShadowKey[] = ["bot", "equalRules", "equalPlain", "benchmark", "noChallenge"];
const BOOKS: BookKey[] = ["equalRules", "equalPlain", "benchmark", "noChallenge"];

/**
 * 판단 한 번마다 부른다: 지난번 뒤의 수익률을 이어 붙이고, 가상 계좌들을 이번 판단에 맞춰 다시 맞춘다.
 * prev 가 없으면 지금 봇 평가 금액으로 모든 계좌를 시작한다. 순수 계산이라 매매에 영향을 주지 않는다.
 */
export function updateShadow(prev: ShadowState | undefined, input: ShadowInput): { state: ShadowState; view: ShadowView } {
  const state = prev ? clone(prev) : start(input);
  for (const [s, p] of input.prices) if (p > 0) state.prices[s] = p;
  const priceOf = (symbol: string) => state.prices[symbol] ?? 0;
  // 기준 지수 계좌는 처음 정한 종목만 따른다. 이번에 다른 기준 종목의 가격이 왔으면 쓰지 않는다.
  if (input.benchmarkSymbol === state.benchmarkSymbol && input.benchmarkPrice && input.benchmarkPrice > 0) {
    state.prices[state.benchmarkSymbol] = input.benchmarkPrice;
  }
  const benchPrice = priceOf(state.benchmarkSymbol);
  const value = (book: ShadowBook) => valueOfBook(book, priceOf);
  // 나중에 더한 계좌가 없는 예전 기록이면, 이번 판단 뒤 지금 봇과 똑같이 들고 시작한다 (그때부터의 차이만 잰다)
  const addNoChallenge = !state.books.noChallenge;

  if (prev) {
    // 봇 평가 금액 = 장부 평가액 + 예산 잔여분(예산 − 넣은 돈, 0 아래면 0). 예산이 바뀌거나, 넣은 돈이 예산을 넘은 채로 팔아
    // 판 돈이 예산 밖으로 나가면 가격과 상관없이 평가 금액이 바뀐다. 그만큼을 넣고 뺀 돈으로 본다.
    // 보통의 사고팔기는 장부 평가액과 예산 잔여분이 같은 만큼 반대로 움직여서 0 이 된다.
    const prevN = state.netInvested ?? input.netInvested;
    const flow =
      Math.max(0, input.budget - input.netInvested) - Math.max(0, state.budget - prevN) + (input.netInvested - prevN);
    const values: Record<ShadowKey, number> = {
      bot: input.botEquity - flow,
      equalRules: value(state.books.equalRules),
      equalPlain: value(state.books.equalPlain),
      benchmark: value(state.books.benchmark),
      noChallenge: addNoChallenge ? 0 : value(state.books.noChallenge),
    };
    for (const k of KEYS) {
      if (k === "noChallenge" && addNoChallenge) continue;
      const before = state.last[k];
      if (before > 0 && values[k] > 0) state.index[k] *= values[k] / before;
    }
    for (const k of BOOKS) {
      if (k === "noChallenge" && addNoChallenge) continue;
      state.books[k].cash += flow;
      settleNegativeCash(state.books[k], priceOf);
    }
    state.budget = input.budget;
    state.decisions += 1;
  }

  if (addNoChallenge) {
    state.books.noChallenge = botBook(input);
    state.index.noChallenge = state.index.bot;
  }

  // 이번 판단에 맞춰 가상 계좌를 다시 맞춘다. 봇은 후보에서 빠진 종목을 건드리지 않으므로 도전 몫 뺀 계좌도 그대로 둔다.
  for (const k of ["equalRules", "equalPlain"] as const) sellOutsideUniverse(state.books[k], input.universe, priceOf);
  rebalancePlain(state.books.equalPlain, input, priceOf);
  rebalanceRules(state, input, priceOf);
  rebalanceNoChallenge(state.books.noChallenge, input, priceOf);
  if (benchPrice > 0 && state.books.benchmark.cash > 0) {
    // 기준 지수 계좌: 현금이 있으면 (처음, 예산이 늘었을 때) 굴릴 수 있는 만큼 산다. 파는 일은 없다.
    const book = state.books.benchmark;
    const held = (book.units[state.benchmarkSymbol] ?? 0) * benchPrice;
    const buy = Math.min(book.cash, Math.max(0, clamp01(input.investable) * (held + book.cash) - held));
    if (buy > 0) {
      book.units[state.benchmarkSymbol] = (book.units[state.benchmarkSymbol] ?? 0) + buy / benchPrice;
      book.cash -= buy;
    }
  }
  // 다시 맞춘 뒤의 금액을 다음 수익률의 기준으로 둔다 (수수료를 넣지 않아서 금액은 그대로다)
  state.last.bot = input.botEquity;
  state.netInvested = input.netInvested;
  for (const k of BOOKS) state.last[k] = value(state.books[k]);
  state.lastAt = input.now.toISOString();

  return {
    state,
    view: {
      since: state.startedAt,
      decisions: state.decisions,
      benchmarkSymbol: state.benchmarkSymbol,
      returns: Object.fromEntries(KEYS.map((k) => [k, roundTo(state.index[k] - 1, 4)])) as Record<ShadowKey, number>,
    },
  };
}

/** 가상 계좌들이 들고 있는 종목 (현재가를 받아 와야 하는 종목) */
export function shadowHeldSymbols(state: ShadowState | undefined): string[] {
  if (!state) return [];
  const out = new Set<string>();
  for (const book of Object.values(state.books)) {
    for (const [s, u] of Object.entries(book?.units ?? {})) if (u > 0) out.add(s);
  }
  return [...out].sort();
}

function start(input: ShadowInput): ShadowState {
  const v = input.botEquity;
  const cashBook = (): ShadowBook => ({ units: {}, cash: v });
  const noChallenge = botBook(input);
  return {
    startedAt: input.now.toISOString(),
    lastAt: input.now.toISOString(),
    budget: input.budget,
    netInvested: input.netInvested,
    benchmarkSymbol: input.benchmarkSymbol,
    index: { bot: 1, equalRules: 1, equalPlain: 1, benchmark: 1, noChallenge: 1 },
    last: { bot: v, equalRules: v, equalPlain: v, benchmark: v, noChallenge: v },
    books: { equalRules: cashBook(), equalPlain: cashBook(), benchmark: cashBook(), noChallenge },
    prices: {},
    equalTargets: {},
    decisions: 1,
  };
}

/** 봇이 지금 들고 있는 그대로의 계좌 (나머지는 봇 평가 금액에 맞춰 현금으로) */
function botBook(input: ShadowInput): ShadowBook {
  const units: Record<string, number> = {};
  let held = 0;
  for (const [s, q] of input.botHoldings) {
    const p = input.prices.get(s) ?? 0;
    if (q > 0 && p > 0) {
      units[s] = q;
      held += q * p;
    }
  }
  return { units, cash: Math.max(0, input.botEquity - held) };
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}

function clone(s: ShadowState): ShadowState {
  return JSON.parse(JSON.stringify(s)) as ShadowState;
}

function valueOfBook(book: ShadowBook, priceOf: (s: string) => number): number {
  return book.cash + Object.entries(book.units).reduce((a, [s, u]) => a + u * priceOf(s), 0);
}

/** 예산이 줄어 현금이 음수가 되면 들고 있는 종목을 같은 비율로 팔아 메운다 (빚으로 굴리지 않게) */
function settleNegativeCash(book: ShadowBook, priceOf: (s: string) => number): void {
  if (book.cash >= 0) return;
  const held = Object.entries(book.units).reduce((a, [s, u]) => a + u * priceOf(s), 0);
  const keep = held > 0 ? Math.max(0, (held + book.cash) / held) : 0;
  for (const s of Object.keys(book.units)) {
    book.units[s] = book.units[s]! * keep;
    if (!(book.units[s]! > 1e-12)) delete book.units[s];
  }
  book.cash = 0;
}

/** 후보에서 빠진 종목은 판다 (이번에 현재가를 못 받았으면 지난 가격으로) */
function sellOutsideUniverse(book: ShadowBook, universe: string[], priceOf: (s: string) => number): void {
  const keep = new Set(universe);
  for (const [s, u] of Object.entries(book.units)) {
    if (keep.has(s)) continue;
    book.cash += u * priceOf(s);
    delete book.units[s];
  }
}

/** 값이 매겨지는 후보 종목 (현재가나 지난 가격이 있는 것) */
function priced(input: ShadowInput, priceOf: (s: string) => number): string[] {
  return input.universe.filter((s) => priceOf(s) > 0);
}

/** 바로 1/N: 최소 현금만 남기고 값이 매겨지는 후보 종목을 똑같이 담는다 */
function rebalancePlain(book: ShadowBook, input: ShadowInput, priceOf: (s: string) => number): void {
  const symbols = priced(input, priceOf);
  const value = valueOfBook(book, priceOf);
  if (!(value > 0) || symbols.length === 0) return;
  const w = ((1 - input.limits.minCashWeight) * clamp01(input.investable)) / symbols.length;
  book.units = w > 0 ? Object.fromEntries(symbols.map((s) => [s, (value * w) / priceOf(s)])) : {};
  book.cash = value * (1 - w * symbols.length);
}

/** 같은 규칙 1/N: 1/N 목표를 봇과 같은 안전장치와 주문 계획에 통과시킨 결과대로 사고판다 */
function rebalanceRules(state: ShadowState, input: ShadowInput, priceOf: (s: string) => number): void {
  const book = state.books.equalRules;
  const symbols = priced(input, priceOf);
  if (symbols.length === 0) return;
  const equity = valueOfBook(book, priceOf);
  if (!(equity > 0)) return;
  const current = new Map(
    Object.entries(book.units)
      .filter(([, u]) => u > 0)
      .map(([s, u]) => [s, (u * priceOf(s)) / equity]),
  );
  const target = ((1 - input.limits.minCashWeight) * clamp01(input.investable)) / symbols.length;
  const previousTargets = new Map(Object.entries(state.equalTargets));
  const targets = normalizeDecision(equalDecision(symbols, target), input.universe, current, {
    ...input.limits,
    ...(input.holdWinners && previousTargets.size > 0 ? { holdWinners: { previousTargets } } : {}),
  });
  trade(book, targets.weights, input, priceOf);
  state.equalTargets = Object.fromEntries([...targets.weights].map(([s, w]) => [s, roundTo(w, 4)]));
}

/**
 * 도전 몫 뺀 봇: 봇의 최종 목표 비중에서 도전 몫 종목만 0 으로 두고 같은 주문 규칙으로 맞춘다.
 * 봇의 목표 비중은 봇이 실제로 굴린 금액(달러가 모자라면 더 작다) 대비라, 가상 계좌 금액 대비로 바꿔(sleeveInvestable 을 곱해) 쓴다.
 */
function rebalanceNoChallenge(book: ShadowBook, input: ShadowInput, priceOf: (s: string) => number): void {
  const share = clamp01(input.sleeveInvestable);
  const weights = new Map<string, number>();
  for (const s of input.universe) {
    if (!(priceOf(s) > 0)) continue;
    weights.set(s, input.challenge.has(s) ? 0 : (input.botTargets.get(s) ?? 0) * share);
  }
  trade(book, weights, input, priceOf);
}

/**
 * 목표 비중대로 봇과 같은 주문 계획을 세우고, 그 주문을 계획한 가격에 체결된 것으로 친다.
 * 목표에 없는 종목(후보에서 빠진 종목)은 건드리지 않고, 비중도 목표 종목과 현금만으로 잰다 (봇과 같은 방식).
 */
function trade(book: ShadowBook, weights: Map<string, number>, input: ShadowInput, priceOf: (s: string) => number): void {
  const held = Object.entries(book.units).filter(([s, u]) => u > 0 && priceOf(s) > 0 && weights.has(s));
  const plan = planOrders({
    market: input.market,
    positions: held.map(([symbol, quantity]) => ({ symbol, quantity })),
    prices: new Map([...weights.keys()].map((s) => [s, priceOf(s)])),
    weights,
    botCash: Math.max(0, book.cash),
    buyBlocked: input.buyBlocked,
    maxOrderAmount: input.maxOrderAmount,
    minTradeAmount: input.minTradeAmount,
    maxOrdersPerRun: input.maxOrdersPerRun,
    rebalanceThreshold: input.rebalanceThreshold,
  } satisfies PlanInput);
  // 파는 것을 먼저 반영해야 그 돈으로 사는 주문이 현금 부족에 걸리지 않는다
  const orders = [...plan.orders].sort((a, b) => (a.side === b.side ? 0 : a.side === "SELL" ? -1 : 1));
  for (const o of orders) {
    if (!(o.estPrice > 0)) continue;
    if (o.side === "BUY") {
      const amount = Math.min(book.cash, o.amount ?? (o.quantity ?? 0) * o.estPrice);
      if (!(amount > 0)) continue;
      book.units[o.symbol] = (book.units[o.symbol] ?? 0) + amount / o.estPrice;
      book.cash -= amount;
    } else {
      const qty = Math.min(book.units[o.symbol] ?? 0, o.quantity ?? 0);
      book.units[o.symbol] = (book.units[o.symbol] ?? 0) - qty;
      book.cash += qty * o.estPrice;
      if (!(book.units[o.symbol]! > 1e-12)) delete book.units[o.symbol];
    }
  }
}

/** 후보 종목을 모두 같은 비중으로 적은 가상 결정 */
function equalDecision(symbols: string[], weight: number): Decision {
  return {
    market_view: "",
    positions: symbols.map((symbol) => ({
      symbol,
      target_weight: weight,
      conviction: "medium",
      challenge: false,
      thesis: "",
      risks: "",
      evidence: [],
      scenarios: [],
      sell_triggers: [],
      watch: [],
    })),
    cash_weight: 1 - weight * symbols.length,
    summary: "",
    lessons: [],
  };
}
