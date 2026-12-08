import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { AnalystError } from "../src/ai/analyst";
import type { Notice } from "../src/notify";
import { runCycle, type RunDeps } from "../src/run";
import { Ledger, loadState, saveState } from "../src/state";
import { decision, FakeAnalyst, FakeBroker, testStrategy, tempPaths } from "./fakes";

const MON_1005 = new Date("2026-12-07T10:05:00+09:00");
const MIN = 60_000;
const DAY = 86_400_000;

async function setup(opts: { decision?: ConstructorParameters<typeof FakeAnalyst>[0] } = {}) {
  const paths = await tempPaths();
  const clock = { now: MON_1005 };
  const broker = new FakeBroker(() => clock.now, [
    { symbol: "111111", name: "가나전자", price: 20_000 },
    { symbol: "222222", name: "다라바이오", price: 30_000 },
  ]);
  const analyst = new FakeAnalyst(opts.decision ?? decision([["111111", 0.4], ["222222", 0.3]]));
  const notices: Notice[] = [];
  const deps: RunDeps = {
    broker,
    analyst,
    news: null,
    dart: null,
    paths,
    notify: async (n) => {
      notices.push(n);
    },
    now: () => clock.now,
    sleep: async () => {},
    log: () => {},
    pollIntervalMs: 0,
  };
  return { paths, clock, broker, analyst, notices, deps, strategy: testStrategy() };
}

