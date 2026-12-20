// 웹 조사 → 판단 → 나눠 사기 → 복기 기록까지 한 번에 도는지 보는 테스트. 네트워크를 쓰지 않는다.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildUserMessage } from "../src/ai/analyst";
import { MARKET_SUBJECT, type Researcher, type ResearchResult, type ResearchSubject } from "../src/ai/research";
import type { AlphaVantageClient } from "../src/data/alphavantage";
import type { Notice } from "../src/notify";
import { runCycle, type RunDeps } from "../src/run";
import { loadState, spendMonth } from "../src/state";
import { decision, FakeAnalyst, FakeBroker, testStrategy, tempPaths } from "./fakes";

// 한국 시간 화요일 00:35 = 미국 월요일 정규장 중
const TUE_0035 = new Date("2026-12-08T00:35:00+09:00");
const DAY = 86_400_000;

class FakeResearcher implements Researcher {
  readonly calls: ResearchSubject[][] = [];
  constructor(private readonly behavior: "ok" | "partial" | Error = "ok") {}

  async research(subjects: ResearchSubject[]): Promise<ResearchResult> {
    this.calls.push(subjects);
    if (this.behavior instanceof Error) throw this.behavior;
    const failed = this.behavior === "partial" ? new Set(["MSFT"]) : new Set<string>();
    return {
      memos: subjects
        .filter((s) => !failed.has(s.subject))
        .map((s) => ({
          subject: s.subject,
          memo: `## 최근 사건\n- ${s.name} 조사 메모예요 (Reuters, 2026-12-01)`,
          sources: [{ url: `https://example.com/${s.subject}`, title: `${s.subject} 기사` }],
          searches: 5,
          fetches: 2,
        })),
      issues: subjects.filter((s) => failed.has(s.subject)).map((s) => ({ subject: s.subject, error: "Claude API 사용 한도에 걸렸어요." })),
      model: "claude-fable-5-2",
      usage: { inputTokens: 90_000, outputTokens: 9_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      searches: 5 * (subjects.length - failed.size),
      estimatedCostUsd: 1.23,
      calls: subjects.length,
    };
  }
}

/** 부른 순서를 적어 두는 가짜 Alpha Vantage. budget 번을 넘겨 부르면 하루 한도에 걸린 것처럼 실패한다. */
class FakeAlphaVantage {
  readonly calls: string[] = [];
  constructor(private readonly budget = Number.POSITIVE_INFINITY) {}

