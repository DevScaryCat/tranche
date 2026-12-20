import type { Strategy } from "../config";
import type { DailyClose } from "../engine/beta";
import { computeFundamentals, type FundamentalSignals } from "../engine/fundamentals";
import type { QuantSignals } from "../engine/quant";
import type { Broker, Candle, StockInfo, StockWarning } from "../toss/types";
import { errorMessage, kstDate, num } from "../util";
import {
  candidateQuarters,
  type AlphaVantageClient,
  type EstimateSummary,
  type HoldingsSummary,
  type Transcript,
} from "./alphavantage";
import { loadLongCandles } from "./candle-cache";
import type { DartClient, Disclosure, FinancialReport } from "./dart";
import {
  summarizeInsiderTrades,
  type CompanyProfile,
  type EarningsSurprise,
  type FinnhubClient,
  type InsiderMonth,
  type InsiderSummary,
  type RecommendationTrend,
  type UpcomingEarnings,
} from "./finnhub";
import {
  computePriceStats,
  summarizeInvestorFlows,
  type InvestorFlowSummary,
  type PriceStats,
} from "./indicators";
import { computeLongTermStats, type LongTermStats } from "./long-history";
import type { NewsItem, NewsProvider } from "./news";
import type { FinraClient, ShortInterestSummary } from "./positioning";
import type { EarningsRelease, ProspectusSummary, SecClient, SecFiling, SecFinancials } from "./sec";

/** AI 에게 넘기는 종목별 자료 묶음 */
export interface Dossier {
  symbol: string;
  name: string;
  market: string;
  securityType: string;
  currency: string;
  leverageFactor: number | null;
  /** 정리매매·투자경고 같은 주의 사항 */
  flags: string[];
  /** 주의 사항 때문에 새로 사지 않을 종목 */
  buyBlocked: boolean;
  lastPrice: number | null;
  price: PriceStats | null;
  /** 장기(최대 약 30년) 가격 맥락. 일봉이 1년치가 안 되면 null */
  longTerm?: LongTermStats | null;
  investorFlows: InvestorFlowSummary | null;
  news: NewsItem[];
  disclosures: Disclosure[];
  financials: FinancialReport[];
  /** 미국 종목만: SEC·Finnhub 자료 */
  us: UsData | null;
  /** 모으다 실패한 자료 (AI 가 빈 자료를 '나쁜 소식 없음'으로 오해하지 않게 알려준다) */
  dataIssues: string[];
  /** 코드가 계산한 퀀트 신호 (run 에서 기준 지수를 받은 뒤 채운다) */
  quant?: QuantSignals | null;
  /** 계좌 주인이 config 에 적은 메모 */
  investorNote?: string | null;
  /** 기준 지수와 견줘 베타를 계산하려고 남겨 두는 최근 일봉 종가 (오래된 것이 먼저). AI 에게는 넘기지 않는다 */
  dailyCloses?: DailyClose[];
}

/** 미국 종목 전용 자료. 영문 뉴스(Finnhub)는 Dossier.news 에 들어간다. */
export interface UsData {
  profile: CompanyProfile | null;
  /** SEC 업종 분류 */
  secIndustry: string | null;
  filings: SecFiling[];
  earningsRelease: EarningsRelease | null;
  financials: SecFinancials | null;
  /**
   * 투자설명서의 요약 재무 자료 대목. 갓 상장해서 SEC 재무제표 숫자가 없거나 연간 숫자가 아직 없는 회사에만 있다
   * (첫 연간 보고서가 나오면 더는 받지 않는다).
   */
  prospectus?: ProspectusSummary | null;
  metrics: Record<string, number> | null;
  analyst: RecommendationTrend[];
  earnings: EarningsSurprise[];
  nextEarnings: UpcomingEarnings | null;
  insider: InsiderMonth[];
  /** 내부자 거래 내역 요약 (장내 매수·매도) */
  insiderTrades: InsiderSummary | null;
  /** 같은 업종 회사들의 최근 수익률 */
  peers: PeerPerformance[];
  /** SEC 재무제표 장기 자료로 계산한 재무 체력·밸류에이션 */
  fundamentals: FundamentalSignals | null;
  /** 공매도 잔고 (FINRA) */
  shortInterest: ShortInterestSummary | null;
  /** 애널리스트 추정치와 그 변화 (Alpha Vantage) */
  estimates: EstimateSummary | null;
  /** 가장 최근 실적 설명회 원문 (Alpha Vantage) */
  transcript: Transcript | null;
  /** 기관 보유 현황 (Alpha Vantage) */
  holdings: HoldingsSummary | null;
}

