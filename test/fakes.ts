// 테스트용 가짜 증권사·가짜 AI. 네트워크를 전혀 쓰지 않는다.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Analyst, AnalystInput, AnalystResult, Decision } from "../src/ai/analyst";
import { makePaths, StrategySchema, type Strategy } from "../src/config";
import { TossApiError } from "../src/toss/client";
import type {
  Account,
  Broker,
  Candle,
  CreateOrderRequest,
  CreateOrderResponse,
  HoldingsOverview,
  InvestorTradingRecord,
  KrMarketDay,
  MarketCalendar,
  OrderDetail,
  OrderListQuery,
  Orderbook,
  PriceItem,
  StockInfo,
  StockWarning,
  UsMarketDay,
} from "../src/toss/types";
import { floorTo, kstDate, num } from "../src/util";

export interface FakeStock {
  symbol: string;
  name: string;
  price: number;
  currency?: "KRW" | "USD";
  status?: string;
  securityType?: string;
  warnings?: StockWarning[];
  /** 일봉을 하루씩 번갈아 이만큼 출렁이게 한다 (변동성 시험용, 0.05 = 5%) */
  noise?: number;
  /** 하루 전마다 가격이 이만큼 낮았다고 본다 (기본 0.0005 = 꾸준히 오른 종목). 음수면 내려온 종목 */
  dailyDrift?: number;
}

/** fill = 바로 체결, pending = 접수만, lost = 접수·체결됐는데 응답이 끊김, Error = 그 오류를 던짐(접수 안 됨) */
export type CreateBehavior = "fill" | "pending" | "lost" | Error;

const OPEN_STATUSES = new Set(["PENDING", "PARTIAL_FILLED", "PENDING_CANCEL", "PENDING_REPLACE"]);

export class FakeBroker implements Broker {
  readonly stocks = new Map<string, FakeStock>();
  /** 실제 계좌 보유 수량 (봇이 산 것 + 사용자가 원래 가진 것) */
  readonly holdings = new Map<string, number>();
  readonly orders: CreateOrderRequest[] = [];
  readonly details = new Map<string, OrderDetail>();
  readonly calls: string[] = [];
  buyingPower: number;
  onCreate: (req: CreateOrderRequest, n: number) => CreateBehavior = () => "fill";
  krCalendar: MarketCalendar<KrMarketDay> | null = null;
  usCalendar: MarketCalendar<UsMarketDay> | null = null;
  private seq = 0;

  constructor(
    private readonly now: () => Date,
    stocks: FakeStock[],
    opts: { buyingPower?: number } = {},
  ) {
    for (const s of stocks) this.stocks.set(s.symbol, s);
    this.buyingPower = opts.buyingPower ?? 100_000;
  }

  setPrice(symbol: string, price: number): void {
    this.stocks.get(symbol)!.price = price;
  }

  addDetail(d: OrderDetail): void {
    this.details.set(d.orderId, d);
  }

  private stock(symbol: string): FakeStock {
    const s = this.stocks.get(symbol);
    if (!s) throw new TossApiError(404, "stock-not-found", `없는 종목 ${symbol}`);
    return s;
  }

  async getAccounts(): Promise<Account[]> {
    this.calls.push("getAccounts");
    return [{ accountNo: "12345678901", accountSeq: 1, accountType: "BROKERAGE" }];
  }

  async getHoldings(): Promise<HoldingsOverview> {
    this.calls.push("getHoldings");
    return {
      items: [...this.holdings]
        .filter(([, q]) => q > 0)
        .map(([symbol, q]) => {
          const s = this.stock(symbol);
          return {
            symbol,
            name: s.name,
            marketCountry: s.currency === "USD" ? "US" : "KR",
            currency: s.currency ?? "KRW",
            quantity: String(q),
            lastPrice: String(s.price),
            averagePurchasePrice: String(s.price),
            marketValue: { purchaseAmount: "0", amount: String(q * s.price), amountAfterCost: String(q * s.price) },
          };
        }),
    };
  }

  async getBuyingPower(): Promise<number> {
    this.calls.push("getBuyingPower");
    return this.buyingPower;
  }

  async getSellableQuantity(symbol: string): Promise<number> {
    this.calls.push(`getSellableQuantity:${symbol}`);
    return this.holdings.get(symbol) ?? 0;
  }