  private spend(what: string): void {
    if (this.calls.length >= this.budget) throw new Error("오늘 쓸 수 있는 Alpha Vantage 요청을 다 썼어요. 내일 다시 받아요");
    this.calls.push(what);
  }
  async earningsEstimates(symbol: string) {
    this.spend(`estimates:${symbol}`);
    return { asOf: "2026-12-07", periods: [] };
  }
  async latestTranscript(symbol: string, quarters: string[], _now: Date, maxChars: number) {
    this.spend(`transcript:${symbol}:${quarters.join(",")}:${maxChars}`);
    return { quarter: quarters[0]!, turns: [{ speaker: "CEO", title: null, text: "Thank you for joining us.", sentiment: null }], truncated: false, totalChars: 25 };
  }
  async institutionalHoldings(symbol: string) {
    this.spend(`holdings:${symbol}`);
    return { asOf: "2026-09-30", totals: { totalInstitutionalOwnershipPercentage: 60 }, top: [] };
  }
}

async function setup(
  opts: {
    strategy?: Record<string, unknown>;
    researcher?: Researcher | null;
    buyingPower?: number;
    alphaVantage?: FakeAlphaVantage;
    /** SPY 일봉이 하루 전마다 이만큼 낮았다고 본다 (음수면 SPY 가 내려온 하락장) */
    spyDrift?: number;
  } = {},
) {
  const paths = await tempPaths();
  const clock = { now: TUE_0035 };
  const broker = new FakeBroker(
    () => clock.now,
    [
      { symbol: "AAPL", name: "애플", price: 250, currency: "USD" },
      { symbol: "MSFT", name: "마이크로소프트", price: 400, currency: "USD" },
      { symbol: "SPY", name: "SPDR S&P500 ETF", price: 650, currency: "USD", securityType: "ETF", dailyDrift: opts.spyDrift },
      { symbol: "QQQ", name: "인베스코 QQQ", price: 580, currency: "USD", securityType: "ETF" },
    ],
    { buyingPower: opts.buyingPower ?? 100 },
  );
  const analyst = new FakeAnalyst(decision([["AAPL", 0.4], ["MSFT", 0.4]]));
  const notices: Notice[] = [];
  const deps: RunDeps = {
    broker,
    analyst,
    news: null,
    dart: null,
    researcher: opts.researcher ?? null,
    alphaVantage: (opts.alphaVantage as unknown as AlphaVantageClient | undefined) ?? null,
    paths,
    notify: async (n) => void notices.push(n),
    now: () => clock.now,
    sleep: async () => {},
    log: () => {},
    pollIntervalMs: 0,
  };
  const strategy = testStrategy({
    market: "US",
    budget: 100,
    universe: ["AAPL", "MSFT"],
    maxOrderAmount: 50,
    minTradeAmount: 5,
    ...opts.strategy,
  });
  return { paths, clock, broker, analyst, deps, strategy, notices };
}

describe("AI 웹 조사", () => {
  it("종목과 시장 전체를 조사해서 AI 에게 넘기고, 비용을 이번 달 합계에 더하고, 리포트에 싣는다", async () => {
    const researcher = new FakeResearcher();
    const t = await setup({ researcher });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");

    expect(researcher.calls).toHaveLength(1);
    expect(researcher.calls[0]!.map((s) => [s.subject, s.kind])).toEqual([
      ["AAPL", "stock"],
      ["MSFT", "stock"],
      [MARKET_SUBJECT, "market"],
    ]);
    expect(researcher.calls[0]![0]!.background.join(" ")).toContain("현재가 250 USD");

    const input = t.analyst.inputs[0]!;
    expect(input.research?.memos.map((m) => m.subject)).toEqual(["AAPL", "MSFT", MARKET_SUBJECT]);
    const message = buildUserMessage(input);
    expect(message).toContain("<web_research>");
    expect(message).toContain('<research subject="AAPL">');
    expect(message).toContain("애플 조사 메모예요");

    // AI 판단 0.14 + 웹 조사 1.23
    const state = await loadState(t.paths.state);
    expect(state.aiSpend?.[spendMonth(TUE_0035)]).toBeCloseTo(1.37, 6);

    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("- AI 웹 조사: 3건 · 검색 15회");
    expect(report).toContain("약 $1.230");
    expect(report).toContain("이번 달 AI 비용: 약 $1.37");
    expect(report).toContain("## AI 웹 조사 메모");
    expect(report).toContain("<summary>애플 (AAPL) — 검색 5회 · 페이지 2개 읽음</summary>");
    expect(report).toContain("<summary>미국 주식 시장 전체 — 검색 5회");
    // 메모 안의 소제목은 리포트 제목과 섞이지 않게 내려 쓴다
    expect(report).toContain("##### 최근 사건");
    expect(report).toContain("AAPL 기사 — <https://example.com/AAPL>");
  });

  it("조사 일부가 실패하면 실패한 종목을 AI 와 리포트에 알리고 판단은 계속한다", async () => {
    const t = await setup({ researcher: new FakeResearcher("partial") });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");

    const input = t.analyst.inputs[0]!;
    expect(input.research?.memos.map((m) => m.subject)).toEqual(["AAPL", MARKET_SUBJECT]);
    expect(input.research?.issues).toEqual([{ subject: "MSFT", error: "Claude API 사용 한도에 걸렸어요." }]);
    expect(buildUserMessage(input)).toContain("research_issues");

    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("- AI 웹 조사: 2건 (실패 1건)");
    expect(report).toContain("웹 조사 1건이 실패했어요: MSFT (Claude API 사용 한도에 걸렸어요.)");
    expect(report).toContain("- 마이크로소프트 (MSFT): 조사하지 못했어요");
  });

  it("조사가 통째로 실패해도 가진 자료만으로 판단한다", async () => {
    const t = await setup({ researcher: new FakeResearcher(new Error("연결이 끊겼어요")) });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    expect(t.analyst.inputs[0]!.research).toBeNull();
    expect(buildUserMessage(t.analyst.inputs[0]!)).not.toContain("<web_research>");
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("웹 조사를 하지 못했어요: 연결이 끊겼어요");
    expect(report).not.toContain("## AI 웹 조사 메모");
  });

  it("시장 전체 조사는 끌 수 있다. 판단하지 않는 날에는 조사도 하지 않는다", async () => {
    const researcher = new FakeResearcher();
    const t = await setup({ researcher, strategy: { ai: { research: { market: false } } } });
    await runCycle(t.strategy, t.deps, { live: false });
    expect(researcher.calls[0]!.map((s) => s.subject)).toEqual(["AAPL", "MSFT"]);

    // 다음 날: 주기가 안 돼서 쉰다 (조사 비용도 안 든다)
    t.clock.now = new Date(TUE_0035.getTime() + DAY);
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("SKIPPED");
    expect(researcher.calls).toHaveLength(1);
  });

  it("AI 판단이 실패해도 조사에 쓴 비용은 합계에 남는다", async () => {
    const t = await setup({ researcher: new FakeResearcher() });
    t.analyst.next = new Error("AI 가 답하지 않았어요");
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("AI_FAILED");
    expect((await loadState(t.paths.state)).aiSpend?.[spendMonth(TUE_0035)]).toBeCloseTo(1.23, 6);
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("이번 달 AI 비용: 약 $1.23");
    expect(report).toContain("## AI 웹 조사 메모");
  });
});

describe("나눠 사기", () => {
  it("한 번 판단에 종목당 정해진 폭까지만 올리고, AI 가 원한 비중을 다음 판단에 알린다", async () => {
    const t = await setup({ strategy: { maxBuyStepPerDecision: 0.15 } });
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");

    // AI 는 40%씩 원했지만 이번엔 15%씩만 산다
    expect(t.analyst.inputs[0]!.constraints.maxBuyStep).toBe(0.15);
    expect(t.broker.orders).toEqual([
      expect.objectContaining({ symbol: "AAPL", side: "BUY", orderAmount: "15.00" }),
      expect.objectContaining({ symbol: "MSFT", side: "BUY", orderAmount: "15.00" }),
    ]);
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("AAPL 은(는) 나눠 사요: 목표 0.4 중 이번엔 0.15 까지만 올려요");

    const state = await loadState(t.paths.state);
    expect(state.live?.lastDecision?.positions).toEqual([
      expect.objectContaining({ symbol: "AAPL", target_weight: 0.15, ai_weight: 0.4 }),
      expect.objectContaining({ symbol: "MSFT", target_weight: 0.15, ai_weight: 0.4 }),
    ]);

    // 일주일 뒤 같은 판단: 지금 비중(약 15%)에서 다시 15%p 를 더 산다
    t.clock.now = new Date(TUE_0035.getTime() + 7 * DAY);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    expect(t.analyst.inputs[1]!.previous?.positions[0]).toMatchObject({ symbol: "AAPL", target_weight: 0.15, ai_weight: 0.4 });
    expect(t.broker.orders).toHaveLength(4);
    const again = t.broker.orders.slice(2).map((o) => ("orderAmount" in o ? Number(o.orderAmount) : 0));
    for (const amount of again) {
      expect(amount).toBeGreaterThan(14);
      expect(amount).toBeLessThan(16);
    }
  });

  it("계좌가 작아서 정해진 폭이 최소 주문 금액에 못 미치면, 최소 주문 금액만큼은 살 수 있게 한다", async () => {
    // 쓸 수 있는 돈 $9.99, 한 번에 5%p → $0.50 라서 그대로면 미국 최소 주문($1)에 걸려 아무것도 못 산다
    const t = await setup({ buyingPower: 9.99, strategy: { maxBuyStepPerDecision: 0.05, minTradeAmount: 1 } });
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");
    const step = t.analyst.inputs[0]!.constraints.maxBuyStep!;
    expect(step).toBeCloseTo(1.1 / 9.99, 6);
    expect(t.broker.orders).toHaveLength(2);
    for (const o of t.broker.orders) {
      const amount = "orderAmount" in o ? Number(o.orderAmount) : 0;
      expect(amount).toBeGreaterThanOrEqual(1);
      expect(amount).toBeLessThan(1.2);
    }
  });

  it("나눠 사기를 끄면(1) 한 번에 목표 비중까지 산다", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.analyst.inputs[0]!.constraints.maxBuyStep).toBeUndefined();
    expect(t.broker.orders.map((o) => ("orderAmount" in o ? o.orderAmount : null))).toEqual(["40.00", "40.00"]);
  });
});

