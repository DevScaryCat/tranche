// 시장의 "포지셔닝"(누가 어느 쪽에 얼마나 걸었나)을 보여주는 자료 두 가지를 키 없이 받는다.
//
//  1) FINRA 통합 공매도 잔고 (consolidated short interest): 종목별 공매도 잔고. 거래소 상장 종목과 ETF 도 있다.
//     한 달에 두 번(15일께와 말일) 결제일 기준으로 모아 8영업일쯤 뒤에 공개하니(2026-11-13 결제분은 11-25 에
//     나왔다), 가장 최근 값도 2~4주 전 것이다.
//       POST https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest
//     2026-12-08 에 curl 과 Node 기본 fetch 로 확인한 내용이다.
//      - 키 없이 HTTP 200 이다. 다만 FINRA 문서는 OAuth 를 설명하고 있어서 언제든 401·403 으로 바뀔 수 있다.
//        그때는 "받을 수 없다"고 알리고 끝낸다 (돌아가는 길을 찾지 않는다).
//      - Accept: application/json 을 보내야 JSON 이 온다 (안 보내면 CSV).
//      - 요청 본문: { compareFilters: [{ compareType: "EQUAL", fieldName: "symbolCode", fieldValue: "INTC" }],
//                    dateRangeFilters: [{ fieldName: "settlementDate", startDate, endDate }], limit: 1000 }
//        startDate 와 endDate 는 둘 다 있어야 하고(하나만 보내면 400), limit 은 5000 까지다.
//        sortFields 는 결제일을 EQUAL 로 고정했을 때만 쓸 수 있어서(아니면 400), 받은 뒤에 직접 정렬한다.
//      - 자료가 없는 종목은 HTTP 204 에 빈 본문이다.
//      - 클래스가 나뉜 주식은 구분 기호 없이 붙여 쓴다: BRK.B → "BRKB", BF.B → "BFB", HEI.A → "HEIA".
//        "BRK.B"·"BRK/B"·"BRK-B"·"BRK B" 로 물으면 모두 204 다. 2026-11-13 결제일의 22,538행을 다 봐도
//        심볼은 영문·숫자뿐(길어야 7자)이고, 같은 심볼이 두 번 나오지 않는다.
//      - daysToCoverQuantity 는 잔고 ÷ 평균 거래량을 소수 둘째 자리로 반올림한 값인데, 1 미만이면 1 로, 거래량이
//        없으면 999.99 로 적혀 온다 (20종목 4,116행으로 확인). 그래서 여기서는 잔고 ÷ 평균 거래량을 직접 계산한다.
//      - 주식 분할·병합이 있으면 그 뒤 첫 보고에 stockSplitFlag "S" 가 붙고, 그 보고부터 주식 수가 새 기준이다
//        (NVDA 2024-06-14: 잔고 2,920만 → 3억 1,503만 주). 그 전 보고치와 견주면 엉뚱한 변화율이 나와서 비교하지
//        않는다. 확인한 분할(AAPL·AMZN·AVGO·CMG·GOOGL·NFLX·NVDA·SHOP·TSLA·WMT)과 병합(GE)에는 모두 표시가 있었다.
//     예비로, 결제일마다 전 종목이 한 파일로 올라오는 곳도 있다 (키 없이 받아지는 것까지만 확인했다).
//       https://cdn.finra.org/equity/otcmarket/biweekly/shrtYYYYMMDD.csv  ("|" 로 구분, 칸 이름은 API 와 같고 약 2.7MB)
//     종목 하나의 2년치를 보려면 파일이 50개쯤 필요해서, API 가 되는 동안은 쓰지 않는다.
//
//  2) CBOE 변동성 지수와 풋/콜 비율
//      - 지수 일별 값: https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv
//        (cdn-api.cboe.com 으로 307 이동한다). VIX·VIX9D·VIX3M 은 "DATE,OPEN,HIGH,LOW,CLOSE", VVIX 와 SKEW 는
//        "DATE,VVIX" 처럼 종가 한 칸뿐이다. 날짜는 MM/DD/YYYY 이고, 그날 값은 미국 장이 끝난 저녁에 붙는다
//        (확인한 날에는 VIX9D·VIX3M·VVIX 가 미국 동부 17시 30분쯤, VIX 와 SKEW 가 21시 10분쯤).
//        VIX 파일에는 미국 휴장일에도 줄이 붙는 날이 있다 (마틴 루서 킹의 날·대통령의 날·메모리얼 데이·준틴스·
//        독립기념일·노동절·추수감사절, 2022년부터 한 해 5~8일). 나머지 네 파일에는 그날이 없으니, 그런 날을
//        기준일로 삼으면 다른 지수와 VIX ÷ VIX3M 이 다 빈다. 그래서 그런 날은 건너뛰고 그 앞 거래일로 맞춘다.
//      - 하루치 옵션 통계: https://cdn.cboe.com/data/us/options/market_statistics/daily/YYYY-MM-DD_daily_options
//        { ratios: [{ name: "TOTAL PUT/CALL RATIO", value: "0.92" }, …] } 이고, 날짜는 주소에만 있다.
//        그날 파일은 미국 동부 21시 45분~22시 20분쯤 올라왔다. 장이 없던 날이나 아직 올라오지 않은 날은
//        HTTP 403 에 <Code>AccessDenied</Code> XML 이 온다 (그런 파일이 없다는 뜻). 그래서 오늘부터 하루씩
//        거슬러 올라가며 찾는다.
//     파일이 없다는 뜻의 위 403 말고 다른 403(접속 차단)을 받으면, 그 자리에서 멈추고 issues 에 적는다.

import { join } from "node:path";
import {
  daysAgo,
  errorMessage,
  isoDate,
  kstDateTime,
  num,
  readJson,
  roundTo,
  sleep as realSleep,
  writeJsonAtomic,
} from "../util";

const FINRA_URL = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest";
const CBOE_INDEX_URL = "https://cdn.cboe.com/api/global/us_indices/daily_prices";
const CBOE_OPTIONS_URL = "https://cdn.cboe.com/data/us/options/market_statistics/daily";

