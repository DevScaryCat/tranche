import { describe, expect, it } from "vitest";
import { planOrders, type PlanInput } from "../src/engine/rebalance";

const kr: PlanInput = {
  market: "KR",
  positions: [],
  prices: new Map([
    ["111111", 20_000],
    ["222222", 60_000],
  ]),
  weights: new Map(),
  botCash: 100_000,
  buyBlocked: new Set(),
  maxOrderAmount: 50_000,
  minTradeAmount: 5_000,
  maxOrdersPerRun: 6,
  rebalanceThreshold: 0.05,
};

describe("planOrders (국내)", () => {
  it("목표 금액 안에서 1주 단위로 사고, 1주가 목표보다 비싸면 건너뛰어요", () => {
    const plan = planOrders({ ...kr, weights: new Map([["111111", 0.4], ["222222", 0.4]]) });
    expect(plan.orders).toEqual([expect.objectContaining({ symbol: "111111", side: "BUY", quantity: 2, estValue: 40_000 })]);
    expect(plan.skipped).toEqual([expect.objectContaining({ symbol: "222222" })]);
    expect(plan.sleeveEquity).toBe(100_000);
  });

  it("수수료 때문에 목표가 1주 가격에 살짝 못 미치면 1주를 사요 (현금·한도 안에서만)", () => {
    const prices = new Map([["111111", 30_000]]);
    const nearly = planOrders({ ...kr, prices, botCash: 99_994, weights: new Map([["111111", 0.3]]) });
    expect(nearly.orders).toEqual([expect.objectContaining({ quantity: 1, estValue: 30_000 })]);
    const short = planOrders({ ...kr, prices, botCash: 29_990, weights: new Map([["111111", 1]]) });
    expect(short.orders).toEqual([]);
    const capped = planOrders({ ...kr, prices, botCash: 99_994, maxOrderAmount: 29_999, weights: new Map([["111111", 0.3]]) });
    expect(capped.orders).toEqual([]);
  });

  it("1회 주문 한도를 넘지 않아요", () => {
    const plan = planOrders({ ...kr, weights: new Map([["111111", 0.9]]) });
    expect(plan.orders[0]).toMatchObject({ quantity: 2, estValue: 40_000 });
  });

  it("목표 비중이 0 이면 봇 보유분을 전부 팔아요", () => {
    const plan = planOrders({ ...kr, positions: [{ symbol: "111111", quantity: 3 }], weights: new Map([["111111", 0]]) });
    expect(plan.orders).toEqual([expect.objectContaining({ symbol: "111111", side: "SELL", quantity: 3, fullExit: true })]);
  });

  it("차이가 기준보다 작으면 주문하지 않아요 (잦은 매매 방지)", () => {
    const plan = planOrders({
      ...kr,
      positions: [{ symbol: "111111", quantity: 2 }],
      botCash: 60_000,
      weights: new Map([["111111", 0.42]]),
    });
    expect(plan.orders).toEqual([]);
  });

  it("비중을 줄일 땐 필요한 만큼만 팔아요", () => {
    const plan = planOrders({
      ...kr,
      positions: [{ symbol: "111111", quantity: 4 }],
      botCash: 20_000,
      weights: new Map([["111111", 0.4]]),
    });
    expect(plan.orders).toEqual([expect.objectContaining({ side: "SELL", quantity: 2, fullExit: false })]);
  });

  it("매수 제한 종목은 사지 않아요", () => {
    const plan = planOrders({ ...kr, weights: new Map([["111111", 0.4]]), buyBlocked: new Set(["111111"]) });
    expect(plan.orders).toEqual([]);
    expect(plan.skipped[0]?.reason).toContain("매수 제한");
  });

  it("판 돈으로 살 수 있고, 매도가 먼저 와요", () => {
    const plan = planOrders({
      ...kr,
      positions: [{ symbol: "222222", quantity: 1 }],
      botCash: 0,
      weights: new Map([["222222", 0], ["111111", 0.5]]),
    });
    expect(plan.orders.map((o) => `${o.side}:${o.symbol}:${o.quantity}`)).toEqual(["SELL:222222:1", "BUY:111111:1"]);
  });

  it("한 번에 낼 주문 수를 넘으면 큰 것부터 하고 나머지는 미뤄요", () => {
    const plan = planOrders({
      ...kr,
      positions: [
        { symbol: "111111", quantity: 1 },
        { symbol: "222222", quantity: 1 },
      ],
      botCash: 0,
      weights: new Map([["111111", 0], ["222222", 0]]),
      maxOrdersPerRun: 1,
    });
    expect(plan.orders.map((o) => o.symbol)).toEqual(["222222"]);
    expect(plan.skipped.map((s) => s.symbol)).toEqual(["111111"]);
  });

  it("현재가가 없으면 건너뛰어요", () => {
    const plan = planOrders({ ...kr, prices: new Map(), weights: new Map([["111111", 0.4]]) });
    expect(plan.orders).toEqual([]);
    expect(plan.skipped[0]?.reason).toContain("현재가");
  });
});

describe("planOrders (미국)", () => {
  const us: PlanInput = {
    ...kr,
    market: "US",
    prices: new Map([["AAA", 200]]),
    botCash: 100,
    maxOrderAmount: 100,
    minTradeAmount: 1,
  };

  it("금액(달러)으로 사요", () => {
    const plan = planOrders({ ...us, weights: new Map([["AAA", 0.5]]) });
    expect(plan.orders).toEqual([expect.objectContaining({ side: "BUY", amount: 50, quantity: null })]);
  });

  it("소수 수량으로 팔아요", () => {
    const plan = planOrders({ ...us, positions: [{ symbol: "AAA", quantity: 0.5 }], botCash: 0, weights: new Map([["AAA", 0.2]]) });
    expect(plan.orders).toEqual([expect.objectContaining({ side: "SELL", quantity: 0.4 })]);
  });
});