describe("변동성 상한", () => {
  // 하루씩 번갈아 8% 출렁이는 종목: 연 변동성이 아주 커서 변동성 상한이 낮게 잡힌다
  const wild = { symbol: "WILD", name: "출렁전자", price: 100, currency: "USD" as const, noise: 0.08 };

  async function holdThenReview(sellOnVolatilityCap: boolean) {
    const t = await setup({ strategy: { universe: ["AAPL", "WILD"], sellOnVolatilityCap, maxRiskPerStock: 0 } });
    t.broker.stocks.set("WILD", wild);
    t.analyst.next = decision([["WILD", 0.3]]);
    // 처음엔 변동성 상한 없이(maxRiskPerStock 0) 30% 를 산다
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.broker.orders).toHaveLength(1);

    // 일주일 뒤 변동성 상한을 켜고 다시 판단한다. AI 는 40% 로 더 늘리고 싶어 한다.
    t.clock.now = new Date(TUE_0035.getTime() + 7 * DAY);
    t.analyst.next = decision([["WILD", 0.4]]);
    const strategy = testStrategy({
      market: "US",
      budget: 100,
      universe: ["AAPL", "WILD"],
      maxOrderAmount: 50,
      minTradeAmount: 5,
      sellOnVolatilityCap,
      maxRiskPerStock: 0.15,
    });
    const out = await runCycle(strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");
    const cap = t.analyst.inputs[1]!.constraints.maxWeightBySymbol!.WILD!;
    expect(cap).toBeLessThan(0.3);
    return { t, out, cap };
  }

  it("sellOnVolatilityCap 이 false 면 상한을 넘은 보유 종목을 팔지 않고, 더 사지만 않는다", async () => {
    const { t, out } = await holdThenReview(false);
    expect(t.broker.orders).toHaveLength(1); // 추가 주문 없음
    expect(t.analyst.inputs[1]!.constraints.sellOnVolatilityCap).toBe(false);
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("이미 넘어서 더 사지 않아요");
  });

  it("sellOnVolatilityCap 이 true 면 상한까지 줄인다 (예전 방식)", async () => {
    const { t } = await holdThenReview(true);
    expect(t.broker.orders).toHaveLength(2);
    expect(t.broker.orders[1]).toMatchObject({ symbol: "WILD", side: "SELL" });
  });
});