/** 요청과 요청 사이에 두는 최소 간격 */
const MIN_GAP_MS = 300;
const TIMEOUT_MS = 20_000;
const DAY_MS = 86_400_000;
/** 연결 자체가 연달아 이만큼 실패하면 한동안은 기다리지 않고 바로 건너뛴다 (종목 수 × 20초를 기다리지 않게). */
const MAX_CONNECT_FAILURES = 2;
/** 연결이 안 되거나 요청 한도(429)에 걸린 뒤에 다시 묻지 않고 쉬는 시간 */
const PAUSE_MS = 5 * 60 * 1000;

/** 공매도 잔고는 2주에 한 번 나와서, 받아 둔 걸 3일 동안 다시 쓴다 */
const SI_CACHE_TTL_MS = 3 * DAY_MS;
/** 2년 백분위와 1년 전 비교에 넉넉한 기간 (가장 최근 보고가 한 달쯤 전 것일 수 있다) */
const SI_HISTORY_DAYS = 800;
const SI_ROW_LIMIT = 1000;
const SI_PERCENTILE_DAYS = 730;
/** 백분위를 내는 데 필요한 최소 보고 수 (약 6개월치) */
const SI_MIN_PERCENTILE_POINTS = 12;
/** 보고는 13~18일 간격이다. 견줄 보고가 기준일에서 이보다 멀면(보고가 두 번 넘게 빠졌으면) 비교하지 않는다. */
const SI_MAX_GAP_DAYS = 35;
const SI_RECENT_POINTS = 6;
/** 가장 최근 보고가 오늘에서 이보다 오래됐으면 note 에 적는다 (공개 지연과 캐시를 다 더해도 보통 한 달 남짓이다) */
const SI_MAX_AGE_DAYS = 45;
/** FINRA 가 "셀 수 없음"을 나타내는 값 */
const FINRA_DAYS_TO_COVER_CAP = 999.99;
/** 발행 주식 수 대비 비율이 이보다 크면 주식 수가 다른 단위(백만 주 등)로 들어온 것으로 본다 */
const MAX_PCT_OF_SHARES = 1.5;
/** 잔고가 예전 보고치의 이 배수를 넘게 늘었으면(+10,000%) 같은 종목의 기록으로 보지 않고 변화율을 내지 않는다 */
const SI_MAX_CHANGE = 100;
/** 설정이 받아 주는 종목 심볼의 최대 길이와 같다. 캐시 파일 이름에 쓰이니 이보다 길면 묻지 않는다. */
const MAX_SYMBOL_LENGTH = 12;

const CBOE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
/** 새로 받지 못했을 때 대신 써도 되는 캐시의 나이. 주말에 휴일이 하루 붙은 연휴(나흘)도 넘길 수 있게 닷새다. */
const CBOE_MAX_STALE_MS = 5 * DAY_MS;
/** 캐시에 남겨 두는 지수 값의 기간 (1년 백분위에 넉넉하게) */
const CBOE_KEEP_DAYS = 400;
const CBOE_PERCENTILE_DAYS = 365;
/** 1년 백분위를 내는 데 필요한 최소 거래일 수 (1년은 약 252거래일) */
const CBOE_MIN_YEAR_CLOSES = 200;
/** 지수 값이 오늘에서 이보다 오래됐으면 issues 에 적는다 (연휴가 껴도 보통 5일을 넘지 않는다) */
const CBOE_MAX_AGE_DAYS = 7;
/** 풋/콜 통계 파일을 오늘부터 며칠 전까지 거슬러 찾을지 */
const PUT_CALL_MAX_BACK_DAYS = 6;
const PUT_CALL_LABEL = "풋/콜 비율";
/** 파일 맨 앞에 붙어 올 수 있는 바이트 순서 표시 (BOM) */
const BOM = String.fromCharCode(0xfeff);

// ── 공매도 잔고 (FINRA) ─────────────────────────────────

export interface ShortInterestPoint {
  /** 결제일 (YYYY-MM-DD) */
  date: string;
  /** 공매도 잔고 (주) */
  shortShares: number;
  /** 그 보고 기간의 하루 평균 거래량 (주) */
  avgDailyVolume: number | null;
  /** 잔고 ÷ 하루 평균 거래량. FINRA 가 준 값과 달리 1 미만도 그대로 보여준다 (파일 맨 위 설명) */
  daysToCover: number | null;
  /** 이 보고부터 주식 분할·병합이 반영됐을 때만 true. 그 전 보고치와는 주식 수를 바로 견줄 수 없다 */
  split?: true;
}

export interface ShortInterestSummary {
  /** 가장 최근 결제일 (YYYY-MM-DD) */
  asOf: string;
  shortShares: number;
  daysToCover: number | null;
  /** 발행 주식 수 대비 공매도 잔고 비율, 0.039 = 3.9% (sharesOutstanding 을 받았을 때만) */
  pctOfShares: number | null;
  /**
   * 직전 보고·약 3개월 전·약 1년 전 대비 공매도 잔고 변화율 (0.112 = 11.2% 늘었음).
   * 약 3개월 전 = (가장 최근 결제일 − 91일)이나 그 전의 가장 가까운 보고, 약 1년 전 = 365일로 같은 방식이다.
   * 견줄 보고가 없거나 기준일에서 35일 넘게 떨어져 있으면 null 이다.
   */
  changePrev: number | null;
  change3m: number | null;
  change1y: number | null;
  /**
   * 지난 2년 보고치 중 지금보다 낮았던 비율 (0~1). 지금 값은 빼고 세서, 2년 중 가장 높으면 1 이고
   * 가장 낮으면 0 이다. 보고가 12개(약 6개월치)보다 적으면 null 이다.
   */
  percentile2y: number | null;
  /** 최근 6개 보고치 (최신이 먼저) */
  recent: ShortInterestPoint[];
  /** 숫자를 읽을 때 알아야 할 점이 있을 때만 있다 (주식 분할로 비교 기간이 짧아졌다, 예전에 받아 둔 자료다 등) */
  note?: string;
}

