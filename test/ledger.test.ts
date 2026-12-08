import { describe, expect, it } from "vitest";
import { Ledger, type LedgerEntry } from "../src/state";
import type { OrderDetail } from "../src/toss/types";
import { FakeBroker, tempPaths } from "./fakes";

const T0 = new Date("2026-12-07T10:05:00+09:00");

function entry(p: Partial<LedgerEntry>): LedgerEntry {
  return {
    clientOrderId: `ab-${Math.random().toString(36).slice(2, 8)}`,
    orderId: null,
    runId: "r",
    market: "KR",
    symbol: "111111",
    side: "BUY",
    orderType: "LIMIT",
    price: 20_000,
    quantity: 2,
    orderAmount: null,
    createdAt: T0.toISOString(),
    status: "FILLED",
    final: true,
    filledQuantity: 0,
    filledAmount: 0,
    commission: 0,
    tax: 0,
    ...p,
  };
}

function detail(p: Partial<OrderDetail> & { orderId: string }): OrderDetail {
  return {
    symbol: "111111",
    side: "BUY",
    orderType: "LIMIT",
    timeInForce: "DAY",
    status: "FILLED",
    price: "20000",
    quantity: "2",
    orderAmount: null,
    currency: "KRW",
    orderedAt: T0.toISOString(),
    canceledAt: null,
    execution: {
      filledQuantity: "2",
      averageFilledPrice: "20000",
      filledAmount: "40000",
      commission: "6",
      tax: "0",
      filledAt: T0.toISOString(),
      settlementDate: null,
    },
    ...p,
  };
}

async function ledgerWith(entries: LedgerEntry[]): Promise<Ledger> {
  const ledger = await Ledger.load((await tempPaths()).ledger);
  for (const e of entries) await ledger.add(e);
  return ledger;
}

describe("Ledger", () => {
  it("평균단가법으로 보유 수량·원가와 순투입 금액을 계산한다", async () => {
    const ledger = await ledgerWith([
      entry({ filledQuantity: 3, filledAmount: 60_000, commission: 9 }),
      entry({ side: "SELL", filledQuantity: 1, filledAmount: 21_000, commission: 3, tax: 37, createdAt: "2026-12-08T01:00:00.000Z" }),
      entry({ market: "US", symbol: "AAA", filledQuantity: 1, filledAmount: 100 }),
    ]);
    const h = ledger.holdings("KR").get("111111")!;
    expect(h.quantity).toBe(2);
    expect(h.cost).toBeCloseTo((60_009 * 2) / 3, 6);
    expect(ledger.netInvested("KR")).toBeCloseTo(60_009 - (21_000 - 3 - 37), 6);
    expect(ledger.holdings("US").get("AAA")?.quantity).toBe(1);
  });

  it("체결 대기 주문의 최신 상태를 받아 온다", async () => {
    const broker = new FakeBroker(() => T0, []);
    broker.addDetail(detail({ orderId: "o1" }));
    const ledger = await ledgerWith([entry({ orderId: "o1", status: "PENDING", final: false })]);
    const r = await ledger.reconcile(broker, T0);
    expect(r).toEqual({ updated: 1, unresolved: [] });
    expect(ledger.entries[0]).toMatchObject({ status: "FILLED", final: true, filledQuantity: 2, filledAmount: 40_000 });
  });

  it("주문 번호를 못 받은 주문을 증권사 주문 목록에서 찾아 이어 붙인다", async () => {
    const broker = new FakeBroker(() => T0, []);
    broker.addDetail(detail({ orderId: "other", quantity: "5" }));
    broker.addDetail(detail({ orderId: "mine" }));
    const ledger = await ledgerWith([entry({ status: "UNKNOWN", final: false })]);
    const r = await ledger.reconcile(broker, new Date(T0.getTime() + 20 * 60_000));
    expect(r.unresolved).toEqual([]);
    expect(ledger.entries[0]).toMatchObject({ orderId: "mine", status: "FILLED", final: true, filledQuantity: 2 });
  });

  it("15분이 지나도 목록에 없으면 '접수 안 됨'으로 정리한다", async () => {
    const broker = new FakeBroker(() => T0, []);
    const ledger = await ledgerWith([entry({ status: "UNKNOWN", final: false })]);
    const r = await ledger.reconcile(broker, new Date(T0.getTime() + 20 * 60_000));
    expect(r.unresolved).toEqual([]);
    expect(ledger.entries[0]).toMatchObject({ status: "API_REJECTED", final: true });
  });

  it("방금 낸 주문이거나 비슷한 주문이 여러 개면 판단을 미룬다", async () => {
    const broker = new FakeBroker(() => T0, []);
    const young = await ledgerWith([entry({ status: "SENDING", final: false })]);
    expect((await young.reconcile(broker, new Date(T0.getTime() + 5 * 60_000))).unresolved).toHaveLength(1);

    broker.addDetail(detail({ orderId: "a" }));
    broker.addDetail(detail({ orderId: "b" }));
    const ambiguous = await ledgerWith([entry({ status: "UNKNOWN", final: false })]);
    expect((await ambiguous.reconcile(broker, new Date(T0.getTime() + 60 * 60_000))).unresolved).toHaveLength(1);
  });

  it("이미 장부에 있는 주문 번호와는 짝짓지 않는다", async () => {
    const broker = new FakeBroker(() => T0, []);
    broker.addDetail(detail({ orderId: "taken" }));
    const ledger = await ledgerWith([
      entry({ orderId: "taken", filledQuantity: 2, filledAmount: 40_000 }),
      entry({ status: "UNKNOWN", final: false }),
    ]);
    await ledger.reconcile(broker, new Date(T0.getTime() + 20 * 60_000));
    expect(ledger.entries[1]).toMatchObject({ status: "API_REJECTED", orderId: null });
  });
});
