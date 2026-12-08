// Finnhub(무료 키)에서 미국 종목의 영문 뉴스·투자 지표·애널리스트 의견·실적·내부자 매매 흐름을 받는다.
// 내부자 거래 내역(건별)·같은 업종 종목·시장 전체 뉴스도 여기서 받는다.
// https://finnhub.io/docs/api  (무료 요금제는 분당 60회)
// 키는 주소(token=)가 아니라 X-Finnhub-Token 헤더로 보낸다. 그래야 주소가 로그에 남아도 키가 새지 않는다.

import { isoDate, roundTo, sleep as realSleep } from "../util";
import { stripHtml, toKstMinute, type NewsItem } from "./news";

const BASE = "https://finnhub.io/api/v1";
const FORBIDDEN = "지금 Finnhub 요금제로는 볼 수 없는 자료예요 (HTTP 403)";
const DAY_MS = 86_400_000;

export interface CompanyProfile {
  name: string;
  industry: string | null;
  country: string | null;
  exchange: string | null;
  ipo: string | null;
  /** 시가총액 (백만 달러) */
  marketCapMillions: number | null;
}

/** 애널리스트 투자의견 집계 (한 달 단위) */
export interface RecommendationTrend {
  period: string; // YYYY-MM
  strongBuy: number;
  buy: number;
  hold: number;
  sell: number;
  strongSell: number;
}

/** 분기 주당순이익(EPS) 실제 vs 예상 */
export interface EarningsSurprise {
  period: string;
  actual: number | null;
  estimate: number | null;
  surprisePct: number | null;
}

export interface UpcomingEarnings {
  date: string; // 미국 날짜
  when: string | null; // 장 시작 전 / 장 마감 후 / 장중
  epsEstimate: number | null;
  /** 매출 예상 (백만 달러) */
  revenueEstimateMillions: number | null;
}

/** 내부자(임원·대주주) 매매를 한 달 단위로 모은 것 */
export interface InsiderMonth {
  month: string; // YYYY-MM
  /** 순매수 주식 수 (음수면 순매도) */
  netShares: number;
  /** -100 ~ 100, 양수면 순매수 쪽 */
  mspr: number | null;
}

/** 내부자 거래 한 건 (SEC Form 4 의 한 줄) */
export interface InsiderTrade {
  name: string;
  /** 거래일 (YYYY-MM-DD) */
  date: string;
  /** 공시일. 없으면 null */
  filingDate: string | null;
  /** SEC Form 4 거래 코드: P = 공개시장 매수, S = 공개시장 매도, A = 부여·보상, M = 옵션 행사, F = 세금 원천징수, G = 증여 등 */
  code: string;
  /** 바뀐 주식 수 (부호 없음). 샀는지 팔았는지는 code 로 본다 */
  shares: number;
  /** 거래 단가 (달러). 0 이거나 없으면 null */
  price: number | null;
  /** 거래 금액 = shares × price (달러, 1달러 단위로 반올림). 단가를 모르면 null */
  value: number | null;
  /** 거래 뒤에 가진 주식 수 */
  sharesAfter: number;
}

/** insiderTransactionsPage 의 결과 */
export interface InsiderTradesPage {
  trades: InsiderTrade[];
  /** 응답이 한 번에 주는 한도(100건)에 딱 맞게 왔다. 요청한 기간의 거래가 다 오지 않고 잘렸을 수 있다 */
  capped: boolean;
}

/** 공개시장 매수(P) 또는 매도(S) 합계 */
export interface InsiderTradeTotals {
  /** 거래 건수 */
  count: number;
  shares: number;
  /** 거래 금액 합계 (달러, 정수). 단가가 빠진 거래는 여기에 못 들어간다 */
  value: number;
  /** 거래한 사람 수 (이름 기준, 대소문자 무시) */
  people: number;
}

export interface InsiderWindow {
  buys: InsiderTradeTotals;
  sells: InsiderTradeTotals;
  /** P·S 가 아닌 거래 건수 (부여·옵션 행사·세금 원천징수·증여 등) */
  otherCount: number;
}