  async getPrices(symbols: string[]): Promise<PriceItem[]> {
    this.calls.push("getPrices");
    return symbols
      .filter((s) => this.stocks.has(s))
      .map((s) => ({ symbol: s, timestamp: null, lastPrice: String(this.stock(s).price), currency: this.stock(s).currency ?? "KRW" }));
  }

  async getDailyCandles(symbol: string, count: number): Promise<Candle[]> {
    const s = this.stock(symbol);
    const out: Candle[] = [];
    for (let i = 0; i < count; i++) {
      const close = s.price * (1 - i * (s.dailyDrift ?? 0.0005)) * (i % 2 === 1 ? 1 + (s.noise ?? 0) : 1);
      const day = new Date(this.now().getTime() - i * 86_400_000).toISOString().slice(0, 10);
      out.push({
        timestamp: `${day}T15:30:00+09:00`,
        openPrice: String(close),
        highPrice: String(close * 1.01),
        lowPrice: String(close * 0.99),
        closePrice: String(close),
        volume: "100000",
        currency: s.currency ?? "KRW",
      });
    }
    return out;
  }

  async getStocks(symbols: string[]): Promise<StockInfo[]> {
    this.calls.push("getStocks");
    return symbols
      .filter((s) => this.stocks.has(s))
      .map((symbol) => {
        const s = this.stock(symbol);
        const usd = s.currency === "USD";
        return {
          symbol,
          name: s.name,
          englishName: s.name,
          market: usd ? "NASDAQ" : "KOSPI",
          securityType: s.securityType ?? "STOCK",
          isCommonShare: true,
          status: s.status ?? "ACTIVE",
          currency: usd ? "USD" : "KRW",
          sharesOutstanding: "1000000",
          leverageFactor: null,
          koreanMarketDetail: usd
            ? null
            : { liquidationTrading: false, nxtSupported: false, krxTradingSuspended: false, nxtTradingSuspended: null },
        };
      });
  }

  async getWarnings(symbol: string): Promise<StockWarning[]> {
    return this.stock(symbol).warnings ?? [];
  }

  async getInvestorTrading(): Promise<InvestorTradingRecord[]> {
    return [];
  }

  async getKrCalendar(): Promise<MarketCalendar<KrMarketDay>> {
    this.calls.push("getKrCalendar");
    return this.krCalendar ?? krCalendar(kstDate(this.now()));
  }

  async getUsCalendar(): Promise<MarketCalendar<UsMarketDay>> {
    this.calls.push("getUsCalendar");
    return this.usCalendar ?? usCalendar(kstDate(new Date(this.now().getTime() - 12 * 3_600_000)));
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    const p = String(this.stock(symbol).price);
    return { timestamp: null, currency: this.stock(symbol).currency ?? "KRW", asks: [{ price: p, volume: "1000" }], bids: [{ price: p, volume: "1000" }] };
  }

  async createOrder(req: CreateOrderRequest): Promise<CreateOrderResponse> {
    this.orders.push(req);
    this.calls.push(`createOrder:${req.side}:${req.symbol}`);
    const behavior = this.onCreate(req, this.orders.length);
    if (behavior instanceof Error) throw behavior;

    const s = this.stock(req.symbol);
    const usd = s.currency === "USD";
    const price = "price" in req ? num(req.price) : s.price;
    const qty = "quantity" in req ? num(req.quantity) : floorTo(num(req.orderAmount) / price, 6);
    const filled = behavior !== "pending";
    const amount = qty * price;
    const commission = usd ? floorTo(amount * 0.001, 2) : Math.floor(amount * 0.00015);
    const tax = req.side === "SELL" && !usd ? Math.floor(amount * 0.0015) : 0;
    const orderId = `ord-${++this.seq}`;
    this.details.set(orderId, {
      orderId,
      symbol: req.symbol,
      side: req.side,
      orderType: req.orderType,
      timeInForce: "DAY",
      status: filled ? "FILLED" : "PENDING",
      price: "price" in req ? req.price : null,
      quantity: String(qty),
      orderAmount: "orderAmount" in req ? req.orderAmount : null,
      currency: usd ? "USD" : "KRW",
      orderedAt: this.now().toISOString(),
      canceledAt: null,
      execution: {
        filledQuantity: filled ? String(qty) : "0",
        averageFilledPrice: filled ? String(price) : null,
        filledAmount: filled ? String(amount) : null,
        commission: filled ? String(commission) : null,
        tax: filled ? String(tax) : null,
        filledAt: filled ? this.now().toISOString() : null,
        settlementDate: null,
      },
    });
    if (filled) {
      const held = this.holdings.get(req.symbol) ?? 0;
      if (req.side === "BUY") {
        this.holdings.set(req.symbol, held + qty);
        this.buyingPower -= amount + commission;
      } else {
        this.holdings.set(req.symbol, held - qty);
        this.buyingPower += amount - commission - tax;
      }
    }
    if (behavior === "lost") throw new TypeError("fetch failed");
    return { orderId, clientOrderId: req.clientOrderId };
  }