/** 클라이언트 두 개가 함께 쓰는 생성 옵션 */
export interface PositioningClientOptions {
  /** 받은 자료를 저장해 두는 폴더 */
  cacheDir: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

/** FINRA 응답 한 행에서 쓰는 칸 */
interface FinraRow {
  settlementDate?: unknown;
  currentShortPositionQuantity?: unknown;
  averageDailyVolumeQuantity?: unknown;
  daysToCoverQuantity?: unknown;
  stockSplitFlag?: unknown;
}

/** FINRA 는 클래스가 나뉜 주식을 구분 기호 없이 붙여 쓴다 (BRK.B·BRK-B·BRK/B → BRKB). */
export function finraSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** FINRA 응답(JSON 목록)을 결제일이 최신인 것부터 놓는다. 날짜나 잔고가 멀쩡하지 않은 행은 버린다. */
export function parseShortInterest(rows: unknown): ShortInterestPoint[] {
  if (!Array.isArray(rows)) return [];
  return tidyPoints(
    rows.map((item) => {
      const row = (item ?? {}) as FinraRow;
      const shortShares = toNumber(row.currentShortPositionQuantity);
      const volume = toNumber(row.averageDailyVolumeQuantity);
      const avgDailyVolume = volume !== null && volume >= 0 ? volume : null;
      const reported = toNumber(row.daysToCoverQuantity);
      return {
        date: row.settlementDate,
        shortShares,
        avgDailyVolume,
        daysToCover: shortShares === null ? null : coverDays(shortShares, avgDailyVolume, reported),
        split: typeof row.stockSplitFlag === "string" && row.stockSplitFlag.trim() !== "",
      };
    }),
  );
}

/** 잔고 ÷ 평균 거래량. 거래량을 모르면 FINRA 가 준 값을 쓰되 "셀 수 없음"(999.99)은 뺀다. 거래량이 0 이면 null. */
function coverDays(shortShares: number, avgDailyVolume: number | null, reported: number | null): number | null {
  if (avgDailyVolume !== null && avgDailyVolume > 0) return roundTo(shortShares / avgDailyVolume, 2);
  if (avgDailyVolume === null && reported !== null && reported > 0 && reported < FINRA_DAYS_TO_COVER_CAP) return reported;
  return null;
}

/** 날짜와 잔고가 멀쩡한 것만 남겨 최신순으로 놓는다. 같은 결제일이 겹치면 뒤에 온 행을 쓴다. */
function tidyPoints(rows: readonly unknown[]): ShortInterestPoint[] {
  const byDate = new Map<string, ShortInterestPoint>();
  for (const row of rows) {
    const p = (row ?? {}) as { [K in keyof ShortInterestPoint]?: unknown };
    const date = isoDay(p.date);
    if (!date || !isCount(p.shortShares)) continue;
    const point: ShortInterestPoint = {
      date,
      shortShares: p.shortShares,
      avgDailyVolume: isCount(p.avgDailyVolume) ? p.avgDailyVolume : null,
      daysToCover: isCount(p.daysToCover) ? p.daysToCover : null,
    };
    if (p.split === true) point.split = true;
    byDate.set(date, point);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * 보고치 목록을 최신 값·변화율·백분위로 줄인다. 보고치가 하나도 없으면 null.
 * 주식 분할·병합이 반영된 보고(split)가 있으면 그 보고부터만 쓴다. 그 전은 주식 수의 기준이 달라서 견줄 수 없다.
 * sharesOutstanding 은 발행 주식 수(백만 주가 아니라 주)다. 주면 pctOfShares 를 계산한다.
 * listedSince 는 상장일(YYYY-MM-DD)이다. FINRA 는 티커로만 물을 수 있어서, 예전에 같은 티커를 쓰던 다른 종목의
 * 기록이 섞여 온다 (예: 2026-06 에 상장한 SPCX 에 그 전 ETF 의 기록). 주면 상장일 전의 보고치를 뺀다.
 */
export function summarizeShortInterest(
  points: ShortInterestPoint[],
  sharesOutstanding?: number | null,
  listedSince?: string | null,
): ShortInterestSummary | null {
  const all = tidyPoints(points);
  const since = listedSince && /^\d{4}-\d{2}-\d{2}$/.test(listedSince) ? listedSince : null;
  const sorted = since ? all.filter((p) => p.date >= since) : all;
  const latest = sorted[0];
  if (!latest) return null;
  const notes: string[] = [];
  if (sorted.length < all.length) {
    notes.push(`상장일(${since}) 전의 보고치 ${all.length - sorted.length}개는 같은 티커를 쓰던 다른 종목의 기록이라 뺐어요`);
  }

  const splitAt = sorted.findIndex((p) => p.split);
  const comparable = splitAt >= 0 ? sorted.slice(0, splitAt + 1) : sorted;
  if (splitAt >= 0 && splitAt < sorted.length - 1) {
    notes.push(`${sorted[splitAt]!.date} 보고부터 주식 분할·병합이 반영돼서, 그 전 보고치와는 비교하지 않았어요`);
  }

  let implausible = false;
  const changeFrom = (past: ShortInterestPoint): number | null => {
    if (past.shortShares <= 0) return null;
    const change = latest.shortShares / past.shortShares - 1;
    if (change > SI_MAX_CHANGE) {
      implausible = true;
      return null;
    }
    return roundTo(change, 4);
  };
  /** (가장 최근 결제일 − daysBack)이나 그 전의 가장 가까운 보고와 견준다 */
  const changeSince = (daysBack: number): number | null => {
    const target = shiftDay(latest.date, -daysBack);
    const past = comparable.find((p) => p.date <= target);
    return past && daysBetween(past.date, target) <= SI_MAX_GAP_DAYS ? changeFrom(past) : null;
  };
  const prev = comparable[1];
  const changePrev = prev && daysBetween(prev.date, latest.date) <= SI_MAX_GAP_DAYS ? changeFrom(prev) : null;
  const change3m = changeSince(91);
  const change1y = changeSince(365);
  if (implausible) {
    notes.push(
      "예전 보고치가 지금의 1%도 안 되는 비교는 변화율을 내지 않았어요 (상장 직후였거나, 같은 티커를 쓰던 다른 종목의 기록일 수 있어요)",
    );
  }

  const cutoff = shiftDay(latest.date, -SI_PERCENTILE_DAYS);
  const window = comparable.filter((p) => p.date > cutoff);
  let percentile2y: number | null = null;
  if (window.length >= SI_MIN_PERCENTILE_POINTS) {
    const lower = window.filter((p) => p.shortShares < latest.shortShares).length;
    percentile2y = roundTo(lower / (window.length - 1), 4);
    const spanDays = daysBetween(window.at(-1)!.date, latest.date);
    if (spanDays < SI_PERCENTILE_DAYS - 90) {
      const months = Math.round(spanDays / 30.4);
      notes.push(`보고치가 약 ${months}개월치(${window.length}개)뿐이라 percentile2y 는 2년이 아니라 그 기간 기준이에요`);
    }
  }

  let pctOfShares: number | null = null;
  if (typeof sharesOutstanding === "number" && Number.isFinite(sharesOutstanding) && sharesOutstanding > 0) {
    const ratio = latest.shortShares / sharesOutstanding;
    if (ratio <= MAX_PCT_OF_SHARES) pctOfShares = roundTo(ratio, 4);
    else notes.push("받은 발행 주식 수가 공매도 잔고보다 훨씬 작아서(단위가 '주'가 아닌 것 같아요) pctOfShares 는 내지 않았어요");
  }

  const summary: ShortInterestSummary = {
    asOf: latest.date,
    shortShares: latest.shortShares,
    daysToCover: latest.daysToCover,
    pctOfShares,
    changePrev,
    change3m,
    change1y,
    percentile2y,
    recent: comparable.slice(0, SI_RECENT_POINTS),
  };
  if (notes.length > 0) summary.note = notes.join(". ");
  return summary;
}

export class FinraClient {
  private readonly cacheDir: string;
  private readonly http: Requester;
  /** FINRA 가 요청을 거절한 사정과, 언제까지 다시 묻지 않을지 (401·403 이면 이 클라이언트는 끝까지 묻지 않는다) */
  private refused: { reason: string; until: number } | null = null;

  constructor(opts: PositioningClientOptions) {
    this.cacheDir = opts.cacheDir;
    this.http = new Requester("FINRA", opts.fetchImpl ?? fetch, opts.sleepImpl ?? realSleep);
  }

  /**
   * 캐시 3일 (보고가 2주에 한 번이라 자주 받을 필요가 없다). 실패하면 오래된 캐시라도 돌려주고(note 에 적는다),
   * 그것도 없으면 던진다. FINRA 에 자료가 없는 종목은 null 이다.
   * sharesOutstanding 은 발행 주식 수(백만 주가 아니라 주)다. 주면 pctOfShares 를 계산한다.
   * listedSince 는 상장일(YYYY-MM-DD)이다. 주면 그 전의 보고치(같은 티커를 쓰던 다른 종목)를 뺀다.
   */
  async shortInterest(
    symbol: string,
    now: Date,
    sharesOutstanding?: number | null,
    listedSince?: string | null,
  ): Promise<ShortInterestSummary | null> {
    const code = finraSymbol(symbol);
    if (!code || code.length > MAX_SYMBOL_LENGTH) {
      throw new Error(`FINRA 에 물어볼 수 없는 종목 심볼이에요: "${symbol}"`);
    }
    const loaded = await loadCached<ShortInterestPoint[]>({
      path: join(this.cacheDir, `finra-si-${code}.json`),
      now,
      ttlMs: SI_CACHE_TTL_MS,
      maxStaleMs: Number.POSITIVE_INFINITY,
      parse: (raw) => (Array.isArray(raw) ? tidyPoints(raw) : null),
      fetchFresh: (stale) => this.fetchPoints(code, now, stale),
    });
    const summary = summarizeShortInterest(loaded.data, sharesOutstanding, listedSince);
    if (!summary) return null;

    const notes = summary.note ? [summary.note] : [];
    if (loaded.warning) notes.push(loaded.warning);
    const age = daysBetween(summary.asOf, isoDate(now));
    if (age > SI_MAX_AGE_DAYS) notes.push(`가장 최근 보고가 ${age}일 전(${summary.asOf}) 것이라 지금과 다를 수 있어요`);
    if (notes.length > 0) summary.note = notes.join(". ");
    return summary;
  }

  private async fetchPoints(code: string, now: Date, stale: ShortInterestPoint[] | null): Promise<ShortInterestPoint[]> {
    if (this.refused && Date.now() < this.refused.until) throw new Error(this.refused.reason);
    const reply = await this.http.send(FINRA_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        compareFilters: [{ compareType: "EQUAL", fieldName: "symbolCode", fieldValue: code }],
        dateRangeFilters: [
          { fieldName: "settlementDate", startDate: isoDate(daysAgo(now, SI_HISTORY_DAYS)), endDate: isoDate(now) },
        ],
        limit: SI_ROW_LIMIT,
      }),
    });
    if (reply.status === 401 || reply.status === 403) {
      const reason =
        `FINRA 공매도 잔고를 지금은 키 없이 받을 수 없어요 (HTTP ${reply.status}). ` +
        "FINRA 가 로그인(OAuth)을 요구하기 시작했거나 이 서버의 접속을 막은 것 같아요";
      this.refused = { reason, until: Number.POSITIVE_INFINITY };
      throw new Error(reason);
    }
    if (reply.status === 429) {
      this.refused = { reason: "FINRA 요청 한도를 넘어서 건너뛰었어요 (HTTP 429)", until: Date.now() + PAUSE_MS };
      throw new Error("FINRA 요청 한도를 넘었어요 (HTTP 429). 5분 동안은 다시 묻지 않아요");
    }
    if (!reply.ok) throw new Error(`FINRA 요청 실패 (HTTP ${reply.status})`);

    let points: ShortInterestPoint[] = [];
    if (reply.status !== 204 && reply.text.trim() !== "") {
      const body = safeJson(reply.text);
      if (!Array.isArray(body)) throw new Error("FINRA 응답을 읽지 못했어요 (JSON 목록이 아니에요)");
      points = parseShortInterest(body);
      if (body.length > 0 && points.length === 0) {
        throw new Error("FINRA 응답에서 쓸 수 있는 보고치를 찾지 못했어요 (형식이 바뀌었을 수 있어요)");
      }
    }
    // 지난 보고치가 사라질 일은 없다. 전에 받은 게 있는데 이번에 비어 있으면, 덮어쓰지 않고 받아 둔 자료를 계속 쓴다.
    if (points.length === 0 && stale && stale.length > 0) {
      throw new Error("FINRA 가 이번에는 이 종목의 보고치를 주지 않았어요");
    }
    return points;
  }
}