describe("지난 판단 복기", () => {
  it("판단할 때마다 그때의 비중·가격·기준 지수·기대 수익률을 남기고, 다음 판단 때 그 뒤 성과를 AI 에게 알린다", async () => {
    const t = await setup();
    const withScenarios = decision([["AAPL", 0.4], ["MSFT", 0.3]]);
    withScenarios.positions[0]!.scenarios = [
      { case: "bull", probability: 0.25, price_in_3y: 500, story: "잘 풀려요" },
      { case: "base", probability: 0.5, price_in_3y: 300, story: "그럭저럭이에요" },
      { case: "bear", probability: 0.25, price_in_3y: 100, story: "안 풀려요" },
    ];
    withScenarios.positions[0]!.sell_triggers = ["서비스 매출 성장률이 두 분기 연속 5% 아래로 내려가면 줄여요"];
    withScenarios.positions[0]!.watch = ["다음 분기 아이폰 판매량"];
    t.analyst.next = withScenarios;

    const first = await runCycle(t.strategy, t.deps, { live: true });
    expect(first.status).toBe("DONE");
    expect(t.analyst.inputs[0]!.trackRecord).toBeNull();

    let state = await loadState(t.paths.state);
    expect(state.live?.history).toEqual([
      {
        at: TUE_0035.toISOString(),
        reason: expect.any(String),
        equity: 100,
        weights: { AAPL: 0.4, MSFT: 0.3 },
        prices: { AAPL: 250, MSFT: 400 },
        benchmark: { symbol: "SPY", price: 650 },
        summary: "테스트용 결정이에요.",
        // (0.25×500 + 0.5×300 + 0.25×100) ÷ 250 − 1 = +20%
        expected3y: { AAPL: 0.2 },
        aiWeights: { AAPL: 0.4, MSFT: 0.3 },
        // 가짜 일봉은 SPY 와 같은 방향으로 움직여서 종목 베타가 1 이다: 판단 전 0 (현금뿐) → 목표 0.4 + 0.3
        beta: { now: 0, target: 0.7 },
      },
    ]);
    expect(state.live?.lastDecision?.positions[0]).toMatchObject({
      symbol: "AAPL",
      sell_triggers: ["서비스 매출 성장률이 두 분기 연속 5% 아래로 내려가면 줄여요"],
      watch: ["다음 분기 아이폰 판매량"],
    });
    const report1 = await readFile(first.reportPath!, "utf8");
    expect(report1).toContain("- 3년 뒤 시나리오 (AI 추정):");
    expect(report1).toContain("강세 · 확률 25% · $500.00 (지금보다 +100.0%) — 잘 풀려요");
    expect(report1).toContain("확률로 가중한 기대값 (코드 계산): $300.00 · 3년 +20.0% · 연 +6.3%");
    expect(report1).toContain("이렇게 되면 줄이거나 팔아요");
    expect(report1).toContain("다음 판단까지 지켜볼 것");
    expect(report1).not.toContain("## 지난 판단 복기");

    // 40일 뒤: 애플 +10%, 마이크로소프트 −10%, SPY +2%
    t.clock.now = new Date(TUE_0035.getTime() + 40 * DAY);
    t.broker.setPrice("AAPL", 275);
    t.broker.setPrice("MSFT", 360);
    t.broker.setPrice("SPY", 663);
    t.analyst.next = decision([["AAPL", 0.4], ["MSFT", 0.3]]);
    const second = await runCycle(t.strategy, t.deps, { live: true });
    expect(second.status).toBe("DONE");

    const track = t.analyst.inputs[1]!.trackRecord!;
    expect(track).toMatchObject({ totalDecisions: 1, benchmark: "SPY" });
    expect(track.decisions[0]).toMatchObject({ daysAgo: 40, benchmarkReturn: 0.02 });
    expect(track.decisions[0]!.portfolioReturn).toBeCloseTo(0.4 * 0.1 + 0.3 * -0.1, 4);
    expect(track.decisions[0]!.stocks.find((s) => s.symbol === "AAPL")).toMatchObject({
      weight: 0.4,
      priceThen: 250,
      returnSince: 0.1,
      excessReturn: 0.08,
      expected3yThen: 0.2,
    });
    // 처음 담은 두 종목 가운데 애플만 SPY 를 이겼다
    expect(track.scorecard).toEqual({ minDays: 30, adds: 2, addsBeat: 1, cuts: 0, cutsLagged: 0, passes: 0, passesBeat: 0 });

    const message = buildUserMessage(t.analyst.inputs[1]!);
    expect(message).toContain("<track_record>");
    expect(message).toContain('"sell_triggers"');

    const report2 = await readFile(second.reportPath!, "utf8");
    expect(report2).toContain("## 지난 판단 복기 (코드 계산)");
    expect(report2).toContain("| 2026-12-08 (40일 전) | +1.0% | +2.0% | -1.0% |");
    expect(report2).toContain("비중을 올린 2번 중 1번은 그 뒤 SPY 보다 많이 올랐고");

    // 성적표: 첫 판단에 SPY 를 $650 에 다 산 가상 계좌는 $663 에서 +2.0%
    expect(report1).toContain("이번 판단부터 기록을 시작했어요");
    expect(report2).toContain("## 성적표 (가상 계좌와 비교, 코드 계산)");
    expect(report2).toContain("| SPY 그대로 들고 있기 | +2.0% |");
    expect(t.notices.at(-1)!.html).toContain("<b>성적</b>");

    state = await loadState(t.paths.state);
    expect(state.live?.history).toHaveLength(2);
    expect(state.live?.shadow?.decisions).toBe(2);
  });

  it("주문을 내지 않는 실행(실전 스위치 꺼짐)의 기록은 실전 기록과 섞이지 않는다", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: false });
    const state = await loadState(t.paths.state);
    expect(state.dry?.history).toHaveLength(1);
    expect(state.live).toBeUndefined();
    // 주문을 내지 않으면 봇 쪽이 움직이지 않아 성적표는 만들지 않는다
    expect(state.dry?.shadow).toBeUndefined();
  });
});

