import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DEFAULT_PERIODS, parseBacktestArgs, runBacktestCommand } from "../src/backtest";
import { runBacktest, type BacktestRules, type DailyClose } from "../src/engine/backtest";
import { buyStepWithOrderFloor } from "../src/engine/guardrails";
import type { Candle } from "../src/toss/types";
import { tempPaths, testStrategy } from "./fakes";

/** config/strategy.json 과 같은 값 */
const RULES: BacktestRules = {
  budget: 70,
  maxWeightPerStock: 0.4,
  maxRiskPerStock: 0.15,
  volatilityWindow: "1y",
  sellOnVolatilityCap: false,
  maxBuyStepPerDecision: 0.15,
  bearMarketBuyStepFactor: 0.5,
  minCashWeight: 0.05,
  rebalanceEveryDays: 7,
  reviewOnMove: 0.15,
  rebalanceThreshold: 0.05,
  minTradeAmount: 1,
  maxOrderAmount: 35,
  maxOrdersPerRun: 6,
  stopIfEquityBelow: 0.7,
  holdWinners: true,
};

/** 2019-01-01 부터 주말을 뺀 거래일. 가격은 i 번째 거래일의 값을 돌려주는 함수로 정한다. */
function series(days: number, priceAt: (i: number) => number): DailyClose[] {
  const out: DailyClose[] = [];
  const d = new Date(Date.UTC(2019, 0, 1));
  while (out.length < days) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push({ date: d.toISOString().slice(0, 10), close: priceAt(out.length) });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** 300 거래일 동안 100 으로 머문 뒤 60 거래일에 걸쳐 50 까지 떨어지고, 120 거래일에 걸쳐 100 으로 돌아온다 */
const WARMUP = 300;
const crash = series(WARMUP + 200, (i) => {
  if (i < WARMUP) return 100;
  const k = i - WARMUP;
  if (k <= 60) return 100 - (50 * k) / 60;
  if (k <= 180) return 50 + (50 * (k - 60)) / 120;
  return 100;
});
const start = crash[WARMUP]!.date;
const end = crash[crash.length - 1]!.date;

function run(closes: DailyClose[], over: Partial<Parameters<typeof runBacktest>[0]> = {}, rules: BacktestRules = RULES) {
  return runBacktest(
    {
      symbol: "TEST",
      closes,
      benchmark: { symbol: "SPY", closes },
      vix: null,
      from: closes[WARMUP]!.date,
      to: closes[closes.length - 1]!.date,
      targetWeight: 0.4,
      dcaWeeks: 8,
      ...over,
    },
    rules,
  );
}

const outcome = (r: ReturnType<typeof runBacktest>, kind: string) => r.outcomes.find((o) => o.kind === kind)!;

describe("백테스트", () => {
  it("폭락하는 동안 나눠 사면 한 번에 산 것보다 평균 단가가 낮고 원금을 더 빨리 되찾는다", () => {
    const r = run(crash);
    expect(r).toMatchObject({ symbol: "TEST", from: start, to: end, startPrice: 100, endPrice: 100, stockReturn: 0, stockWorst: -0.5 });
    const bot = outcome(r, "bot");
    const noStep = outcome(r, "noStep");
    const lump = outcome(r, "lump");
    expect(lump).toMatchObject({ avgCost: 100, buyCount: 1, sellCount: 0 });
    expect(bot.buyCount).toBeGreaterThanOrEqual(4);
    expect(bot.avgCost!).toBeLessThan(88);
    expect(bot.avgCost!).toBeLessThan(noStep.avgCost!);
    expect(bot.finalReturn).toBeGreaterThan(lump.finalReturn);
    expect(bot.recoveredOn! < lump.recoveredOn!).toBe(true);
  });

  it("첫 매수는 나눠 사기 폭(15%p)까지만 하고, 나눠 사기를 끄면 목표 비중까지 한 번에 산다", () => {
    const r = run(crash);
    expect(outcome(r, "bot").trades[0]).toMatchObject({ date: start, side: "BUY", weightAfter: 0.15, regime: "bull" });
    expect(outcome(r, "noStep").trades[0]).toMatchObject({ date: start, side: "BUY", weightAfter: 0.4 });
  });

  it("하락장으로 매긴 날에는 나눠 사기 폭을 절반(7.5%p)으로 줄인다", () => {
    const r = run(crash);
    expect(r.regimeCount.bear).toBeGreaterThan(0);
    // 한 번에 사는 금액은 그날 자산의 7.5% 이하다. 자산은 예산(70) 아래라 70 기준으로 넉넉히 본다.
    const bearBuys = outcome(r, "bot").trades.filter((t) => t.side === "BUY" && t.regime === "bear");
    expect(bearBuys.length).toBeGreaterThan(0);
    for (const t of bearBuys) expect(t.value).toBeLessThanOrEqual(0.075 * 70 + 0.01);
  });

  it("주가가 오르기만 하면 한 번에 산 쪽이 더 번다 (나눠 사기의 비용)", () => {
    const rising = series(WARMUP + 120, (i) => (i < WARMUP ? 100 : 100 * 1.004 ** (i - WARMUP)));
    const r = run(rising);
    expect(outcome(r, "lump").finalReturn).toBeGreaterThan(outcome(r, "bot").finalReturn);
    expect(outcome(r, "bot").avgCost!).toBeGreaterThan(100);
  });

  it("오른 종목 덜 팔기를 켜면 목표보다 올라도 팔지 않고, 끄면 목표에 맞춰 판다", () => {
    const rising = series(WARMUP + 250, (i) => (i < WARMUP ? 100 : 100 * 1.004 ** (i - WARMUP)));
    const on = outcome(run(rising, { targetWeight: 0.2 }), "bot");
    const off = outcome(run(rising, { targetWeight: 0.2 }, { ...RULES, holdWinners: false }), "bot");
    expect(on.sellCount).toBe(0);
    expect(off.sellCount).toBeGreaterThan(0);
    expect(on.endWeight).toBeGreaterThan(0.25);
    expect(on.finalReturn).toBeGreaterThan(off.finalReturn);
  });

  it("예산의 70% 아래로 내려가면 멈추고, 그 뒤로는 사고팔지 않는다", () => {
    const rules = { ...RULES, maxWeightPerStock: 1, minCashWeight: 0, maxRiskPerStock: 0, maxBuyStepPerDecision: 1, maxOrderAmount: 70 };
    const r = run(crash, { targetWeight: 1 }, rules);
    const bot = outcome(r, "bot");
    expect(bot.haltedOn).not.toBeNull();
    expect(bot.trades.every((t) => t.date < bot.haltedOn!)).toBe(true);
    expect(bot.worstVsBudget).toBeLessThan(-0.3);
  });

  it("매주 같은 금액은 7일마다 정한 횟수만큼 산다", () => {
    const dca = outcome(run(crash, { dcaWeeks: 8 }), "dca");
    expect(dca.buyCount).toBe(8);
    expect(dca.trades.every((t) => t.value === 3.5)).toBe(true);
    const gaps = dca.trades.slice(1).map((t, i) => (Date.parse(t.date) - Date.parse(dca.trades[i]!.date)) / 86_400_000);
    expect(gaps.every((g) => g === 7)).toBe(true);
  });

  it("원금 아래로 갔다가 되찾은 날을 남긴다", () => {
    const lump = outcome(run(crash), "lump");
    expect(lump.worstVsBudget).toBe(-0.2);
    expect(lump.recoveredOn).toBe(crash[WARMUP + 180]!.date);
  });

  it("기간 안에 일봉이 없거나 목표 비중이 이상하면 알려 준다", () => {
    expect(() => run(crash, { from: "2030-01-01", to: "2030-12-31" })).toThrow("사이에 일봉이 없어요");
    expect(() => run(crash, { targetWeight: 0 })).toThrow("목표 비중");
  });
});

describe("나눠 사기 폭의 최소 주문 금액 보정", () => {
  const opts = { market: "US" as const, minTradeAmount: 1, rebalanceThreshold: 0.05 };

  it("나눠 사기를 끈 값(1 이상)이면 제한이 없다", () => {
    expect(buyStepWithOrderFloor(1, 70, opts)).toBeUndefined();
  });

  it("계좌가 커서 최소 주문 금액이 문제가 안 되면 정한 폭 그대로다", () => {
    expect(buyStepWithOrderFloor(0.15, 70, opts)).toBe(0.15);
  });

  it("폭이 최소 주문 금액에 못 미치면 최소 주문 금액(의 1.1배)만큼은 올릴 수 있게 한다", () => {
    expect(buyStepWithOrderFloor(0.05, 70, opts)).toBeCloseTo(0.055, 6);
    expect(buyStepWithOrderFloor(0.05, 10, opts)).toBeCloseTo(0.11, 6);
  });
});

describe("백테스트 명령 인자", () => {
  it("종목과 기간을 읽는다", () => {
    const o = parseBacktestArgs(["spy", "AAPL", "--from", "2008-01-01", "--to", "2009-12-31", "--weight", "0.3", "--dca-weeks", "12"], "2026-12-10");
    expect(o).toEqual({
      symbols: ["SPY", "AAPL"],
      periods: [{ name: "직접 정한 기간", from: "2008-01-01", to: "2009-12-31" }],
      weight: 0.3,
      dcaWeeks: 12,
      refresh: false,
    });
  });

  it("기간을 안 적으면 기본 구간들을, --to 를 빼면 오늘까지 돌린다", () => {
    expect(parseBacktestArgs([], "2026-12-10").periods).toBe(DEFAULT_PERIODS);
    expect(parseBacktestArgs(["--from", "2025-01-02"], "2026-12-10").periods[0]).toMatchObject({ from: "2025-01-02", to: "2026-12-10" });
  });

  it("틀린 값은 이유와 함께 막는다", () => {
    expect(() => parseBacktestArgs(["--from", "2008/01/01"], "2026-12-10")).toThrow("YYYY-MM-DD");
    expect(() => parseBacktestArgs(["--to", "2009-01-01"], "2026-12-10")).toThrow("--from 도");
    expect(() => parseBacktestArgs(["--from", "2010-01-01", "--to", "2009-01-01"], "2026-12-10")).toThrow("늦어요");
    expect(() => parseBacktestArgs(["--weight", "1.5"], "2026-12-10")).toThrow("--weight");
    expect(() => parseBacktestArgs(["--dca-weeks", "0"], "2026-12-10")).toThrow("--dca-weeks");
    expect(() => parseBacktestArgs(["--live"], "2026-12-10")).toThrow("모르는 옵션");
    expect(() => parseBacktestArgs(["--from"], "2026-12-10")).toThrow("값을 적어");
  });
});

describe("백테스트 명령", () => {
  const toCandles = (rows: DailyClose[]): Candle[] =>
    [...rows].reverse().map((r) => {
      const c = String(r.close);
      return { timestamp: `${r.date}T00:00:00-05:00`, openPrice: c, highPrice: c, lowPrice: c, closePrice: c, volume: "0", currency: "USD" };
    });
  const vixCsv = "DATE,OPEN,HIGH,LOW,CLOSE\n" + crash.map((r) => `${r.date.slice(5, 7)}/${r.date.slice(8)}/${r.date.slice(0, 4)},20,20,20,20`).join("\n");

  async function setup() {
    const paths = await tempPaths();
    const asked: string[] = [];
    const broker = {
      getDailyCandles: async (symbol: string) => {
        asked.push(symbol);
        return toCandles(crash);
      },
    };
    const fetched: string[] = [];
    const fetchImpl = (async (url: string) => {
      fetched.push(url);
      return new Response(vixCsv, { status: 200 });
    }) as unknown as typeof fetch;
    const strategy = testStrategy({
      market: "US",
      budget: 70,
      universe: ["TEST"],
      benchmarks: ["SPY"],
      maxOrderAmount: 35,
      minTradeAmount: 1,
      maxWeightPerStock: 0.4,
      maxRiskPerStock: 0.15,
      volatilityWindow: "1y",
      sellOnVolatilityCap: false,
    });
    const printed: string[] = [];
    const deps = { paths, broker: () => broker, now: new Date("2026-12-10T00:00:00Z"), fetchImpl, print: (l: string) => printed.push(l) };
    return { paths, asked, fetched, strategy, printed, deps };
  }

  it("일봉을 받아 저장하고 표와 결과 파일을 남긴다. 두 번째는 저장분을 쓴다", async () => {
    const { asked, fetched, strategy, printed, deps } = await setup();
    const opts = parseBacktestArgs(["--from", start, "--to", end], "2026-12-10");
    const run = await runBacktestCommand(strategy, opts, deps);

    expect(asked.sort()).toEqual(["SPY", "TEST"]);
    expect(fetched).toHaveLength(1);
    expect(run.results.map((r) => r.result.symbol)).toEqual(["SPY", "TEST"]);
    expect(run.skipped).toEqual([]);
    const text = printed.join("\n");
    expect(text).toContain("백테스트 (주문 없음, AI 호출 없음)");
    expect(text).toContain(`TEST · ${start} ~ ${end} · 종목 0.0% (가장 낮을 때 -50.0%`);
    expect(text).toMatch(/봇 규칙\s+\+\d+\.\d%/);
    expect(text).toContain("첫날 한 번에");
    expect(text).toContain("요약 (봇 규칙 - 비교 대상");
    const md = await readFile(run.reportPath!, "utf8");
    expect(md).toContain("# 백테스트 결과");
    expect(md).toContain("| 봇 규칙 |");

    asked.length = 0;
    fetched.length = 0;
    await runBacktestCommand(strategy, opts, deps);
    expect(asked).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it("상장 전 구간은 건너뛰고 이유를 남긴다", async () => {
    const { strategy, deps } = await setup();
    const run = await runBacktestCommand(strategy, parseBacktestArgs(["TEST", "--from", "2010-01-04", "--to", "2011-01-03"], "2026-12-10"), deps);
    expect(run.results).toEqual([]);
    expect(run.skipped[0]).toMatchObject({ symbol: "TEST", reason: expect.stringContaining("자료가 2019-01-01 부터") });
    expect(run.reportPath).toBeNull();
  });

  it("미국 주식 설정이 아니면 돌리지 않는다", async () => {
    const { deps } = await setup();
    await expect(runBacktestCommand(testStrategy(), parseBacktestArgs([], "2026-12-10"), deps)).rejects.toThrow("market: US");
  });
});
