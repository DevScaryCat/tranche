// Alpha Vantage(무료 키)에서 다른 소스에 없는 세 가지를 받는다:
// 애널리스트 추정치와 그 변화(EARNINGS_ESTIMATES), 가장 최근 실적 설명회 원문(EARNINGS_CALL_TRANSCRIPT),
// 기관 보유 현황(INSTITUTIONAL_HOLDINGS, 13F 기준).
// https://www.alphavantage.co/documentation/
// 무료 키는 하루 25번만 받는다. 그래서 받은 자료를 디스크에 오래 저장해 두고, 하루에 보낸 요청 수를 세면서
// 정해 둔 예산(기본 22번)을 넘기지 않는다.
// 키는 주소(apikey=)로만 보낼 수 있다. 주소나 키가 오류 문구에 섞여 나가지 않게, 던지는 문구에서는 키를 지운다.
// 오류도 HTTP 200 으로 온다. 본문 맨 위에 "Information"(유료 전용·하루 한도), "Note"(요청이 너무 잦음),
// "Error Message"(잘못된 요청) 가운데 하나가 있으면 실패로 본다.

import { join } from "node:path";
import { errorMessage, isoDate, readJson, roundTo, sleep as realSleep, writeJsonAtomic } from "../util";

const BASE = "https://www.alphavantage.co/query";
const DAY_MS = 86_400_000;
/**
 * 무료 키는 요청을 1초에 한 번만 받는다. 앞 응답을 다 받은 시점부터 2초를 띄운다.
 * (보낸 때부터 1.2초로 쟀더니, 긴 실적 발표 녹취록 바로 뒤 요청이 '너무 잦다'고 거절당했다)
 */
const MIN_GAP_MS = 2_000;
const TIMEOUT_MS = 30_000;
/** 요청이 너무 잦다고 거절당하면 이만큼 쉬었다가 한 번만 다시 보낸다 */
const RATE_LIMIT_PAUSE_MS = 15_000;
/** 하루 25번 한도에서 조금 남겨 둔다 (같은 키를 다른 데서 몇 번 써도 넘치지 않게) */
const DEFAULT_DAILY_BUDGET = 22;
const ESTIMATES_TTL_MS = 7 * DAY_MS;
const HOLDINGS_TTL_MS = 30 * DAY_MS;
/** '자료 없음'·'원문이 아직 없음'이라는 답을 기억해 두는 기간. 지나면 다시 물어본다 */
const EMPTY_TTL_MS = 3 * DAY_MS;
const DEFAULT_TRANSCRIPT_CHARS = 45_000;
const MAX_HOLDERS = 10;
const MAX_TOTALS = 20;
/** 끝난 지 이만큼 지난 기간은 실적이 이미 발표됐다고 보고 추정치 목록에서 뺀다 */
const ESTIMATE_GRACE_DAYS = 90;
/** 13F 보고가 최신 분기보다 이만큼 넘게 늦은 기관은 상위 목록에서 뺀다 (보고를 멈춘 옛 법인이 남아 있어서) */
const HOLDER_STALE_DAYS = 100;
/** 분기가 끝나고 이만큼은 지나야 실적 설명회가 열렸을 수 있다 */
const CALL_LAG_DAYS = 10;
/** 분기가 끝나고 이만큼 지났는데도 '그 앞 분기까지만 발표됐다'는 정보는 낡았다고 본다 */
const REPORT_WINDOW_DAYS = 60;
/** 52·53주 결산이나 12주 분기를 쓰는 회사는 분기 말이 달 말에서 조금 어긋난다. 이만큼 이르거나 늦어도 같은 분기로 본다 */
const QUARTER_END_EARLY_DAYS = 27;
const QUARTER_END_LATE_DAYS = 15;

const KEY_REJECTED = "Alpha Vantage 키가 맞지 않아요. .env 의 ALPHAVANTAGE_API_KEY 를 확인해 주세요";

export interface EstimatePeriod {
  /** 기간이 끝나는 날 (예: "2026-12-31") */
  date: string;
  /** 응답에 적힌 그대로의 기간 종류 (예: "fiscal quarter", "next fiscal year") */
  horizon: string;
  epsAvg: number | null;
  epsHigh: number | null;
  epsLow: number | null;
  epsAnalysts: number | null;
  /** 7·30·60·90일 전의 EPS 추정 평균 */
  eps7dAgo: number | null;
  eps30dAgo: number | null;
  eps60dAgo: number | null;
  eps90dAgo: number | null;
  /**
   * 최근 30일 EPS 추정 변화율 = (epsAvg − eps30dAgo) ÷ |eps30dAgo|. 양수면 추정치가 올라간 것이다 (적자 추정이 줄어든 것도 양수).
   * 30일 전 값이 0 이거나 흑자·적자가 뒤바뀌었으면 null
   */
  epsRevision30d: number | null;
  epsRevision90d: number | null;
  /** 최근 7일·30일에 EPS 추정치를 올린 사람 수와 내린 사람 수 */
  revisionsUp7d: number | null;
  revisionsDown7d: number | null;
  revisionsUp30d: number | null;
  revisionsDown30d: number | null;
  /** 매출 추정 (달러) */
  revenueAvg: number | null;
  revenueHigh: number | null;
  revenueLow: number | null;
  revenueAnalysts: number | null;
}