// ── 변동성 구조와 풋/콜 비율 (CBOE) ─────────────────────

export interface CboeClose {
  /** YYYY-MM-DD */
  date: string;
  close: number;
}

export interface PutCallRatios {
  /** 이 통계가 나온 거래일 (YYYY-MM-DD) */
  date: string;
  /** CBOE 거래소 전체의 풋 거래량 ÷ 콜 거래량 */
  total: number | null;
  /** 개별 주식 옵션 */
  equity: number | null;
  /** 지수 옵션 */
  index: number | null;
}

export interface VolatilityStructure {
  /**
   * 지수 값들의 기준일 (YYYY-MM-DD): VIX 의 가장 최근 거래일 (VIX 에만 값이 붙는 미국 휴장일은 건너뛴다).
   * 지수를 하나도 못 받았으면 풋/콜 날짜나 요청한 날(UTC)
   */
  asOf: string;
  /** 아래 다섯 지수는 모두 asOf 날의 종가다. 그날 값이 없는 지수는 null 이고 이유가 issues 에 있다 */
  vix: number | null;
  vix9d: number | null;
  vix3m: number | null;
  vvix: number | null;
  skew: number | null;
  /** VIX / VIX3M. 1 보다 크면 단기 변동성이 더 높은 상태(백워데이션)로, 시장이 당장의 위험을 크게 본다는 뜻 */
  vixTo3m: number | null;
  backwardation: boolean | null;
  /** 지난 1년 중 VIX 가 지금보다 낮았던 날의 비율 (0~1, 지금 값은 빼고 센다). 1년치가 200거래일보다 적으면 null */
  vixPercentile1y: number | null;
  /** 지난 1년 중 SKEW 가 지금보다 낮았던 날의 비율 */
  skewPercentile1y: number | null;
  /** 하루치 풋/콜 비율. 날짜가 asOf 와 다를 수 있어서 date 를 따로 둔다 */
  putCall: PutCallRatios | null;
  /** 받지 못했거나 예전 자료로 대신한 조각 (빈 값을 '문제 없음'으로 오해하지 않게 알려준다) */
  issues: string[];
}