/** 경쟁사 한 곳의 최근 주가 흐름 (이 종목만 움직였는지 업종 전체가 움직였는지 가르는 데 쓴다) */
export interface PeerPerformance {
  symbol: string;
  name: string | null;
  returns: { m1: number | null; m3: number | null; m6: number | null; y1: number | null };
  fromHigh52w: number | null;
}

/** 종목마다 살펴볼 경쟁사 수 */
const MAX_PEERS = 5;
/**
 * 실적 설명회 원문을 AI 에게 넘길 때의 글자 수 한도. 설명회 하나가 보통 5만~8만 자라서 대부분 통째로 들어간다.
 * 뒤쪽 질의응답이 가장 쓸모 있는 부분이라 잘리지 않게 넉넉히 잡았다.
 */
const TRANSCRIPT_MAX_CHARS = 80_000;

/** 시장 흐름을 보여주는 기준 종목 (예: SPY·QQQ). 사지 않고 참고만 한다. */
export interface Benchmark {
  symbol: string;
  name: string;
  price: PriceStats;
  /** 종목 베타를 계산하려고 남겨 두는 최근 일봉 종가 (오래된 것이 먼저). AI 에게는 넘기지 않는다 */
  closes?: DailyClose[];
}

export interface DossierDeps {
  broker: Broker;
  news: NewsProvider | null;
  dart: DartClient | null;
  finnhub?: FinnhubClient | null;
  sec?: SecClient | null;
  /** 공매도 잔고 (FINRA, 키 없음) */
  finra?: FinraClient | null;
  /** 추정치·실적 설명회 원문·기관 보유 (Alpha Vantage, 무료 키) */
  alphaVantage?: AlphaVantageClient | null;
  /** 장기 일봉을 저장해 둘 폴더. 없으면 장기 가격 맥락을 만들지 않는다 */
  cacheDir?: string;
  now: Date;
  log?: (msg: string) => void;
}

const WARNING_NAMES: Record<string, string> = {
  LIQUIDATION_TRADING: "정리매매(상장폐지 절차 중)",
  OVERHEATED: "단기과열종목",
  INVESTMENT_WARNING: "투자경고",
  INVESTMENT_RISK: "투자위험",
  VI_STATIC_AND_DYNAMIC: "변동성완화장치(VI) 발동",
  VI_STATIC: "정적 VI 발동",
  VI_DYNAMIC: "동적 VI 발동",
  STOCK_WARRANTS: "신주인수권 종목",
};
const BUY_BLOCKING_WARNINGS = new Set(["LIQUIDATION_TRADING", "OVERHEATED", "INVESTMENT_WARNING", "INVESTMENT_RISK"]);

export async function buildDossiers(
  symbols: string[],
  stocks: Map<string, StockInfo>,
  prices: Map<string, number>,
  strategy: Strategy,
  deps: DossierDeps,
): Promise<Dossier[]> {
  const out: Dossier[] = [];
  for (const symbol of symbols) {
    deps.log?.(`  자료 모으는 중: ${symbol}`);
    out.push(await buildOne(symbol, stocks.get(symbol), prices.get(symbol) ?? null, strategy, deps));
  }
  await addAlphaVantage(out, stocks, deps);
  return out;
}

/**
 * 추정치·실적 설명회 원문·기관 보유 (Alpha Vantage, 미국 주식만).
 * 무료 키는 하루에 쓸 수 있는 요청이 적어서, 종목별이 아니라 자료 종류별로 돈다:
 * 판단에 가장 쓸모 있는 추정치를 모든 종목에서 먼저 받고, 그다음 설명회 원문, 마지막에 기관 보유를 받는다.
 * 그래야 요청이 모자란 날에도 뒤쪽 종목의 추정치가 통째로 빠지지 않는다.
 * (클라이언트가 받은 자료를 디스크에 오래 저장해 둬서, 모자랐던 자료는 다음 실행 때 채워진다.)
 */
