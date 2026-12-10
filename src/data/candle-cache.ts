import { join } from "node:path";
import type { Broker, Candle } from "../toss/types";
import { num, readJson, writeJsonAtomic } from "../util";

/** 장기 일봉을 한 번에 받을 최대 개수 (약 30년) */
export const LONG_BARS = 7500;
/** 저장할 때 빼 두는 최근 일봉 수. 장중에 받은 오늘 일봉은 종가가 아직 바뀌는 중이다 */
const UNSETTLED_BARS = 5;
/** 저장해 둔 값과 새로 받은 값이 이 비율보다 다르면 액면분할 등으로 과거 가격이 바뀐 것으로 본다 */
const ADJUSTED_TOLERANCE = 0.002;

export interface CachedBars {
  symbol: string;
  savedAt: string;
  /** 최신이 먼저. t = 일봉 시각, c = 종가 */
  bars: { t: string; c: number }[];
}

export interface LongCandles {
  /** 최신이 먼저. 종가만 믿을 수 있다 (저장분은 시가·고가·저가를 종가로 채운다) */
  candles: Candle[];
  /** 이번에 증권사에서 전체를 새로 받았는지 */
  refetched: boolean;
}

const dayOf = (timestamp: string) => timestamp.slice(0, 10);

/** 종목의 장기 일봉을 저장하는 파일 */
export function candleCachePath(cacheDir: string, symbol: string): string {
  return join(cacheDir, `candles-${symbol.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
}

/** 저장해 둔 장기 일봉을 그대로 읽는다 (최신이 먼저). 없거나 읽지 못하면 null */
export async function readCachedBars(cacheDir: string, symbol: string): Promise<CachedBars | null> {
  const cached = await readJson<CachedBars | null>(candleCachePath(cacheDir, symbol), null).catch(() => null);
  return cached && cached.symbol === symbol && Array.isArray(cached.bars) && cached.bars.length > 0 ? cached : null;
}

/**
 * 장기 일봉(최대 약 30년)을 돌려준다.
 * 처음엔 전체를 받아 디스크에 저장하고, 다음부터는 방금 받은 최근 일봉(recent)에 저장분의 옛 일봉을 이어 붙인다.
 * 그래서 매번 수십 번씩 요청하지 않는다. 겹치는 날짜의 종가가 달라졌으면(액면분할 등) 전체를 다시 받는다.
 */
export async function loadLongCandles(
  broker: Pick<Broker, "getDailyCandles">,
  symbol: string,
  recent: Candle[],
  cacheDir: string,
  now: Date,
): Promise<LongCandles> {
  const path = candleCachePath(cacheDir, symbol);
  const cached = await readJson<CachedBars | null>(path, null).catch(() => null);

  if (cached && cached.symbol === symbol && cached.bars.length > 0 && recent.length > 0) {
    const merged = mergeBars(recent, cached.bars);
    if (merged) {
      await save(path, symbol, merged, now);
      return { candles: merged, refetched: false };
    }
  }

  const full = await broker.getDailyCandles(symbol, LONG_BARS);
  await save(path, symbol, full, now);
  return { candles: full, refetched: true };
}

/**
 * 최근 일봉에 저장분의 옛 일봉을 이어 붙인다. 이을 수 없으면 null (전체를 다시 받아야 한다).
 * - 겹치는 날짜가 없으면: 저장분이 너무 오래돼 중간이 빈다
 * - 겹치는 날짜의 종가가 다르면: 액면분할 등으로 과거 가격이 조정됐다
 */
export function mergeBars(recent: Candle[], cached: { t: string; c: number }[]): Candle[] | null {
  const recentByDay = new Map(recent.map((c) => [dayOf(c.timestamp), num(c.closePrice)]));
  let overlap = 0;
  for (const b of cached) {
    const fresh = recentByDay.get(dayOf(b.t));
    if (fresh === undefined) continue;
    overlap += 1;
    if (!(b.c > 0) || Math.abs(fresh / b.c - 1) > ADJUSTED_TOLERANCE) return null;
  }
  if (overlap === 0) return null;

  const oldestRecent = dayOf(recent[recent.length - 1]!.timestamp);
  const currency = recent[0]!.currency;
  const older = cached
    .filter((b) => dayOf(b.t) < oldestRecent)
    .map((b): Candle => {
      const close = String(b.c);
      return { timestamp: b.t, openPrice: close, highPrice: close, lowPrice: close, closePrice: close, volume: "0", currency };
    });
  return [...recent, ...older];
}

async function save(path: string, symbol: string, candles: Candle[], now: Date): Promise<void> {
  const bars = candles
    .slice(UNSETTLED_BARS)
    .map((c) => ({ t: c.timestamp, c: num(c.closePrice) }))
    .filter((b) => b.c > 0);
  if (bars.length === 0) return;
  const data: CachedBars = { symbol, savedAt: now.toISOString(), bars };
  // 저장에 실패해도 이번 실행에는 지장이 없다. 다음에 다시 받으면 된다.
  await writeJsonAtomic(path, data).catch(() => {});
}
