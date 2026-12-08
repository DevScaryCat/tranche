import { chmod } from "node:fs/promises";
import { num, readJson, sleep as realSleep, writeJsonAtomic } from "../util";
import type {
  Account,
  Broker,
  Candle,
  CandlePage,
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
} from "./types";

const DEFAULT_BASE_URL = "https://openapi.tossinvest.com";
/** 그룹별 초당 한도가 1~20회라서 요청 사이를 최소 0.25초 띄워요. */
const MIN_GAP_MS = 250;

export class TossApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly data: unknown;

  constructor(status: number, code: string, message: string, requestId?: string, data?: unknown) {
    super(`[토스증권 ${status} ${code}] ${message}${hintFor(code)}`);
    this.name = "TossApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.data = data;
  }
}

function hintFor(code: string): string {
  switch (code) {
    case "ip-not-allowed":
    case "access_denied":
      return " → 토스증권 WTS > 설정 > Open API > 허용 IP 관리에 지금 이 컴퓨터의 공인 IP를 등록하세요.";
    case "invalid_client":
      return " → .env 의 TOSS_CLIENT_ID / TOSS_CLIENT_SECRET 값을 WTS 화면의 복사 버튼으로 다시 붙여넣으세요.";
    case "investor-exchange-not-integrated":
      return " → 토스증권 앱의 거래소 설정을 '통합(SOR)'으로 바꿔야 Open API 국내 주문이 돼요.";
    case "prerequisite-required":
      return " → 토스증권 앱에서 해당 종목 구매 화면에 들어가 안내되는 등록 절차를 먼저 마쳐야 해요.";
    case "token-revoked":
      return " → 같은 키로 다른 프로그램이 토큰을 새로 받으면 이전 토큰이 끊겨요. 이 봇 전용 키를 쓰세요.";
    default:
      return "";
  }
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
  clientId: string;
}

export interface TokenStore {
  load(): Promise<CachedToken | null>;
  save(token: CachedToken): Promise<void>;
}

/** 토큰은 클라이언트당 1개만 유효해서, 매번 새로 받지 않고 파일에 보관해 재사용해요. */
export class FileTokenStore implements TokenStore {
  constructor(private readonly path: string) {}

  async load(): Promise<CachedToken | null> {
    return readJson<CachedToken | null>(this.path, null);
  }

  async save(token: CachedToken): Promise<void> {
    await writeJsonAtomic(this.path, token, 0o600);
    await chmod(this.path, 0o600);
  }
}

export interface TossClientOptions {
  clientId: string;
  clientSecret: string;
  accountSeq?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  tokenStore?: TokenStore;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type Query = Record<string, string | number | boolean | undefined>;

interface CallOptions {
  query?: Query;
  body?: unknown;
  /** 계좌·주문 API 는 X-Tossinvest-Account 헤더가 필요해요 */
  account?: boolean;
  /** GET 이 아닌 요청도 재시도해도 되는지 (clientOrderId 로 멱등이 보장될 때만 true) */
  idempotent?: boolean;
}

export class TossClient implements Broker {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenStore: TokenStore | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private accountSeq: number | undefined;
  private token: CachedToken | null = null;
  private tokenLoaded = false;
  private lastRequestAt = 0;

  constructor(opts: TossClientOptions) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.accountSeq = opts.accountSeq;
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.tokenStore = opts.tokenStore;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
  }

  // ── 인증 ──────────────────────────────────────────────

