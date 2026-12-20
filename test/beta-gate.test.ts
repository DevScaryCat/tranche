import { describe, expect, it } from "vitest";
import type { EstimatePeriod, EstimateSummary } from "../src/data/alphavantage";
import type { PriceStats } from "../src/data/indicators";
import { computeBeta, estimateBeta, MIN_BETA_RETURNS, portfolioBeta, type DailyClose } from "../src/engine/beta";
import { crashGate, gateShadow, type GateInput } from "../src/engine/crash-gate";
import type { FundamentalSignals } from "../src/engine/fundamentals";

/** 날짜가 하루씩 늘어나는 종가 목록 (오래된 것이 먼저) */
function series(closes: number[], start = Date.UTC(2025, 0, 1)): DailyClose[] {
  return closes.map((close, i) => ({ date: new Date(start + i * 86_400_000).toISOString().slice(0, 10), close }));
}

/** 기준 지수의 일간 수익률을 정해진 순서로 흔든 종가와, 그 수익률에 k 를 곱한 종목 종가 */
function pair(n: number, k: number): { stock: DailyClose[]; bench: DailyClose[] } {
  const b = [100];
  const s = [100];
  for (let i = 1; i <= n; i++) {
    const r = 0.01 * Math.sin(i * 1.7) + 0.004 * Math.cos(i * 0.31);
    b.push(b[i - 1]! * Math.exp(r));
    s.push(s[i - 1]! * Math.exp(k * r));
  }
  return { stock: series(s), bench: series(b) };
}

describe("베타", () => {
  it("종목이 기준 지수 수익률의 k 배로 움직이면 베타는 k 다", () => {
    const { stock, bench } = pair(300, 2);
    const b = computeBeta(stock, bench)!;
    expect(b.beta).toBeCloseTo(2, 3);
    // 최근 1년(252 거래일)만 쓴다
    expect(b.days).toBe(252);
  });

  it("같은 날짜만 맞춰서 계산한다 (한쪽에만 있는 날은 건너뛴다)", () => {
    const { stock, bench } = pair(200, 1.5);
    const holes = stock.filter((_, i) => i % 7 !== 3);
    const b = computeBeta(holes, bench)!;
    expect(b.beta).toBeGreaterThan(1.3);
    expect(b.beta).toBeLessThan(1.7);
  });

  it("같은 날짜가 120 번이 안 되면 계산하지 않는다", () => {
    const { stock, bench } = pair(MIN_BETA_RETURNS - 1, 1);
    expect(computeBeta(stock, bench)).toBeNull();
    expect(computeBeta(pair(MIN_BETA_RETURNS, 1).stock, pair(MIN_BETA_RETURNS, 1).bench)).not.toBeNull();
  });

  it("일봉이 짧으면 Finnhub 베타를 쓰고, 그것도 없으면 null", () => {
    const short = pair(30, 1);
    expect(estimateBeta(short.stock, short.bench, 1.234)).toEqual({ value: 1.234, source: "finnhub" });
    expect(estimateBeta(short.stock, short.bench, null)).toBeNull();
    expect(estimateBeta(undefined, undefined, Number.NaN)).toBeNull();
    const long = pair(200, 0.5);
    expect(estimateBeta(long.stock, long.bench, 3)).toMatchObject({ source: "daily", days: 200 });
  });

  it("봇 몫 전체의 베타는 비중 × 베타의 합이고 현금은 0 이다. 모르는 종목은 따로 알려 준다", () => {
    const betas = new Map([
      ["A", { value: 2, source: "daily" as const }],
      ["B", { value: 0.5, source: "finnhub" as const }],
      ["C", null],
    ]);
    expect(
      portfolioBeta(
        [
          ["A", 0.3],
          ["B", 0.2],
          ["C", 0.1],
          ["D", 0],
        ],
        betas,
      ),
    ).toEqual({ value: 0.7, unknown: ["C"], unknownWeight: 0.1 });
  });
});

function stats(m1: number | null, m3: number | null, lastClose = 100): PriceStats {
  return {
    asOf: "2026-12-18",
    lastClose,
    returns: { w1: null, m1, m3, m6: null, y1: null },
    high52w: 150,
    low52w: 80,
    fromHigh52w: -0.3,
    fromLow52w: 0.2,
    ma20: null,
    ma60: null,
    ma120: null,
    ma200: null,
    volatility60d: null,
    volatilityDays: 0,
    maxDrawdown1y: -0.3,
    avgTradedValue20d: 1,
    bars: 300,
  };
}

