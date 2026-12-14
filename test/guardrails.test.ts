import { describe, expect, it } from "vitest";
import { normalizeDecision, type DecisionLimits } from "../src/engine/guardrails";
import { decision } from "./fakes";

const limits = { maxWeightPerStock: 0.4, minCashWeight: 0.05 };

describe("normalizeDecision", () => {
  it("후보에 없는 종목·중복은 버리고, 소문자 심볼은 맞춘다", () => {
    const t = normalizeDecision(
      decision([["aaa", 0.2], ["ZZZ", 0.3], ["AAA", 0.1]]),
      ["AAA"],
      new Map(),
      limits,
    );
    expect([...t.weights]).toEqual([["AAA", 0.2]]);
    expect(t.notes.join(" ")).toContain("ZZZ");
  });

  it("음수는 0, 종목당 한도를 넘으면 한도로 자른다", () => {
    const t = normalizeDecision(decision([["AAA", -0.1], ["BBB", 0.9]]), ["AAA", "BBB"], new Map(), limits);
    expect(t.weights.get("AAA")).toBe(0);
    expect(t.weights.get("BBB")).toBe(0.4);
  });

  it("AI 가 빠뜨린 종목은 지금 비중을 유지한다", () => {
    const t = normalizeDecision(decision([["AAA", 0.2]]), ["AAA", "BBB"], new Map([["BBB", 0.3]]), limits);
    expect(t.weights.get("BBB")).toBe(0.3);
  });

  it("변동성 상한이 있으면 그 값까지만 담고, 줄인 만큼은 다른 종목에 나누지 않고 현금으로 둔다", () => {
    const caps = new Map([
      ["AAA", { max: 0.2, reason: "연 변동성 75%" }],
      ["BBB", { max: 0.4, reason: "그대로" }],
      ["CCC", { max: 0.1, reason: "모름" }],
    ]);
    const t = normalizeDecision(decision([["AAA", 0.35], ["BBB", 0.3]]), ["AAA", "BBB", "CCC"], new Map([["CCC", 0.3]]), {
      ...limits,
      caps,
    });
    expect(t.weights.get("AAA")).toBe(0.2);
    expect(t.weights.get("BBB")).toBe(0.3);
    // AI 가 빠뜨린 CCC 도 지금 비중(0.3)이 아니라 상한(0.1)까지만 유지한다
    expect(t.weights.get("CCC")).toBe(0.1);
    expect(t.cashWeight).toBeCloseTo(0.4, 6);
    expect(t.notes.join(" ")).toContain("AAA 비중 0.35 을 변동성 기준 최대 0.2 (연 변동성 75%) 로 줄였어요");
  });

  it("sellOnVolatilityCap 을 끄면 변동성 상한은 더 사는 것만 막고, 이미 가진 비중은 그대로 둘 수 있다", () => {
    const caps = new Map([["AAA", { max: 0.15, reason: "연 변동성 100%" }]]);
    const held = new Map([["AAA", 0.3]]);
    const off = { ...limits, caps, sellOnVolatilityCap: false };

    // 더 사려고 하면 지금 비중(0.3)에서 멈춘다. 상한(0.15)까지 팔지는 않는다.
    const more = normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], held, off);
    expect(more.weights.get("AAA")).toBe(0.3);
    expect(more.notes.join(" ")).toMatch(/AAA 비중 0.4 을 지금 비중 0.3 .*더 사지 않아요/);

    // AI 가 스스로 줄이겠다고 하면 그대로 따른다.
    expect(normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], held, off).weights.get("AAA")).toBe(0.2);
    // AI 가 빠뜨려도 지금 비중을 유지한다.
    expect(normalizeDecision(decision([]), ["AAA"], held, off).weights.get("AAA")).toBe(0.3);
    // 아직 상한보다 적게 들고 있으면 상한까지만 살 수 있다.
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], new Map([["AAA", 0.05]]), off).weights.get("AAA")).toBe(0.15);
    // 기본값(켜짐)은 예전처럼 상한까지 줄인다.
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], held, { ...limits, caps }).weights.get("AAA")).toBe(0.15);
  });

  it("sellOnVolatilityCap 을 꺼도 종목당 최대 비중은 지킨다", () => {
    const caps = new Map([["AAA", { max: 0.15, reason: "연 변동성 100%" }]]);
    const t = normalizeDecision(decision([["AAA", 0.6]]), ["AAA"], new Map([["AAA", 0.55]]), {
      ...limits,
      caps,
      sellOnVolatilityCap: false,
    });
    expect(t.weights.get("AAA")).toBe(0.4);
  });

  it("나눠 사기: 한 번에 올릴 수 있는 폭까지만 올린다 (줄이는 건 제한하지 않는다)", () => {
    const step = { ...limits, maxBuyStep: 0.15 };
    const t = normalizeDecision(
      decision([["AAA", 0.4], ["BBB", 0.1], ["CCC", 0.0]]),
      ["AAA", "BBB", "CCC"],
      new Map([["AAA", 0.1], ["CCC", 0.3]]),
      step,
    );
    expect(t.weights.get("AAA")).toBeCloseTo(0.25, 9); // 0.1 → 최대 +0.15
    expect(t.weights.get("BBB")).toBe(0.1); // 폭 안이라 그대로
    expect(t.weights.get("CCC")).toBe(0); // 파는 건 한 번에
    expect(t.cashWeight).toBeCloseTo(0.65, 6);
    expect(t.notes.join(" ")).toContain("AAA 은(는) 나눠 사요: 목표 0.4 중 이번엔 0.25 까지만 올려요 (한 번에 최대 +0.15)");
    // 1 이상이면 제한이 없다
    expect(normalizeDecision(decision([["AAA", 0.4]]), ["AAA"], new Map(), { ...limits, maxBuyStep: 1 }).weights.get("AAA")).toBe(0.4);
  });

  it("합이 (1 - 최소 현금)을 넘으면 비율대로 줄인다", () => {
    const t = normalizeDecision(decision([["A", 0.4], ["B", 0.4], ["C", 0.4]]), ["A", "B", "C"], new Map(), limits);
    const sum = [...t.weights.values()].reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(0.95, 9);
    expect(t.weights.get("A")).toBeCloseTo(0.95 / 3, 9);
    expect(t.cashWeight).toBeCloseTo(0.05, 6);
  });
});