/** 받는 지수와, issues 에 적을 때 쓰는 이름 */
const CBOE_LABELS = {
  VIX: "VIX (30일 변동성 지수)",
  VIX9D: "VIX9D (9일)",
  VIX3M: "VIX3M (3개월)",
  VVIX: "VVIX (VIX 의 변동성)",
  SKEW: "SKEW (급락 대비 수요)",
} as const;

export type CboeIndex = keyof typeof CBOE_LABELS;
const CBOE_INDEXES = Object.keys(CBOE_LABELS) as CboeIndex[];
/** 지수별 일별 종가 (오래된 것부터). 받지 못한 지수는 빠져 있다 */
export type CboeHistories = Partial<Record<CboeIndex, CboeClose[]>>;

/**
 * CBOE 지수 CSV 를 날짜순(오래된 것부터)으로 읽는다. 날짜는 MM/DD/YYYY → YYYY-MM-DD 로 바꾼다.
 * 제목 줄에 CLOSE 칸이 있으면 그 칸을, 없으면("DATE,VVIX" 처럼 값이 하나뿐이면) 마지막 칸을 종가로 쓴다.
 */
export function parseCboeHistory(csv: string): CboeClose[] {
  let closeAt = -1;
  const rows: CboeClose[] = [];
  for (const line of (csv.startsWith(BOM) ? csv.slice(1) : csv).split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const cells = line.split(",").map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
    const date = cboeDay(cells[0]);
    if (!date) {
      // 날짜로 시작하지 않는 줄은 제목 줄이다 (제목도 아니면 그냥 건너뛴다).
      const at = cells.findIndex((c) => c.toUpperCase() === "CLOSE");
      if (at > 0) closeAt = at;
      continue;
    }
    const close = cells.length > 1 ? toNumber(cells[closeAt > 0 ? closeAt : cells.length - 1]) : null;
    if (close !== null) rows.push({ date, close });
  }
  return tidyCloses(rows);
}

/** 하루치 옵션 통계에서 전체·주식·지수 풋/콜 비율을 꺼낸다. 셋 다 없으면 null. */
export function parsePutCall(body: unknown, date: string): PutCallRatios | null {
  const list = (body as { ratios?: unknown } | null | undefined)?.ratios;
  if (!Array.isArray(list)) return null;
  const byName = new Map<string, number>();
  for (const item of list) {
    const { name, value } = (item ?? {}) as { name?: unknown; value?: unknown };
    const ratio = toNumber(value);
    // 거래가 없던 상품은 "0.00" 으로 온다. 0 은 값이 없는 것으로 본다.
    if (typeof name === "string" && ratio !== null && ratio > 0) byName.set(name.trim().toUpperCase(), ratio);
  }
  const pick = (name: string) => byName.get(name) ?? null;
  const ratios: PutCallRatios = {
    date,
    total: pick("TOTAL PUT/CALL RATIO"),
    equity: pick("EQUITY PUT/CALL RATIO"),
    index: pick("INDEX PUT/CALL RATIO"),
  };
  return ratios.total === null && ratios.equity === null && ratios.index === null ? null : ratios;
}

