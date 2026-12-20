import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildUserMessage } from "../src/ai/analyst";
import { FinnhubClient } from "../src/data/finnhub";
import { SecClient } from "../src/data/sec";
import type { Notice } from "../src/notify";
import { runCycle, type RunDeps } from "../src/run";
import { loadState, saveState } from "../src/state";
import { TossApiError } from "../src/toss/client";
import { decision, FakeAnalyst, FakeBroker, testStrategy, tempPaths } from "./fakes";
import { fakeUsFetch } from "./us-fixtures";

// 한국 시간 화요일 00:35 = 미국 월요일 정규장 중
const TUE_0035 = new Date("2026-12-08T00:35:00+09:00");

async function setup(opts: { withUsData?: boolean; overrides?: Record<string, () => Response> } = {}) {
  const paths = await tempPaths();
  const broker = new FakeBroker(
    () => TUE_0035,
    [
      { symbol: "AAPL", name: "애플", price: 250, currency: "USD" },
      // 후보는 아니고, 애플의 경쟁사로만 시세를 본다
      { symbol: "MSFT", name: "마이크로소프트", price: 400, currency: "USD" },
      { symbol: "VOO", name: "뱅가드 S&P500 ETF", price: 600, currency: "USD", securityType: "ETF" },
      { symbol: "SPY", name: "SPDR S&P500 ETF", price: 650, currency: "USD", securityType: "ETF" },
      { symbol: "QQQ", name: "인베스코 QQQ", price: 580, currency: "USD", securityType: "ETF" },
    ],
    { buyingPower: 100 },
  );
  const analyst = new FakeAnalyst(decision([["AAPL", 0.4], ["VOO", 0.4]]));
  const { fetchImpl, requests } = fakeUsFetch(opts.overrides);
  const noSleep = async () => {};
  const notices: Notice[] = [];
  const deps: RunDeps = {
    broker,
    analyst,
    news: null,
    dart: null,
    finnhub: opts.withUsData === false ? null : new FinnhubClient("test-key", fetchImpl, noSleep, 0),
    sec: opts.withUsData === false ? null : new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep),
    paths,
    notify: async (n) => void notices.push(n),
    now: () => TUE_0035,
    sleep: noSleep,
    log: () => {},
    pollIntervalMs: 0,
  };
  const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL", "VOO"], maxOrderAmount: 50, minTradeAmount: 5 });
  return { paths, broker, analyst, deps, strategy, requests, notices };
}