export interface EstimateSummary {
  /** 이 자료를 받은 날 (UTC) */
  asOf: string;
  /** 아직 실적이 나오지 않은 기간만, 가까운 순서로 최대 4개 (분기 2개 + 회계연도 2개) */
  periods: EstimatePeriod[];
}

export interface TranscriptTurn {
  speaker: string;
  title: string | null;
  text: string;
  sentiment: number | null;
}

export interface Transcript {
  /** Alpha Vantage 가 쓰는 회계 분기 표기 (예: "2026Q3"). 12월 결산이 아닌 회사는 달력 분기와 다르다 */
  quarter: string;
  turns: TranscriptTurn[];
  /** 전체 글자 수가 maxChars 를 넘어서 뒤를 잘랐는지 */
  truncated: boolean;
  totalChars: number;
}

export interface HoldingsSummary {
  /** 보유 내역 대부분이 기준으로 삼는 분기 말 (13F 보고 기준일) */
  asOf: string | null;
  /** 기관 보유 비율 등 응답이 주는 요약 수치 (있는 것만). 이름에 Percentage 가 들어간 값은 퍼센트 숫자다 (74 = 74%) */
  totals: Record<string, number>;
  /** 보유량 상위 기관 (최대 10곳): 이름, 주식 수, 직전 분기 대비 변화(있으면). changePct 는 퍼센트 숫자다 (1.5 = 1.5%) */
  top: { holder: string; shares: number | null; value: number | null; changeShares: number | null; changePct: number | null }[];
}

export type AlphaVantageErrorKind = "premium" | "daily-limit" | "rate-limit" | "bad-request" | "http";

export class AlphaVantageError extends Error {
  readonly kind: AlphaVantageErrorKind;

  constructor(kind: AlphaVantageErrorKind, message: string) {
    super(message);
    this.name = "AlphaVantageError";
    this.kind = kind;
  }
}

/**
 * "Error Message" 로 온 거절 (kind 는 "bad-request"). 요청은 닿았는데 그 자료만 줄 수 없다는 답이라,
 * 실적 설명회 원문을 찾을 때는 '그 분기는 없음'으로 보고 그 앞 분기를 이어서 물어본다.
 */
class InvalidCallError extends AlphaVantageError {}

export interface AlphaVantageOptions {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  /** 하루에 보낼 수 있는 요청 수 (기본 22) */
  dailyBudget?: number;
}

type CacheKind = "estimates" | "transcript" | "holdings";

interface CacheEntry<T> {
  savedAtMs: number;
  /** null 이면 '물어봤는데 자료가 없었다'는 뜻이다 */
  data: T | null;
}

export class AlphaVantageClient {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly dailyBudget: number;
  private readonly usagePath: string;
  private lastAt = 0;
  /** 이 시각 전에는 요청을 보내지 않는다 (요청이 너무 잦다고 거절당한 뒤) */
  private notBefore = 0;
  /** 키가 틀린 경우처럼 다시 물어도 소용없는 오류 */
  private fatal: string | null = null;
  /** 유료 전용이라고 답한 자료는 이번 실행 동안 다시 묻지 않는다 (하루 예산을 아낀다) */
  private readonly premiumOnly = new Set<string>();
  /** 서버가 하루 한도에 걸렸다고 답한 날 */
  private exhaustedOn: string | null = null;
  /** 한 번에 하나씩만 처리한다. 그래야 동시에 불러도 요청 간격과 하루 예산이 어긋나지 않는다 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    apiKey: string,
    private readonly cacheDir: string,
    opts: AlphaVantageOptions = {},
  ) {
    this.apiKey = apiKey.trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleepImpl = opts.sleepImpl ?? realSleep;
    const budget = opts.dailyBudget ?? DEFAULT_DAILY_BUDGET;
    this.dailyBudget = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : DEFAULT_DAILY_BUDGET;
    this.usagePath = join(cacheDir, "alphavantage-usage.json");
  }

  /** 캐시 7일 */
  earningsEstimates(symbol: string, now: Date): Promise<EstimateSummary | null> {
    return this.exclusive(async () => {
      const today = isoDate(now);
      const sym = requestSymbol(symbol);
      const path = this.cachePath("estimates", sym);
      const cached = await this.readCache(path, sym, isEstimateSummary);
      if (cached && isFresh(cached, now, ESTIMATES_TTL_MS)) return cached.data && unreportedOnly(cached.data, today);
      let body: unknown;
      try {
        body = await this.request("EARNINGS_ESTIMATES", { symbol: sym }, "estimates", now);
      } catch (err) {
        // 새로 받지 못하면 예전에 받아 둔 것이라도 쓴다 (asOf 로 언제 자료인지 알 수 있다).
        if (!cached) throw err;
        if (cached.data === null) return null;
        const stale = unreportedOnly(cached.data, today);
        if (stale) return stale;
        throw err;
      }
      const data = parseEstimates(body, today);
      await this.writeCache(path, sym, now, data);
      return data;
    });
  }