async function addAlphaVantage(dossiers: Dossier[], stocks: Map<string, StockInfo>, deps: DossierDeps): Promise<void> {
  const av = deps.alphaVantage;
  if (!av) return;
  const targets: { d: Dossier; us: UsData }[] = [];
  for (const d of dossiers) {
    const info = stocks.get(d.symbol);
    if (d.us && info && !isFund(info)) targets.push({ d, us: d.us });
  }
  for (const { d, us } of targets) {
    us.estimates = (await attempt("실적 추정치(Alpha Vantage)", d.dataIssues, () => av.earningsEstimates(d.symbol, deps.now))) ?? null;
  }
  for (const { d, us } of targets) {
    // 설명회 원문은 회사의 회계 분기 이름으로 물어야 해서, 가장 최근 실적 분기와 회계연도 말일을 함께 넘긴다.
    const quarters = candidateQuarters(deps.now, us.earnings[0]?.period ?? null, us.financials?.annual[0]?.end ?? null);
    us.transcript =
      (await attempt("실적 설명회 원문(Alpha Vantage)", d.dataIssues, () =>
        av.latestTranscript(d.symbol, quarters, deps.now, TRANSCRIPT_MAX_CHARS),
      )) ?? null;
  }
  for (const { d, us } of targets) {
    us.holdings = (await attempt("기관 보유 현황(Alpha Vantage)", d.dataIssues, () => av.institutionalHoldings(d.symbol, deps.now))) ?? null;
  }
}

async function buildOne(
  symbol: string,
  info: StockInfo | undefined,
  lastPrice: number | null,
  strategy: Strategy,
  deps: DossierDeps,
): Promise<Dossier> {
  const d: Dossier = {
    symbol,
    name: info?.name ?? symbol,
    market: info?.market ?? "?",
    securityType: info?.securityType ?? "?",
    currency: info?.currency ?? (strategy.market === "KR" ? "KRW" : "USD"),
    leverageFactor: info?.leverageFactor ? num(info.leverageFactor, 1) : null,
    flags: [],
    buyBlocked: false,
    lastPrice,
    price: null,
    investorFlows: null,
    news: [],
    disclosures: [],
    financials: [],
    us: null,
    dataIssues: [],
  };

  if (!info) {
    d.dataIssues.push("종목 정보를 찾지 못했어요");
    d.buyBlocked = true;
  } else {
    if (info.status !== "ACTIVE") {
      d.flags.push(`상장 상태 ${info.status}`);
      d.buyBlocked = true;
    }
    if (info.koreanMarketDetail?.liquidationTrading) {
      d.flags.push("정리매매");
      d.buyBlocked = true;
    }
    if (info.koreanMarketDetail?.krxTradingSuspended) {
      d.flags.push("거래정지");
      d.buyBlocked = true;
    }
    if (d.leverageFactor !== null && d.leverageFactor !== 1) {
      d.flags.push(`레버리지/인버스 상품 (${d.leverageFactor}배)`);
    }
    if ((strategy.market === "KR") !== (info.currency === "KRW")) {
      d.flags.push(`설정한 시장(${strategy.market})과 다른 시장의 종목`);
      d.buyBlocked = true;
    }
  }
  if (lastPrice === null) {
    d.dataIssues.push("현재가를 받지 못했어요");
    d.buyBlocked = true;
  }

  try {
    const today = kstDate(deps.now);
    const active = (await deps.broker.getWarnings(symbol)).filter((w: StockWarning) => !w.endDate || w.endDate >= today);
    for (const w of active) {
      d.flags.push(WARNING_NAMES[w.warningType] ?? w.warningType);
      if (strategy.blockBuyOnWarnings && BUY_BLOCKING_WARNINGS.has(w.warningType)) d.buyBlocked = true;
    }
  } catch (err) {
    d.dataIssues.push(`매수 유의사항 조회 실패: ${errorMessage(err)}`);
  }

  let recent: Candle[] = [];
  try {
    recent = await deps.broker.getDailyCandles(symbol, 300);
    d.price = computePriceStats(recent);
    d.dailyCloses = toDailyCloses(recent);
    if (!d.price) d.dataIssues.push("일봉 데이터가 부족해요");
  } catch (err) {
    d.dataIssues.push(`일봉 조회 실패: ${errorMessage(err)}`);
  }

  // 장기 가격 맥락 (미국 주식만): 저장해 둔 옛 일봉에 방금 받은 일봉을 이어 붙여서 계산한다.
  let closes: DailyClose[] = [];
  const cacheDir = deps.cacheDir;
  if (strategy.market === "US" && cacheDir && recent.length > 0) {
    const long = await attempt("장기 일봉 조회", d.dataIssues, () => loadLongCandles(deps.broker, symbol, recent, cacheDir, deps.now));
    if (long) {
      d.longTerm = safely("장기 가격 지표 계산", d.dataIssues, () => computeLongTermStats(long.candles)) ?? null;
      closes = long.candles
        .map((c) => ({ date: c.timestamp.slice(0, 10), close: num(c.closePrice) }))
        .filter((c) => c.close > 0)
        .reverse();
    }
  }

  if (strategy.market === "KR") {
    try {
      d.investorFlows = summarizeInvestorFlows(await deps.broker.getInvestorTrading(symbol, 20));
    } catch (err) {
      d.dataIssues.push(`투자자별 매매동향 조회 실패: ${errorMessage(err)}`);
    }
  }

  if (strategy.market === "US") {
    if (info) await addUsData(d, info, strategy, deps, closes);
    return d;
  }

  if (deps.news) {
    try {
      d.news = await deps.news.search(d.name, {
        lookbackDays: strategy.news.lookbackDays,
        limit: strategy.news.maxItemsPerStock,
        now: deps.now,
      });
    } catch (err) {
      d.dataIssues.push(`뉴스 조회 실패: ${errorMessage(err)}`);
    }
  } else {
    d.dataIssues.push("뉴스 소스가 설정되지 않았어요 (NAVER_CLIENT_ID 없음)");
  }

  if (info?.securityType === "STOCK") {
    if (deps.dart) {
      try {
        const corpCode = await deps.dart.corpCodeFor(symbol, deps.now);
        if (corpCode) {
          d.disclosures = await deps.dart.recentDisclosures(
            corpCode,
            deps.now,
            strategy.disclosures.lookbackDays,
            strategy.disclosures.maxItemsPerStock,
          );
          d.financials = await deps.dart.keyFinancials(corpCode, deps.now);
        } else {
          d.dataIssues.push("DART 고유번호를 찾지 못했어요");
        }
      } catch (err) {
        d.dataIssues.push(`DART 조회 실패: ${errorMessage(err)}`);
      }
    } else {
      d.dataIssues.push("공시·재무 소스가 설정되지 않았어요 (DART_API_KEY 없음)");
    }
  }

  return d;
}