describe("오른 종목 덜 팔기 (holdWinners)", () => {
  const hold = (prev: [string, number][]) => ({ ...limits, holdWinners: { previousTargets: new Map(prev) } });

  it("AI 가 목표를 낮추지 않았으면 올라서 넘은 비중은 그대로 둔다", () => {
    const t = normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], new Map([["AAA", 0.28]]), hold([["AAA", 0.2]]));
    expect(t.weights.get("AAA")).toBe(0.28);
    expect(t.notes.join(" ")).toContain("AI 가 비중을 낮추지 않아 0.28 그대로 둬요");
  });

  it("AI 가 목표를 높였을 때도 지금 비중이 더 크면 그대로 둔다", () => {
    const t = normalizeDecision(decision([["AAA", 0.25]]), ["AAA"], new Map([["AAA", 0.3]]), hold([["AAA", 0.2]]));
    expect(t.weights.get("AAA")).toBe(0.3);
  });

  it("AI 가 목표를 낮추면 낮춘 비중까지 판다", () => {
    const t = normalizeDecision(decision([["AAA", 0.15]]), ["AAA"], new Map([["AAA", 0.28]]), hold([["AAA", 0.2]]));
    expect(t.weights.get("AAA")).toBe(0.15);
  });

  it("코드가 지금 비중을 그대로 둔 종목(kept)과 AI 가 낮춘 종목을 구분해서 돌려준다", () => {
    const t = normalizeDecision(
      decision([["AAA", 0.2], ["BBB", 0.1]]),
      ["AAA", "BBB", "CCC"],
      new Map([["AAA", 0.28], ["BBB", 0.25], ["CCC", 0.1]]),
      hold([["AAA", 0.2], ["BBB", 0.2]]),
    );
    // AAA 는 오른 종목 덜 팔기로 둔 것, CCC 는 AI 가 빠뜨려서 둔 것, BBB 는 AI 가 낮춘 것
    expect([...t.kept].sort()).toEqual(["AAA", "CCC"]);
    expect(t.weights.get("BBB")).toBe(0.1);
  });

  it("종목당 최대 비중은 그래도 지킨다", () => {
    const t = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], new Map([["AAA", 0.5]]), hold([["AAA", 0.3]]));
    expect(t.weights.get("AAA")).toBe(0.4);
  });

  it("지난 비중은 넷째 자리로 반올림해 저장하므로, 그 반올림 차이는 낮춘 것으로 보지 않는다", () => {
    const now = new Map([["AAA", 0.36]]);
    // AI 가 0.33336 을 적으면 0.3334 로 저장된다. 다음에 같은 0.33336 을 적어도 낮춘 게 아니다
    expect(normalizeDecision(decision([["AAA", 0.33336]]), ["AAA"], now, hold([["AAA", 0.3334]])).weights.get("AAA")).toBe(0.36);
    // 넷째 자리에서 실제로 낮추면 낮춘 것이다
    expect(normalizeDecision(decision([["AAA", 0.3333]]), ["AAA"], now, hold([["AAA", 0.3334]])).weights.get("AAA")).toBe(0.3333);
  });

  it("AI 가 0 을 적은 종목은 지난번에도 0 이었어도 붙잡지 않는다 (덜 끝난 전량 매도의 남은 주식을 판다)", () => {
    const now = new Map([["AAA", 0.2]]);
    const t = normalizeDecision(decision([["AAA", 0]]), ["AAA"], now, hold([["AAA", 0]]));
    expect(t.weights.get("AAA")).toBe(0);
    expect(t.kept.has("AAA")).toBe(false);
    expect(t.notes.join(" ")).not.toContain("그대로 둬요");
    // 0 보다 큰 비중을 적었으면 낮춘 게 아니라서 지금 비중을 그대로 둔다
    expect(normalizeDecision(decision([["AAA", 0.1]]), ["AAA"], now, hold([["AAA", 0]])).weights.get("AAA")).toBe(0.2);
  });

  it("지난 목표가 없는 종목이나 끈 설정에서는 지금처럼 목표에 맞춘다", () => {
    expect(normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], new Map([["AAA", 0.28]]), hold([])).weights.get("AAA")).toBe(0.2);
    expect(normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], new Map([["AAA", 0.28]]), limits).weights.get("AAA")).toBe(0.2);
  });

  it("최소 현금은 그래도 지켜서, 합이 넘으면 비율대로 줄인다", () => {
    const t = normalizeDecision(
      decision([["AAA", 0.4], ["BBB", 0.4]]),
      ["AAA", "BBB"],
      new Map([["AAA", 0.4], ["BBB", 0.58]]),
      { ...hold([["AAA", 0.4], ["BBB", 0.4]]), maxWeightPerStock: 0.6 },
    );
    const total = [...t.weights.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(0.95, 6);
    expect(t.weights.get("BBB")!).toBeGreaterThan(t.weights.get("AAA")!);
  });
});

