// 증권사가 주는 수십 년치 일봉(액면분할을 반영한 수정주가)으로 "지금 가격이 긴 흐름에서 어디쯤인지"를 계산한다.
// 최근 1년 안쪽 지표(수익률·이동평균·52주 고저)는 indicators.ts 가 맡고, 여기는 3~20년 흐름만 본다.
// 계산만 하고 네트워크는 쓰지 않는다.

import type { Candle } from "../toss/types";
import { num, roundTo } from "../util";

/** 큰 하락 한 번: 고점 → 저점 → (고점을 되찾았으면) 회복 */
export interface DrawdownEpisode {
  /** 떨어지기 직전 고점을 찍은 날 */
  peakDate: string;
  /** 가장 깊이 내려간 날 */
  troughDate: string;
  /** 고점 대비 가장 깊었던 낙폭 (-0.5 = -50%) */
  depth: number;
  /** 종가가 그 고점을 되찾은 날. 아직 못 되찾았으면 null */
  recoveredDate: string | null;
  /** 고점에서 저점까지 걸린 거래일 수 */
  tradingDaysToTrough: number;
  /** 고점에서 회복까지 걸린 거래일 수 (저점이 아니라 고점부터 센다). 아직 회복 못 했으면 null */
  tradingDaysToRecover: number | null;
}

/** 지금 진행 중인 하락 (마지막 종가가 직전 고점보다 낮을 때) */
export interface CurrentDrawdown {
  peakDate: string;
  /** 지금 고점 대비 (-0.25 = 고점보다 25% 아래) */
  depth: number;
  /** 이번 하락에서 가장 깊었던 낙폭 */
  maxDepth: number;
  troughDate: string;
  /** 고점 이후 지난 거래일 수 */
  tradingDaysSincePeak: number;
}

/** 비율은 모두 소수다 (0.1234 = 12.34%, 소수 4자리). 날짜는 YYYY-MM-DD 이다. */
export interface LongTermStats {
  /** 자료가 시작되는 날 */
  since: string;
  /** 첫 봉부터 마지막 봉까지의 기간 (년, 소수 1자리) */
  years: number;
  bars: number;
  lastClose: number;
  /** 자료 안에서의 종가 최고가. 같은 값이 여러 번이면 가장 최근 날 */
  allTimeHigh: { close: number; date: string };
  /** 최고가 대비 (0 이면 지금이 최고가, 음수면 그만큼 아래) */
  fromAllTimeHigh: number;
  /**
   * 지금 가격에 처음 닿았던 날 = 종가가 lastClose 이상이었던 가장 이른 봉.
   * yearsAgo 는 마지막 봉 기준으로 몇 년 전인지 (소수 1자리).
   * 그 봉이 자료의 첫 봉이면 beforeDataStart = true (자료가 시작되기 전에 이미 이 가격이었을 수 있다).
   * 마지막 봉이 처음이면(= 새 최고가) null 이다.
   */
  priceFirstReached: { date: string; yearsAgo: number; beforeDataStart: boolean } | null;
  /** 756 / 1260 / 2520 / 5040 거래일 전 종가 대비 총수익률. 봉이 그만큼 없으면 null */
  returns: { y3: number | null; y5: number | null; y10: number | null; y20: number | null };
  /** 위 수익률을 연율로 바꾼 값 (연평균 복리 수익률) */
  cagr: { y3: number | null; y5: number | null; y10: number | null; y20: number | null };
  /**
   * 최근 1260 / 2520 / 5040 거래일 종가의 최저~최고 사이에서 지금 가격의 위치 (0 = 최저, 1 = 최고).
   * 봉이 그만큼 없거나 최고와 최저가 같으면 null
   */
  rangePosition: { y5: number | null; y10: number | null; y20: number | null };
  /**
   * 같은 구간의 종가 가운데 지금 가격보다 낮았던 날의 비율 (0.9 = 구간의 90% 는 지금보다 쌌다).
   * 마지막 봉도 구간에 들어 있어서 최댓값은 1 보다 조금 작다. 봉이 그만큼 없으면 null
   */
  pricePercentile: { y5: number | null; y10: number | null; y20: number | null };
  /** 고점 대비 -30% 이상 빠졌던 하락 가운데 깊은 순서로 5개까지 (진행 중인 하락도 들어간다) */
  drawdowns: DrawdownEpisode[];
  /** 지금 진행 중인 하락. 마지막 종가가 최고가면 null */
  currentDrawdown: CurrentDrawdown | null;
  /**
   * 최근 252거래일 일간 로그수익률 표준편차를 연율화 (0.4 = 40%).
   * 일간 수익률이 120개보다 적으면 null 인데, 봉이 250개 이상일 때만 계산하니 실제로는 늘 값이 있다 (봉이 250~252개면 있는 만큼으로 계산한다).
   */
  volatility1y: number | null;
  /** 최근 756거래일 기준. 일간 수익률이 400개보다 적으면 null, 756개가 안 되면 있는 만큼으로 계산한다 */
  volatility3y: number | null;
}