describe("미국 주식", () => {
  it("SEC·Finnhub 자료와 시장 흐름을 AI 에게 넘기고, 금액으로 시장가 주문을 낸다", async () => {
    const t = await setup();
    const out = await runCycle(t.strategy, t.deps, { live: true });
    expect(out.status).toBe("DONE");

    const input = t.analyst.inputs[0]!;
    const aapl = input.dossiers.find((d) => d.symbol === "AAPL")!;
    expect(aapl.news.map((n) => n.source)).toContain("Reuters");
    expect(aapl.us?.filings.map((f) => f.form)).toEqual(["8-K", "10-K", "8-K"]);
    expect(aapl.us?.earningsRelease?.excerpt).toContain("fourth quarter");
    expect(aapl.us?.financials?.quarterly[0]).toMatchObject({ period: "2026Q3", revenue: 114_477 });
    expect(aapl.us?.metrics).toMatchObject({ peTTM: 33.123 });
    expect(aapl.us?.analyst).toHaveLength(3);
    expect(aapl.us?.nextEarnings?.date).toBe("2027-01-28");
    expect(aapl.us?.insider[0]?.month).toBe("2026-11");
    // 내부자 거래 내역: 장내 매수·매도만 금액을 세고, 주식 보상은 그 밖의 거래로 센다
    expect(aapl.us?.insiderTrades?.last365d.buys).toMatchObject({ count: 1, people: 1, value: 480_000 });
    expect(aapl.us?.insiderTrades?.last365d.sells).toMatchObject({ count: 1, people: 1, value: 12_775_000 });
    expect(aapl.us?.insiderTrades?.last365d.otherCount).toBe(1);
    expect(aapl.us?.insiderTrades?.lastOpenMarketBuy).toBe("2026-11-10");
    // 경쟁사: 자기 자신과 증권사에 없는 종목(DELL)은 빠진다
    expect(aapl.us?.peers.map((p) => p.symbol)).toEqual(["MSFT"]);
    expect(aapl.us?.peers[0]?.name).toBe("마이크로소프트");
    // 종목을 가리지 않는 시장 뉴스도 함께 넘긴다
    expect(input.marketNews?.map((n) => n.source)).toEqual(["Reuters", "CNBC"]);
    expect(aapl.dataIssues).toEqual([]);

    // ETF 는 뉴스만 모으고 회사 자료(SEC·애널리스트)는 건너뛴다
    const voo = input.dossiers.find((d) => d.symbol === "VOO")!;
    expect(voo.news).toHaveLength(1);
    expect(voo.us).toMatchObject({ filings: [], financials: null, metrics: null, analyst: [] });
    expect(t.requests.some((r) => r.url.includes("symbol=VOO") && !r.url.includes("company-news"))).toBe(false);

    expect(input.benchmarks?.map((b) => b.symbol)).toEqual(["SPY", "QQQ"]);
    const message = buildUserMessage(input);
    expect(message).toContain("<market_context>");
    expect(message).toContain('"sec_financials"');
    expect(message).toContain('"valuation_metrics"');
    expect(message).toContain("백만 단위");
    // Finnhub 키는 주소에 넣지 않는다
    expect(t.requests.every((r) => !r.url.includes("test-key"))).toBe(true);

    expect(t.broker.orders).toEqual([
      expect.objectContaining({ symbol: "AAPL", side: "BUY", orderType: "MARKET", orderAmount: "40.00" }),
      expect.objectContaining({ symbol: "VOO", side: "BUY", orderType: "MARKET", orderAmount: "40.00" }),
    ]);
    const report = await readFile(out.reportPath!, "utf8");
    expect(report).toContain("시장 흐름: SPY");
  });

  it("갓 상장해 SEC 재무 숫자가 없는 회사는 투자설명서의 요약 재무 자료를 대신 넘긴다", async () => {
    const prospectus =
      "<html><body><p>Summary Consolidated Financial and Other Data The following tables summarize our data." +
      " Consolidated Statements of Operations Data | (in millions) | 2024 | 2025 | Revenue | $386 | $4,585 |</p></body></html>";
    const t = await setup({
      overrides: {
        "data.sec.gov/submissions/CIK0000320193.json": () =>
          Response.json({
            name: "Apple Inc.",
            filings: {
              recent: {
                accessionNumber: ["0000320193-26-000050"],
                filingDate: ["2026-11-19"],
                form: ["424B4"],
                items: [""],
                primaryDocument: ["newco-424b4.htm"],
              },
            },
          }),
        "data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json": () => new Response("", { status: 404 }),
        "www.sec.gov/Archives/edgar/data/320193/000032019326000050/newco-424b4.htm": () => new Response(prospectus),
      },
    });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    const input = t.analyst.inputs[0]!;
    const aapl = input.dossiers.find((d) => d.symbol === "AAPL")!;
    expect(aapl.us?.financials).toBeNull();
    expect(aapl.us?.prospectus).toMatchObject({ form: "424B4", date: "2026-11-19", truncated: false });
    expect(aapl.us?.prospectus?.excerpt).toContain("Revenue | $386 | $4,585 |");
    expect(aapl.dataIssues).toEqual([
      "SEC 재무제표(XBRL) 숫자가 아직 없어요 (상장한 뒤 첫 분기·연간 보고서가 나오기 전이에요). 투자설명서(424B4, 2026-11-19)의 요약 재무 자료를 대신 넣었어요",
    ]);
    const message = buildUserMessage(input);
    expect(message).toContain('"ipo_prospectus_financials":{"form":"424B4","date":"2026-11-19","text":"Summary Consolidated Financial and Other Data');
    expect(message).not.toContain('"sec_financials"');
    // 연간 숫자가 있는 회사는 투자설명서를 받지 않는다 (앞의 테스트에서 애플은 요청하지 않았다)
    const plain = await setup();
    await runCycle(plain.strategy, plain.deps, { live: false });
    expect(plain.analyst.inputs[0]!.dossiers.find((d) => d.symbol === "AAPL")!.us?.prospectus).toBeUndefined();
    expect(plain.requests.some((r) => /424b4/i.test(r.url))).toBe(false);
  });

  it("키가 없어도 돌고, 없는 자료는 data_issues 로 알려 준다", async () => {
    const t = await setup({ withUsData: false });
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    const aapl = t.analyst.inputs[0]!.dossiers.find((d) => d.symbol === "AAPL")!;
    expect(aapl.dataIssues.join(" ")).toMatch(/FINNHUB_API_KEY/);
    expect(aapl.dataIssues.join(" ")).toMatch(/SEC_USER_AGENT/);
    expect(t.requests).toHaveLength(0);
  });

  it("미국 주식은 네이버(한국어 뉴스)를 쓰지 않는다", async () => {
    const t = await setup();
    let naverCalls = 0;
    t.deps.news = {
      search: async () => {
        naverCalls += 1;
        return [];
      },
    };
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    expect(naverCalls).toBe(0);
    const message = buildUserMessage(t.analyst.inputs[0]!);
    expect(message).not.toContain("news_kr");
  });

  it("자료 하나가 실패해도 나머지로 판단한다", async () => {
    const t = await setup();
    const { fetchImpl } = fakeUsFetch({
      "data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json": () => new Response("", { status: 500 }),
    });
    t.deps.sec = new SecClient("TestBot test@example.com", t.paths.cacheDir, fetchImpl, async () => {});
    const out = await runCycle(t.strategy, t.deps, { live: false });
    expect(out.status).toBe("DONE");
    const aapl = t.analyst.inputs[0]!.dossiers.find((d) => d.symbol === "AAPL")!;
    expect(aapl.us?.financials).toBeNull();
    expect(aapl.us?.filings).toHaveLength(3);
    expect(aapl.dataIssues).toEqual(["SEC 재무제표 실패: SEC 요청 실패 (HTTP 500)"]);
  });

  it("오른 종목 덜 팔기: AI 가 비중을 낮추지 않으면 올라서 목표를 넘은 만큼 팔지 않는다", async () => {
    for (const holdWinners of [true, false]) {
      const t = await setup({ withUsData: false });
      const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners });
      t.analyst.next = decision([["AAPL", 0.3]]);
      expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
      expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);

      // 250 → 330 으로 올라 비중이 30% 에서 36% 쯤이 됐고, AI 는 이번에도 30% 를 원한다
      t.broker.setPrice("AAPL", 330);
      expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
      expect(t.analyst.inputs[1]!.constraints.holdWinners).toBe(holdWinners);
      const sells = t.broker.orders.filter((o) => o.side === "SELL");
      expect(sells).toHaveLength(holdWinners ? 0 : 1);
    }
  });

  it("AI 가 낮춘 비중의 매도가 실패하면 다음 판단에서 다시 판다 (오른 종목 덜 팔기가 붙잡지 않는다)", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    // AI 가 10% 로 낮췄는데 증권사가 매도 주문을 받지 않는다
    t.analyst.next = decision([["AAPL", 0.1]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.holdings.get("AAPL")).toBe(bought);
    expect((await loadState(t.paths.state)).live?.pendingCuts?.AAPL).toMatchObject({ from: bought, baseline: 0.4 });

    // 다음 판단에서 AI 가 같은 10% 를 다시 적어도 '낮추지 않았다'로 읽지 않고, 안 팔린 만큼을 다시 판다
    t.broker.onCreate = () => "fill";
    const retried = await runCycle(strategy, t.deps, { live: true, force: true });
    expect(retried.status).toBe("DONE");
    // AI 에게도 어느 종목이 덜 팔렸고 낮추기 전 비중이 얼마인지 알린다
    expect(t.analyst.inputs.at(-1)!.unfinishedCuts).toEqual([{ symbol: "AAPL", baseline: 0.4 }]);
    expect(buildUserMessage(t.analyst.inputs.at(-1)!)).toContain(
      "AAPL 은(는) 지난 판단에서 비중을 낮춰 팔기로 한 주식이 (주문 실패 등으로) 아직 다 팔리지 않았어요. 낮추기 전 비중 0.4 보다 낮게 적으면",
    );
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(2);
    expect(t.broker.holdings.get("AAPL")!).toBeLessThan(bought * 0.3);
    expect(await readFile(retried.reportPath!, "utf8")).toContain("AAPL: 지난 판단에서 팔기로 한 만큼이 아직 다 팔리지 않았어요");

    // 다 팔린 뒤에는 다시 오른 종목 덜 팔기가 적용된다: 250 → 500 으로 올라 목표를 넘어도 AI 가 낮추지 않으면 팔지 않는다
    t.broker.setPrice("AAPL", 500);
    const after = await runCycle(strategy, t.deps, { live: true, force: true });
    expect(after.status).toBe("DONE");
    expect(t.analyst.inputs.at(-1)!.portfolio.positions[0]!.weight).toBeGreaterThan(0.16);
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(2);
    expect(await readFile(after.reportPath!, "utf8")).not.toContain("아직 다 팔리지 않았어요");
    expect((await loadState(t.paths.state)).live?.pendingCuts).toBeUndefined();
  });

  it("주문 수 제한으로 미룬 매도도 다음 판단에서 판다", async () => {
    const t = await setup({ withUsData: false });
    const base = { market: "US", budget: 100, universe: ["AAPL", "VOO"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true };
    expect((await runCycle(testStrategy(base), t.deps, { live: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY", "BUY"]);

    // 둘 다 10% 로 낮췄지만 한 번에 주문 1건만 낼 수 있어서 하나는 미룬다
    const oneOrder = testStrategy({ ...base, maxOrdersPerRun: 1 });
    t.analyst.next = decision([["AAPL", 0.1], ["VOO", 0.1]]);
    expect((await runCycle(oneOrder, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL").map((o) => o.symbol)).toEqual(["AAPL"]);

    // AI 가 같은 비중을 다시 적으면 미뤄 둔 종목을 판다. 이미 판 종목은 다시 팔지 않는다
    expect((await runCycle(oneOrder, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL").map((o) => o.symbol)).toEqual(["AAPL", "VOO"]);
  });

  it("계좌 달러가 줄어 비중이 커 보여도 상한 때문에 팔지 않고, AI 에게 그 사정을 알린다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);
    // 계좌 현금이 예산만큼 있을 때는 따로 알릴 게 없다
    expect(buildUserMessage(t.analyst.inputs[0]!)).not.toContain("계좌의 현금이 남은 예산");

    // 달러를 다른 데 써서 계좌에 2달러만 남았다. 주가는 그대로인데 보유 30달러가 운용 금액(32달러)의 94% 로 잡힌다
    t.broker.buyingPower = 2;
    const out = await runCycle(strategy, t.deps, { live: true, force: true });
    expect(out.status).toBe("DONE");
    expect(t.analyst.inputs[1]!.portfolio.positions[0]!.weight).toBeGreaterThan(0.9);
    // 종목당 최대 비중(40%)을 넘어 보이지만 팔지 않는다
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);
    expect(buildUserMessage(t.analyst.inputs[1]!)).toMatch(/계좌의 현금이 남은 예산\(budget - net_invested\)보다 67\.97달러 적어서/);
    expect(await readFile(out.reportPath!, "utf8")).toContain("AI 가 비중을 낮추지 않아 0.938 그대로 둬요");

    // AI 가 스스로 비중을 낮추면 그때는 판다
    t.analyst.next = decision([["AAPL", 0.1]]);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY", "SELL"]);
  });

  it("AI 가 낮춘 만큼을 다 판 뒤 계좌 달러가 줄어도, 같은 비중이면 다시 팔지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    t.analyst.next = decision([["AAPL", 0.2]]);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY", "SELL"]);

    // 매도는 체결됐고, 그 뒤 달러를 다른 데 써서 비중이 20% → 95% 로 커 보인다
    t.broker.buyingPower = 1;
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.analyst.inputs.at(-1)!.portfolio.positions[0]!.weight).toBeGreaterThan(0.9);
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY", "SELL"]);
  });

  it("코드가 조금 더 많이 둔 종목도 AI 가 원한 비중을 기준으로 남겨서, 달러가 줄어도 같은 비중이면 팔지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");

    // 주가가 1.2% 올라 비중이 30.25% 가 됐고, AI 는 같은 30% 를 적는다. 코드는 30.25% 를 그대로 둔다
    t.broker.setPrice("AAPL", 253);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    const kept = (await loadState(t.paths.state)).live!.lastDecision!.positions[0]!;
    expect(kept.target_weight).toBeGreaterThan(0.3);
    expect(kept.target_weight).toBeLessThan(0.305);
    // 차이가 작아도 AI 가 원한 30% 를 남긴다. 안 남기면 다음 판단이 30.25% 와 비교해서 30% 를 '낮췄다'로 읽는다
    expect(kept.ai_weight).toBe(0.3);

    // 달러를 다른 데 써서 비중이 94% 로 커 보인다. AI 는 여전히 30% 다
    t.broker.buyingPower = 2;
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.analyst.inputs.at(-1)!.portfolio.positions[0]!.weight).toBeGreaterThan(0.9);
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);
  });

  it("AI 가 빠뜨린 종목은 비교 기준을 그대로 넘겨서, 다음에 평소 비중을 적어도 팔지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");

    // 달러가 줄어 비중이 94% 로 커 보이는 판단에서 AI 가 AAPL 을 빠뜨린다. 코드는 지금 비중을 그대로 둔다
    t.broker.buyingPower = 2;
    t.analyst.next = decision([]);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    const skipped = (await loadState(t.paths.state)).live!.lastDecision!.positions[0]!;
    expect(skipped.target_weight).toBeGreaterThan(0.9);
    // 판단이 없었으니 비교 기준은 지난번에 원한 30% 그대로다 (커 보이는 94% 가 기준이 되면 안 된다)
    expect(skipped.ai_weight).toBe(0.3);

    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);
  });

  it("상한 때문에 낸 매도는 AI 가 낮춘 매도로 적지 않아서, 그 뒤에 AI 가 실제로 낮춘 비중을 놓치지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 100, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    // 주가가 4배가 돼 비중이 63% 다. AI 는 50% 로 올려 적었지만 종목당 최대 40% 에 걸려 코드가 40% 까지 팔려고 한다. 그 매도가 실패한다
    t.broker.setPrice("AAPL", 1000);
    t.analyst.next = decision([["AAPL", 0.5]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(1);
    expect(t.broker.holdings.get("AAPL")).toBe(bought);
    // AI 가 낮춘 게 아니라 상한 때문에 판 것이라 덜 끝난 매도로 적지 않는다
    expect((await loadState(t.paths.state)).live?.pendingCuts).toBeUndefined();

    // 다음 판단에서 AI 가 50% → 35% 로 실제로 낮춘다. 상한(40%)이 아니라 AI 가 적은 35% 까지 판다
    t.broker.onCreate = () => "fill";
    t.analyst.next = decision([["AAPL", 0.35]]);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    // 운용 금액 190달러(보유 120 + 현금 70)의 35% 인 66.5달러를 남긴다
    expect(t.broker.holdings.get("AAPL")! * 1000).toBeCloseTo(66.5, 1);
  });

  it("매도가 실패한 뒤 AI 가 낮추기 전 비중으로 돌아가면 다시 붙잡는다 (달러가 줄어도 팔지 않는다)", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    // AI 가 10% 로 낮췄는데 매도가 실패한다
    t.analyst.next = decision([["AAPL", 0.1]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(1);

    // 그 뒤 달러가 줄어 비중이 95% 로 커 보이고, AI 는 마음을 바꿔 원래의 40% 를 다시 적는다.
    // 낮추기 전 비중(40%)과 비교하니 '낮추지 않았다'로 읽혀서 팔지 않는다
    t.broker.onCreate = () => "fill";
    t.broker.buyingPower = 2;
    t.analyst.next = decision([["AAPL", 0.4]]);
    const out = await runCycle(strategy, t.deps, { live: true, force: true });
    expect(out.status).toBe("DONE");
    expect(t.analyst.inputs.at(-1)!.portfolio.positions[0]!.weight).toBeGreaterThan(0.9);
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(1);
    expect(t.broker.holdings.get("AAPL")).toBe(bought);
    expect((await loadState(t.paths.state)).live?.pendingCuts).toBeUndefined();
  });

  it("전부 팔기로 한 종목은 덜 끝난 매도 기록이 없어도, AI 가 0 을 다시 적으면 남은 주식을 판다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");

    // AI 가 0 을 적어 전부 팔려는데 매도가 실패한다
    t.analyst.next = decision([["AAPL", 0]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.holdings.get("AAPL")!).toBeGreaterThan(0);

    // 덜 끝난 매도 기록이 없는 상태(이 기록을 남기기 전에 만들어진 state.json, 또는 조금만 남아 다 팔린 것으로 본 경우)를 만든다
    const state = await loadState(t.paths.state);
    delete state.live!.pendingCuts;
    await saveState(t.paths.state, state);

    // 지난번에도 0, 이번에도 0 이다. '낮추지 않았다'며 붙잡지 않고 전부 판다
    t.broker.onCreate = () => "fill";
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.holdings.get("AAPL") ?? 0).toBe(0);
  });

  it("시험 실행에서 남은 매도 기록은 '지난 시험 실행'이라고 적고, 실전 기록과 섞지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    // 실전 스위치를 끄고 두 번 돌린다. AI 는 두 번 다 10% 를 적는다
    t.analyst.next = decision([["AAPL", 0.1]]);
    expect((await runCycle(strategy, t.deps, { live: false, force: true })).status).toBe("DONE");
    const second = await runCycle(strategy, t.deps, { live: false, force: true });
    expect(second.status).toBe("DONE");
    const report = await readFile(second.reportPath!, "utf8");
    expect(report).toContain("AAPL: 지난 시험 실행에서 팔기로 한 만큼이 그대로 있어요 (시험 실행이라 주문을 내지 않았어요. 지금 0.16주,");
    expect(report).not.toContain("지난 판단에서 팔기로 한 만큼이 아직 다 팔리지 않았어요");
    // 주문은 내지 않았고, 실전 쪽 기록은 건드리지 않는다
    expect(t.broker.holdings.get("AAPL")).toBe(bought);
    const state = await loadState(t.paths.state);
    expect(state.live?.pendingCuts).toBeUndefined();
    expect(state.dry?.pendingCuts?.AAPL).toMatchObject({ from: bought, baseline: null });
  });

  it("계좌 현금이 모자랄 때 AI 에게 주는 설명은 보유 종목과 지난 판단이 있는지에 맞춘다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.3]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    t.broker.buyingPower = 2;
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    const input = t.analyst.inputs[1]!;

    // 보유 종목과 지난 판단이 있고 오른 종목 덜 팔기를 켰을 때
    const full = buildUserMessage(input);
    expect(full).toContain("운용 금액이 그만큼 작게 잡혀 있어요. 계좌 현금이 줄면 주가가 그대로여도 보유 종목의 weight 가 커져요.");
    expect(full).toContain("weight 가 커 보인다는 것만으로 목표 비중을 낮추지 마세요.");
    expect(full).toContain("이때는 종목당 최대 비중도 더 사는 것만 막아요 (예산만큼 현금이 있었다고 쳐도 넘는 만큼은 코드가 팔아요).");
    expect(full).toContain("목표를 지난번보다 낮추면 코드는 지금의 작은 운용 금액 기준으로 그 비중까지 팔아요.");

    // 지난 판단이 없거나 오른 종목 덜 팔기를 껐으면 '코드가 팔지 않는다'고 약속하지 않는다
    for (const other of [
      { ...input, previous: null },
      { ...input, constraints: { ...input.constraints, holdWinners: false } },
    ]) {
      const text = buildUserMessage(other);
      expect(text).toContain("weight 가 커진 것이 주가 때문인지 계좌 현금 때문인지 가려서 판단하세요.");
      expect(text).toContain("보유 종목의 목표를 지금 weight 보다 낮게 적으면 그만큼 팔려요.");
      expect(text).not.toContain("코드가 그 이유로 팔지 않으니");
    }

    // 보유 종목이 없으면 보유 종목 이야기는 하지 않는다
    const empty = buildUserMessage({ ...input, portfolio: { ...input.portfolio, positions: [] } });
    expect(empty).toContain("운용 금액이 그만큼 작게 잡혀 있어요.");
    expect(empty).not.toContain("보유 종목의 weight");
    expect(empty).not.toContain("낮추지 마세요");
  });

  it("AI 가 소수 다섯째 자리까지 적어도, 저장할 때의 반올림 때문에 '낮췄다'로 읽지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.33336]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    expect((await loadState(t.paths.state)).live!.lastDecision!.positions[0]!.target_weight).toBe(0.3334);
    // 달러가 줄어 비중이 94% 로 커 보이고, AI 는 같은 0.33336 을 적는다
    t.broker.buyingPower = 2;
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.map((o) => o.side)).toEqual(["BUY"]);
    expect((await loadState(t.paths.state)).live?.pendingCuts).toBeUndefined();
  });

  it("최소 현금 때문에 낸 매도는, AI 가 지난번보다 낮췄어도 지금 비중 이상을 원했으면 덜 끝난 매도로 적지 않는다", async () => {
    const t = await setup({ withUsData: false });
    const base = { market: "US", budget: 100, universe: ["AAPL", "VOO", "MSFT"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true };
    const strategy = testStrategy(base);
    t.analyst.next = decision([["AAPL", 0.4], ["VOO", 0.4], ["MSFT", 0]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");

    // AAPL 이 250 → 200 으로 내려 비중 34.8%. AI 는 AAPL 을 40% → 35% 로 낮췄지만 지금 비중보다는 높다.
    // MSFT 40% 를 새로 사려 해서 합이 115% 라, 최소 현금 규칙이 AAPL 을 비율대로 줄여 판다. 그 매도가 실패한다
    t.broker.setPrice("AAPL", 200);
    t.analyst.next = decision([["AAPL", 0.35], ["VOO", 0.4], ["MSFT", 0.4]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL").map((o) => o.symbol)).toContain("AAPL");
    // AI 가 원한 35% 는 지금 비중 34.8% 보다 커서, 이 매도는 AI 가 낮춰서가 아니다
    expect((await loadState(t.paths.state)).live?.pendingCuts?.AAPL).toBeUndefined();
  });

  it("덜 끝난 매도 기록은 현재가를 못 받은 판단이 끼어도 이어져서, 현재가가 돌아오면 다시 판다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    t.analyst.next = decision([["AAPL", 0.1]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    const cut = (await loadState(t.paths.state)).live?.pendingCuts?.AAPL;
    expect(cut).toMatchObject({ from: bought, baseline: 0.4 });

    // 현재가를 못 받은 판단: 주문을 세우지 못하지만 기록은 그대로 넘긴다
    t.broker.onCreate = () => "fill";
    t.broker.setPrice("AAPL", 0);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(1);
    expect((await loadState(t.paths.state)).live?.pendingCuts?.AAPL).toEqual(cut);

    // 현재가가 돌아오고 AI 가 같은 10% 를 적으면 판다
    t.broker.setPrice("AAPL", 250);
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    expect(t.broker.orders.filter((o) => o.side === "SELL")).toHaveLength(2);
    expect(t.broker.holdings.get("AAPL")!).toBeLessThan(bought * 0.3);
  });

  it("AI 가 같은 종목을 두 번 적으면 주문과 기록 모두 처음 값을 쓴다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({ market: "US", budget: 100, universe: ["AAPL"], maxOrderAmount: 50, minTradeAmount: 1, holdWinners: true });
    t.analyst.next = decision([["AAPL", 0.4]]);
    expect((await runCycle(strategy, t.deps, { live: true })).status).toBe("DONE");
    const bought = t.broker.holdings.get("AAPL")!;

    // 처음 값 0.1 로 팔고, 기록도 0.1 기준이다 (뒤에 나온 0.4 를 쓰지 않는다)
    t.analyst.next = decision([["AAPL", 0.1], ["AAPL", 0.4]]);
    t.broker.onCreate = (req) => (req.side === "SELL" ? new TossApiError(400, "invalid-request", "주문을 받을 수 없어요") : "fill");
    expect((await runCycle(strategy, t.deps, { live: true, force: true })).status).toBe("DONE");
    const state = await loadState(t.paths.state);
    expect(state.live!.lastDecision!.positions[0]).toMatchObject({ target_weight: 0.1 });
    expect(state.live!.lastDecision!.positions[0]!.ai_weight).toBeUndefined();
    expect(state.live?.pendingCuts?.AAPL).toMatchObject({ from: bought, baseline: 0.4 });
  });

  it("도전 몫으로 표시한 종목은 한도만큼 작게 처음부터 사고, 리포트·텔레그램·기록에 도전 몫이라고 남긴다", async () => {
    const t = await setup({ withUsData: false });
    const strategy = testStrategy({
      market: "US",
      budget: 100,
      universe: ["AAPL", "VOO", "MSFT"],
      maxOrderAmount: 50,
      minTradeAmount: 1,
      challengeMaxWeightPerStock: 0.03,
      challengeMaxTotalWeight: 0.1,
    });
    const d = decision([["AAPL", 0.4], ["VOO", 0], ["MSFT", 0.2]]);
    d.positions[2]!.challenge = true;
    t.analyst.next = d;
    const r = await runCycle(strategy, t.deps, { live: true });
    expect(r.status).toBe("DONE");
    // AI 에게 한도를 알린다
    expect(t.analyst.inputs.at(-1)!.constraints.challenge).toEqual({ maxPerStock: 0.03, maxTotal: 0.1 });
    // MSFT 는 20% 가 아니라 3%($3) 만 산다. 리밸런싱 문턱(5% = $5)보다 작아도 처음 담는 도전 몫이라 주문이 나간다
    const buys = t.broker.orders.map((o) => [o.symbol, "orderAmount" in o ? o.orderAmount : o.quantity]);
    expect(buys).toEqual([["AAPL", "40.00"], ["MSFT", "3.00"]]);
    const report = await readFile(r.reportPath!, "utf8");
    expect(report).toContain("(도전 몫) | 0.0% | 3.0% | 20.0% |");
    expect(report).toContain("MSFT 은(는) 도전 몫이라 0.2 대신 0.03 까지만 담아요 (도전 몫은 종목당 최대 0.03)");
    expect(t.notices.at(-1)!.html).toContain("MSFT 0% → 3% (도전)");
    const saved = (await loadState(t.paths.state)).live!.lastDecision!.positions.find((p) => p.symbol === "MSFT")!;
    expect(saved).toMatchObject({ target_weight: 0.03, ai_weight: 0.2, challenge: true });
    expect((await loadState(t.paths.state)).live!.lastDecision!.positions.find((p) => p.symbol === "AAPL")!.challenge).toBeUndefined();
  });

  it("텔레그램에는 아이콘 없이 한 줄 정리와 주문·비중·계좌·시장만 보낸다", async () => {
    const t = await setup({ withUsData: false });
    t.analyst.next = { ...decision([["AAPL", 0.4], ["VOO", 0.4]]), summary: "애플과 S&P500 에 40%씩 넣어요. 실적이 안정적이에요." };
    expect((await runCycle(t.strategy, t.deps, { live: true })).status).toBe("DONE");
    expect(t.notices.at(-1)!.html!.split("\n")).toEqual([
      "<b>AI 리밸런싱 완료</b>",
      "12월 8일 (화) 00:35 · 첫 판단",
      "",
      "<b>애플과 S&amp;P500 에 40%씩 넣어요.</b>",
      "",
      "<b>주문</b>  매수 AAPL $40.00 체결, 매수 VOO $40.00 체결",
      "<b>비중</b>  AAPL 0% → 40% · VOO 0% → 40% · 현금 20%",
      "<b>계좌</b>  $100.00 (예산 대비 +0.0%) · 베타 0.8",
      expect.stringMatching(/^<b>시장<\/b>  .+ · 다음 판단 7일 뒤$/),
      "",
      "<blockquote expandable>실적이 안정적이에요.</blockquote>",
    ]);
    // 시험 실행은 제목과 주문 상태로 알린다
    const dry = await setup({ withUsData: false });
    await runCycle(dry.strategy, dry.deps, { live: false });
    expect(dry.notices.at(-1)!.html).toMatch(/^<b>\[실전 스위치 꺼짐\] AI 리밸런싱 완료<\/b>/);
    expect(dry.notices.at(-1)!.html).toContain("<b>주문</b>  매수 AAPL $40.00 (시험, 주문 안 냄)");
  });
});