function fy(over: Partial<EstimatePeriod>): EstimateSummary {
  const base: EstimatePeriod = {
    date: "2026-12-31",
    horizon: "current fiscal year",
    epsAvg: 5,
    epsHigh: null,
    epsLow: null,
    epsAnalysts: 20,
    eps7dAgo: 5,
    eps30dAgo: 5,
    eps60dAgo: 5,
    eps90dAgo: 5,
    epsRevision30d: 0,
    epsRevision90d: 0,
    revisionsUp7d: 0,
    revisionsDown7d: 0,
    revisionsUp30d: 2,
    revisionsDown30d: 2,
    revenueAvg: null,
    revenueHigh: null,
    revenueLow: null,
    revenueAnalysts: null,
  };
  return {
    asOf: "2026-12-18",
    periods: [{ ...base, date: "2026-12-31", horizon: "fiscal quarter", epsAvg: 1, eps90dAgo: 9 }, { ...base, ...over }],
  } as EstimateSummary;
}

function quality(over: { altman?: "safe" | "grey" | "distress" | null; piotroski?: [number, number]; fcf3y?: number | null }): FundamentalSignals {
  return {
    altmanZ: over.altman === null ? null : { z: over.altman === "distress" ? 1.1 : 3.5, zone: over.altman ?? "safe" },
    piotroski: { score: over.piotroski?.[0] ?? 7, available: over.piotroski?.[1] ?? 9, components: {} },
    shareholders: { fcf3y: over.fcf3y === undefined ? 1000 : over.fcf3y },
  } as unknown as FundamentalSignals;
}

function input(over: Partial<GateInput>): GateInput {
  return {
    symbol: "XYZ",
    price: stats(-0.25, -0.3),
    benchmark: stats(-0.05, -0.05),
    beta: { value: 1, source: "daily", days: 252 },
    estimates: fy({}),
    fundamentals: quality({}),
    lastPrice: 100,
    ...over,
  };
}