/** ETF·ETN 은 회사 재무·애널리스트 자료가 없어서 뉴스만 모은다. */
function isFund(info: StockInfo): boolean {
  return /ETF|ETN/.test(info.securityType);
}

/** 실패해도 멈추지 않고 이유만 남긴다. 실패하면 undefined (찾았는데 없으면 null 일 수 있다). */
async function attempt<T>(label: string, issues: string[], fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    issues.push(`${label} 실패: ${errorMessage(err)}`);
    return undefined;
  }
}

/** 계산이 실패해도 멈추지 않고 이유만 남긴다 (attempt 의 동기 버전). */
function safely<T>(label: string, issues: string[], fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    issues.push(`${label} 실패: ${errorMessage(err)}`);
    return undefined;
  }
}

/**
 * 최신 봉이 먼저 오는 일봉을 날짜별 종가(오래된 날짜가 먼저)로 바꾼다. 베타 계산용이라, 이상한 봉은 조용히 빼고 절대 예외를 내지 않는다
 * (여기서 예외가 나면 같은 일봉으로 만든 가격 지표·기준 종목까지 잃는다).
 */
function toDailyCloses(candlesNewestFirst: Candle[]): DailyClose[] | undefined {
  try {
    return candlesNewestFirst
      .filter((c) => c && typeof c.timestamp === "string" && c.timestamp.length >= 10)
      .map((c) => ({ date: c.timestamp.slice(0, 10), close: num(c.closePrice) }))
      .filter((c) => Number.isFinite(c.close) && c.close > 0)
      .reverse();
  } catch {
    return undefined;
  }
}