describe("칼날 거르기 (기록만)", () => {
  it("시장 몫을 빼고도 크게 빠진 종목을 매겨 판단 기록과 리포트에 남기지만, 주문은 그대로 낸다", async () => {
    const t = await setup();
    // 마이크로소프트만 한 달 새 크게 내려왔다. SPY 와 같은 날 같은 폭으로 출렁여서 베타는 1 가까이 나온다
    Object.assign(t.broker.stocks.get("MSFT")!, { dailyDrift: -0.01, noise: 0.02 });
    Object.assign(t.broker.stocks.get("SPY")!, { noise: 0.02 });
    t.analyst.next = decision([["AAPL", 0.3], ["MSFT", 0.3]]);
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");

    const state = await loadState(t.paths.state);
    const gate = state.live!.history![0]!.gate!;
    expect(Object.keys(gate)).toEqual(["MSFT"]);
    // 추정치·재무 자료가 없는 가짜 종목이라 '평소대로'로 매기고, 막았을 비중도 없다
    expect(gate.MSFT).toMatchObject({ mode: "normal", wouldBlock: 0 });
    expect(gate.MSFT!.m1!).toBeLessThan(-0.15);
    expect(gate.MSFT!.raised).toBeGreaterThan(0);
    // 기록만 하므로 마이크로소프트도 산다
    expect(t.broker.orders.some((o) => o.symbol === "MSFT" && o.side === "BUY")).toBe(true);
    // AI 에게는 넘기지 않는다
    expect(buildUserMessage(t.analyst.inputs[0]!)).not.toContain("칼날");
    const text = await readFile(out.reportPath!, "utf8");
    expect(text).toContain("## 칼날 거르기 (기록만, 아직 매매에 쓰지 않아요)");
    expect(text).toMatch(/\| 마이크로소프트 \(MSFT\) \| 평소대로 \|/);
  });
});