  /**
   * 가장 최근 실적 설명회 원문. quarters 는 시도할 분기 후보(최신이 먼저, 예: ["2026Q3", "2026Q2"]).
   * 찾은 원문은 영구 캐시, '아직 없음'은 3일 캐시해서 같은 분기를 매일 다시 묻지 않는다.
   * (원문이 없는 분기를 빈 목록으로 답하는지 "Error Message" 로 답하는지 문서에 없어서, 둘 다 '없음'으로 받는다.)
   * 새로 묻다가 실패하면(연결 오류, 하루 예산 소진 등) 더 묻지 않고 받아 둔 예전 분기 원문을 돌려준다.
   * 받아 둔 원문이 없을 때는, 모든 후보가 예전에 '없음'이라고 들은 분기면 null, 한 번도 물어보지 못한 분기가 있으면 던진다.
   */
  latestTranscript(symbol: string, quarters: string[], now: Date, maxChars: number = DEFAULT_TRANSCRIPT_CHARS): Promise<Transcript | null> {
    return this.exclusive(async () => {
      const sym = requestSymbol(symbol);
      let failure: unknown = null;
      /** 묻지 못했는데 예전에 물어본 기록도 없는 분기가 있는지 */
      let neverAsked = false;
      for (const quarter of quarterLabels(quarters)) {
        const path = this.cachePath("transcript", sym, quarter);
        const cached = await this.readCache(path, sym, isTurnList);
        if (cached?.data) return clipTranscript(quarter, cached.data, maxChars);
        if (cached && isFresh(cached, now, EMPTY_TTL_MS)) continue; // 며칠 안에 물어봤는데 아직 없었다
        if (!failure) {
          try {
            const body = await this.request("EARNINGS_CALL_TRANSCRIPT", { symbol: sym, quarter }, "transcript", now);
            const turns = readTurns(body);
            await this.writeCache(path, sym, now, turns.length > 0 ? turns : null);
            if (turns.length > 0) return clipTranscript(quarter, turns, maxChars);
            continue;
          } catch (err) {
            if (err instanceof InvalidCallError) {
              await this.writeCache(path, sym, now, null); // 이 분기만 줄 수 없다는 답이다. '없음'으로 기억한다
              continue;
            }
            failure = err; // 한 번 실패하면 더 묻지 않고, 받아 둔 예전 분기가 있는지만 본다
          }
        }
        // 이 분기는 새로 묻지 못했다. 예전에 '없음'이라고 들은 기록이 있으면 그 답을 그대로 쓴다.
        if (!cached) neverAsked = true;
      }
      if (failure && neverAsked) throw failure;
      return null;
    });
  }

  /** 캐시 30일 */
  institutionalHoldings(symbol: string, now: Date): Promise<HoldingsSummary | null> {
    return this.exclusive(async () => {
      const sym = requestSymbol(symbol);
      const path = this.cachePath("holdings", sym);
      const cached = await this.readCache(path, sym, isHoldingsSummary);
      if (cached && isFresh(cached, now, HOLDINGS_TTL_MS)) return cached.data;
      let body: unknown;
      try {
        body = await this.request("INSTITUTIONAL_HOLDINGS", { symbol: sym }, "holdings", now);
      } catch (err) {
        if (cached) return cached.data; // 새로 받지 못하면 예전에 받아 둔 것이라도 쓴다.
        throw err;
      }
      const data = parseHoldings(body);
      await this.writeCache(path, sym, now, data);
      return data;
    });
  }

