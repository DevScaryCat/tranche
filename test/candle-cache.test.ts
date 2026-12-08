import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLongCandles, mergeBars } from "../src/data/candle-cache";
import type { Candle } from "../src/toss/types";

const DAY = 86_400_000;
const START = Date.parse("2020-01-01T00:00:00Z");
/** n 번째 날의 일봉 (종가 = 100 + n) */
function bar(n: number, scale = 1): Candle {
  const close = String((100 + n) * scale);
  return {
    timestamp: new Date(START + n * DAY).toISOString(),
    openPrice: close,
    highPrice: close,
    lowPrice: close,
    closePrice: close,
    volume: "1000",
    currency: "USD",
  };
}
/** from..to 날의 일봉, 최신이 먼저 */
const bars = (from: number, to: number, scale = 1) => Array.from({ length: to - from + 1 }, (_, i) => bar(to - i, scale));

function fakeBroker(history: Candle[]) {
  const calls: number[] = [];
  return {
    calls,
    async getDailyCandles(_symbol: string, count: number) {
      calls.push(count);
      return history.slice(0, count);
    },
  };
}
const now = new Date("2026-12-08T00:00:00Z");

describe("장기 일봉 저장", () => {
  it("처음엔 전체를 받아 저장하고, 다음부터는 최근 일봉에 저장분을 이어 붙인다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "candles-"));
    const broker = fakeBroker(bars(0, 999));

    const first = await loadLongCandles(broker, "INTC", bars(700, 999), dir, now);
    expect(first.refetched).toBe(true);
    expect(first.candles).toHaveLength(1000);
    expect(broker.calls).toHaveLength(1);

    // 다음 날: 일봉이 하나 늘었다. 전체를 다시 받지 않는다.
    const second = await loadLongCandles(broker, "INTC", bars(701, 1000), dir, now);
    expect(second.refetched).toBe(false);
    expect(broker.calls).toHaveLength(1);
    expect(second.candles).toHaveLength(1001);
    expect(second.candles[0]!.closePrice).toBe("1100");
    expect(second.candles.at(-1)!.closePrice).toBe("100");
    // 날짜가 겹치거나 빠진 데 없이 이어진다
    const days = second.candles.map((c) => c.timestamp.slice(0, 10));
    expect(new Set(days).size).toBe(days.length);
  });

  it("최근 며칠은 저장하지 않는다 (장중에 받은 오늘 일봉은 종가가 아직 바뀌기 때문)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "candles-"));
    await loadLongCandles(fakeBroker(bars(0, 99)), "BRK.B", bars(0, 99), dir, now);
    const saved = JSON.parse(await readFile(join(dir, "candles-BRK.B.json"), "utf8")) as { bars: { c: number }[] };
    expect(saved.bars).toHaveLength(95);
    expect(saved.bars[0]!.c).toBe(194); // 최신 5개(195~199)는 빠진다
  });

  it("액면분할로 과거 가격이 바뀌었으면 전체를 다시 받는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "candles-"));
    await loadLongCandles(fakeBroker(bars(0, 999)), "AAA", bars(700, 999), dir, now);

    const split = fakeBroker(bars(0, 1000, 0.5)); // 2:1 분할 뒤 과거 가격이 모두 절반
    const out = await loadLongCandles(split, "AAA", bars(701, 1000, 0.5), dir, now);
    expect(out.refetched).toBe(true);
    expect(split.calls).toHaveLength(1);
    expect(out.candles.at(-1)!.closePrice).toBe("50");
  });

  it("저장분이 너무 오래돼 최근 일봉과 이어지지 않으면 전체를 다시 받는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "candles-"));
    await loadLongCandles(fakeBroker(bars(0, 399)), "AAA", bars(100, 399), dir, now);
    const later = fakeBroker(bars(0, 1999));
    const out = await loadLongCandles(later, "AAA", bars(1700, 1999), dir, now);
    expect(out.refetched).toBe(true);
    expect(out.candles).toHaveLength(2000);
  });

  it("mergeBars: 겹치는 날이 없거나 종가가 다르면 null", () => {
    const cached = bars(0, 94).map((c) => ({ t: c.timestamp, c: Number(c.closePrice) }));
    expect(mergeBars(bars(50, 99), cached)).toHaveLength(100);
    expect(mergeBars(bars(200, 250), cached)).toBeNull();
    expect(mergeBars(bars(50, 99, 0.99), cached)).toBeNull();
    // 반올림 수준의 차이는 같은 값으로 본다
    expect(mergeBars(bars(50, 99, 1.0005), cached)).not.toBeNull();
  });
});