  async getOrder(orderId: string): Promise<OrderDetail> {
    this.calls.push(`getOrder:${orderId}`);
    const d = this.details.get(orderId);
    if (!d) throw new TossApiError(404, "order-not-found", "주문이 없어요");
    return d;
  }

  async listOrders(q: OrderListQuery): Promise<OrderDetail[]> {
    this.calls.push(`listOrders:${q.status}`);
    return [...this.details.values()].filter((d) => {
      if (OPEN_STATUSES.has(d.status) !== (q.status === "OPEN")) return false;
      if (q.symbol && d.symbol !== q.symbol) return false;
      const day = kstDate(new Date(d.orderedAt));
      return (!q.from || day >= q.from) && (!q.to || day <= q.to);
    });
  }

  async getUsdKrwRate(): Promise<number> {
    return 1400;
  }
}

function shiftDay(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** 09:00~15:30 정규장, 15:20 종가 단일가 */
export function krCalendar(day: string, opts: { holiday?: boolean } = {}): MarketCalendar<KrMarketDay> {
  const mk = (d: string): KrMarketDay => ({
    date: d,
    integrated: {
      preMarket: null,
      regularMarket: {
        startTime: `${d}T09:00:00+09:00`,
        endTime: `${d}T15:30:00+09:00`,
        singlePriceAuctionStartTime: `${d}T15:20:00+09:00`,
      },
      afterMarket: null,
    },
  });
  return {
    today: opts.holiday ? { date: day, integrated: null } : mk(day),
    previousBusinessDay: mk(shiftDay(day, -1)),
    nextBusinessDay: mk(shiftDay(day, 1)),
  };
}

/** 미국 정규장 (한국 시간 23:30 ~ 다음 날 06:00) */
export function usCalendar(day: string): MarketCalendar<UsMarketDay> {
  const mk = (d: string): UsMarketDay => ({
    date: d,
    dayMarket: null,
    preMarket: null,
    regularMarket: { startTime: `${d}T23:30:00+09:00`, endTime: `${shiftDay(d, 1)}T06:00:00+09:00` },
    afterMarket: null,
  });
  return { today: mk(day), previousBusinessDay: mk(shiftDay(day, -1)), nextBusinessDay: mk(shiftDay(day, 1)) };
}

export function decision(weights: [string, number][], cash?: number): Decision {
  const invested = weights.reduce((a, [, w]) => a + w, 0);
  return {
    market_view: "시장은 보합세예요.",
    positions: weights.map(([symbol, w]) => ({
      symbol,
      target_weight: w,
      conviction: "medium",
      challenge: false,
      thesis: `${symbol} 는 실적이 안정적이에요 | 테스트`,
      risks: "경기 둔화",
      evidence: ["매출이 늘었어요"],
      scenarios: [],
      sell_triggers: [],
      watch: [],
    })),
    cash_weight: cash ?? 1 - invested,
    summary: "테스트용 결정이에요.",
    lessons: [],
  };
}

export class FakeAnalyst implements Analyst {
  readonly inputs: AnalystInput[] = [];
  constructor(public next: Decision | Error | ((input: AnalystInput) => Decision)) {}

  async decide(input: AnalystInput): Promise<AnalystResult> {
    this.inputs.push(input);
    if (this.next instanceof Error) throw this.next;
    const d = typeof this.next === "function" ? this.next(input) : this.next;
    return {
      decision: d,
      model: "claude-opus-5-5",
      usage: { inputTokens: 20_000, outputTokens: 3_000 },
      estimatedCostUsd: 0.14,
      fallbackUsed: false,
    };
  }
}

export function testStrategy(overrides: Partial<Record<string, unknown>> = {}): Strategy {
  return StrategySchema.parse({
    market: "KR",
    budget: 100_000,
    universe: ["111111", "222222"],
    maxOrderAmount: 50_000,
    minTradeAmount: 5_000,
    ...overrides,
  });
}

export async function tempPaths() {
  return makePaths(await mkdtemp(join(tmpdir(), "ai-bot-test-")));
}
