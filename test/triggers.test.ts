import { describe, expect, it } from "vitest";
import { findReviewTriggers, markAlertsFired } from "../src/engine/triggers";
import type { ModeState } from "../src/state";

const NOW = new Date("2026-12-08T00:35:00+09:00");
const base = { universe: ["ANT", "INTC"], reviewOnMove: 0.15, priceAlerts: [{ symbol: "ANT", below: 100 }] };

describe("판단을 앞당기는 가격 조건", () => {
  it("감시 가격 이하로 내려오면 한 번 알리고, 충분히 다시 올라가면 다음에 또 알려요", () => {
    const mode: ModeState = {};
    const at = (price: number) => findReviewTriggers(base, new Map([["ANT", price]]), mode, "US");

    expect(at(105)).toEqual([]);
    const hit = at(99);
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ kind: "alert", symbol: "ANT", price: 99 });
    expect(hit[0]!.text).toContain("감시 가격");
    markAlertsFired(mode, hit, NOW);

    // 알린 뒤엔 계속 아래에 있어도 또 울리지 않아요
    expect(at(95)).toEqual([]);
    // 감시 가격 근처(3% 안)에서 오르내리면 다시 켜지 않아요
    expect(at(102)).toEqual([]);
    expect(mode.alertsFired?.ANT).toBeDefined();
    // 3% 넘게 다시 올라가면 다시 켜져요
    expect(at(104)).toEqual([]);
    expect(mode.alertsFired).toBeUndefined();
    expect(at(98)).toHaveLength(1);
  });

  it("마지막 판단 때 가격보다 크게 움직인 후보가 있으면 다시 판단해요", () => {
    const mode: ModeState = {
      lastDecision: {
        at: NOW.toISOString(),
        summary: "",
        positions: [
          { symbol: "ANT", target_weight: 0, thesis: "", price_at_decision: 120 },
          { symbol: "INTC", target_weight: 0.3, thesis: "", price_at_decision: 50 },
          { symbol: "OLD", target_weight: 0, thesis: "", price_at_decision: 10 },
        ],
      },
    };
    const prices = new Map([
      ["ANT", 110],
      ["INTC", 41],
      ["OLD", 1],
    ]);
    const out = findReviewTriggers(base, prices, mode, "US");
    expect(out.map((t) => [t.kind, t.symbol])).toEqual([["move", "INTC"]]);
    expect(out[0]!.text).toContain("-18.0%");
  });

  it("감시 가격에 닿은 종목은 큰 변동으로 두 번 세지 않고, 0 이면 큰 변동 조건을 꺼요", () => {
    const mode: ModeState = {
      lastDecision: { at: NOW.toISOString(), summary: "", positions: [{ symbol: "ANT", target_weight: 0, thesis: "", price_at_decision: 130 }] },
    };
    const out = findReviewTriggers(base, new Map([["ANT", 90]]), mode, "US");
    expect(out.map((t) => t.kind)).toEqual(["alert"]);
    expect(findReviewTriggers({ ...base, priceAlerts: [], reviewOnMove: 0 }, new Map([["ANT", 90]]), mode, "US")).toEqual([]);
  });
});
