import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { Analyst } from "../src/ai/analyst";
import type { Notice } from "../src/notify";
import { runCycle, type RunDeps } from "../src/run";
import { loadState, saveState } from "../src/state";
import { decision, FakeAnalyst, FakeBroker, testStrategy, tempPaths } from "./fakes";

const MON_1005 = new Date("2026-12-07T10:05:00+09:00");
const DAY = 86_400_000;

async function setup(opts: { strategy?: Record<string, unknown>; noise?: Record<string, number> } = {}) {
  const paths = await tempPaths();
  const clock = { now: MON_1005 };
  const broker = new FakeBroker(() => clock.now, [
    { symbol: "111111", name: "가나전자", price: 20_000, noise: opts.noise?.["111111"] },
    { symbol: "222222", name: "다라바이오", price: 30_000, noise: opts.noise?.["222222"] },
  ]);
  const analyst = new FakeAnalyst(decision([["111111", 0.4], ["222222", 0.3]]));
  const notices: Notice[] = [];
  const deps: RunDeps = {
    broker,
    analyst,
    news: null,
    dart: null,
    paths,
    notify: async (n) => void notices.push(n),
    now: () => clock.now,
    sleep: async () => {},
    log: () => {},
    pollIntervalMs: 0,
  };
  return { paths, clock, broker, analyst, notices, deps, strategy: testStrategy(opts.strategy) };
}

const day = (n: number) => new Date(MON_1005.getTime() + n * DAY);

describe("가격 조건으로 판단 앞당기기", () => {
  it("감시 가격 아래로 내려오면 주기 전이라도 바로 판단하고 알린다. 한 번 알린 뒤엔 다시 올라갔다 내려와야 또 판단한다", async () => {
    const t = await setup({ strategy: { priceAlerts: [{ symbol: "111111", below: 18_000 }] } });
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("DONE");
    expect(t.analyst.inputs[0]!.reviewReason).toBe("첫 판단");

    // -12.5%: 큰 변동 기준(15%)에는 못 미치지만 감시 가격 아래다
    t.broker.setPrice("111111", 17_500);
    t.clock.now = day(1);
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    expect(t.analyst.inputs).toHaveLength(2);
    expect(t.analyst.inputs[1]!.reviewReason).toBe("앞당긴 판단 — 111111 현재가 17,500원가 감시 가격 18,000원 이하예요");
    expect(t.notices.at(-1)!.title).toBe("[실전 스위치 꺼짐] 가격 조건으로 앞당긴 AI 리밸런싱 완료");
    expect(t.notices.at(-1)!.body).toContain("가격 조건: 111111 현재가 17,500원");
    expect(t.notices.at(-1)!.html).toContain(" · 앞당긴 판단\n");
    expect(t.notices.at(-1)!.html).toContain("<b>조건</b>  111111 현재가 17,500원가 감시 가격 18,000원 이하예요");
    expect(await readFile(out.reportPath!, "utf8")).toContain("- 판단 이유: 앞당긴 판단 — 111111");

    // 계속 아래에 있어도 다시 판단하지 않는다
    t.clock.now = day(2);
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("SKIPPED");

    // 감시 가격보다 3% 넘게 올라가면 다시 켜지고, 또 내려오면 다시 판단한다
    t.broker.setPrice("111111", 19_000);
    t.clock.now = day(3);
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("SKIPPED");
    expect((await loadState(t.paths.state)).dry?.alertsFired).toBeUndefined();
    t.broker.setPrice("111111", 17_000);
    t.clock.now = day(4);
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("DONE");
    expect(t.analyst.inputs).toHaveLength(3);
  });

  it("마지막 판단 때보다 크게(기본 15%) 움직인 후보가 있으면 다시 판단한다", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: false });
    const state = await loadState(t.paths.state);
    expect(state.dry?.lastDecision?.positions.map((p) => [p.symbol, p.price_at_decision])).toEqual([
      ["111111", 20_000],
      ["222222", 30_000],
    ]);

    t.broker.setPrice("222222", 24_000);
    t.clock.now = day(1);
    expect((await runCycle(t.strategy, t.deps, { live: false })).status).toBe("DONE");
    expect(t.analyst.inputs[1]!.reviewReason).toContain("222222 가 마지막 판단 때(30,000원)보다 -20.0% 움직였어요");
  });
});

describe("쓸 돈이 없을 때", () => {
  it("봇 보유도 현금도 없으면 AI 를 부르지 않고 하루 한 번만 알린다. 판단 주기는 그대로라 돈이 생기면 바로 판단한다", async () => {
    const t = await setup();
    t.broker.buyingPower = 0;
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("SKIPPED");
    expect(out.reason).toContain("쓸 수 있는 돈이 없어서 판단을 쉬어요 (매수 가능 금액 0원)");
    expect(t.analyst.inputs).toHaveLength(0);
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.notices.map((n) => n.title)).toEqual(["쓸 수 있는 돈이 없어요"]);

    t.broker.buyingPower = 100_000;
    t.clock.now = new Date(MON_1005.getTime() + 60_000);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    expect(t.broker.orders.length).toBeGreaterThan(0);
  });

  it("--force 로 직접 돌리면 판단은 해 보고, 리포트에 돈이 없어서 주문하지 않았다고 적는다", async () => {
    const t = await setup();
    t.broker.buyingPower = 0;
    const out = await runCycle(t.strategy, t.deps, { live: false, force: true });
    expect(out.status).toBe("DONE");
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("쓸 수 있는 현금이 없어서 주문하지 않았어요");
    expect(report).not.toContain("차이가 작아서");
    expect(t.notices.at(-1)!.body).toContain("주문 없음 (쓸 수 있는 현금이 없어요)");
  });
});