describe("Alpha Vantage 자료 받는 순서", () => {
  it("종목별이 아니라 자료 종류별로 받는다: 추정치 → 실적 설명회 원문 → 기관 보유. ETF 는 건너뛴다", async () => {
    const av = new FakeAlphaVantage();
    const t = await setup({ alphaVantage: av, strategy: { universe: ["AAPL", "QQQ", "MSFT"] } });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");

    // 실적 자료가 없으면 달력 기준으로 가장 최근에 끝난 분기부터 물어본다. 원문은 넉넉한 길이로 받는다
    expect(av.calls).toEqual([
      "estimates:AAPL",
      "estimates:MSFT",
      "transcript:AAPL:2026Q3,2026Q2,2026Q1:80000",
      "transcript:MSFT:2026Q3,2026Q2,2026Q1:80000",
      "holdings:AAPL",
      "holdings:MSFT",
    ]);
    const dossiers = t.analyst.inputs[0]!.dossiers;
    const aapl = dossiers.find((d) => d.symbol === "AAPL")!;
    expect(aapl.us?.estimates).toEqual({ asOf: "2026-12-07", periods: [] });
    expect(aapl.us?.transcript?.quarter).toBe("2026Q3");
    expect(aapl.us?.holdings?.asOf).toBe("2026-09-30");
    expect(dossiers.find((d) => d.symbol === "QQQ")!.us).toMatchObject({ estimates: null, transcript: null, holdings: null });

    const message = buildUserMessage(t.analyst.inputs[0]!);
    expect(message).toContain('"earnings_call"');
    expect(message).toContain("Thank you for joining us.");
    expect(message).toContain('"institutional_holdings"');
  });

  it("하루 요청이 모자라면 추정치부터 채우고, 못 받은 자료는 종목별로 알린다", async () => {
    const av = new FakeAlphaVantage(3);
    const t = await setup({ alphaVantage: av });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");

    expect(av.calls).toEqual(["estimates:AAPL", "estimates:MSFT", "transcript:AAPL:2026Q3,2026Q2,2026Q1:80000"]);
    const dossiers = t.analyst.inputs[0]!.dossiers;
    const aapl = dossiers.find((d) => d.symbol === "AAPL")!;
    const msft = dossiers.find((d) => d.symbol === "MSFT")!;
    // 두 종목 모두 추정치는 받았다
    expect(aapl.us?.estimates).not.toBeNull();
    expect(msft.us?.estimates).not.toBeNull();
    expect(aapl.us?.transcript).not.toBeNull();
    expect(msft.us?.transcript).toBeNull();
    // (이 테스트는 Finnhub·SEC 없이 돌려서 그 안내도 함께 적힌다. Alpha Vantage 쪽만 본다.)
    const avIssues = (issues: string[]) => issues.filter((x) => x.includes("Alpha Vantage"));
    expect(avIssues(aapl.dataIssues)).toEqual(["기관 보유 현황(Alpha Vantage) 실패: 오늘 쓸 수 있는 Alpha Vantage 요청을 다 썼어요. 내일 다시 받아요"]);
    expect(avIssues(msft.dataIssues)).toEqual([
      "실적 설명회 원문(Alpha Vantage) 실패: 오늘 쓸 수 있는 Alpha Vantage 요청을 다 썼어요. 내일 다시 받아요",
      "기관 보유 현황(Alpha Vantage) 실패: 오늘 쓸 수 있는 Alpha Vantage 요청을 다 썼어요. 내일 다시 받아요",
    ]);
  });
});