/**
 * 받은 지수 값들과 풋/콜 비율을 한 묶음으로 정리한다.
 * 기준일(asOf)은 VIX 의 가장 최근 거래일이고(VIX 가 없으면 다른 지수 중 가장 늦은 날), 다섯 지수 모두 그날
 * 종가만 쓴다. 그래야 파일마다 올라오는 때가 조금씩 달라도 서로 다른 날의 값이 섞이지 않는다.
 * VIX 파일에만 줄이 있는 미국 휴장일(파일 맨 위 설명)은 거래일로 치지 않고, 그 앞 거래일을 기준일로 삼는다.
 * 여기서 내는 issues 는 날짜가 어긋났거나 멈춘 지수뿐이다 (받지 못한 이유는 CboeClient 가 따로 적는다).
 */
export function buildVolatility(histories: CboeHistories, putCall: PutCallRatios | null, now: Date): VolatilityStructure {
  const issues: string[] = [];
  const series = new Map<CboeIndex, CboeClose[]>();
  for (const name of CBOE_INDEXES) {
    const rows = tidyCloses(histories[name] ?? []);
    if (rows.length > 0) series.set(name, rows);
  }
  const others = CBOE_INDEXES.filter((name) => name !== "VIX");
  const latestOther = others.reduce((max, name) => {
    const day = series.get(name)?.at(-1)?.date ?? "";
    return day > max ? day : max;
  }, "");
  const hasOther = (day: string | undefined) => others.some((name) => series.get(name)?.some((r) => r.date === day));
  // VIX 의 마지막 줄이 VIX 파일에만 있는 날(미국 휴장일)이면, 다른 지수도 값이 있는 바로 앞 줄의 날로 맞춘다.
  // 앞 줄의 날에도 다른 지수가 없으면 휴장일이 아니라 다른 지수를 제때 못 받은 것이니, VIX 의 마지막 날을 그대로 쓴다.
  const vixLast = series.get("VIX")?.at(-1)?.date;
  const vixBefore = series.get("VIX")?.at(-2)?.date;
  const indexDay = (vixLast && !hasOther(vixLast) && hasOther(vixBefore) ? vixBefore : vixLast) || latestOther;
  const today = isoDate(now);
  const asOf = indexDay || putCall?.date || today;

  /** asOf 날의 종가. 그날 값이 없으면 비워 두고 issues 에 적는다 */
  const closeOf = (name: CboeIndex): number | null => {
    const rows = series.get(name);
    if (!rows) return null;
    const hit = rows.findLast((r) => r.date === asOf);
    if (hit) return roundTo(hit.close, 2);
    const last = rows.at(-1)!;
    issues.push(`${CBOE_LABELS[name]}: ${asOf} 값이 없어요 (가장 최근 값은 ${last.date} 의 ${roundTo(last.close, 2)})`);
    return null;
  };
  const vix = closeOf("VIX");
  const vix9d = closeOf("VIX9D");
  const vix3m = closeOf("VIX3M");
  const vvix = closeOf("VVIX");
  const skew = closeOf("SKEW");

  if (indexDay && daysBetween(indexDay, today) > CBOE_MAX_AGE_DAYS) {
    issues.push(`지수 값이 ${indexDay} 것이에요. 그 뒤 ${daysBetween(indexDay, today)}일 동안 새 값을 받지 못했어요`);
  }

  const comparable = vix !== null && vix3m !== null && vix3m > 0;
  return {
    asOf,
    vix,
    vix9d,
    vix3m,
    vvix,
    skew,
    vixTo3m: comparable ? roundTo(vix / vix3m, 4) : null,
    backwardation: comparable ? vix > vix3m : null,
    vixPercentile1y: yearPercentile(series.get("VIX"), asOf),
    skewPercentile1y: yearPercentile(series.get("SKEW"), asOf),
    putCall,
    issues,
  };
}

/** asOf 까지 1년 동안의 종가 가운데 asOf 날 종가보다 낮았던 날의 비율 (asOf 날 자신은 빼고 센다) */
function yearPercentile(rows: CboeClose[] | undefined, asOf: string): number | null {
  if (!rows) return null;
  const cutoff = shiftDay(asOf, -CBOE_PERCENTILE_DAYS);
  const window = rows.filter((r) => r.date > cutoff && r.date <= asOf);
  const current = window.at(-1);
  if (!current || current.date !== asOf || window.length < CBOE_MIN_YEAR_CLOSES) return null;
  return roundTo(window.filter((r) => r.close < current.close).length / (window.length - 1), 4);
}

/** 날짜와 종가가 멀쩡한 것만 남겨 날짜순으로 놓는다. 같은 날짜가 겹치면 뒤에 온 값을 쓴다. */
function tidyCloses(rows: readonly unknown[]): CboeClose[] {
  const byDate = new Map<string, number>();
  for (const row of rows) {
    const { date, close } = (row ?? {}) as { date?: unknown; close?: unknown };
    const day = isoDay(date);
    if (!day || typeof close !== "number" || !Number.isFinite(close) || close <= 0) continue;
    byDate.set(day, close);
  }
  return [...byDate].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, close]) => ({ date, close }));
}

/** MM/DD/YYYY (또는 YYYY-MM-DD) → YYYY-MM-DD. 날짜가 아니면 null. */
function cboeDay(cell: string | undefined): string | null {
  const text = (cell ?? "").trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return isoDay(us ? `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}` : text);
}

export class CboeClient {
  private readonly cacheDir: string;
  private readonly http: Requester;
  /** 접속이 막혔다는 응답을 받은 사정. 그 뒤로는 이번 volatility() 가 끝날 때까지 더 요청하지 않는다. */
  private blocked: string | null = null;

  constructor(opts: PositioningClientOptions) {
    this.cacheDir = opts.cacheDir;
    this.http = new Requester("CBOE", opts.fetchImpl ?? fetch, opts.sleepImpl ?? realSleep);
  }