describe("AI 비용 한도", () => {
  it("이번 달 비용을 쌓고, 한도에 닿으면 AI 를 부르지 않고 한 번만 알린다", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: false });
    expect((await loadState(t.paths.state)).aiSpend).toEqual({ "2026-12": 0.14 });

    const state = await loadState(t.paths.state);
    state.aiSpend = { "2026-12": 95 };
    await saveState(t.paths.state, state);
    const before = t.notices.length;
    const out = await runCycle(t.strategy, t.deps, { live: false, force: true });
    expect(out.status).toBe("SKIPPED");
    expect(out.reason).toContain("AI 비용");
    expect(t.analyst.inputs).toHaveLength(1);
    expect(t.notices.slice(before).map((n) => n.title)).toEqual(["이번 달 AI 비용 한도에 닿았어요"]);

    await runCycle(t.strategy, t.deps, { live: false, force: true });
    expect(t.notices).toHaveLength(before + 1);
  });
});

describe("퀀트 지표·변동성 상한·투자자 메모", () => {
  it("변동성이 큰 종목은 AI 가 높게 잡아도 상한까지만 담고, 지표·메모·상한을 AI 에게 넘긴다", async () => {
    const t = await setup({
      noise: { "222222": 0.05 },
      strategy: { investorNotes: { "111111": "가격이 매력적이라고 봐요" } },
    });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");

    const input = t.analyst.inputs[0]!;
    const calm = input.dossiers.find((d) => d.symbol === "111111")!;
    const wild = input.dossiers.find((d) => d.symbol === "222222")!;
    expect(calm.investorNote).toBe("가격이 매력적이라고 봐요");
    expect(wild.investorNote).toBeNull();
    expect(calm.quant?.maxWeight).toBe(0.4);
    expect(wild.quant!.volatility).toBeGreaterThan(0.6);
    expect(wild.quant!.maxWeight).toBeLessThan(0.25);
    expect(input.constraints.maxWeightBySymbol).toEqual({ "111111": 0.4, "222222": wild.quant!.maxWeight });

    // AI 는 0.3 을 원했지만 변동성 상한까지만
    const state = await loadState(t.paths.state);
    const target = state.dry?.lastDecision?.positions.find((p) => p.symbol === "222222")?.target_weight;
    expect(target).toBeCloseTo(wild.quant!.maxWeight, 4);

    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("## 퀀트 지표 (코드 계산)");
    expect(report).toContain("변동성 기준 최대");
    expect(report).toContain("이번 달 AI 비용: 약 $0.14 / 한도 $90");
  });

  it("리포트에 강세·약세 측 제안과 캐시 사용량을 보여 준다", async () => {
    const t = await setup();
    const analyst: Analyst = {
      decide: async () => ({
        decision: decision([["111111", 0.3], ["222222", 0.1]]),
        model: "claude-fable-5-2",
        usage: { inputTokens: 3_000, outputTokens: 6_000, cacheReadTokens: 80_000, cacheWriteTokens: 40_000 },
        estimatedCostUsd: 0.68,
        fallbackUsed: false,
        calls: 3,
        debate: {
          bull: { ...decision([["111111", 0.4], ["222222", 0.4]]), summary: "강세 요약" },
          bear: { ...decision([["111111", 0.1], ["222222", 0]]), summary: "약세 요약" },
          notes: [],
        },
      }),
    };
    t.deps.analyst = analyst;
    const out = await runCycle(t.strategy, t.deps, { live: false });
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("강세·약세 토론 후 매니저 결정 (3번 호출)");
    expect(report).toContain("캐시 읽기 80,000 · 캐시 쓰기 40,000 별도");
    expect(report).toContain("**강세 측 주장** — 강세 요약");
    expect(report).toContain("| 종목 | 지금 | 목표 | AI 제안 | 강세 측 | 약세 측 | 확신 |");
    expect(report).toContain("| 가나전자 (111111) | 0.0% | 30.0% | 30.0% | 40.0% | 10.0% | 중간 |");
    expect(report).toContain("- 강세 측: 111111 는 실적이 안정적이에요");
    expect((await loadState(t.paths.state)).aiSpend?.["2026-12"]).toBe(0.68);
  });
});

describe("설정 검사", () => {
  it("투자자 메모·가격 감시 종목은 후보(universe)에 있어야 한다", () => {
    expect(() => testStrategy({ investorNotes: { "999999": "메모" } })).toThrow();
    expect(() => testStrategy({ priceAlerts: [{ symbol: "999999", below: 1 }] })).toThrow();
    expect(() =>
      testStrategy({
        priceAlerts: [
          { symbol: "111111", below: 1 },
          { symbol: "111111", below: 2 },
        ],
      }),
    ).toThrow();
    const s = testStrategy({ investorNotes: { "111111": " 메모 " } });
    expect(s.investorNotes).toEqual({ "111111": "메모" });
    expect(s).toMatchObject({ maxRiskPerStock: 0.15, reviewOnMove: 0.15, priceAlerts: [] });
    expect(s.ai).toMatchObject({ debate: true, monthlyBudgetUsd: 90 });
  });
});
