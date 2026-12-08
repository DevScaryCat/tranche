import type { Broker, KrMarketDay, MarketCalendar, Session, UsMarketDay } from "../toss/types";
import { kstDateTime, type Market } from "../util";

export interface TradingWindow {
  open: boolean;
  reason: string;
}

const MIN = 60_000;

/**
 * 주문을 낼 수 있는 시간인지 확인한다.
 * - 국내: 정규장 시작 5분 뒤 ~ 종가 단일가 시작 5분 전 (보통 09:05~15:15)
 * - 미국: 정규장 시작 5분 뒤 ~ 정규장 종료 65분 전 (금액·소수점 주문은 마감 1시간 전까지만 받는다)
 */
export async function checkTradingWindow(broker: Broker, market: Market, now: Date): Promise<TradingWindow> {
  if (market === "KR") return krWindow(await broker.getKrCalendar(), now);
  return usWindow(await broker.getUsCalendar(), now);
}

export function krWindow(cal: MarketCalendar<KrMarketDay>, now: Date): TradingWindow {
  return findWindow(
    [cal.today, cal.previousBusinessDay, cal.nextBusinessDay].map((d) => d.integrated?.regularMarket ?? null),
    now,
    (s) => [new Date(s.startTime).getTime() + 5 * MIN, new Date(s.singlePriceAuctionStartTime ?? s.endTime).getTime() - 5 * MIN],
    cal.today.integrated?.regularMarket ? null : "오늘은 국내 증시 휴장일이에요",
  );
}

export function usWindow(cal: MarketCalendar<UsMarketDay>, now: Date): TradingWindow {
  return findWindow(
    [cal.today, cal.previousBusinessDay, cal.nextBusinessDay].map((d) => d.regularMarket),
    now,
    (s) => [new Date(s.startTime).getTime() + 5 * MIN, new Date(s.endTime).getTime() - 65 * MIN],
    null,
  );
}

function findWindow(
  sessions: (Session | null)[],
  now: Date,
  bounds: (s: Session) => [number, number],
  closedReason: string | null,
): TradingWindow {
  const t = now.getTime();
  let next: [number, number] | null = null;
  for (const s of sessions) {
    if (!s) continue;
    const [start, end] = bounds(s);
    if (t >= start && t <= end) return { open: true, reason: "주문 가능 시간이에요" };
    if (start > t && (!next || start < next[0])) next = [start, end];
  }
  if (closedReason) return { open: false, reason: closedReason };
  if (next) {
    return {
      open: false,
      reason: `주문 가능 시간이 아니에요. 다음 주문 가능 시간: ${kstDateTime(new Date(next[0]))} ~ ${kstDateTime(new Date(next[1])).slice(11)}`,
    };
  }
  return { open: false, reason: "주문 가능 시간이 아니에요" };
}