  /** 오늘 남은 요청 수 (캐시에 저장된 사용량 기준) */
  remainingToday(now: Date): Promise<number> {
    return this.exclusive(async () => Math.max(0, this.dailyBudget - (await this.usedToday(isoDate(now)))));
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  private cachePath(kind: CacheKind, symbol: string, quarter?: string): string {
    const safe = symbol.replace(/[^A-Z0-9.-]/g, "_");
    return join(this.cacheDir, `av-${kind}-${safe}${quarter ? `-${quarter}` : ""}.json`);
  }

  /** 없거나 깨졌거나 다른 종목의 캐시면 null */
  private async readCache<T>(path: string, symbol: string, valid: (data: unknown) => data is T): Promise<CacheEntry<T> | null> {
    const raw = await readJson<unknown>(path, null).catch(() => null);
    if (!isRecord(raw) || raw.symbol !== symbol || typeof raw.savedAt !== "string") return null;
    const savedAtMs = Date.parse(raw.savedAt);
    if (!Number.isFinite(savedAtMs)) return null;
    if (raw.data === null) return { savedAtMs, data: null };
    return valid(raw.data) ? { savedAtMs, data: raw.data } : null;
  }

  private async writeCache(path: string, symbol: string, now: Date, data: unknown): Promise<void> {
    // 저장에 실패해도 이번 실행에는 지장이 없다. 다음에 다시 받으면 된다.
    await writeJsonAtomic(path, { savedAt: now.toISOString(), symbol, data }).catch(() => {});
  }

  /**
   * 실제 요청. 요청이 실패하면 AlphaVantageError 로 던진다 (문구에 키가 들어가지 않는다).
   * '너무 잦다'는 거절은 15초 쉬고 한 번만 다시 보낸다 (다시 보낸 것도 하루 예산에서 한 번으로 친다).
   */
  private async request(fn: string, params: Record<string, string>, dataKey: string, now: Date): Promise<unknown> {
    try {
      return await this.attempt(fn, params, dataKey, now);
    } catch (err) {
      if (!(err instanceof AlphaVantageError) || err.kind !== "rate-limit") throw err;
      return this.attempt(fn, params, dataKey, now);
    }
  }

  private async attempt(fn: string, params: Record<string, string>, dataKey: string, now: Date): Promise<unknown> {
    if (this.fatal) throw new AlphaVantageError("bad-request", this.fatal);
    if (this.premiumOnly.has(fn)) throw premiumError(fn);
    await this.spend(now);

    const url = new URL(BASE);
    url.searchParams.set("function", fn);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("apikey", this.apiKey);

    const wait = Math.max(this.lastAt + MIN_GAP_MS, this.notBefore) - Date.now();
    if (wait > 0) await this.sleepImpl(wait);

    let res: Response;
    let body: unknown;
    try {
      try {
        res = await this.fetchImpl(url.toString(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new AlphaVantageError(
          "http",
          timedOut
            ? `Alpha Vantage 응답이 ${TIMEOUT_MS / 1000}초 안에 오지 않았어요`
            : `Alpha Vantage 에 연결하지 못했어요 (${this.scrub(errorMessage(err))})`,
        );
      }
      if (res.status === 429) throw this.tooFrequent();
      if (!res.ok) throw new AlphaVantageError("http", `Alpha Vantage 요청 실패 (HTTP ${res.status})`);
      try {
        body = await res.json();
      } catch {
        throw new AlphaVantageError("http", "Alpha Vantage 응답을 읽지 못했어요 (JSON 형식이 아니에요)");
      }
    } finally {
      // 다음 요청 간격은 이 응답을 다 받은 시점부터 잰다
      this.lastAt = Date.now();
    }
    const notice = noticeOf(body, dataKey);
    if (notice) throw await this.refusal(fn, notice, now);
    return body;
  }

  /** HTTP 200 으로 온 거절 안내문을 종류별 오류로 바꾼다. 안내문 표현이 조금 달라져도 알아보게 핵심 낱말로 가른다. */
  private async refusal(fn: string, notice: Notice, now: Date): Promise<AlphaVantageError> {
    const text = this.scrub(notice.text);
    const t = text.toLowerCase();
    // 초당 한도 안내문에도 premium·per day 라는 말이 들어 있어서 가장 먼저 본다.
    if (/sparingly|spreading out|burst/.test(t)) return this.tooFrequent();
    if (/this is a premium|premium (endpoint|feature|api|function)|unlock/.test(t)) {
      this.premiumOnly.add(fn);
      return premiumError(fn);
    }
    if (/per minute|call frequency/.test(t)) return this.tooFrequent();
    if (/per day|daily/.test(t)) {
      await this.markExhausted(now);
      return new AlphaVantageError("daily-limit", "Alpha Vantage 하루 요청 한도에 걸렸어요 (무료 키는 하루 25번). 내일 다시 받아요");
    }
    if (/api ?key/.test(t) && /invalid|missing|demo/.test(t)) {
      this.fatal = KEY_REJECTED;
      return new AlphaVantageError("bad-request", KEY_REJECTED);
    }
    if (notice.key === "Note") return this.tooFrequent();
    if (notice.key === "Information" && t.includes("premium")) {
      this.premiumOnly.add(fn);
      return premiumError(fn);
    }
    const excerpt = text.length > 200 ? `${text.slice(0, 199)}…` : text;
    const message = `Alpha Vantage 가 요청을 받아 주지 않았어요: ${excerpt}`;
    return notice.key === "Error Message" ? new InvalidCallError("bad-request", message) : new AlphaVantageError("bad-request", message);
  }

  private tooFrequent(): AlphaVantageError {
    this.notBefore = Date.now() + RATE_LIMIT_PAUSE_MS;
    return new AlphaVantageError("rate-limit", "Alpha Vantage 가 요청이 너무 잦다고 거절했어요 (15초 쉬고 다시 보내도 같았어요). 다음 실행 때 다시 받아요");
  }

  /** 하루 예산에서 한 번을 쓴다. 보내기 전에 먼저 적어서, 응답이 끊겨도 보낸 것으로 친다. */
  private async spend(now: Date): Promise<void> {
    const today = isoDate(now);
    const used = await this.usedToday(today);
    if (used >= this.dailyBudget) {
      throw new AlphaVantageError("daily-limit", `오늘 쓸 수 있는 Alpha Vantage 요청 ${this.dailyBudget}번을 다 썼어요. 내일 다시 받아요`);
    }
    try {
      await writeJsonAtomic(this.usagePath, { date: today, count: used + 1 });
    } catch (err) {
      throw new Error(`Alpha Vantage 요청 수를 기록하지 못해서 요청을 보내지 않았어요 (${errorMessage(err)})`);
    }
  }

  /** 오늘(UTC) 보낸 요청 수. 날짜가 바뀌었으면 0 부터 다시 센다. */
  private async usedToday(today: string): Promise<number> {
    if (this.exhaustedOn === today) return this.dailyBudget;
    let raw: unknown;
    try {
      raw = await readJson<unknown>(this.usagePath, null);
    } catch {
      raw = undefined; // 깨진 파일
    }
    if (raw === null) return 0;
    if (isRecord(raw) && typeof raw.date === "string" && typeof raw.count === "number" && Number.isFinite(raw.count) && raw.count >= 0) {
      return raw.date === today ? Math.floor(raw.count) : 0;
    }
    // 읽을 수 없는 기록이다. 얼마나 썼는지 모르니 오늘은 다 쓴 것으로 치고 다시 적어 둔다 (내일 새로 센다).
    await writeJsonAtomic(this.usagePath, { date: today, count: this.dailyBudget }).catch(() => {});
    return this.dailyBudget;
  }

  /** 서버가 하루 한도에 걸렸다고 하면, 우리가 센 숫자와 상관없이 오늘은 더 보내지 않는다. */
  private async markExhausted(now: Date): Promise<void> {
    const today = isoDate(now);
    this.exhaustedOn = today;
    await writeJsonAtomic(this.usagePath, { date: today, count: this.dailyBudget }).catch(() => {});
  }

  /** 오류 문구에서 키를 지운다. 서버 안내문이 키를 그대로 되읊는 경우가 있다. */
  private scrub(text: string): string {
    let out = text;
    for (const secret of new Set([this.apiKey, encodeURIComponent(this.apiKey)])) {
      if (secret) out = out.split(secret).join("***");
    }
    return out.replace(/(apikey=)[^&\s"')]+/gi, "$1***");
  }
}

function premiumError(fn: string): AlphaVantageError {
  return new AlphaVantageError("premium", `Alpha Vantage 유료 요금제에서만 볼 수 있는 자료예요 (${fn})`);
}

/**
 * Alpha Vantage 는 클래스가 나뉜 주식을 BRK-B 처럼 하이픈으로 적는다 (LISTING_STATUS 목록으로 확인: BRK-B, BF-B).
 * 토스는 BRK.B 처럼 점으로 적어서 바꿔 보낸다. 점은 Alpha Vantage 에서 해외 거래소 표시(TSCO.LON)라서 한 글자짜리만 바꾼다.
 */
function requestSymbol(symbol: string): string {
  const sym = String(symbol ?? "")
    .trim()
    .toUpperCase()
    .replace(/\.([A-Z])$/, "-$1");
  if (!/^[A-Z0-9][A-Z0-9.-]{0,14}$/.test(sym)) {
    throw new AlphaVantageError("bad-request", `Alpha Vantage 에 물어볼 수 없는 종목 심볼이에요: "${String(symbol).slice(0, 20)}"`);
  }
  return sym;
}

function isFresh(entry: CacheEntry<unknown>, now: Date, ttlMs: number): boolean {
  // 받은 시각이 지금보다 미래인 캐시(시계가 틀렸던 때 저장된 것)는 믿지 않는다.
  const age = now.getTime() - entry.savedAtMs;
  return age >= 0 && age < (entry.data === null ? Math.min(ttlMs, EMPTY_TTL_MS) : ttlMs);
}

interface Notice {
  key: "Error Message" | "Information" | "Note";
  text: string;
}

function noticeOf(body: unknown, dataKey: string): Notice | null {
  if (!isRecord(body)) return null;
  const data = body[dataKey];
  if (Array.isArray(data) && data.length > 0) return null; // 자료가 같이 왔으면 안내문은 넘긴다
  for (const key of ["Error Message", "Information", "Note"] as const) {
    const text = body[key];
    if (typeof text === "string" && text.trim() !== "") return { key, text: text.trim() };
  }
  return null;
}

// ── 응답 정리 (테스트하기 쉽게 따로 뺐다) ──────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** "None"·"-"·"n/a" 처럼 값이 없다는 표시 */
const EMPTY_TEXT = /^(none|null|nan|n\/a|-+)$/i;

function textOrNull(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s === "" || EMPTY_TEXT.test(s) ? null : s;
}

/** "12.3400" 같은 숫자 글자를 숫자로 바꾼다. 숫자가 아니면("None", "-", 빈칸 등) null */
function numOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.replace(/,/g, "").trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** "1.50%" → 1.5 */
function pctOrNull(v: unknown): number | null {
  return numOrNull(typeof v === "string" ? v.replace(/%\s*$/, "") : v);
}

/** YYYY-MM-DD 로 시작하는 글자 → 그 날 UTC 자정(ms). 없는 날짜(2월 31일 등)나 날짜가 아닌 값은 null */
function parseDay(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(v.trim());
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(year, month - 1, day);
  const d = new Date(t);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? t : null;
}

function dayOrNull(v: unknown): string | null {
  const t = parseDay(v);
  return t === null ? null : isoDate(new Date(t));
}

// ── 추정치 ──────────────────────────────────────────────

/** 추정치 변화율 (소수 4자리). 양수면 추정치가 올라간 것이다. 예전 값이 0 이거나 흑자·적자가 뒤바뀌었으면 null */
function revision(current: number | null, before: number | null): number | null {
  if (current === null || before === null || before === 0 || current * before < 0) return null;
  // 적자 추정(음수)끼리 그냥 나누면 부호가 뒤집혀서, 예전 값의 크기로 나눈다 (-0.6 → -0.5 는 +16.7%).
  const r = roundTo((current - before) / Math.abs(before), 4);
  return r === 0 ? 0 : r;
}

function toPeriod(row: unknown): EstimatePeriod | null {
  if (!isRecord(row)) return null;
  const date = dayOrNull(row.date);
  if (!date) return null;
  const n = (key: string) => numOrNull(row[key]);
  const epsAvg = n("eps_estimate_average");
  const revenueAvg = n("revenue_estimate_average");
  if (epsAvg === null && revenueAvg === null) return null;
  const eps30dAgo = n("eps_estimate_average_30_days_ago");
  const eps90dAgo = n("eps_estimate_average_90_days_ago");
  return {
    date,
    horizon: textOrNull(row.horizon) ?? "",
    epsAvg,
    epsHigh: n("eps_estimate_high"),
    epsLow: n("eps_estimate_low"),
    epsAnalysts: n("eps_estimate_analyst_count"),
    eps7dAgo: n("eps_estimate_average_7_days_ago"),
    eps30dAgo,
    eps60dAgo: n("eps_estimate_average_60_days_ago"),
    eps90dAgo,
    epsRevision30d: revision(epsAvg, eps30dAgo),
    epsRevision90d: revision(epsAvg, eps90dAgo),
    revisionsUp7d: n("eps_estimate_revision_up_trailing_7_days"),
    revisionsDown7d: n("eps_estimate_revision_down_trailing_7_days"),
    revisionsUp30d: n("eps_estimate_revision_up_trailing_30_days"),
    revisionsDown30d: n("eps_estimate_revision_down_trailing_30_days"),
    revenueAvg,
    revenueHigh: n("revenue_estimate_high"),
    revenueLow: n("revenue_estimate_low"),
    revenueAnalysts: n("revenue_estimate_analyst_count"),
  };
}

/** 0 = 분기, 1 = 회계연도, 2 = 그 밖 */
function horizonKind(horizon: string): number {
  if (/quarter/i.test(horizon)) return 0;
  return /year|annual/i.test(horizon) ? 1 : 2;
}

/**
 * 응답에는 지난 분기들의 옛 추정치도 길게 들어 있다. 그중 아직 실적이 나오지 않은 기간만 고른다.
 * Alpha Vantage 는 분기·회계연도마다 앞으로 발표될 두 기간(이번·다음)을 준다. 그래서
 * - 아직 끝나지 않은 기간이 둘 이상이면 가까운 둘만 쓰고 (끝난 기간은 이미 발표된 것이다),
 * - 하나뿐이면 방금 끝난 기간이 발표를 기다리는 중이라 그것까지 넣는다 (끝난 지 90일이 넘었으면 뺀다),
 * - 하나도 없으면 앞날의 추정치가 없는 응답이라 지난 기간을 끼워 넣지 않는다.
 */
export function parseEstimates(body: unknown, today: string): EstimateSummary | null {
  const todayMs = parseDay(today);
  if (todayMs === null || !isRecord(body) || !Array.isArray(body.estimates)) return null;
  const asOf = isoDate(new Date(todayMs));
  const cutoff = isoDate(new Date(todayMs - ESTIMATE_GRACE_DAYS * DAY_MS));

  const groups = new Map<number, EstimatePeriod[]>();
  for (const row of body.estimates) {
    const p = toPeriod(row);
    if (!p || /historical/i.test(p.horizon)) continue;
    const kind = horizonKind(p.horizon);
    const list = groups.get(kind) ?? [];
    if (list.some((x) => x.date === p.date)) continue;
    list.push(p);
    groups.set(kind, list);
  }

  const picked: EstimatePeriod[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const upcoming = list.filter((p) => p.date >= asOf);
    if (upcoming.length >= 2) {
      picked.push(upcoming[0]!, upcoming[1]!);
    } else if (upcoming.length === 1) {
      const ended = list.filter((p) => p.date < asOf).at(-1);
      if (ended && ended.date >= cutoff) picked.push(ended);
      picked.push(upcoming[0]!);
    }
  }
  picked.sort((a, b) => a.date.localeCompare(b.date) || horizonKind(a.horizon) - horizonKind(b.horizon));
  const periods = picked.slice(0, 4);
  return periods.length > 0 ? { asOf, periods } : null;
}

/** 저장해 둔 추정치를 꺼낼 때, 그사이 끝난 지 오래된(이미 발표됐을) 기간을 뺀다. 남는 게 없으면 null */
function unreportedOnly(summary: EstimateSummary, today: string): EstimateSummary | null {
  const todayMs = parseDay(today);
  if (todayMs === null) return summary;
  const cutoff = isoDate(new Date(todayMs - ESTIMATE_GRACE_DAYS * DAY_MS));
  const periods = summary.periods.filter((p) => typeof p?.date === "string" && p.date >= cutoff);
  if (periods.length === 0) return null;
  return periods.length === summary.periods.length ? summary : { ...summary, periods };
}

function isEstimateSummary(data: unknown): data is EstimateSummary {
  return isRecord(data) && typeof data.asOf === "string" && Array.isArray(data.periods) && data.periods.every(isRecord);
}

// ── 실적 설명회 원문 ────────────────────────────────────

function readTurns(body: unknown): TranscriptTurn[] {
  const rows = isRecord(body) && Array.isArray(body.transcript) ? body.transcript : [];
  const turns: TranscriptTurn[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const text = typeof row.content === "string" ? row.content.replace(/\s+/g, " ").trim() : "";
    if (!text) continue;
    turns.push({
      speaker: textOrNull(row.speaker) ?? "(이름 없음)",
      title: textOrNull(row.title),
      text,
      sentiment: numOrNull(row.sentiment),
    });
  }
  return turns;
}

/** 발언을 앞에서부터(준비된 발표 → 질의응답) 통째로 담다가, 다음 발언을 넣으면 maxChars 를 넘는 곳에서 멈춘다. */
function clipTranscript(quarter: string, all: TranscriptTurn[], maxChars: number): Transcript {
  const limit = maxChars > 0 ? maxChars : DEFAULT_TRANSCRIPT_CHARS;
  const totalChars = all.reduce((sum, t) => sum + t.text.length, 0);
  if (totalChars <= limit) return { quarter, turns: all, truncated: false, totalChars };
  const turns: TranscriptTurn[] = [];
  let used = 0;
  for (const turn of all) {
    if (used + turn.text.length > limit) break;
    turns.push(turn);
    used += turn.text.length;
  }
  // 첫 발언 하나가 한도보다 길면 그 발언을 한도까지만이라도 담는다.
  const first = all[0];
  if (turns.length === 0 && first) turns.push({ ...first, text: first.text.slice(0, Math.floor(limit)) });
  return { quarter, turns, truncated: true, totalChars };
}

export function parseTranscript(body: unknown, quarter: string, maxChars: number): Transcript | null {
  const turns = readTurns(body);
  return turns.length > 0 ? clipTranscript(quarter, turns, maxChars) : null;
}

function isTurnList(data: unknown): data is TranscriptTurn[] {
  return Array.isArray(data) && data.length > 0 && data.every((t) => isRecord(t) && typeof t.speaker === "string" && typeof t.text === "string");
}

/** 분기 표기(2026Q3)만 남기고 겹치는 것을 뺀다. 순서는 그대로 둔다. */
function quarterLabels(quarters: unknown): string[] {
  const out: string[] = [];
  for (const q of Array.isArray(quarters) ? quarters : []) {
    const label = typeof q === "string" ? q.trim().toUpperCase() : "";
    if (/^\d{4}Q[1-4]$/.test(label) && !out.includes(label)) out.push(label);
  }
  return out;
}

// ── 기관 보유 ───────────────────────────────────────────

/** 요약 수치가 아닌 식별자 항목 */
const NOT_A_TOTAL = /^(symbol|cik|cusip|isin|figi|id)$/i;

function camelCase(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+([a-z0-9])/g, (_, c: string) => c.toUpperCase())
    .replace(/[^a-zA-Z0-9]/g, "");
}

export function parseHoldings(body: unknown): HoldingsSummary | null {
  if (!isRecord(body)) return null;

  const totals: Record<string, number> = {};
  for (const [key, value] of Object.entries(body)) {
    if (NOT_A_TOTAL.test(key) || Object.keys(totals).length >= MAX_TOTALS) continue;
    const n = pctOrNull(value);
    const name = camelCase(key);
    if (n !== null && name) totals[name] = n;
  }

  const holders: { holder: string; shares: number | null; value: number | null; changeShares: number | null; changePct: number | null; reported: string | null }[] = [];
  for (const row of Array.isArray(body.holdings) ? body.holdings : []) {
    if (!isRecord(row)) continue;
    const holder = textOrNull(row.holder_name ?? row.holder);
    if (!holder) continue;
    holders.push({
      holder,
      shares: numOrNull(row.shares_held ?? row.shares),
      value: numOrNull(row.market_value ?? row.value),
      changeShares: numOrNull(row.shares_changed),
      changePct: pctOrNull(row.shares_changed_percentage),
      reported: dayOrNull(row.last_reported),
    });
  }

  // 보유 내역 대부분이 기준으로 삼는 분기 말 (가장 많이 나온 보고 기준일, 같으면 더 최근 날짜)
  const counts = new Map<string, number>();
  for (const h of holders) if (h.reported) counts.set(h.reported, (counts.get(h.reported) ?? 0) + 1);
  const asOf = [...counts].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0]?.[0] ?? null;

  // 보고를 멈춘 옛 법인의 오래된 줄이 맨 위에 남아 있기도 해서, 최신 분기와 그 직전 분기 보고만 본다.
  const newest = [...counts.keys()].sort().at(-1);
  const newestMs = parseDay(newest);
  const oldest = newestMs === null ? null : isoDate(new Date(newestMs - HOLDER_STALE_DAYS * DAY_MS));
  const top = holders
    .filter((h) => h.shares !== null && h.shares > 0 && (oldest === null || h.reported === null || h.reported >= oldest))
    .sort((a, b) => (b.shares ?? 0) - (a.shares ?? 0))
    .slice(0, MAX_HOLDERS)
    .map(({ holder, shares, value, changeShares, changePct }) => ({ holder, shares, value, changeShares, changePct }));

  if (Object.keys(totals).length === 0 && top.length === 0) return null;
  return { asOf, totals, top };
}

function isHoldingsSummary(data: unknown): data is HoldingsSummary {
  return isRecord(data) && isRecord(data.totals) && Array.isArray(data.top) && data.top.every(isRecord);
}

// ── 시도할 분기 고르기 ──────────────────────────────────

// 분기에 순번을 붙여서 계산한다: 회계연도 Y 의 q 분기 = (Y − 1) × 4 + (q − 1).
// fyeMonth 는 회계연도가 끝나는 달(0 = 1월 … 11 = 12월)이고, 회계연도 이름은 그 연도가 끝나는 해로 붙인다.

function lastDayOfMonth(monthIndex: number): number {
  return Date.UTC(Math.floor(monthIndex / 12), (monthIndex % 12) + 1, 0);
}

/** 그 분기가 끝나는 달의 말일 (UTC 자정, ms) */
function quarterEnd(ordinal: number, fyeMonth: number): number {
  return lastDayOfMonth(3 * ordinal + fyeMonth + 3);
}

function quarterLabel(ordinal: number): string {
  return `${Math.floor(ordinal / 4) + 1}Q${(((ordinal % 4) + 4) % 4) + 1}`;
}

/** 날짜가 속한 달이 들어 있는 분기 */
function quarterContaining(dayMs: number, fyeMonth: number): number {
  const d = new Date(dayMs);
  return Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth() - (fyeMonth + 1)) / 3);
}

/** 분기 말일로 보이는 날짜가 어느 분기의 끝인지. 분기 말과 동떨어진 날짜면 null (회계 달력이 다른 회사) */
function quarterEndingOn(dayMs: number, fyeMonth: number): number | null {
  const ordinal = quarterContaining(dayMs, fyeMonth);
  if (dayMs - quarterEnd(ordinal - 1, fyeMonth) <= QUARTER_END_LATE_DAYS * DAY_MS) return ordinal - 1;
  if (quarterEnd(ordinal, fyeMonth) - dayMs <= QUARTER_END_EARLY_DAYS * DAY_MS) return ordinal;
  return null;
}

/**
 * 기준일과 가장 최근에 실적이 나온 분기의 말일(있으면)로 시도할 분기 후보를 만든다 (최신이 먼저, 최대 3개).
 *
 * - lastReportedPeriodEnd 가 있으면 그 분기부터 시작한다. 그 뒤 분기는 아직 발표 전이라 묻지 않는다.
 *   다만 다음 분기가 끝난 지 60일이 넘었으면 그 정보가 낡았다고 보고 달력 기준으로 고른다.
 * - 없으면 끝난 지 10일이 지난 가장 최근 분기부터 시작한다 (그보다 일찍 설명회를 여는 회사는 없다).
 *
 * Alpha Vantage 의 분기는 회사의 '회계 분기'다. 12월 결산이 아닌 회사(애플 9월, 마이크로소프트 6월, 엔비디아 1월 등)는
 * 달력 분기와 이름이 달라서, fiscalYearEnd(회계연도 말일, 아무 해의 것이든 된다. 예: "2026-09-26")를 넘겨야 맞는 분기를 묻는다.
 * 넘기지 않으면 12월 결산으로 본다. 분기 말일이 12월 결산(또는 넘겨준 회계 달력)과 맞지 않으면 분기 이름을 알 수 없어서 빈 목록을 돌려준다.
 */
export function candidateQuarters(now: Date, lastReportedPeriodEnd?: string | null, fiscalYearEnd?: string | null): string[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (!Number.isFinite(today)) return [];
  const fyeDay = parseDay(fiscalYearEnd);
  // 회계연도 말일이 다음 달 초로 넘어가는 회사(52·53주 결산)가 있어서 보름을 당겨서 달을 정한다.
  const fyeMonth = fyeDay === null ? 11 : new Date(fyeDay - QUARTER_END_LATE_DAYS * DAY_MS).getUTCMonth();

  let newest = quarterContaining(today, fyeMonth);
  while (quarterEnd(newest, fyeMonth) + CALL_LAG_DAYS * DAY_MS > today) newest--;

  let top = newest;
  const reportedDay = parseDay(lastReportedPeriodEnd);
  if (reportedDay !== null) {
    const reported = quarterEndingOn(reportedDay, fyeMonth);
    if (reported === null) return [];
    // 아직 오지 않은 날짜는 '발표된 분기'일 수 없어서 달력 기준으로 고른다.
    if (reportedDay <= today) {
      const stillWaiting = today < quarterEnd(newest, fyeMonth) + REPORT_WINDOW_DAYS * DAY_MS;
      if (reported >= newest || (reported === newest - 1 && stillWaiting)) top = reported;
    }
  }
  return [top, top - 1, top - 2].map(quarterLabel);
}