describe("시장 국면", () => {
  it("기준 지수(SPY)가 200일선 위면 상승장으로 매겨 AI 와 리포트에 알리고, 나눠 사기 폭은 그대로 둔다", async () => {
    const t = await setup({ strategy: { maxBuyStepPerDecision: 0.3 } });
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    const input = t.analyst.inputs[0]!;
    expect(input.regime).toMatchObject({ kind: "bull", label: "상승장", benchmark: "SPY" });
    expect(input.regimeNote).toBeNull();
    expect(input.constraints.maxBuyStep).toBe(0.3);
    const message = buildUserMessage(input);
    expect(message).toContain("<market_regime>");
    expect(message).toContain('"kind":"bull"');
    expect(message).not.toContain("code_adjustment");
    const out = await readFile((await loadState(t.paths.state)).live!.lastReport!, "utf8");
    expect(out).toContain("- 시장 국면: **상승장** — SPY 가 200일선보다");
  });

  it("하락장이면 코드가 나눠 사기 폭을 줄이고(기본 절반), 그 사실을 AI 와 리포트에 알린다", async () => {
    // SPY 가 하루에 0.2%씩 내려와서 200일선보다 한참 아래다
    const t = await setup({ spyDrift: -0.002, strategy: { maxBuyStepPerDecision: 0.3 } });
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");
    const input = t.analyst.inputs[0]!;
    expect(input.regime?.kind).toBe("bear");
    expect(input.constraints.maxBuyStep).toBeCloseTo(0.15, 6);
    expect(input.regimeNote).toBe("하락장이라 나눠 사기 폭을 30%p 에서 15%p 로 줄였어요");
    expect(buildUserMessage(input)).toContain('"code_adjustment":"하락장이라 나눠 사기 폭을 30%p 에서 15%p 로 줄였어요"');
    // AI 는 40%씩 원했지만 하락장이라 이번엔 15%씩만 산다
    expect(t.broker.orders.map((o) => ("orderAmount" in o ? o.orderAmount : null))).toEqual(["15.00", "15.00"]);
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("- 시장 국면: **하락장**");
    expect(report).toContain("  - 하락장이라 나눠 사기 폭을 30%p 에서 15%p 로 줄였어요");
  });

  it("bearMarketBuyStepFactor 가 1 이면 하락장에서도 나눠 사기 폭을 그대로 둔다", async () => {
    const t = await setup({ spyDrift: -0.002, strategy: { maxBuyStepPerDecision: 0.3, bearMarketBuyStepFactor: 1 } });
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.analyst.inputs[0]!.regime?.kind).toBe("bear");
    expect(t.analyst.inputs[0]!.constraints.maxBuyStep).toBe(0.3);
    expect(t.analyst.inputs[0]!.regimeNote).toBeNull();
  });
});