  /**
   * 조각(지수 5개 + 풋/콜)마다 캐시 12시간. 조각 하나가 실패해도 던지지 않고 issues 에 이유를 남긴다.
   * 새로 받지 못한 조각은 닷새 안에 받아 둔 캐시가 있으면 그걸 쓰고(issues 에 적는다), 없으면 null 이다.
   * 전부 실패하면 null 값들과 issues 만 돌려준다.
   */
  async volatility(now: Date): Promise<VolatilityStructure> {
    this.blocked = null;
    const issues: string[] = [];
    const histories: CboeHistories = {};
    for (const name of CBOE_INDEXES) {
      try {
        const loaded = await this.loadIndex(name, now);
        if (loaded.warning) issues.push(`${CBOE_LABELS[name]}: ${loaded.warning}`);
        histories[name] = loaded.data;
      } catch (err) {
        issues.push(`${CBOE_LABELS[name]}: ${errorMessage(err)}`);
      }
    }
    let putCall: PutCallRatios | null = null;
    try {
      const loaded = await this.loadPutCall(now);
      if (loaded.warning) issues.push(`${PUT_CALL_LABEL}: ${loaded.warning}`);
      putCall = loaded.data;
    } catch (err) {
      issues.push(`${PUT_CALL_LABEL}: ${errorMessage(err)}`);
    }
    const built = buildVolatility(histories, putCall, now);
    return { ...built, issues: [...issues, ...built.issues] };
  }

  private loadIndex(name: CboeIndex, now: Date): Promise<Loaded<CboeClose[]>> {
    return loadCached<CboeClose[]>({
      path: join(this.cacheDir, `cboe-${name}.json`),
      now,
      ttlMs: CBOE_CACHE_TTL_MS,
      maxStaleMs: CBOE_MAX_STALE_MS,
      parse: (raw) => {
        const rows = Array.isArray(raw) ? tidyCloses(raw) : [];
        return rows.length > 0 ? rows : null;
      },
      fetchFresh: () => this.fetchIndex(name),
    });
  }

  private loadPutCall(now: Date): Promise<Loaded<PutCallRatios>> {
    return loadCached<PutCallRatios>({
      path: join(this.cacheDir, "cboe-PUTCALL.json"),
      now,
      ttlMs: CBOE_CACHE_TTL_MS,
      maxStaleMs: CBOE_MAX_STALE_MS,
      parse: cachedPutCall,
      fetchFresh: () => this.fetchPutCall(now),
    });
  }

  /** 지수 하나의 일별 종가. 파일에는 1990년부터 다 있지만 최근 400일치만 남긴다. */
  private async fetchIndex(name: CboeIndex): Promise<CboeClose[]> {
    const file = `${name}_History.csv`;
    const reply = await this.get(`${CBOE_INDEX_URL}/${file}`);
    if (isMissingFile(reply)) throw new Error(`CBOE 에 ${file} 파일이 없어요 (HTTP ${reply.status})`);
    const rows = parseCboeHistory(reply.text);
    const last = rows.at(-1);
    if (!last) throw new Error("CBOE 응답에서 지수 값을 찾지 못했어요 (형식이 바뀌었을 수 있어요)");
    const keepFrom = shiftDay(last.date, -CBOE_KEEP_DAYS);
    return rows.filter((r) => r.date >= keepFrom);
  }

  /** 오늘(UTC)부터 하루씩 거슬러 올라가며 가장 최근 거래일의 통계를 찾는다. 주말은 묻지 않고 건너뛴다. */
  private async fetchPutCall(now: Date): Promise<PutCallRatios> {
    for (let back = 0; back <= PUT_CALL_MAX_BACK_DAYS; back++) {
      const day = daysAgo(now, back);
      const weekday = day.getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      const date = isoDate(day);
      const reply = await this.get(`${CBOE_OPTIONS_URL}/${date}_daily_options`);
      if (isMissingFile(reply)) continue; // 장이 없던 날이거나 아직 올라오지 않았다
      const ratios = parsePutCall(safeJson(reply.text), date);
      if (!ratios) {
        throw new Error(`CBOE 옵션 통계(${date})에서 풋/콜 비율을 찾지 못했어요 (형식이 바뀌었을 수 있어요)`);
      }
      return ratios;
    }
    throw new Error(`최근 ${PUT_CALL_MAX_BACK_DAYS + 1}일 동안의 CBOE 옵션 통계 파일을 찾지 못했어요`);
  }

  /** 성공했거나 "그런 파일이 없다"는 응답만 돌려준다. 접속이 막힌 것으로 보이면 남은 요청도 그만둔다. */
  private async get(url: string): Promise<HttpReply> {
    if (this.blocked) throw new Error(this.blocked);
    const reply = await this.http.send(url);
    if (reply.ok || isMissingFile(reply)) return reply;
    if (reply.status === 401 || reply.status === 403) {
      this.blocked = `CBOE 가 접속을 막아서 건너뛰었어요 (HTTP ${reply.status})`;
      throw new Error(
        `CBOE 가 요청을 거절했어요 (HTTP ${reply.status}). 접속을 막은 것 같아서 남은 자료도 이번에는 요청하지 않아요`,
      );
    }
    if (reply.status === 429) {
      this.blocked = "CBOE 요청 한도를 넘어서 건너뛰었어요 (HTTP 429)";
      throw new Error("CBOE 요청 한도를 넘었어요 (HTTP 429). 남은 자료도 이번에는 요청하지 않아요");
    }
    throw new Error(`CBOE 요청 실패 (HTTP ${reply.status})`);
  }
}

/**
 * CBOE 의 파일 창고(S3)는 없는 파일을 물으면 404 가 아니라 403 과 <Code>AccessDenied</Code> XML 을 준다.
 * 접속 차단(403 에 HTML 안내문)과는 본문으로 구별한다.
 */
function isMissingFile(reply: HttpReply): boolean {
  if (reply.status === 404) return true;
  return reply.status === 403 && /<Code>\s*(AccessDenied|NoSuchKey)\s*<\/Code>/.test(reply.text);
}

