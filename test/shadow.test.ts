import { describe, expect, it } from "vitest";
import { shadowHeldSymbols, updateShadow, type ShadowInput } from "../src/engine/shadow";

const T0 = new Date("2026-12-22T15:35:00Z");
const WEEK = 7 * 86_400_000;

function input(over: Partial<ShadowInput> = {}): ShadowInput {
  return {
    now: T0,
    botEquity: 100,
    budget: 100,
    netInvested: 0,
    investable: 1,
    sleeveInvestable: 1,
    botHoldings: new Map(),
    botTargets: new Map(),
    challenge: new Set(),
    universe: ["AAA", "BBB"],
    prices: new Map([
      ["AAA", 10],
      ["BBB", 20],
    ]),
    benchmarkSymbol: "SPY",
    benchmarkPrice: 500,
    market: "US",
    limits: { maxWeightPerStock: 0.6, minCashWeight: 0.05 },
    holdWinners: true,
    buyBlocked: new Set(),
    maxOrderAmount: 1000,
    minTradeAmount: 1,
    maxOrdersPerRun: 6,
    rebalanceThreshold: 0.05,
    ...over,
  };
}

describe("정직한 성적표 (가상 계좌)", () => {
  it("처음엔 봇 평가 금액으로 모든 계좌를 시작하고 수익률은 0 이다", () => {
    const { state, view } = updateShadow(undefined, input());
    expect(view).toMatchObject({ decisions: 1, benchmarkSymbol: "SPY", returns: { bot: 0, equalRules: 0, equalPlain: 0, benchmark: 0, noChallenge: 0 } });
    // 기준 지수 계좌는 다 산다
    expect(state.books.benchmark).toEqual({ units: { SPY: 0.2 }, cash: 0 });
    // 바로 1/N: 최소 현금 5% 만 남기고 47.5% 씩
    expect(state.books.equalPlain.units.AAA).toBeCloseTo(4.75, 6);
    expect(state.books.equalPlain.units.BBB).toBeCloseTo(2.375, 6);
    expect(state.books.equalPlain.cash).toBeCloseTo(5, 6);
    // 같은 규칙 1/N: 주문 문턱·상한을 거쳐도 이번엔 47.5% 씩 산다
    expect(state.books.equalRules.units.AAA).toBeCloseTo(4.75, 6);
    expect(state.books.equalRules.cash).toBeCloseTo(5, 6);
  });

  it("다음 판단 때 가격 변화로 수익률을 이어 붙인다", () => {
    const first = updateShadow(undefined, input());
    const second = updateShadow(
      first.state,
      input({
        now: new Date(T0.getTime() + WEEK),
        botEquity: 103,
        prices: new Map([
          ["AAA", 11],
          ["BBB", 20],
        ]),
        benchmarkPrice: 510,
      }),
    );
    expect(second.view.decisions).toBe(2);
    expect(second.view.returns.bot).toBeCloseTo(0.03, 4);
    expect(second.view.returns.benchmark).toBeCloseTo(0.02, 4);
    // 47.5% 가 10% 올랐다
    expect(second.view.returns.equalPlain).toBeCloseTo(0.0475, 4);
    expect(second.view.returns.equalRules).toBeCloseTo(0.0475, 4);

    // 세 번째: 모두 원래 가격으로 돌아오면 누적 수익률도 (거의) 0 으로 돌아온다
    const third = updateShadow(second.state, input({ now: new Date(T0.getTime() + 2 * WEEK), botEquity: 100 }));
    expect(third.view.returns.bot).toBeCloseTo(0, 6);
    expect(third.view.returns.benchmark).toBeCloseTo(0, 6);
    expect(Math.abs(third.view.returns.equalPlain)).toBeLessThan(0.01);
  });

  it("예산을 늘리고 줄인 돈은 수익률에 넣지 않는다", () => {
    const first = updateShadow(undefined, input());
    // 가격은 그대로, 예산만 100 → 150. 봇 평가 금액도 150 이 된다
    const second = updateShadow(first.state, input({ now: new Date(T0.getTime() + WEEK), budget: 150, botEquity: 150 }));
    expect(second.view.returns).toEqual({ bot: 0, equalRules: 0, equalPlain: 0, benchmark: 0, noChallenge: 0 });
    // 늘린 50 으로 기준 지수를 더 산다
    expect(second.state.books.benchmark.units.SPY).toBeCloseTo(0.3, 6);
    // 다음 판단에 SPY +10% 면 그 계좌도 +10%
    const third = updateShadow(second.state, input({ now: new Date(T0.getTime() + 2 * WEEK), budget: 150, botEquity: 150, benchmarkPrice: 550 }));
    expect(third.view.returns.benchmark).toBeCloseTo(0.1, 6);
  });

  it("현재가를 못 받은 종목은 지난번 가격으로 잰다", () => {
    const first = updateShadow(undefined, input());
    const second = updateShadow(
      first.state,
      input({ now: new Date(T0.getTime() + WEEK), prices: new Map([["AAA", 10]]), benchmarkPrice: null }),
    );
    expect(second.view.returns.equalPlain).toBeCloseTo(0, 6);
    expect(second.view.returns.benchmark).toBeCloseTo(0, 6);
  });

  it("같은 규칙 1/N 은 봇과 같은 나눠 사기 폭을 따라 천천히 담는다", () => {
    const { state } = updateShadow(undefined, input({ limits: { maxWeightPerStock: 0.6, minCashWeight: 0.05, maxBuyStep: 0.15 } }));
    // 한 번에 15% 씩만
    expect(state.books.equalRules.units.AAA! * 10).toBeCloseTo(15, 6);
    expect(state.books.equalRules.units.BBB! * 20).toBeCloseTo(15, 6);
    expect(state.books.equalRules.cash).toBeCloseTo(70, 6);
    // 바로 1/N 은 그런 제한 없이 바로 담는다
    expect(state.books.equalPlain.cash).toBeCloseTo(5, 6);
  });

  it("같은 규칙 1/N 은 매수 금지 종목을 사지 않고, 그 몫은 현금으로 남는다", () => {
    const { state } = updateShadow(undefined, input({ buyBlocked: new Set(["BBB"]) }));
    expect(state.books.equalRules.units.BBB ?? 0).toBe(0);
    expect(state.books.equalRules.cash).toBeCloseTo(52.5, 6);
  });

  it("가상 계좌는 현금이나 수량이 음수가 되지 않는다 (여러 번 판단해도)", () => {
    let s = updateShadow(undefined, input({ limits: { maxWeightPerStock: 0.6, minCashWeight: 0.05, maxBuyStep: 0.15 } })).state;
    const path = [12, 8, 15, 5, 9, 30, 10];
    path.forEach((p, i) => {
      s = updateShadow(
        s,
        input({
          now: new Date(T0.getTime() + (i + 1) * WEEK),
          botEquity: 100,
          prices: new Map([
            ["AAA", p],
            ["BBB", 20 + i],
          ]),
          limits: { maxWeightPerStock: 0.6, minCashWeight: 0.05, maxBuyStep: 0.15 },
        }),
      ).state;
      for (const b of [s.books.equalRules, s.books.equalPlain, s.books.benchmark]) {
        expect(b.cash).toBeGreaterThanOrEqual(-1e-9);
        for (const u of Object.values(b.units)) expect(u).toBeGreaterThanOrEqual(0);
      }
    });
    expect(s.decisions).toBe(8);
  });

  it("이전 상태를 바꾸지 않는다 (새 상태를 돌려준다)", () => {
    const first = updateShadow(undefined, input());
    const before = JSON.stringify(first.state);
    updateShadow(first.state, input({ now: new Date(T0.getTime() + WEEK), botEquity: 120 }));
    expect(JSON.stringify(first.state)).toBe(before);
  });
  it("예산을 줄여도, 봇 평가 금액이 실제로 줄어든 만큼만 뺀 돈으로 본다 (가짜 수익이 생기지 않는다)", () => {
    // 봇은 90 을 넣어 두었고 남은 예산 10. 예산을 50 으로 줄이면 남은 예산만 10 → 0 으로 줄어 봇 평가 금액은 90 이 된다
    const first = updateShadow(undefined, input({ netInvested: 90 }));
    const second = updateShadow(first.state, input({ now: new Date(T0.getTime() + WEEK), budget: 50, botEquity: 90, netInvested: 90 }));
    expect(second.view.returns.bot).toBeCloseTo(0, 6);
    expect(second.view.returns.benchmark).toBeCloseTo(0, 6);
    // 가상 계좌도 같은 10 을 빼고, 현금이 모자라면 들고 있는 것을 같은 비율로 판다 (빚으로 굴리지 않는다)
    for (const b of Object.values(second.state.books)) expect(b.cash).toBeGreaterThanOrEqual(0);
    expect(second.state.books.benchmark.units.SPY).toBeCloseTo(0.18, 6);
    // 다음 판단에 SPY +10% 면 그 계좌도 정확히 +10% (빚이 없으니 부풀지 않는다)
    const third = updateShadow(second.state, input({ now: new Date(T0.getTime() + 2 * WEEK), budget: 50, botEquity: 90, netInvested: 90, benchmarkPrice: 550 }));
    expect(third.view.returns.benchmark).toBeCloseTo(0.1, 6);
  });

  it("기준 지수 계좌는 처음 정한 종목만 따른다 (이번에 다른 기준 종목 가격이 와도 쓰지 않는다)", () => {
    const first = updateShadow(undefined, input());
    const second = updateShadow(first.state, input({ now: new Date(T0.getTime() + WEEK), benchmarkSymbol: "QQQ", benchmarkPrice: 400 }));
    expect(second.view.benchmarkSymbol).toBe("SPY");
    expect(second.view.returns.benchmark).toBeCloseTo(0, 6);
    expect(second.state.prices.SPY).toBe(500);
  });

  it("후보에서 빠진 종목은 가상 계좌에서 판다. 가상 계좌가 들고 있는 종목은 현재가를 받아야 할 종목으로 알려 준다", () => {
    const first = updateShadow(undefined, input());
    expect(shadowHeldSymbols(first.state)).toEqual(["AAA", "BBB", "SPY"]);
    // BBB 가 후보에서 빠졌고 값이 반토막 났다
    const second = updateShadow(
      first.state,
      input({
        now: new Date(T0.getTime() + WEEK),
        universe: ["AAA"],
        prices: new Map([
          ["AAA", 10],
          ["BBB", 10],
        ]),
      }),
    );
    // 반토막 난 BBB(47.5%)는 수익률에 그대로 잡힌다
    expect(second.view.returns.equalPlain).toBeCloseTo(-0.2375, 4);
    expect(second.state.books.equalPlain.units.BBB).toBeUndefined();
    expect(second.state.books.equalRules.units.BBB).toBeUndefined();
    expect(shadowHeldSymbols(second.state)).toEqual(["AAA", "SPY"]);
  });

  it("도전 몫 뺀 계좌: 처음엔 봇과 똑같이 들고, 봇의 목표에서 도전 몫 종목만 빼고 따른다", () => {
    // 봇은 AAA 2주($20)를 들고 있고 이번에 AAA 30%, BBB 5%(도전 몫)를 목표로 했다
    const targets = new Map([
      ["AAA", 0.3],
      ["BBB", 0.05],
    ]);
    const first = updateShadow(
      undefined,
      input({ botHoldings: new Map([["AAA", 2]]), netInvested: 20, botTargets: targets, challenge: new Set(["BBB"]) }),
    );
    const nc = first.state.books.noChallenge;
    expect(nc.units.AAA! * 10).toBeCloseTo(30, 6);
    expect(nc.units.BBB).toBeUndefined();
    expect(nc.cash).toBeCloseTo(70, 6);
    // BBB 가 두 배가 되어 봇은 $5 → $10 (평가 금액 105), 도전 몫 뺀 계좌는 그대로
    const second = updateShadow(
      first.state,
      input({
        now: new Date(T0.getTime() + WEEK),
        botEquity: 105,
        netInvested: 25,
        botHoldings: new Map([["AAA", 3]]),
        prices: new Map([
          ["AAA", 10],
          ["BBB", 40],
        ]),
        botTargets: targets,
        challenge: new Set(["BBB"]),
      }),
    );
    expect(second.view.returns.bot).toBeCloseTo(0.05, 6);
    expect(second.view.returns.noChallenge).toBeCloseTo(0, 6);
  });

  it("예전 기록에 도전 몫 뺀 계좌가 없으면 지금 봇과 똑같이 들고 시작한다", () => {
    const first = updateShadow(undefined, input());
    const old = JSON.parse(JSON.stringify(first.state));
    delete old.books.noChallenge;
    delete old.index.noChallenge;
    delete old.last.noChallenge;
    const second = updateShadow(old, input({ now: new Date(T0.getTime() + WEEK), botEquity: 110 }));
    expect(second.view.returns.noChallenge).toBeCloseTo(second.view.returns.bot, 6);
    expect(second.state.books.noChallenge).toBeDefined();
  });
  it("계좌 달러가 모자라 봇이 일부만 굴리면 가상 계좌도 같은 비율만큼만 굴린다", () => {
    // 남은 예산 70 인데 계좌 달러는 10.5 뿐이라 봇은 15% 만 굴린다. 봇 목표는 굴린 금액 대비 AAA 100%
    const { state } = updateShadow(
      undefined,
      input({
        botEquity: 70,
        budget: 70,
        investable: 0.15,
        sleeveInvestable: 0.15,
        botTargets: new Map([["AAA", 1]]),
        limits: { maxWeightPerStock: 1, minCashWeight: 0 },
      }),
    );
    // 도전 몫 뺀 계좌는 봇처럼 $10.5 만 산다
    expect(state.books.noChallenge.units.AAA! * 10).toBeCloseTo(10.5, 6);
    // 기준 지수 계좌·똑같이 나눠 담기도 15% 만
    expect(state.books.benchmark.units.SPY! * 500).toBeCloseTo(10.5, 6);
    expect(state.books.equalPlain.cash).toBeCloseTo(59.5, 6);
    expect(state.books.equalRules.cash).toBeCloseTo(59.5, 6);
    // 달러가 생기면 기준 지수 계좌는 나머지를 산다 (파는 일은 없다)
    const later = updateShadow(state, input({ now: new Date(T0.getTime() + WEEK), botEquity: 70, budget: 70 }));
    expect(later.state.books.benchmark.cash).toBeCloseTo(0, 6);
  });

  it("넣은 돈이 예산을 넘은 채로 팔면 판 돈은 예산 밖으로 나가므로 손실로 치지 않는다", () => {
    // 예산 100 → 50 으로 줄였는데 봇은 90 을 넣어 둔 상태. 그 뒤 가격 그대로 $40 어치를 팔아 넣은 돈 50, 평가 금액 50
    const first = updateShadow(undefined, input({ netInvested: 90 }));
    const cut = updateShadow(first.state, input({ now: new Date(T0.getTime() + WEEK), budget: 50, botEquity: 90, netInvested: 90 }));
    const sold = updateShadow(cut.state, input({ now: new Date(T0.getTime() + 2 * WEEK), budget: 50, botEquity: 50, netInvested: 50 }));
    expect(sold.view.returns.bot).toBeCloseTo(0, 6);
    // 보통의 사고팔기(넣은 돈이 예산 안)는 평가 금액이 그대로라 영향이 없다
    const buy = updateShadow(sold.state, input({ now: new Date(T0.getTime() + 3 * WEEK), budget: 50, botEquity: 50, netInvested: 30 }));
    expect(buy.view.returns.bot).toBeCloseTo(0, 6);
  });

  it("도전 몫 뺀 계좌는 봇처럼 후보에서 빠진 종목을 팔지 않고 들고 간다", () => {
    // 봇 장부: AAA 4주, 후보에서 빠진 OLD 2주 (각 $10)
    const first = updateShadow(
      undefined,
      input({
        botHoldings: new Map([
          ["AAA", 4],
          ["OLD", 2],
        ]),
        netInvested: 60,
        prices: new Map([
          ["AAA", 10],
          ["BBB", 20],
          ["OLD", 10],
        ]),
        botTargets: new Map([["AAA", 0.4 / 0.8]]),
      }),
    );
    expect(first.state.books.noChallenge.units.OLD).toBe(2);
    // OLD 가 두 배가 되면 봇과 도전 몫 뺀 계좌가 같이 오른다
    const second = updateShadow(
      first.state,
      input({
        now: new Date(T0.getTime() + WEEK),
        botEquity: 120,
        netInvested: 60,
        prices: new Map([
          ["AAA", 10],
          ["BBB", 20],
          ["OLD", 20],
        ]),
        botTargets: new Map([["AAA", 0.4 / 0.8]]),
      }),
    );
    expect(second.view.returns.bot).toBeCloseTo(0.2, 6);
    expect(second.view.returns.noChallenge).toBeCloseTo(0.2, 6);
    // 똑같이 나눠 담는 계좌는 처음부터 OLD 를 들지 않았다
    expect(second.state.books.equalPlain.units.OLD).toBeUndefined();
  });
  it("봇이 굴린 것이 없으면(달러도 보유도 없음) 가상 계좌도 현금으로 기다린다", () => {
    const { state } = updateShadow(undefined, input({ botEquity: 70, budget: 70, investable: 0, sleeveInvestable: 0, botTargets: new Map([["AAA", 0.4]]) }));
    for (const b of Object.values(state.books)) {
      expect(b.cash).toBeCloseTo(70, 6);
      expect(Object.keys(b.units)).toEqual([]);
    }
  });
});