  private async getToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      if (!this.tokenLoaded) {
        this.token = (await this.tokenStore?.load()) ?? null;
        this.tokenLoaded = true;
      }
      const t = this.token;
      if (t && t.clientId === this.clientId && t.expiresAt - this.now() > 5 * 60_000) return t.accessToken;
    }

    await this.throttle();
    const res = await this.fetchImpl(`${this.baseUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const body = (await safeJson(res)) as { error?: string; error_description?: string } | null;
      const code = res.status === 403 ? "ip-not-allowed" : (body?.error ?? `http-${res.status}`);
      throw new TossApiError(res.status, code, body?.error_description ?? "토큰 발급 실패");
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = {
      accessToken: json.access_token,
      expiresAt: this.now() + json.expires_in * 1000,
      clientId: this.clientId,
    };
    await this.tokenStore?.save(this.token);
    return this.token.accessToken;
  }

  private async resolveAccountSeq(): Promise<number> {
    if (this.accountSeq !== undefined) return this.accountSeq;
    const accounts = await this.getAccounts();
    if (accounts.length === 0) throw new Error("토스증권 종합매매 계좌를 찾지 못했어요.");
    if (accounts.length > 1) {
      const list = accounts.map((a) => `accountSeq=${a.accountSeq} (${a.accountNo})`).join(", ");
      throw new Error(`계좌가 여러 개예요. .env 의 TOSS_ACCOUNT_SEQ 에 쓸 계좌를 적어주세요: ${list}`);
    }
    this.accountSeq = accounts[0]!.accountSeq;
    return this.accountSeq;
  }

  // ── 공통 요청 ─────────────────────────────────────────

  private async throttle(): Promise<void> {
    const wait = this.lastRequestAt + MIN_GAP_MS - this.now();
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = this.now();
  }

  private async call<T>(method: "GET" | "POST", path: string, opts: CallOptions = {}): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const retryable = method === "GET" || opts.idempotent === true;
    let attempt = 0;
    let refreshed = false;

    for (;;) {
      attempt += 1;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${await this.getToken()}`,
        Accept: "application/json",
      };
      if (opts.account) headers["X-Tossinvest-Account"] = String(await this.resolveAccountSeq());
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";

      await this.throttle();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        if (retryable && attempt < 4) {
          await this.sleep(backoff(attempt));
          continue;
        }
        throw err;
      }

      if (res.ok) {
        const json = (await res.json()) as { result: T };
        return json.result;
      }

      const body = (await safeJson(res)) as {
        error?: { requestId?: string; code?: string; message?: string; data?: unknown };
      } | null;
      const code = body?.error?.code ?? `http-${res.status}`;
      const message = body?.error?.message ?? res.statusText;

      if (res.status === 401 && !refreshed && ["expired-token", "token-revoked", "invalid-token"].includes(code)) {
        refreshed = true;
        await this.getToken(true);
        attempt -= 1;
        continue;
      }
      if (res.status === 429 && attempt < 5) {
        const retryAfter = num(res.headers.get("Retry-After"), 0);
        await this.sleep(retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }
      if (res.status === 409 && code === "request-in-progress" && attempt < 6) {
        await this.sleep(1500);
        continue;
      }
      if (res.status >= 500 && retryable && attempt < 4) {
        await this.sleep(backoff(attempt));
        continue;
      }
      throw new TossApiError(
        res.status,
        code,
        message,
        body?.error?.requestId ?? res.headers.get("X-Request-Id") ?? undefined,
        body?.error?.data,
      );
    }
  }

  // ── 계좌·자산 ─────────────────────────────────────────

  getAccounts(): Promise<Account[]> {
    return this.call<Account[]>("GET", "/api/v1/accounts");
  }

  getHoldings(): Promise<HoldingsOverview> {
    return this.call<HoldingsOverview>("GET", "/api/v1/holdings", { account: true });
  }

  async getBuyingPower(currency: "KRW" | "USD"): Promise<number> {
    const r = await this.call<{ cashBuyingPower: string }>("GET", "/api/v1/buying-power", {
      account: true,
      query: { currency },
    });
    return num(r.cashBuyingPower);
  }

  async getSellableQuantity(symbol: string): Promise<number> {
    const r = await this.call<{ sellableQuantity: string }>("GET", "/api/v1/sellable-quantity", {
      account: true,
      query: { symbol },
    });
    return num(r.sellableQuantity);
  }

  // ── 시세·종목 ─────────────────────────────────────────

  async getPrices(symbols: string[]): Promise<PriceItem[]> {
    const out: PriceItem[] = [];
    for (const chunk of chunks(symbols, 200)) {
      out.push(...(await this.call<PriceItem[]>("GET", "/api/v1/prices", { query: { symbols: chunk.join(",") } })));
    }
    return out;
  }

  async getDailyCandles(symbol: string, count: number): Promise<Candle[]> {
    const out: Candle[] = [];
    let before: string | undefined;
    while (out.length < count) {
      const page = await this.call<CandlePage>("GET", "/api/v1/candles", {
        query: { symbol, interval: "1d", count: Math.min(200, count - out.length), before },
      });
      out.push(...page.candles);
      if (!page.nextBefore || page.candles.length === 0) break;
      before = page.nextBefore;
    }
    return out;
  }

  async getStocks(symbols: string[]): Promise<StockInfo[]> {
    const out: StockInfo[] = [];
    for (const chunk of chunks(symbols, 200)) {
      out.push(...(await this.call<StockInfo[]>("GET", "/api/v1/stocks", { query: { symbols: chunk.join(",") } })));
    }
    return out;
  }

  getWarnings(symbol: string): Promise<StockWarning[]> {
    return this.call<StockWarning[]>("GET", `/api/v1/stocks/${encodeURIComponent(symbol)}/warnings`);
  }

  async getInvestorTrading(symbol: string, count: number): Promise<InvestorTradingRecord[]> {
    const r = await this.call<{ records: InvestorTradingRecord[] }>(
      "GET",
      `/api/v1/stocks/${encodeURIComponent(symbol)}/investor-trading`,
      { query: { count: Math.min(100, count) } },
    );
    return r.records;
  }

  getKrCalendar(): Promise<MarketCalendar<KrMarketDay>> {
    return this.call<MarketCalendar<KrMarketDay>>("GET", "/api/v1/market-calendar/KR");
  }

  getUsCalendar(): Promise<MarketCalendar<UsMarketDay>> {
    return this.call<MarketCalendar<UsMarketDay>>("GET", "/api/v1/market-calendar/US");
  }

  getOrderbook(symbol: string): Promise<Orderbook> {
    return this.call<Orderbook>("GET", "/api/v1/orderbook", { query: { symbol } });
  }

  async getUsdKrwRate(): Promise<number> {
    const r = await this.call<{ midRate: string; rate: string }>("GET", "/api/v1/exchange-rate", {
      query: { baseCurrency: "USD", quoteCurrency: "KRW" },
    });
    return num(r.midRate, num(r.rate));
  }

  // ── 주문 ──────────────────────────────────────────────

  createOrder(req: CreateOrderRequest): Promise<CreateOrderResponse> {
    if (!req.clientOrderId) throw new Error("clientOrderId 없이 주문하지 않아요");
    return this.call<CreateOrderResponse>("POST", "/api/v1/orders", { account: true, body: req, idempotent: true });
  }

  getOrder(orderId: string): Promise<OrderDetail> {
    return this.call<OrderDetail>("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`, { account: true });
  }

  async listOrders(q: OrderListQuery): Promise<OrderDetail[]> {
    const out: OrderDetail[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.call<{ orders: OrderDetail[]; nextCursor: string | null; hasNext: boolean }>("GET", "/api/v1/orders", {
        account: true,
        query: {
          status: q.status,
          symbol: q.symbol,
          from: q.from,
          to: q.to,
          cursor,
          limit: q.status === "CLOSED" ? 100 : undefined,
        },
      });
      out.push(...r.orders);
      if (!r.hasNext || !r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out;
  }
}

function backoff(attempt: number): number {
  return Math.min(8000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 300);
}

async function safeJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