/** 캐시에 넣어 둔 풋/콜 비율이 멀쩡한지 확인한다. */
function cachedPutCall(raw: unknown): PutCallRatios | null {
  const r = (raw ?? {}) as { [K in keyof PutCallRatios]?: unknown };
  const date = isoDay(r.date);
  if (!date) return null;
  const ratio = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const ratios: PutCallRatios = { date, total: ratio(r.total), equity: ratio(r.equity), index: ratio(r.index) };
  return ratios.total === null && ratios.equity === null && ratios.index === null ? null : ratios;
}

// ── 함께 쓰는 것: 요청 보내기 ───────────────────────────

interface HttpReply {
  status: number;
  ok: boolean;
  text: string;
}

/** 요청 사이 간격·시간 제한·연결 실패를 맡는다. 클라이언트마다 하나씩 가진다. */
class Requester {
  private lastAt = 0;
  /** 앞 요청이 끝난 뒤에 다음 요청을 보내려고 이어 붙이는 줄 (동시에 불려도 간격이 지켜진다) */
  private tail: Promise<unknown> = Promise.resolve();
  private connectFailures = 0;
  private pausedUntil = 0;
  private pauseReason = "";

  constructor(
    private readonly who: string,
    private readonly fetchImpl: typeof fetch,
    private readonly sleepImpl: (ms: number) => Promise<void>,
  ) {}

  /** 한 번에 하나씩, 앞 요청과 300ms 이상 띄워서 보낸다. 본문까지 다 읽어서 돌려준다. */
  send(url: string, init: RequestInit = {}): Promise<HttpReply> {
    const run = this.tail.then(() => this.sendNow(url, init));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async sendNow(url: string, init: RequestInit): Promise<HttpReply> {
    if (Date.now() < this.pausedUntil) {
      throw new Error(`${this.who} 에 연결이 안 돼서 건너뛰었어요 (${this.pauseReason})`);
    }
    const wait = this.lastAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await this.sleepImpl(wait);
    this.lastAt = Date.now();
    try {
      const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      this.connectFailures = 0;
      return { status: res.status, ok: res.ok, text };
    } catch (err) {
      const reason = failureReason(err);
      if (++this.connectFailures >= MAX_CONNECT_FAILURES) {
        this.connectFailures = 0;
        this.pausedUntil = Date.now() + PAUSE_MS;
        this.pauseReason = reason;
      }
      throw new Error(`${this.who} 에 연결하지 못했어요 (${reason})`);
    }
  }
}

function failureReason(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return `${TIMEOUT_MS / 1000}초 안에 응답이 없었어요`;
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" ? `${errorMessage(err)}: ${code}` : errorMessage(err);
}

// ── 함께 쓰는 것: 디스크 캐시 ───────────────────────────

interface CacheFile<T> {
  /** 받은 시각 (ms) */
  fetchedAt: number;
  data: T;
}

interface Loaded<T> {
  data: T;
  /** 예전 자료로 대신했거나 캐시에 저장하지 못했을 때의 사정 */
  warning?: string;
}

/**
 * ttlMs 안에 받아 둔 게 있으면 그걸 쓰고, 없으면 새로 받아 저장한다.
 * 새로 받다가 실패하면 maxStaleMs 안에 받아 둔 예전 자료라도 쓰고(warning 에 적는다), 그것도 없으면 던진다.
 */
async function loadCached<T>(opts: {
  path: string;
  now: Date;
  ttlMs: number;
  maxStaleMs: number;
  /** 캐시에서 읽은 내용을 확인한다. 쓸 수 없으면 null (없는 셈 치고 새로 받는다) */
  parse: (raw: unknown) => T | null;
  /** stale 은 받아 둔 예전 자료 (없으면 null) */
  fetchFresh: (stale: T | null) => Promise<T>;
}): Promise<Loaded<T>> {
  const cached = await readCache(opts.path, opts.parse);
  const age = cached ? opts.now.getTime() - cached.fetchedAt : Number.NaN;
  if (cached && age >= 0 && age < opts.ttlMs) return { data: cached.data };

  let data: T;
  try {
    data = await opts.fetchFresh(cached?.data ?? null);
  } catch (err) {
    if (!cached || Math.abs(age) > opts.maxStaleMs) throw err;
    const when = kstDateTime(new Date(cached.fetchedAt));
    return { data: cached.data, warning: `새로 받지 못해서 ${when} 에 받아 둔 자료를 썼어요 (${errorMessage(err)})` };
  }
  try {
    await writeJsonAtomic(opts.path, { fetchedAt: opts.now.getTime(), data } satisfies CacheFile<T>);
  } catch (err) {
    return { data, warning: `받은 자료를 캐시에 저장하지 못했어요 (${errorMessage(err)})` };
  }
  return { data };
}

/** 깨졌거나 형식이 다른 캐시는 없는 셈 친다. */
async function readCache<T>(path: string, parse: (raw: unknown) => T | null): Promise<CacheFile<T> | null> {
  try {
    const raw = await readJson<{ fetchedAt?: unknown; data?: unknown } | null>(path, null);
    if (!raw || typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return null;
    const data = parse(raw.data);
    return data === null ? null : { fetchedAt: raw.fetchedAt, data };
  } catch {
    return null;
  }
}

// ── 함께 쓰는 것: 숫자와 날짜 ───────────────────────────

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 숫자나 "12,345.67" 같은 글자를 숫자로. 비었거나 숫자가 아니면 null. */
function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const n = num(value, Number.NaN);
  return Number.isFinite(n) ? n : null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** "2026-11-13" 이나 "2026-11-13T00:00:00" 처럼 달력에 있는 날짜로 시작하면 YYYY-MM-DD 를, 아니면 null. */
function isoDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(value.trim())?.[1];
  if (!day) return null;
  const ms = dayMs(day);
  return Number.isNaN(ms) || isoDate(new Date(ms)) !== day ? null : day;
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function shiftDay(day: string, days: number): string {
  return isoDate(new Date(dayMs(day) + days * DAY_MS));
}

function daysBetween(from: string, to: string): number {
  return Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
}