/** 내부자 거래를 AI 가 읽기 좋게 줄인 것. 기간은 거래일 기준이고 양 끝 날짜를 포함한다 */
export interface InsiderSummary {
  /** 최근 90일 */
  last90d: InsiderWindow;
  /** 최근 365일 */
  last365d: InsiderWindow;
  /** 최근 365일 안에서, 서로 다른 3명 이상이 30일 간격 안에 공개시장에서 샀으면 true */
  clusterBuy: boolean;
  /** 최근 365일의 공개시장 매수·매도 가운데 금액이 큰 순서로 5건까지 (단가를 모르는 거래는 빠진다) */
  largest: { name: string; date: string; code: string; shares: number; price: number; value: number }[];
  /** 가장 최근 공개시장 매수일 (받은 자료 전체 기준이라 365일보다 오래됐을 수도 있다). 없으면 null */
  lastOpenMarketBuy: string | null;
}

/** Finnhub 가 내부자 거래를 한 번에 주는 최대 건수 (Finnhub 문서: "Limit to 100 transactions per API call") */
export const INSIDER_TRADES_PER_CALL = 100;

export class FinnhubClient {
  private lastAt = 0;
  /** 키가 틀린 경우처럼 다시 시도해도 소용없는 오류 */
  private fatal: string | null = null;
  /** 요금제로 막힌 자료는 이번 실행 동안 다시 묻지 않는다 (분당 한도를 아낀다). */
  private readonly forbidden = new Set<string>();

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleepImpl: (ms: number) => Promise<void> = realSleep,
    private readonly minGapMs = 1_050,
  ) {}

  async companyNews(symbol: string, opts: { lookbackDays: number; limit: number; now: Date }): Promise<NewsItem[]> {
    if (opts.limit <= 0) return [];
    const body = await this.get<FinnhubNews[]>("/company-news", {
      symbol,
      from: isoDate(new Date(opts.now.getTime() - opts.lookbackDays * DAY_MS)),
      to: isoDate(opts.now),
    });
    return parseFinnhubNews(Array.isArray(body) ? body : [], opts);
  }

  async profile(symbol: string): Promise<CompanyProfile | null> {
    return parseProfile(await this.get<ProfileJson>("/stock/profile2", { symbol }));
  }

  async metrics(symbol: string): Promise<Record<string, number> | null> {
    return parseMetrics(await this.get<{ metric?: Record<string, unknown> }>("/stock/metric", { symbol, metric: "all" }));
  }

  async recommendations(symbol: string): Promise<RecommendationTrend[]> {
    const body = await this.get<Partial<RecommendationTrend>[]>("/stock/recommendation", { symbol });
    return parseRecommendations(Array.isArray(body) ? body : []);
  }

  async earnings(symbol: string): Promise<EarningsSurprise[]> {
    const body = await this.get<EarningsJson[]>("/stock/earnings", { symbol, limit: "4" });
    return parseEarnings(Array.isArray(body) ? body : []);
  }

  async nextEarnings(symbol: string, now: Date): Promise<UpcomingEarnings | null> {
    const today = isoDate(now);
    const body = await this.get<CalendarJson>("/calendar/earnings", {
      from: today,
      to: isoDate(new Date(now.getTime() + 100 * DAY_MS)),
      symbol,
    });
    return parseNextEarnings(body, today);
  }

  async insiderSentiment(symbol: string, now: Date): Promise<InsiderMonth[]> {
    const body = await this.get<InsiderJson>("/stock/insider-sentiment", {
      symbol,
      from: isoDate(new Date(now.getTime() - 200 * DAY_MS)),
      to: isoDate(now),
    });
    return parseInsider(body);
  }

  /**
   * 내부자(임원·대주주) 거래 내역을 건별로 받는다 (SEC Form 4). 최근 거래가 먼저 온다.
   * Finnhub 는 한 번에 100건까지만 줘서, 거래가 잦은 회사는 lookbackDays 를 다 채우지 못할 수 있다.
   * 잘렸는지 알아야 하면 insiderTransactionsPage 를 쓴다.
   */
  async insiderTransactions(symbol: string, now: Date, lookbackDays = 365): Promise<InsiderTrade[]> {
    return (await this.insiderTransactionsPage(symbol, now, lookbackDays)).trades;
  }

  /** insiderTransactions 와 같은 요청(한 번)인데, 응답이 100건 한도에 걸렸는지도 같이 알려준다. */
  async insiderTransactionsPage(symbol: string, now: Date, lookbackDays = 365): Promise<InsiderTradesPage> {
    const body = await this.get<InsiderTransactionsJson>("/stock/insider-transactions", {
      symbol,
      from: isoDate(new Date(now.getTime() - lookbackDays * DAY_MS)),
      to: isoDate(now),
    });
    // 버린 줄(주식 수 변화 0 등)까지 포함해서, 받은 줄 수가 한도와 딱 같을 때만 잘렸다고 본다.
    const rows = Array.isArray(body?.data) ? body.data.length : 0;
    return { trades: parseInsiderTrades(body), capped: rows === INSIDER_TRADES_PER_CALL };
  }

  /** 같은 업종 종목 티커 (자기 자신은 빼고 최대 10개) */
  async peers(symbol: string): Promise<string[]> {
    return parsePeers(await this.get<unknown>("/stock/peers", { symbol }), symbol);
  }

  /** 종목을 가리지 않는 시장 전체 뉴스 (Finnhub 의 general 분류) */
  async marketNews(opts: { lookbackDays: number; limit: number; now: Date }): Promise<NewsItem[]> {
    if (opts.limit <= 0) return [];
    const body = await this.get<FinnhubNews[]>("/news", { category: "general" });
    return parseFinnhubNews(Array.isArray(body) ? body : [], opts);
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    if (this.fatal) throw new Error(this.fatal);
    if (this.forbidden.has(path)) throw new Error(FORBIDDEN);
    const url = new URL(`${BASE}${path}`);
    for (const [k, v] of Object.entries(params)) {
      // 클래스가 나뉜 주식은 Finnhub 에서 BRK.B 처럼 점으로 적는다.
      url.searchParams.set(k, k === "symbol" ? v.replace(/-/g, ".") : v);
    }
    for (let attempt = 1; ; attempt++) {
      const wait = this.lastAt + this.minGapMs - Date.now();
      if (wait > 0) await this.sleepImpl(wait);
      this.lastAt = Date.now();
      const res = await this.fetchImpl(url, {
        headers: { "X-Finnhub-Token": this.apiKey },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 && attempt < 3) {
        await this.sleepImpl(5_000 * attempt);
        continue;
      }
      if (res.status === 401) {
        this.fatal = "Finnhub 키가 맞지 않아요 (HTTP 401). .env 의 FINNHUB_API_KEY 를 확인해 주세요";
        throw new Error(this.fatal);
      }
      if (res.status === 403) {
        this.forbidden.add(path);
        throw new Error(FORBIDDEN);
      }
      if (res.status === 429) throw new Error("Finnhub 요청 한도(분당 60회)를 넘었어요 (HTTP 429)");
      if (!res.ok) throw new Error(`Finnhub 요청 실패 (HTTP ${res.status})`);
      return (await res.json()) as T;
    }
  }
}