const DAY_MS = 86_400_000;
const YEAR_MS = 365.25 * DAY_MS;
const TRADING_DAYS_PER_YEAR = 252;
/** 이보다 봉이 적으면 장기 통계를 내지 않는다 (약 1년) */
const MIN_BARS = 250;
/** 기간별 거래일 수 (1년 = 252거래일) */
const DAYS = { y3: 756, y5: 1260, y10: 2520, y20: 5040 };
/** 이만큼 이상 빠진 하락만 '큰 하락'으로 남긴다 */
const DRAWDOWN_THRESHOLD = -0.3;
const MAX_DRAWDOWNS = 5;
/** 변동성을 계산하는 데 필요한 최소 일간 수익률 수 */
const MIN_RETURNS_1Y = 120;
const MIN_RETURNS_3Y = 400;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 최신 봉이 먼저 오는 일봉 목록으로 3~20년 흐름을 계산한다. 쓸 수 있는 봉이 250개보다 적으면 null 이다. */
export function computeLongTermStats(candlesNewestFirst: Candle[]): LongTermStats | null {
  const bars = toBars(candlesNewestFirst);
  if (bars.length < MIN_BARS) return null;

  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const dateAt = (i: number) => bars[i]!.date;
  const lastDate = dateAt(n - 1);
  const last = closes[n - 1]!;
  const yearsBetween = (from: string, to: string) => roundTo((Date.parse(to) - Date.parse(from)) / YEAR_MS, 1);

  const { episodes, peakIdx } = scanDrawdowns(closes);
  const high = closes[peakIdx]!;

  const firstIdx = closes.findIndex((c) => c >= last);
  const priceFirstReached =
    firstIdx === n - 1
      ? null
      : { date: dateAt(firstIdx), yearsAgo: yearsBetween(dateAt(firstIdx), lastDate), beforeDataStart: firstIdx === 0 };

  // days 거래일 전 종가가 있어야 한다 (봉이 days + 1 개 이상)
  const growth = (days: number) => (n > days ? last / closes[n - 1 - days]! : null);
  const totalReturn = (days: number) => {
    const g = growth(days);
    return g === null ? null : ratio(g - 1);
  };
  const cagr = (days: number) => {
    const g = growth(days);
    return g === null ? null : ratio(g ** (TRADING_DAYS_PER_YEAR / days) - 1);
  };

  // 최근 days 개 종가(마지막 봉 포함) 안에서의 위치
  const rangeOf = (days: number) => {
    if (n < days) return { position: null, percentile: null };
    let min = Infinity;
    let max = -Infinity;
    let below = 0;
    for (let i = n - days; i < n; i++) {
      const c = closes[i]!;
      if (c < min) min = c;
      if (c > max) max = c;
      if (c < last) below++;
    }
    return { position: max > min ? ratio((last - min) / (max - min)) : null, percentile: ratio(below / days) };
  };
  const r5 = rangeOf(DAYS.y5);
  const r10 = rangeOf(DAYS.y10);
  const r20 = rangeOf(DAYS.y20);

  const depthOf = (e: Episode) => e.trough / e.peak - 1;
  const drawdowns = episodes
    .map((e) => ({ e, depth: depthOf(e) }))
    // 반올림한 값으로 걸러서, 딱 -30% 인 하락이 부동소수 오차로 빠지지 않게 한다.
    .filter((x) => ratio(x.depth) <= DRAWDOWN_THRESHOLD)
    .sort((a, b) => a.depth - b.depth)
    .slice(0, MAX_DRAWDOWNS)
    .map(({ e, depth }) => ({
      peakDate: dateAt(e.peakIdx),
      troughDate: dateAt(e.troughIdx),
      depth: ratio(depth),
      recoveredDate: e.recoveredIdx === null ? null : dateAt(e.recoveredIdx),
      tradingDaysToTrough: e.troughIdx - e.peakIdx,
      tradingDaysToRecover: e.recoveredIdx === null ? null : e.recoveredIdx - e.peakIdx,
    }));

  // 회복하지 못한 하락은 있다면 맨 마지막 하나뿐이다.
  const ongoing = episodes[episodes.length - 1];
  const currentDrawdown =
    ongoing && ongoing.recoveredIdx === null
      ? {
          peakDate: dateAt(ongoing.peakIdx),
          depth: ratio(last / ongoing.peak - 1),
          maxDepth: ratio(depthOf(ongoing)),
          troughDate: dateAt(ongoing.troughIdx),
          tradingDaysSincePeak: n - 1 - ongoing.peakIdx,
        }
      : null;

  return {
    since: dateAt(0),
    years: yearsBetween(dateAt(0), lastDate),
    bars: n,
    lastClose: last,
    allTimeHigh: { close: high, date: dateAt(peakIdx) },
    fromAllTimeHigh: ratio(last / high - 1),
    priceFirstReached,
    returns: { y3: totalReturn(DAYS.y3), y5: totalReturn(DAYS.y5), y10: totalReturn(DAYS.y10), y20: totalReturn(DAYS.y20) },
    cagr: { y3: cagr(DAYS.y3), y5: cagr(DAYS.y5), y10: cagr(DAYS.y10), y20: cagr(DAYS.y20) },
    rangePosition: { y5: r5.position, y10: r10.position, y20: r20.position },
    pricePercentile: { y5: r5.percentile, y10: r10.percentile, y20: r20.percentile },
    drawdowns,
    currentDrawdown,
    volatility1y: annualizedVolatility(closes, TRADING_DAYS_PER_YEAR, MIN_RETURNS_1Y),
    volatility3y: annualizedVolatility(closes, DAYS.y3, MIN_RETURNS_3Y),
  };
}