describe("반성 메모", () => {
  it("매니저가 정리한 교훈을 남겨 다음 판단 때 건네고, 리포트에도 싣는다", async () => {
    const t = await setup();
    const first = decision([["AAPL", 0.4], ["MSFT", 0.4]]);
    first.lessons = ["선행 신호가 좋아지는데 실적만 기다리면 늦어요 → 작게라도 먼저 사요 (12/8 첫 판단)"];
    t.analyst.next = first;
    const out1 = await runCycle(t.strategy, t.deps, { live: true });
    expect(out1.status).toBe("DONE");
    expect(t.analyst.inputs[0]!.lessons).toBeNull();
    expect(buildUserMessage(t.analyst.inputs[0]!)).not.toContain("<past_lessons");

    let state = await loadState(t.paths.state);
    expect(state.live?.lessons).toEqual({ updatedAt: TUE_0035.toISOString(), items: first.lessons });
    const report1 = await readFile(out1.reportPath!, "utf8");
    expect(report1).toContain("**AI 가 스스로 정리한 교훈** (다음 판단 때 다시 봐요)");
    expect(report1).toContain("- 선행 신호가 좋아지는데 실적만 기다리면 늦어요");

    // 일주일 뒤: 지난 교훈을 받고, 이번엔 새로 정리한 게 없어서(빈 목록) 지난 교훈을 그대로 둔다
    t.clock.now = new Date(TUE_0035.getTime() + 7 * DAY);
    t.analyst.next = decision([["AAPL", 0.4], ["MSFT", 0.4]]);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    const input2 = t.analyst.inputs[1]!;
    expect(input2.lessons?.items).toEqual(first.lessons);
    const message = buildUserMessage(input2);
    expect(message).toContain('<past_lessons updated_at="2026-12-08 00:35">');
    expect(message).toContain("실적만 기다리면 늦어요");
    state = await loadState(t.paths.state);
    expect(state.live?.lessons?.items).toEqual(first.lessons);
    // 실전과 시험 실행의 교훈은 따로 둔다
    expect(state.dry?.lessons).toBeUndefined();
  });
});