// ── 응답 정리 (테스트하기 쉽게 따로 뺐다) ──────────────

interface FinnhubNews {
  datetime?: number;
  headline?: string;
  summary?: string;
  source?: string;
  url?: string;
}

/** 기간 밖·중복 기사를 빼고, 하루치 기사가 목록을 다 차지하지 않게 날짜별로 고루 고른다. */
export function parseFinnhubNews(items: FinnhubNews[], opts: { lookbackDays: number; limit: number; now: Date }): NewsItem[] {
  if (opts.limit <= 0) return [];
  const nowMs = opts.now.getTime();
  const cutoff = nowMs - opts.lookbackDays * DAY_MS;
  const seen = new Set<string>();
  const fresh: { item: NewsItem; day: string }[] = [];
  const sorted = [...items].sort((a, b) => (b.datetime ?? 0) - (a.datetime ?? 0));
  for (const it of sorted) {
    const raw = typeof it.datetime === "number" ? it.datetime : 0;
    const t = raw > 1e12 ? raw : raw * 1000; // 보통 초 단위
    if (!(t >= cutoff) || t > nowMs + DAY_MS) continue;
    const title = (it.headline ?? "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    const key = title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 60) || title;
    if (seen.has(key)) continue;
    seen.add(key);
    const published = new Date(t);
    const summary = stripHtml(it.summary ?? "");
    fresh.push({
      item: {
        title,
        summary: summary.length > 300 ? `${summary.slice(0, 299)}…` : summary,
        publishedAt: toKstMinute(published),
        url: it.url ?? "",
        ...(it.source?.trim() ? { source: it.source.trim() } : {}),
      },
      day: isoDate(published),
    });
  }
  const perDay = Math.max(2, Math.ceil(opts.limit / 7));
  const picked = new Set<number>();
  const perDayCount = new Map<string, number>();
  for (let i = 0; i < fresh.length && picked.size < opts.limit; i++) {
    const day = fresh[i]!.day;
    const c = perDayCount.get(day) ?? 0;
    if (c < perDay) {
      picked.add(i);
      perDayCount.set(day, c + 1);
    }
  }
  for (let i = 0; i < fresh.length && picked.size < opts.limit; i++) picked.add(i);
  return fresh.filter((_, i) => picked.has(i)).map((x) => x.item);
}

interface ProfileJson {
  name?: string;
  finnhubIndustry?: string;
  country?: string;
  exchange?: string;
  ipo?: string;
  marketCapitalization?: number;
}

export function parseProfile(body: ProfileJson | null | undefined): CompanyProfile | null {
  if (!body || typeof body.name !== "string" || body.name.trim() === "") return null;
  return {
    name: body.name.trim(),
    industry: body.finnhubIndustry || null,
    country: body.country || null,
    exchange: body.exchange || null,
    ipo: body.ipo || null,
    marketCapMillions: typeof body.marketCapitalization === "number" ? Math.round(body.marketCapitalization) : null,
  };
}

/** 장기 판단에 쓸 만한 지표만 고른다 (Finnhub 는 100개 넘게 준다). */
const METRIC_KEYS = [
  "marketCapitalization",
  "enterpriseValue",
  "beta",
  "peTTM",
  "peExclExtraTTM",
  "forwardPE",
  "pegTTM",
  "pbQuarterly",
  "psTTM",
  "pfcfShareTTM",
  "evEbitdaTTM",
  "currentEv/freeCashFlowTTM",
  "dividendYieldIndicatedAnnual",
  "currentDividendYieldTTM",
  "payoutRatioTTM",
  "grossMarginTTM",
  "operatingMarginTTM",
  "netProfitMarginTTM",
  "roeTTM",
  "roaTTM",
  "roiTTM",
  "revenueGrowthTTMYoy",
  "revenueGrowthQuarterlyYoy",
  "revenueGrowth3Y",
  "revenueGrowth5Y",
  "epsGrowthTTMYoy",
  "epsGrowthQuarterlyYoy",
  "epsGrowth3Y",
  "epsGrowth5Y",
  "focfCagr5Y",
  "currentRatioQuarterly",
  "totalDebt/totalEquityQuarterly",
  "longTermDebt/equityQuarterly",
  "52WeekHigh",
  "52WeekLow",
  "52WeekPriceReturnDaily",
  "priceRelativeToS&P50052Week",
];
/** 이름이 바뀌었을 때를 대비한 예비 선택 기준 */
const METRIC_FALLBACK = /^(pe|pb|ps|beta|roe|roa|market|dividend|payout)|margin|growth|debt|52week/i;

export function parseMetrics(body: { metric?: Record<string, unknown> } | null | undefined): Record<string, number> | null {
  const m = body?.metric ?? {};
  const out: Record<string, number> = {};
  const take = (k: string) => {
    const v = m[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Number(v.toPrecision(5));
  };
  for (const k of METRIC_KEYS) take(k);
  if (Object.keys(out).length < 8) {
    for (const k of Object.keys(m)) {
      if (Object.keys(out).length >= 30) break;
      if (METRIC_FALLBACK.test(k)) take(k);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function parseRecommendations(items: Partial<RecommendationTrend>[]): RecommendationTrend[] {
  return items
    .filter((r): r is Partial<RecommendationTrend> & { period: string } => typeof r.period === "string")
    .sort((a, b) => b.period.localeCompare(a.period))
    .slice(0, 3)
    .map((r) => ({
      period: r.period.slice(0, 7),
      strongBuy: r.strongBuy ?? 0,
      buy: r.buy ?? 0,
      hold: r.hold ?? 0,
      sell: r.sell ?? 0,
      strongSell: r.strongSell ?? 0,
    }));
}

interface EarningsJson {
  period?: string;
  actual?: number | null;
  estimate?: number | null;
  surprisePercent?: number | null;
}

export function parseEarnings(items: EarningsJson[]): EarningsSurprise[] {
  return items
    .filter((e): e is EarningsJson & { period: string } => typeof e.period === "string")
    .sort((a, b) => b.period.localeCompare(a.period))
    .slice(0, 4)
    .map((e) => ({
      period: e.period,
      actual: numOrNull(e.actual),
      estimate: numOrNull(e.estimate),
      surprisePct: typeof e.surprisePercent === "number" ? roundTo(e.surprisePercent, 2) : null,
    }));
}

interface CalendarJson {
  earningsCalendar?: { date?: string; hour?: string; epsEstimate?: number | null; revenueEstimate?: number | null }[];
}

const HOURS: Record<string, string> = { bmo: "장 시작 전", amc: "장 마감 후", dmh: "장중" };

export function parseNextEarnings(body: CalendarJson | null | undefined, today: string): UpcomingEarnings | null {
  const next = (body?.earningsCalendar ?? [])
    .filter((r): r is NonNullable<CalendarJson["earningsCalendar"]>[number] & { date: string } => typeof r.date === "string" && r.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!next) return null;
  return {
    date: next.date,
    when: HOURS[next.hour ?? ""] ?? null,
    epsEstimate: numOrNull(next.epsEstimate),
    revenueEstimateMillions: typeof next.revenueEstimate === "number" ? roundTo(next.revenueEstimate / 1e6, 1) : null,
  };
}

interface InsiderJson {
  data?: { year?: number; month?: number; change?: number; mspr?: number | null }[];
}

export function parseInsider(body: InsiderJson | null | undefined): InsiderMonth[] {
  return (body?.data ?? [])
    .filter((d): d is { year: number; month: number; change?: number; mspr?: number | null } => Boolean(d.year && d.month))
    .sort((a, b) => b.year * 100 + b.month - (a.year * 100 + a.month))
    .slice(0, 6)
    .map((d) => ({
      month: `${d.year}-${String(d.month).padStart(2, "0")}`,
      netShares: d.change ?? 0,
      mspr: typeof d.mspr === "number" ? roundTo(d.mspr, 1) : null,
    }));
}

interface InsiderTransactionsJson {
  symbol?: string;
  data?: {
    name?: string | null;
    /** 거래 뒤 보유 주식 수 */
    share?: number | null;
    /** 바뀐 주식 수 (양수 = 늘어남, 음수 = 줄어듦) */
    change?: number | null;
    filingDate?: string | null;
    transactionDate?: string | null;
    transactionCode?: string | null;
    transactionPrice?: number | null;
  }[];
}

/** 주식 수가 바뀌지 않았거나 거래일이 없는 줄은 빼고, 최근 거래가 먼저 오게 정리한다. */
export function parseInsiderTrades(body: InsiderTransactionsJson | null | undefined): InsiderTrade[] {
  const out: InsiderTrade[] = [];
  for (const r of Array.isArray(body?.data) ? body.data : []) {
    if (!r || typeof r !== "object") continue;
    const change = numOrNull(r.change) ?? 0;
    const date = dateOrNull(r.transactionDate);
    if (change === 0 || !date) continue;
    const shares = Math.abs(change);
    const rawPrice = numOrNull(r.transactionPrice);
    const price = rawPrice !== null && rawPrice > 0 ? rawPrice : null;
    out.push({
      name: typeof r.name === "string" ? r.name.replace(/\s+/g, " ").trim() : "",
      date,
      filingDate: dateOrNull(r.filingDate),
      code: typeof r.transactionCode === "string" ? r.transactionCode.trim().toUpperCase() : "",
      shares,
      price,
      value: price === null ? null : Math.round(shares * price),
      sharesAfter: numOrNull(r.share) ?? 0,
    });
  }
  // 같은 날 거래는 나중에 공시된 것이 먼저, 그것도 같으면 받은 순서 그대로다.
  return out.sort((a, b) => b.date.localeCompare(a.date) || (b.filingDate ?? "").localeCompare(a.filingDate ?? ""));
}

const OPEN_MARKET_BUY = "P";
const OPEN_MARKET_SELL = "S";
/** 이 간격(일) 안에 이만큼의 사람이 샀으면 '여럿이 함께 산 것'으로 본다 */
const CLUSTER_SPAN_DAYS = 30;
const CLUSTER_MIN_PEOPLE = 3;
const MAX_LARGEST_TRADES = 5;

/**
 * 내부자 거래를 90일·365일 창으로 줄인다. 스스로 돈을 낸 공개시장 매수(P)와 매도(S)만 따로 세고,
 * 보상으로 받은 주식·옵션 행사·세금 납부 같은 나머지는 건수만 남긴다.
 */
export function summarizeInsiderTrades(trades: InsiderTrade[], now: Date): InsiderSummary {
  const today = isoDate(now);
  // 오늘보다 뒤 날짜로 적힌 줄(공시 오타)은 어느 창에도 넣지 않는다.
  const past = trades.filter((t) => t.date <= today);
  const since = (days: number) => {
    const from = isoDate(new Date(now.getTime() - days * DAY_MS));
    return past.filter((t) => t.date >= from);
  };
  const year = since(365);
  const isBuy = (t: InsiderTrade) => t.code === OPEN_MARKET_BUY;
  const isSell = (t: InsiderTrade) => t.code === OPEN_MARKET_SELL;

  const totals = (rows: InsiderTrade[]): InsiderTradeTotals => ({
    count: rows.length,
    shares: rows.reduce((a, t) => a + t.shares, 0),
    value: Math.round(rows.reduce((a, t) => a + (t.value ?? 0), 0)),
    people: new Set(rows.map((t) => personKey(t.name))).size,
  });
  const windowOf = (rows: InsiderTrade[]): InsiderWindow => {
    const buys = rows.filter(isBuy);
    const sells = rows.filter(isSell);
    return { buys: totals(buys), sells: totals(sells), otherCount: rows.length - buys.length - sells.length };
  };

  const largest = year
    .filter((t): t is InsiderTrade & { price: number; value: number } => (isBuy(t) || isSell(t)) && t.price !== null && t.value !== null)
    .sort((a, b) => b.value - a.value || b.date.localeCompare(a.date))
    .slice(0, MAX_LARGEST_TRADES)
    .map((t) => ({ name: t.name, date: t.date, code: t.code, shares: t.shares, price: t.price, value: Math.round(t.value) }));

  return {
    last90d: windowOf(since(90)),
    last365d: windowOf(year),
    clusterBuy: hasClusterBuy(year.filter(isBuy)),
    largest,
    lastOpenMarketBuy: past.filter(isBuy).reduce<string | null>((latest, t) => (latest === null || t.date > latest ? t.date : latest), null),
  };
}

/** 서로 다른 3명 이상의 매수가 30일 간격(첫 매수와 마지막 매수의 날짜 차이가 30일 이하) 안에 모여 있는지 본다. */
function hasClusterBuy(buys: InsiderTrade[]): boolean {
  const sorted = buys
    .map((t) => ({ at: Date.parse(t.date), who: personKey(t.name) }))
    .filter((b) => Number.isFinite(b.at))
    .sort((a, b) => a.at - b.at);
  for (let i = 0; i < sorted.length; i++) {
    const people = new Set<string>();
    for (let j = i; j < sorted.length && sorted[j]!.at - sorted[i]!.at <= CLUSTER_SPAN_DAYS * DAY_MS; j++) {
      people.add(sorted[j]!.who);
      if (people.size >= CLUSTER_MIN_PEOPLE) return true;
    }
  }
  return false;
}

/** 같은 사람이 공시마다 대소문자·띄어쓰기를 다르게 적어도 한 사람으로 센다. */
function personKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

const MAX_PEERS = 10;

/** 같은 업종 종목 목록을 대문자로 맞추고, 자기 자신과 중복을 빼고 10개까지만 남긴다. */
export function parsePeers(body: unknown, symbol: string): string[] {
  // 클래스 주식은 BRK-B 와 BRK.B 를 같은 종목으로 본다.
  const key = (ticker: string) => ticker.replace(/-/g, ".");
  // 같은 회사의 다른 클래스(BRK.B 의 BRK.A)는 경쟁사가 아니라서 뺀다. 수익률이 거의 같아 견줄 게 없다.
  const company = (ticker: string) => /^(.+)\.[A-Z]$/.exec(key(ticker))?.[1] ?? null;
  const self = key(symbol.trim().toUpperCase());
  const selfCompany = company(self);
  const seen = new Set<string>([self]);
  const out: string[] = [];
  for (const raw of Array.isArray(body) ? body : []) {
    if (typeof raw !== "string") continue;
    const ticker = raw.trim().toUpperCase();
    if (!ticker || seen.has(key(ticker))) continue;
    if (selfCompany && company(ticker) === selfCompany) continue;
    seen.add(key(ticker));
    out.push(ticker);
    if (out.length >= MAX_PEERS) break;
  }
  return out;
}

const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

/** "2026-11-03" 또는 "2026-11-03T00:00:00" 같은 값에서 날짜만 꺼낸다. 날짜가 아니면 null */
function dateOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !DATE_PREFIX.test(v)) return null;
  const date = v.slice(0, 10);
  return Number.isNaN(Date.parse(date)) ? null : date;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