describe("계좌 현금이 남은 예산보다 적을 때 (weightInflation)", () => {
  // 보유 2.98, 계좌 현금 1, 남은 예산 67.01 → 지금 비중 74.9%. 예산만큼 현금이 있었다면 4.3% 다 (17.6배 크게 잡힘).
  const current = new Map([["AAA", 0.749]]);
  const short = { ...limits, weightInflation: 17.6 };
  const held = (base: DecisionLimits, prev: [string, number][]) => ({ ...base, holdWinners: { previousTargets: new Map(prev) } });

  it("현금이 줄어 비중이 상한을 넘어 보여도 팔지 않는다 (현금이 넉넉할 때는 상한까지 판다)", () => {
    const funded = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], current, held(limits, [["AAA", 0.3]]));
    expect(funded.weights.get("AAA")).toBe(0.4);

    const t = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], current, held(short, [["AAA", 0.3]]));
    expect(t.weights.get("AAA")).toBe(0.749);
    expect([...t.kept]).toEqual(["AAA"]);
    expect(t.notes.join(" ")).toContain(
      "AAA 은(는) 비중이 목표 0.3 를 넘었지만(주가가 올랐거나 계좌 현금이 줄어서) AI 가 비중을 낮추지 않아 0.749 그대로 둬요",
    );
    // AI 가 빠뜨린 종목도 마찬가지로 그대로 둔다
    expect(normalizeDecision(decision([]), ["AAA"], current, short).weights.get("AAA")).toBe(0.749);
  });

  it("더 사는 것은 지금 비중 기준 그대로 막는다", () => {
    const t = normalizeDecision(decision([["AAA", 0.9]]), ["AAA"], current, short);
    expect(t.weights.get("AAA")).toBe(0.749);
    expect(t.notes.join(" ")).toContain(
      "AAA 비중 0.9 을 지금 비중 0.749 (계좌 현금이 남은 예산보다 적어서 비중이 크게 잡힌 것이라 팔지 않고, 더 사지만 않아요) 로 줄였어요",
    );
    // 아직 상한보다 적게 가진 종목은 상한까지만 살 수 있다
    expect(normalizeDecision(decision([["AAA", 0.9]]), ["AAA"], new Map([["AAA", 0.1]]), short).weights.get("AAA")).toBe(0.4);
  });

  it("AI 가 스스로 낮춘 비중은 그대로 따른다", () => {
    const t = normalizeDecision(decision([["AAA", 0.2]]), ["AAA"], current, held(short, [["AAA", 0.3]]));
    expect(t.weights.get("AAA")).toBe(0.2);
    expect(t.kept.has("AAA")).toBe(false);
  });

  it("예산 기준으로도 상한을 넘는 만큼은 판다", () => {
    // 1.5배 크게 잡혔으면 지금 비중 0.6 이 예산 기준 0.4 다
    const t = normalizeDecision(
      decision([["AAA", 0.3]]),
      ["AAA"],
      new Map([["AAA", 0.9]]),
      held({ ...limits, weightInflation: 1.5 }, [["AAA", 0.3]]),
    );
    expect(t.weights.get("AAA")).toBeCloseTo(0.6, 9);
  });

  it("예산 기준으로도 넘어서 파는 종목에는 '팔지 않아요', '그대로 둬요'라고 적지 않는다", () => {
    const now = new Map([["AAA", 0.9]]);
    const over = { ...limits, weightInflation: 1.5 };
    // AI 가 낮추지 않았을 때: 그대로 두는 게 아니라 예산 기준 상한(0.6)까지 줄인다
    const same = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], now, held(over, [["AAA", 0.3]]));
    expect(same.weights.get("AAA")).toBeCloseTo(0.6, 9);
    expect(same.notes.join(" ")).toContain(
      "AAA 은(는) 비중이 목표 0.3 를 넘었지만(주가가 올랐거나 계좌 현금이 줄어서) AI 가 비중을 낮추지 않아, 예산 기준 상한 0.6 까지만 줄여요 (최대 0.4 를 예산만큼 현금이 있었다고 쳐서 따진 값)",
    );
    expect(same.notes.join(" ")).not.toContain("그대로 둬요");
    // AI 가 그 상한보다 높게 적었을 때
    const more = normalizeDecision(decision([["AAA", 0.95]]), ["AAA"], now, over);
    expect(more.weights.get("AAA")).toBeCloseTo(0.6, 9);
    expect(more.notes.join(" ")).toContain(
      "AAA 비중 0.95 을 예산 기준 상한 0.6 (최대 0.4 를 예산만큼 현금이 있었다고 쳐서 따진 값이에요. 계좌 현금이 남은 예산보다 적어 비중이 크게 잡혀 있어서, 그 위로 넘는 만큼만 팔아요) 로 줄였어요",
    );
    expect(more.notes.join(" ")).not.toContain("팔지 않고, 더 사지만 않아요");
  });

  it("변동성 상한을 넘으면 파는 설정에서도, 현금이 줄어 넘어 보이는 만큼은 팔지 않는다", () => {
    const caps = new Map([["AAA", { max: 0.15, reason: "연 변동성 100%" }]]);
    const now = new Map([["AAA", 0.3]]);
    expect(normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], now, { ...limits, caps }).weights.get("AAA")).toBe(0.15);
    // 4배 크게 잡혔으면 지금 비중 0.3 은 예산 기준 0.075 라 상한(0.15) 아래다
    expect(normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], now, { ...limits, caps, weightInflation: 4 }).weights.get("AAA")).toBe(0.3);
    // 1.5배면 예산 기준 0.2 라 상한을 넘는다. 넘는 만큼(지금 비중으로 0.225 까지)은 판다
    expect(
      normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], now, { ...limits, caps, weightInflation: 1.5 }).weights.get("AAA"),
    ).toBeCloseTo(0.225, 9);
  });

  it("최소 현금을 채우려고 가진 주식을 팔지 않고, 새로 사는 쪽만 줄인다", () => {
    // 가진 주식이 운용 금액의 전부(현금 0)면 새로 사지 않는다
    const all = normalizeDecision(
      decision([["AAA", 0.3], ["BBB", 0.15]]),
      ["AAA", "BBB"],
      new Map([["AAA", 1]]),
      held(short, [["AAA", 0.3], ["BBB", 0]]),
    );
    expect(all.weights.get("AAA")).toBe(1);
    expect(all.weights.get("BBB")).toBe(0);
    expect(all.cashWeight).toBe(0);
    expect(all.notes.join(" ")).toContain(
      "종목 비중 합(1.15)이 한도(0.95)를 넘어서 새로 사지 않아요. 계좌 현금이 남은 예산보다 적어서 비중이 크게 잡힌 것이라, 현금을 채우려고 가진 주식을 팔지는 않아요 (가진 비중 합 1)",
    );

    // 현금이 20% 남아 있으면 최소 현금(5%)을 뺀 15% 만큼만 산다
    const some = normalizeDecision(
      decision([["AAA", 0.3], ["BBB", 0.4]]),
      ["AAA", "BBB"],
      new Map([["AAA", 0.8]]),
      held(short, [["AAA", 0.3]]),
    );
    expect(some.weights.get("AAA")).toBe(0.8);
    expect(some.weights.get("BBB")).toBeCloseTo(0.15, 9);
    expect(some.cashWeight).toBeCloseTo(0.05, 6);
    expect(some.notes.join(" ")).toContain("AAA 은(는) 더 줄이지 않고 나머지를 더 줄였어요");

    // 현금이 넉넉할 때는 예전처럼 전체를 비율대로 줄인다 (가진 주식도 조금 판다)
    const funded = normalizeDecision(
      decision([["AAA", 0.3], ["BBB", 0.4]]),
      ["AAA", "BBB"],
      new Map([["AAA", 0.8]]),
      held({ ...limits, maxWeightPerStock: 0.8 }, [["AAA", 0.3]]),
    );
    expect(funded.weights.get("AAA")).toBeCloseTo((0.8 * 0.95) / 1.2, 9);
  });

  it("비율대로 줄여도 가진 주식을 팔 일이 없으면, 현금이 넉넉할 때와 똑같이 줄인다", () => {
    // AAA 를 17.5% 갖고 있고 30% 까지 늘리려 한다. 새로 사는 종목이 많아 합이 한도를 넘는다
    const now = new Map([["AAA", 0.175]]);
    const want = decision([["AAA", 0.3], ["BBB", 0.3], ["CCC", 0.3], ["DDD", 0.3]]);
    const universe = ["AAA", "BBB", "CCC", "DDD"];
    const funded = normalizeDecision(want, universe, now, limits);
    const t = normalizeDecision(want, universe, now, { ...limits, weightInflation: 7 });
    // 0.3 × 0.95 / 1.2 = 0.2375 로, 가진 17.5% 보다 많아서 아무것도 팔지 않는다
    expect(funded.weights.get("AAA")).toBeCloseTo(0.2375, 9);
    expect([...t.weights]).toEqual([...funded.weights]);
    expect(t.notes).toEqual(funded.notes);
  });

  it("가진 비중이 예산 기준으로도 한도를 넘으면 그만큼만 비율대로 줄인다", () => {
    // 1.02배 크게 잡혔고 가진 주식이 전부면, 예산 기준 한도는 0.95 × 1.02 = 0.969
    const t = normalizeDecision(
      decision([["AAA", 0.5], ["BBB", 0.5]]),
      ["AAA", "BBB"],
      new Map([["AAA", 0.5], ["BBB", 0.5]]),
      { ...limits, maxWeightPerStock: 0.6, weightInflation: 1.02 },
    );
    expect(t.weights.get("AAA")).toBeCloseTo(0.4845, 9);
    expect(t.weights.get("BBB")).toBeCloseTo(0.4845, 9);
    expect(t.notes.join(" ")).toContain("새로 사지 않고, 가진 비중은 예산만큼 현금이 있을 때의 한도에 맞춰 합 0.969 까지만 줄였어요");
  });

  it("배수가 1 에 가까울수록 현금이 넉넉할 때의 계산에 가까워진다 (갑자기 달라지지 않는다)", () => {
    // 현금이 넉넉하면 AAA 를 조금 팔아서 BBB 살 돈을 만든다. 배수가 1 을 아주 조금 넘을 때도 거의 그대로여야 한다
    const now = new Map([["AAA", 0.5]]);
    const want = decision([["AAA", 0.5], ["BBB", 0.6]]);
    const base = { ...limits, maxWeightPerStock: 0.6 };
    const funded = normalizeDecision(want, ["AAA", "BBB"], now, base);
    const barely = normalizeDecision(want, ["AAA", "BBB"], now, { ...base, weightInflation: 1.000001 });
    expect(funded.weights.get("AAA")).toBeCloseTo((0.5 * 0.95) / 1.1, 9);
    expect(barely.weights.get("AAA")).toBeCloseTo(funded.weights.get("AAA")!, 5);
    expect(barely.weights.get("BBB")).toBeCloseTo(funded.weights.get("BBB")!, 5);
    // 배수가 충분히 크면 AAA 는 팔지 않고 BBB 만 덜 산다
    const short2 = normalizeDecision(want, ["AAA", "BBB"], now, { ...base, weightInflation: 3 });
    expect(short2.weights.get("AAA")).toBe(0.5);
    expect(short2.weights.get("BBB")).toBeCloseTo(0.45, 9);
  });

  it("배수가 없거나 1 이하면 예전과 똑같이 움직인다", () => {
    const base = held(limits, [["AAA", 0.3]]);
    const before = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], current, base);
    for (const weightInflation of [1, 0.5, Number.NaN]) {
      const t = normalizeDecision(decision([["AAA", 0.3]]), ["AAA"], current, { ...base, weightInflation });
      expect([...t.weights]).toEqual([...before.weights]);
      expect(t.notes).toEqual(before.notes);
    }
  });
});