/** 경쟁사들의 최근 수익률. 증권사에 없는 종목이나 시세를 못 받은 종목은 조용히 뺀다. */
async function peerPerformance(symbols: string[], deps: DossierDeps): Promise<PeerPerformance[]> {
  if (symbols.length === 0) return [];
  const names = new Map<string, string>();
  try {
    for (const s of await deps.broker.getStocks(symbols)) names.set(s.symbol, s.name);
  } catch {
    // 이름을 못 받아도 수익률은 계산해 본다.
  }
  const out: PeerPerformance[] = [];
  for (const symbol of symbols) {
    try {
      const price = computePriceStats(await deps.broker.getDailyCandles(symbol, 260));
      if (!price) continue;
      const r = price.returns;
      out.push({
        symbol,
        name: names.get(symbol) ?? null,
        returns: { m1: r.m1, m3: r.m3, m6: r.m6, y1: r.y1 },
        fromHigh52w: price.fromHigh52w,
      });
    } catch {
      // 증권사에서 다루지 않는 종목이다.
    }
  }
  return out;
}

async function addUsData(d: Dossier, info: StockInfo, strategy: Strategy, deps: DossierDeps, closes: DailyClose[]): Promise<void> {
  const us: UsData = {
    profile: null,
    secIndustry: null,
    filings: [],
    earningsRelease: null,
    financials: null,
    metrics: null,
    analyst: [],
    earnings: [],
    nextEarnings: null,
    insider: [],
    insiderTrades: null,
    peers: [],
    fundamentals: null,
    shortInterest: null,
    estimates: null,
    transcript: null,
    holdings: null,
  };
  d.us = us;
  const issues = d.dataIssues;
  const fund = isFund(info);
  const newsOpts = { lookbackDays: strategy.news.lookbackDays, limit: strategy.news.maxItemsPerStock, now: deps.now };

  // 영문 뉴스·투자 지표·애널리스트·실적·내부자 (Finnhub)
  const fh = deps.finnhub;
  if (fh) {
    d.news = (await attempt("영문 뉴스(Finnhub)", issues, () => fh.companyNews(d.symbol, newsOpts))) ?? [];
    if (!fund) {
      us.profile = (await attempt("회사 정보(Finnhub)", issues, () => fh.profile(d.symbol))) ?? null;
      us.metrics = (await attempt("투자 지표(Finnhub)", issues, () => fh.metrics(d.symbol))) ?? null;
      us.analyst = (await attempt("애널리스트 의견(Finnhub)", issues, () => fh.recommendations(d.symbol))) ?? [];
      us.earnings = (await attempt("실적 서프라이즈(Finnhub)", issues, () => fh.earnings(d.symbol))) ?? [];
      us.nextEarnings = (await attempt("실적 발표 일정(Finnhub)", issues, () => fh.nextEarnings(d.symbol, deps.now))) ?? null;
      us.insider = (await attempt("내부자 매매(Finnhub)", issues, () => fh.insiderSentiment(d.symbol, deps.now))) ?? [];
      const page = await attempt("내부자 거래 내역(Finnhub)", issues, () => fh.insiderTransactionsPage(d.symbol, deps.now));
      if (page) {
        us.insiderTrades = summarizeInsiderTrades(page.trades, deps.now);
        // Finnhub 는 한 번에 100건까지만 준다. 딱 100건이 왔으면 1년치가 다 오지 않았을 수 있다.
        if (page.capped) {
          const dates = page.trades.map((t) => t.date).filter(Boolean).sort();
          issues.push(
            `내부자 거래 내역(Finnhub): 한 번에 100건까지만 와서 ${dates[0] ?? "?"} 이전 거래는 빠졌을 수 있어요 (1년 합계는 실제보다 적을 수 있어요)`,
          );
        }
      }
      const peers = (await attempt("경쟁사 목록(Finnhub)", issues, () => fh.peers(d.symbol))) ?? [];
      us.peers = await peerPerformance(peers.slice(0, MAX_PEERS), deps);
    }
  } else {
    issues.push("Finnhub 미설정: 영문 뉴스·투자 지표·애널리스트 의견·실적 일정 없음 (FINNHUB_API_KEY)");
  }

  if (fund) return;

  // 공매도 잔고 (FINRA). 발행 주식 수는 시가총액 ÷ 현재가로 어림한다.
  // 상장일을 함께 넘겨서, 예전에 같은 티커를 쓰던 다른 종목의 기록이 섞이지 않게 한다.
  const finra = deps.finra;
  if (finra) {
    const cap = us.profile?.marketCapMillions ?? null;
    const shares = cap && d.lastPrice && d.lastPrice > 0 ? (cap * 1_000_000) / d.lastPrice : null;
    us.shortInterest = (await attempt("공매도 잔고(FINRA)", issues, () => finra.shortInterest(d.symbol, deps.now, shares, us.profile?.ipo ?? null))) ?? null;
  }

  // 추정치·실적 설명회 원문·기관 보유(Alpha Vantage)는 모든 종목 자료를 모은 뒤 addAlphaVantage 에서 한꺼번에 받는다.

  // 공시·실적 발표문·재무제표 (SEC). ETF 는 회사 재무가 없어서 건너뛴다.
  const sec = deps.sec;
  if (!sec) {
    issues.push("SEC 미설정: 공시·재무제표 없음 (SEC_USER_AGENT)");
    return;
  }
  const cik = await attempt("SEC 회사 번호 찾기", issues, () => sec.cikFor(d.symbol, deps.now));
  if (cik === undefined) return;
  if (cik === null) {
    issues.push("SEC 에서 이 종목의 회사 번호(CIK)를 찾지 못해 공시·재무제표가 없어요");
    return;
  }
  const company = await attempt("SEC 공시 목록", issues, () =>
    sec.company(cik, deps.now, strategy.disclosures.lookbackDays, strategy.disclosures.maxItemsPerStock),
  );
  if (company) {
    us.secIndustry = company.industry;
    us.filings = company.filings;
    const ref = company.earningsRelease;
    if (ref) us.earningsRelease = (await attempt("SEC 실적 발표문", issues, () => sec.earningsRelease(cik, ref))) ?? null;
  }
  const financials = await attempt("SEC 재무제표", issues, () => sec.financials(cik));
  if (financials) {
    us.financials = financials;
    // 장기 재무제표로 재무 체력·밸류에이션을 계산한다 (현재가를 모르면 건너뛴다).
    const price = d.lastPrice;
    if (price !== null && price > 0) {
      us.fundamentals =
        safely("재무 체력·밸류에이션 계산", issues, () =>
          computeFundamentals({
            fin: financials,
            price,
            marketCapMillions: us.profile?.marketCapMillions ?? null,
            closes,
            sic: company?.sic ?? null,
          }),
        ) ?? null;
    }
  }
  // 갓 상장한 회사: 재무제표 숫자가 아예 없거나 연간 숫자가 아직 없으면, 투자설명서의 요약 재무 자료를 대신 붙인다.
  const prospectusRef = company?.prospectus ?? null;
  if (prospectusRef && (!financials || financials.annual.length === 0)) {
    us.prospectus = (await attempt("SEC 투자설명서", issues, () => sec.prospectusSummary(cik, prospectusRef))) ?? null;
  }
  if (financials === null) {
    issues.push(
      us.prospectus
        ? `SEC 재무제표(XBRL) 숫자가 아직 없어요 (상장한 뒤 첫 분기·연간 보고서가 나오기 전이에요). 투자설명서(${us.prospectus.form}, ${us.prospectus.date})의 요약 재무 자료를 대신 넣었어요`
        : "SEC 재무제표(XBRL) 숫자가 없어요",
    );
  }
}

/** 기준 종목의 시세 지표. 못 받은 종목은 notes 에 남기고 뺀다. */
export async function buildBenchmarks(broker: Broker, symbols: string[], notes: string[]): Promise<Benchmark[]> {
  if (symbols.length === 0) return [];
  const names = new Map((await broker.getStocks(symbols).catch(() => [])).map((s) => [s.symbol, s.name]));
  const out: Benchmark[] = [];
  for (const symbol of symbols) {
    try {
      const candles = await broker.getDailyCandles(symbol, 300);
      const price = computePriceStats(candles);
      if (price) out.push({ symbol, name: names.get(symbol) ?? symbol, price, closes: toDailyCloses(candles) });
      else notes.push(`기준 종목 ${symbol} 의 일봉이 부족해요`);
    } catch (err) {
      notes.push(`기준 종목 ${symbol} 시세를 받지 못했어요: ${errorMessage(err)}`);
    }
  }
  return out;
}
