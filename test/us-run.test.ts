import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildUserMessage } from "../src/ai/analyst";
import { FinnhubClient } from "../src/data/finnhub";
import { SecClient } from "../src/data/sec";
import type { Notice } from "../src/notify";
import { runCycle, type RunDeps } from "../src/run";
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
      "<b>계좌</b>  $100.00 (예산 대비 +0.0%)",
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