describe("칼날 거르기 (기록만)", () => {
  it("시장 몫을 빼면 15% 넘게 빠지지 않은 종목은 매기지 않는다", () => {
    // 시장이 −20% 일 때 베타 2 종목이 −35% 면 시장 몫(−40%)보다 덜 빠진 것이다
    expect(crashGate(input({ price: stats(-0.35, -0.35), benchmark: stats(-0.2, -0.2), beta: { value: 2, source: "daily" } }))).toBeNull();
    expect(crashGate(input({ price: stats(-0.1, -0.12) }))).toBeNull();
  });

  it("가격·기준 지수·베타 중 하나라도 없으면 매기지 않는다", () => {
    expect(crashGate(input({ beta: null }))).toBeNull();
    expect(crashGate(input({ benchmark: null }))).toBeNull();
    expect(crashGate(input({ price: undefined }))).toBeNull();
  });

  it("혼자 크게 빠졌고 이익 추정치가 뚜렷하게 깎이는 중이면 '더 사지 않음'", () => {
    // 90일 사이 EPS 5 → 4 (주가 100 의 −1%), 최근 30일에도 내려가고 내린 사람이 많다
    const g = crashGate(input({ estimates: fy({ epsAvg: 4, eps30dAgo: 4.5, eps90dAgo: 5, revisionsUp30d: 1, revisionsDown30d: 6 }) }))!;
    expect(g.mode).toBe("hold");
    expect(g.residual).toEqual({ m1: -0.2, m3: -0.25 });
    expect(g.reasons.join(" ")).toContain("이익 추정치가 뚜렷하게 내려가는 중이에요");
  });

  it("추정치 하향이 주가 대비 작거나, 30일 방향·사람 수가 맞지 않으면 하향으로 보지 않는다", () => {
    // 5 → 4.8 은 주가 100 의 −0.2% 로 문턱(0.5%)보다 작다
    expect(crashGate(input({ estimates: fy({ epsAvg: 4.8, eps30dAgo: 4.9, eps90dAgo: 5, revisionsUp30d: 0, revisionsDown30d: 5 }) }))!.mode).toBe("normal");
    // 30일 사이엔 다시 올랐다
    expect(crashGate(input({ estimates: fy({ epsAvg: 4, eps30dAgo: 3.8, eps90dAgo: 5, revisionsUp30d: 1, revisionsDown30d: 6 }) }))!.mode).toBe("normal");
    // 올린 사람이 더 많다
    expect(crashGate(input({ estimates: fy({ epsAvg: 4, eps30dAgo: 4.5, eps90dAgo: 5, revisionsUp30d: 6, revisionsDown30d: 1 }) }))!.mode).toBe("normal");
  });

  it("연말에는 거의 끝난 올해가 아니라 다음 회계연도 추정치를 본다", () => {
    const flatThisYear = fy({}).periods[1]!;
    const est = {
      asOf: "2026-12-21",
      periods: [
        { ...flatThisYear, date: "2026-12-31", horizon: "current fiscal year" },
        { ...flatThisYear, date: "2027-12-31", horizon: "next fiscal year", epsAvg: 6, eps30dAgo: 6.6, eps90dAgo: 7, revisionsUp30d: 1, revisionsDown30d: 8 },
      ],
    } as EstimateSummary;
    const g = crashGate(input({ estimates: est }))!;
    expect(g.mode).toBe("hold");
    expect(g.reasons.join(" ")).toContain("2027-12-31 회계연도");
    // 한여름에는 올해(반년 넘게 남은 해)를 본다
    const summer = { ...est, asOf: "2026-06-01" };
    expect(crashGate(input({ estimates: summer }))!.mode).toBe("normal");
  });

  it("가까운 회계연도 추정치만 본다 (분기 추정치의 큰 변화는 무시한다)", () => {
    // fy() 의 분기 기간은 EPS 9 → 1 로 크게 깎였지만 연간은 그대로다
    expect(crashGate(input({}))!.mode).toBe("normal");
  });

  it("이익 추정치 하향은 없지만 재무 체력이 약하면 '절반만'", () => {
    expect(crashGate(input({ fundamentals: quality({ altman: "distress" }) }))!.mode).toBe("half");
    expect(crashGate(input({ fundamentals: quality({ piotroski: [3, 9] }) }))!.mode).toBe("half");
    expect(crashGate(input({ fundamentals: quality({ fcf3y: -50 }) }))!.mode).toBe("half");
    // 계산한 항목이 적은 피오트로스키 점수는 보지 않는다
    expect(crashGate(input({ fundamentals: quality({ piotroski: [2, 4] }) }))!.mode).toBe("normal");
    // 금융업처럼 알트만 Z 가 없는 회사도 다른 항목으로 본다
    expect(crashGate(input({ fundamentals: quality({ altman: null }) }))!.mode).toBe("normal");
  });

  it("추정치·재무 자료가 없으면 평소대로 두고 그 사실을 이유에 적는다", () => {
    const g = crashGate(input({ estimates: null, fundamentals: null }))!;
    expect(g.mode).toBe("normal");
    expect(g.reasons.join(" ")).toContain("연간 이익 추정치 자료가 없어");
    expect(g.reasons.join(" ")).toContain("재무제표 자료가 없어");
  });

  it("썼다면 막았을 비중: 더 사지 않음은 올린 만큼 전부, 절반만은 나눠 사기 폭의 절반을 넘은 만큼, 비중을 내리면 0", () => {
    const hold = crashGate(input({ estimates: fy({ epsAvg: 4, eps30dAgo: 4.5, eps90dAgo: 5, revisionsUp30d: 1, revisionsDown30d: 6 }) }))!;
    expect(gateShadow(hold, 0.1, 0.25, 0.15)).toMatchObject({ raised: 0.15, wouldBlock: 0.15 });
    expect(gateShadow(hold, 0.3, 0.2, 0.15)).toMatchObject({ raised: 0, wouldBlock: 0 });
    const half = crashGate(input({ fundamentals: quality({ altman: "distress" }) }))!;
    expect(gateShadow(half, 0.1, 0.25, 0.15)).toMatchObject({ raised: 0.15, wouldBlock: 0.075 });
    // 이미 나눠 사기 폭의 절반 안에서 올렸으면 막을 것이 없다
    expect(gateShadow(half, 0.1, 0.15, 0.15)).toMatchObject({ raised: 0.05, wouldBlock: 0 });
    const normal = crashGate(input({}))!;
    expect(gateShadow(normal, 0, 0.2, 0.15).wouldBlock).toBe(0);
  });
});

describe("기준 종목 일봉 (베타용 종가)", () => {
  it("이상한 봉이 하나 섞여도 기준 종목을 잃지 않고, 그 봉만 빼고 종가를 남긴다", async () => {
    const { FakeBroker } = await import("./fakes");
    const { buildBenchmarks } = await import("../src/data/dossier");
    const now = new Date("2026-12-21T15:35:00Z");
    const broker = new FakeBroker(() => now, [{ symbol: "SPY", name: "SPY", price: 650, currency: "USD", securityType: "ETF" }]);
    const real = broker.getDailyCandles.bind(broker);
    broker.getDailyCandles = async (symbol: string, count: number) => {
      const candles = await real(symbol, count);
      // 오래된 봉 하나는 날짜가 비어 있고 종가도 0 이다
      (candles[200] as unknown as { timestamp: null; closePrice: string }).timestamp = null;
      (candles[200] as unknown as { closePrice: string }).closePrice = "0";
      return candles;
    };
    const notes: string[] = [];
    const out = await buildBenchmarks(broker, ["SPY"], notes);
    expect(notes).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]!.closes).toHaveLength(299);
    expect(out[0]!.closes!.at(-1)).toEqual({ date: "2026-12-21", close: 650 });
  });
});
