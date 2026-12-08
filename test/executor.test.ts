import { describe, expect, it } from "vitest";
import { executePlan, type ExecuteOptions } from "../src/engine/executor";
import type { PlannedOrder } from "../src/engine/rebalance";
import { Ledger } from "../src/state";
import { TossApiError } from "../src/toss/client";
import { FakeBroker, tempPaths } from "./fakes";

const NOW = new Date("2026-12-07T10:05:00+09:00");

const order = (p: Partial<PlannedOrder> & Pick<PlannedOrder, "symbol" | "side">): PlannedOrder => ({
  quantity: 1,
  amount: null,
  estPrice: 20_000,
  estValue: 20_000,
  fullExit: false,
  reason: "테스트",
  ...p,
});

async function setup() {
  const broker = new FakeBroker(() => NOW, [
    { symbol: "111111", name: "가나", price: 20_000 },
    { symbol: "222222", name: "다라", price: 30_000 },
  ]);
  const ledger = await Ledger.load((await tempPaths()).ledger);
  const opts: ExecuteOptions = {
    live: true,
    market: "KR",
    runId: "202612071005-abc123",
    budget: 100_000,
    maxOrderAmount: 50_000,
    now: () => NOW,
    sleep: async () => {},
    pollIntervalMs: 0,
  };
  return { broker, ledger, opts };
}

describe("executePlan", () => {
  it("실전 스위치가 꺼져 있으면 증권사에 아무 요청도 안 보내요", async () => {
    const { broker, ledger, opts } = await setup();
    const r = await executePlan(broker, ledger, [order({ symbol: "111111", side: "BUY" })], { ...opts, live: false });
    expect(r.results[0]?.status).toBe("DRY_RUN");
    expect(broker.calls).toEqual([]);
    expect(ledger.entries).toEqual([]);
  });

  it("매도를 먼저 하고, 매수는 최우선 매도호가 지정가로 내요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.holdings.set("222222", 1);
    const r = await executePlan(
      broker,
      ledger,
      [order({ symbol: "111111", side: "BUY", quantity: 2 }), order({ symbol: "222222", side: "SELL", quantity: 1 })],
      opts,
    );
    expect(broker.orders.map((o) => `${o.side}:${o.symbol}`)).toEqual(["SELL:222222", "BUY:111111"]);
    expect(broker.orders[1]).toEqual({
      clientOrderId: "ab-202612071005-abc123-2",
      symbol: "111111",
      side: "BUY",
      orderType: "LIMIT",
      price: "20000",
      quantity: "2",
      timeInForce: "DAY",
    });
    expect(r.results.map((x) => x.status)).toEqual(["FILLED", "FILLED"]);
    expect(ledger.entries.map((e) => e.status)).toEqual(["FILLED", "FILLED"]);
  });

  it("매수 직전에 매수 가능 금액·남은 예산으로 수량을 다시 줄여요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.buyingPower = 45_000;
    await executePlan(broker, ledger, [order({ symbol: "111111", side: "BUY", quantity: 5 })], opts);
    expect(broker.orders[0]).toMatchObject({ quantity: "2" });
  });

  it("증권사가 거절(4xx)하면 그 주문만 실패로 두고 다음 주문을 계속해요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.onCreate = (_req, n) =>
      n === 1 ? new TossApiError(422, "stock-restricted", "해당 종목은 현재 주문이 제한되어 있습니다.") : "fill";
    const r = await executePlan(
      broker,
      ledger,
      [order({ symbol: "111111", side: "BUY" }), order({ symbol: "222222", side: "BUY", estPrice: 30_000 })],
      opts,
    );
    expect(r.haltReason).toBeUndefined();
    expect(r.results.map((x) => x.status)).toEqual(["FAILED", "FILLED"]);
    expect(ledger.entries[0]).toMatchObject({ status: "API_REJECTED", final: true });
  });

  it("주문 결과를 모르면(네트워크 오류) 남은 주문을 멈추고 장부에 기록해요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.onCreate = () => new TypeError("fetch failed");
    const r = await executePlan(
      broker,
      ledger,
      [order({ symbol: "111111", side: "BUY" }), order({ symbol: "222222", side: "BUY" })],
      opts,
    );
    expect(r.haltReason).toContain("확인하지 못했어요");
    expect(broker.orders).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ status: "UNKNOWN", orderId: null, final: false });
  });

  it("호가가 현재가보다 3% 넘게 불리하면 그 주문은 건너뛰어요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.holdings.set("222222", 1);
    const r = await executePlan(
      broker,
      ledger,
      [
        order({ symbol: "111111", side: "BUY", estPrice: 19_000 }),
        order({ symbol: "222222", side: "SELL", estPrice: 31_500 }),
      ],
      opts,
    );
    expect(broker.orders).toEqual([]);
    expect(r.results.map((x) => x.status)).toEqual(["SKIPPED", "SKIPPED"]);
    expect(r.results[0]?.detail).toContain("3%");
  });

  it("팔 수 있는 수량보다 많이 팔지 않아요", async () => {
    const { broker, ledger, opts } = await setup();
    broker.holdings.set("111111", 1);
    await executePlan(broker, ledger, [order({ symbol: "111111", side: "SELL", quantity: 3 })], opts);
    expect(broker.orders[0]).toMatchObject({ side: "SELL", quantity: "1", price: "20000", orderType: "LIMIT" });
  });

  it("미국 주식은 시장가 금액 매수·소수 수량 매도로 내요", async () => {
    const { ledger, opts } = await setup();
    const broker = new FakeBroker(() => NOW, [{ symbol: "AAA", name: "에이", price: 200, currency: "USD" }], { buyingPower: 100 });
    broker.holdings.set("AAA", 0.75);
    await executePlan(
      broker,
      ledger,
      [
        order({ symbol: "AAA", side: "SELL", quantity: 0.25, estPrice: 200, estValue: 50 }),
        order({ symbol: "AAA", side: "BUY", quantity: null, amount: 30.5, estPrice: 200, estValue: 30.5 }),
      ],
      { ...opts, market: "US", budget: 100, maxOrderAmount: 100 },
    );
    expect(broker.orders[0]).toMatchObject({ side: "SELL", orderType: "MARKET", quantity: "0.25" });
    expect(broker.orders[1]).toMatchObject({ side: "BUY", orderType: "MARKET", orderAmount: "30.50" });
  });
});
