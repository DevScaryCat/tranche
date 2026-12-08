// 토스증권 Open API 응답 중 이 봇이 쓰는 부분만 옮겨 적은 타입이에요.
// 기준: https://openapi.tossinvest.com/openapi-docs/latest/openapi.json (v1.2.32)
// 숫자는 모두 소수 문자열("12345.67")로 와요.

import type { Side } from "../util";

export interface Account {
  accountNo: string;
  accountSeq: number;
  accountType: string;
}

export interface Holding {
  symbol: string;
  name: string;
  marketCountry: string;
  currency: string;
  quantity: string;
  lastPrice: string;
  averagePurchasePrice: string;
  marketValue: { purchaseAmount: string; amount: string; amountAfterCost: string };
}

export interface HoldingsOverview {
  items: Holding[];
}

export interface PriceItem {
  symbol: string;
  timestamp: string | null;
  lastPrice: string;
  currency: string;
}

export interface Candle {
  timestamp: string;
  openPrice: string;
  highPrice: string;
  lowPrice: string;
  closePrice: string;
  volume: string;
  currency: string;
}

export interface CandlePage {
  candles: Candle[];
  nextBefore: string | null;
}

export interface StockInfo {
  symbol: string;
  name: string;
  englishName: string;
  market: string;
  securityType: string;
  isCommonShare: boolean;
  status: string;
  currency: string;
  sharesOutstanding: string;
  leverageFactor: string | null;
  koreanMarketDetail: {
    liquidationTrading: boolean;
    nxtSupported: boolean;
    krxTradingSuspended: boolean;
    nxtTradingSuspended: boolean | null;
  } | null;
}

export interface StockWarning {
  warningType: string;
  exchange: string | null;
  startDate: string | null;
  endDate: string | null;
}

export interface InvestorFlow {
  buyVolume: string;
  sellVolume: string;
  netBuyVolume: string;
}

export interface InvestorTradingRecord {
  date: string;
  individual: InvestorFlow | null;
  foreigner: InvestorFlow;
  institution: InvestorFlow;
  otherCorporation: InvestorFlow | null;
  foreignerHolding: { holdingQuantity: string; limitQuantity: string; holdingRate: string } | null;
}

export interface Session {
  startTime: string;
  endTime: string;
  singlePriceAuctionStartTime?: string | null;
}

export interface KrMarketDay {
  date: string;
  integrated: {
    preMarket: Session | null;
    regularMarket: Session | null;
    afterMarket: Session | null;
  } | null;
}

export interface UsMarketDay {
  date: string;
  dayMarket: Session | null;
  preMarket: Session | null;
  regularMarket: Session | null;
  afterMarket: Session | null;
}

export interface MarketCalendar<D> {
  today: D;
  previousBusinessDay: D;
  nextBusinessDay: D;
}

export interface Orderbook {
  timestamp: string | null;
  currency: string;
  asks: { price: string; volume: string }[];
  bids: { price: string; volume: string }[];
}

export interface OrderDetail {
  orderId: string;
  symbol: string;
  side: Side;
  orderType: string;
  timeInForce: string;
  /** PENDING | PENDING_CANCEL | PENDING_REPLACE | PARTIAL_FILLED | FILLED | CANCELED | REJECTED | ... */
  status: string;
  price: string | null;
  quantity: string;
  orderAmount: string | null;
  currency: string;
  orderedAt: string;
  canceledAt: string | null;
  execution: {
    filledQuantity: string;
    averageFilledPrice: string | null;
    filledAmount: string | null;
    commission: string | null;
    tax: string | null;
    filledAt: string | null;
    settlementDate: string | null;
  };
}

/** clientOrderId 를 항상 넣어서, 재시도해도 주문이 두 번 나가지 않게 해요(10분간 멱등). */
export type CreateOrderRequest =
  | {
      clientOrderId: string;
      symbol: string;
      side: Side;
      orderType: "LIMIT";
      price: string;
      quantity: string;
      timeInForce: "DAY";
    }
  | { clientOrderId: string; symbol: string; side: Side; orderType: "MARKET"; quantity: string }
  | { clientOrderId: string; symbol: string; side: "BUY"; orderType: "MARKET"; orderAmount: string };

export interface OrderListQuery {
  /** OPEN = 체결 대기 중, CLOSED = 끝난 주문 */
  status: "OPEN" | "CLOSED";
  symbol?: string;
  /** YYYY-MM-DD (KST, 주문 생성일 기준, 양 끝 포함) */
  from?: string;
  to?: string;
}

export interface CreateOrderResponse {
  orderId: string;
  clientOrderId: string | null;
}

/** 봇이 증권사에 요구하는 기능. 테스트에서는 가짜 구현으로 바꿔 끼워요. */
export interface Broker {
  getAccounts(): Promise<Account[]>;
  getHoldings(): Promise<HoldingsOverview>;
  getBuyingPower(currency: "KRW" | "USD"): Promise<number>;
  getSellableQuantity(symbol: string): Promise<number>;
  getPrices(symbols: string[]): Promise<PriceItem[]>;
  /** 최신 봉이 먼저 오는 일봉 목록 */
  getDailyCandles(symbol: string, count: number): Promise<Candle[]>;
  getStocks(symbols: string[]): Promise<StockInfo[]>;
  getWarnings(symbol: string): Promise<StockWarning[]>;
  getInvestorTrading(symbol: string, count: number): Promise<InvestorTradingRecord[]>;
  getKrCalendar(): Promise<MarketCalendar<KrMarketDay>>;
  getUsCalendar(): Promise<MarketCalendar<UsMarketDay>>;
  getOrderbook(symbol: string): Promise<Orderbook>;
  createOrder(req: CreateOrderRequest): Promise<CreateOrderResponse>;
  getOrder(orderId: string): Promise<OrderDetail>;
  /** 주문 목록 (clientOrderId 는 안 돌려줘요) */
  listOrders(query: OrderListQuery): Promise<OrderDetail[]>;
  getUsdKrwRate(): Promise<number>;
}