interface Bar {
  date: string;
  close: number;
}

/** 종가와 날짜가 멀쩡한 봉만 남겨서 옛날 → 최신 순서로 돌려준다. */
function toBars(candlesNewestFirst: Candle[]): Bar[] {
  const bars: Bar[] = [];
  for (let i = candlesNewestFirst.length - 1; i >= 0; i--) {
    const c = candlesNewestFirst[i]!;
    const close = num(c.closePrice);
    const date = typeof c.timestamp === "string" ? c.timestamp.slice(0, 10) : "";
    if (close > 0 && DATE_RE.test(date) && !Number.isNaN(Date.parse(date))) bars.push({ date, close });
  }
  // 순서가 섞여 들어와도 날짜순으로 맞춘다 (같은 날짜끼리는 들어온 순서 그대로 둔다).
  return bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

interface Episode {
  peakIdx: number;
  peak: number;
  troughIdx: number;
  trough: number;
  recoveredIdx: number | null;
}

/**
 * 시간순 종가를 훑으면서, 그때까지의 고점 아래로 내려간 날부터 그 고점을 되찾은 날까지를 한 묶음으로 자른다.
 * peakIdx 는 마지막까지의 최고가 위치 (같은 값이 여러 번이면 가장 최근).
 */
function scanDrawdowns(closes: number[]): { episodes: Episode[]; peakIdx: number } {
  const episodes: Episode[] = [];
  let peakIdx = 0;
  let open: Episode | null = null;
  for (let i = 1; i < closes.length; i++) {
    const c = closes[i]!;
    if (c >= closes[peakIdx]!) {
      if (open) open.recoveredIdx = i;
      open = null;
      peakIdx = i;
    } else if (!open) {
      open = { peakIdx, peak: closes[peakIdx]!, troughIdx: i, trough: c, recoveredIdx: null };
      episodes.push(open);
    } else if (c < open.trough) {
      open.troughIdx = i;
      open.trough = c;
    }
  }
  return { episodes, peakIdx };
}

/** 최근 window 개 일간 로그수익률의 표준편차를 연율화한다. 수익률이 minReturns 개보다 적으면 null 이다. */
function annualizedVolatility(closes: number[], window: number, minReturns: number): number | null {
  if (closes.length - 1 < minReturns) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return ratio(Math.sqrt(variance) * Math.sqrt(TRADING_DAYS_PER_YEAR));
}

/** 소수 4자리로 반올림한다. -0 은 0 으로 맞춘다. */
function ratio(value: number): number {
  const r = roundTo(value, 4);
  return r === 0 ? 0 : r;
}