describe("runCycle", () => {
  it("실전 스위치가 꺼져 있으면 판단·계획·리포트까지만 하고 주문은 안 내요", async () => {
    const t = await setup();
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    expect(t.broker.orders).toEqual([]);
    expect(t.broker.calls.some((c) => c.startsWith("createOrder"))).toBe(false);

    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("실전 스위치 꺼짐");
    expect(report).toContain("가나전자 (111111)");
    expect(report).toContain("2주");
    const state = await loadState(t.paths.state);
    expect(state.dry?.lastDecisionAt).toBe(MON_1005.toISOString());
    expect(state.live).toBeUndefined();
    expect(t.notices[0]?.title).toMatch(/^\[실전 스위치 꺼짐\]/);
  });

  it("실전이면 계획대로 주문하고 장부에 남겨요", async () => {
    const t = await setup();
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");
    expect(t.broker.orders).toEqual([
      expect.objectContaining({ symbol: "111111", side: "BUY", orderType: "LIMIT", price: "20000", quantity: "2", timeInForce: "DAY" }),
      expect.objectContaining({ symbol: "222222", side: "BUY", orderType: "LIMIT", price: "30000", quantity: "1", timeInForce: "DAY" }),
    ]);
    for (const o of t.broker.orders) {
      expect(o.clientOrderId).toMatch(/^ab-202612071005-[0-9a-f]{6}-\d+$/);
      expect(o.clientOrderId.length).toBeLessThanOrEqual(36);
    }
    const ledger = await Ledger.load(t.paths.ledger);
    expect(ledger.entries.map((e) => e.status)).toEqual(["FILLED", "FILLED"]);
    expect(ledger.holdings("KR").get("111111")?.quantity).toBe(2);
    expect((await loadState(t.paths.state)).live?.lastDecisionAt).toBe(MON_1005.toISOString());
  });

  it("리밸런싱 주기 전에는 AI 를 부르지 않고, 주기가 되면 이전 결정과 봇 보유를 넘겨요", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: true });
    t.clock.now = new Date(MON_1005.getTime() + DAY);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("SKIPPED");
    expect(t.analyst.inputs).toHaveLength(1);

    t.clock.now = new Date(MON_1005.getTime() + 7 * DAY);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    const input = t.analyst.inputs[1]!;
    expect(input.previous?.positions.map((p) => p.symbol)).toEqual(["111111", "222222"]);
    expect(input.portfolio.positions.map((p) => [p.symbol, p.quantity])).toEqual([
      ["111111", 2],
      ["222222", 1],
    ]);
    // 같은 결정이면 차이가 작아서 추가 주문이 없어요
    expect(t.broker.orders).toHaveLength(2);
  });

  it("장 시간이 아니면 아무것도 안 해요", async () => {
    const t = await setup();
    t.clock.now = new Date("2026-12-07T08:00:00+09:00");
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("SKIPPED");
    expect(out.reason).toContain("09:05");
    expect(t.analyst.inputs).toHaveLength(0);
  });

  it("실전 모드에서는 --anytime 을 거부해요", async () => {
    const t = await setup();
    await expect(runCycle(t.strategy, t.deps, { live: true, anytime: true })).rejects.toThrow(/anytime/);
  });

  it("멈춰 있으면 하루에 한 번만 알리고 아무것도 안 해요", async () => {
    const t = await setup();
    await saveState(t.paths.state, { halted: { reason: "테스트 멈춤", at: MON_1005.toISOString() } });
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("HALTED");
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("HALTED");
    expect(t.notices).toHaveLength(1);
    expect(t.analyst.inputs).toHaveLength(0);
  });

  it("STOP 파일이 있으면 쉬어요", async () => {
    const t = await setup();
    await writeFile(t.paths.stopFile, "");
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("SKIPPED");
    expect(t.broker.calls).toEqual([]);
  });

  it("사용자가 원래 가진 주식은 봇 몫으로 치지 않아요", async () => {
    const t = await setup({ decision: decision([["111111", 0], ["222222", 0]]) });
    t.broker.holdings.set("111111", 10);
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");
    expect(t.broker.orders).toEqual([]);
    expect(t.analyst.inputs[0]?.portfolio.positions).toEqual([]);
  });

  it("평가 금액이 손실 한도 아래로 내려가면 멈춰요", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: true }); // 111111 2주, 222222 1주 매수
    t.broker.setPrice("111111", 5_000);
    t.broker.setPrice("222222", 5_000);
    t.clock.now = new Date(MON_1005.getTime() + 7 * DAY);
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("HALTED");
    expect(out.reason).toContain("70%");
    expect((await loadState(t.paths.state)).halted?.reason).toContain("평가 금액");
    expect(t.analyst.inputs).toHaveLength(1);
    expect(t.notices.at(-1)?.level).toBe("error");
  });

  it("판단하는 날이 아니어도 손실 한도는 매번 확인해요 (AI 는 부르지 않아요)", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: true }); // 111111 2주, 222222 1주 매수
    t.broker.setPrice("111111", 5_000);
    t.broker.setPrice("222222", 5_000);
    t.clock.now = new Date(MON_1005.getTime() + DAY); // 다음 판단은 7일 뒤
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("HALTED");
    expect(out.reason).toContain("70%");
    expect(t.analyst.inputs).toHaveLength(1);
  });

  it("손실 한도 안쪽이면 판단하는 날이 아닐 땐 그냥 쉬어요", async () => {
    const t = await setup();
    await runCycle(t.strategy, t.deps, { live: true });
    t.clock.now = new Date(MON_1005.getTime() + DAY);
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("SKIPPED");
    expect(out.reason).toContain("리밸런싱 주기");
    expect(t.notices.filter((n) => n.level === "error")).toEqual([]);
  });

  it("응답이 끊겨 결과를 모르면 남은 주문을 멈추고, 다음 실행 때 주문 목록에서 찾아 이어가요", async () => {
    const t = await setup();
    t.broker.onCreate = (_req, n) => (n === 1 ? "lost" : "fill"); // 실제로는 체결됐는데 응답만 끊김
    const first = await runCycle(t.strategy, t.deps, { live: true });
    expect(first.status).toBe("DONE");
    expect(first.reason).toContain("확인하지 못했어요");
    expect(t.broker.orders).toHaveLength(1);
    let state = await loadState(t.paths.state);
    expect(state.live?.lastDecisionAt).toBeUndefined();
    expect(state.halted).toBeUndefined();
    expect(t.notices.at(-1)?.level).toBe("warn");

    t.clock.now = new Date(MON_1005.getTime() + 5 * MIN);
    const second = await runCycle(t.strategy, t.deps, { live: true });
    expect(second.status).toBe("DONE");
    const ledger = await Ledger.load(t.paths.ledger);
    expect(ledger.entries[0]).toMatchObject({ orderId: "ord-1", status: "FILLED", filledQuantity: 2 });
    // 이미 산 111111 은 다시 사지 않고, 못 낸 222222 만 사요
    expect(t.broker.orders.map((o) => o.symbol)).toEqual(["111111", "222222"]);
    state = await loadState(t.paths.state);
    expect(state.live?.lastDecisionAt).toBe(t.clock.now.toISOString());
  });

  it("접수 안 된 주문은 15분 뒤 '접수 안 됨'으로 정리하고 다시 판단해요", async () => {
    const t = await setup();
    t.broker.onCreate = (_req, n) => (n === 1 ? new TypeError("fetch failed") : "fill");
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.broker.orders).toHaveLength(1);

    t.clock.now = new Date(MON_1005.getTime() + 5 * MIN);
    const second = await runCycle(t.strategy, t.deps, { live: true });
    expect(second.status).toBe("SKIPPED");
    expect(second.reason).toContain("확인하는 중");

    t.clock.now = new Date(MON_1005.getTime() + 20 * MIN);
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    const ledger = await Ledger.load(t.paths.ledger);
    expect(ledger.entries[0]).toMatchObject({ status: "API_REJECTED", final: true, orderId: null });
    expect(t.broker.orders.map((o) => o.symbol)).toEqual(["111111", "111111", "222222"]);
    expect(ledger.holdings("KR").get("111111")?.quantity).toBe(2);
  });

  it("AI 가 실패하면 매매하지 않고 리포트·알림만 남겨요", async () => {
    const t = await setup({ decision: new AnalystError("AI 가 이번 요청에 답하지 않았어요(refusal).") });
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("AI_FAILED");
    expect(t.broker.orders).toEqual([]);
    expect(await readFile(out.reportPath!, "utf8")).toContain("AI 판단 실패");
    expect((await loadState(t.paths.state)).live?.lastDecisionAt).toBeUndefined();
    expect(t.notices.at(-1)?.level).toBe("error");
  });

  it("투자경고 종목은 AI 가 비중을 줘도 사지 않아요", async () => {
    const t = await setup();
    t.broker.stocks.get("222222")!.warnings = [
      { warningType: "INVESTMENT_WARNING", exchange: "KRX", startDate: "2026-12-01", endDate: null },
    ];
    await runCycle(t.strategy, t.deps, { live: true });
    expect(t.broker.orders.map((o) => o.symbol)).toEqual(["111111"]);
    expect(t.analyst.inputs[0]?.dossiers.find((d) => d.symbol === "222222")).toMatchObject({ buyBlocked: true });
  });

  it("후보 종목이 비어 있으면 쉬어요", async () => {
    const t = await setup();
    const out = await runCycle(testStrategy({ universe: [] }), t.deps, { live: true });
    expect(out).toMatchObject({ status: "SKIPPED" });
    expect(out.reason).toContain("universe");
  });
});
