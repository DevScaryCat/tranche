import { describe, expect, it } from "vitest";
import {
  FinnhubClient,
  INSIDER_TRADES_PER_CALL,
  parseInsiderTrades,
  parsePeers,
  summarizeInsiderTrades,
  type InsiderTrade,
} from "../src/data/finnhub";
import { fakeUsFetch } from "./us-fixtures";

const NOW = new Date("2026-12-08T00:35:00+09:00"); // UTC 날짜로는 2026-12-07
const noSleep = async () => {};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** Finnhub /stock/insider-transactions 응답의 한 줄 (사람 이름은 지어낸 거예요) */
function row(
  name: string,
  transactionDate: string,
  transactionCode: string,
  change: number,
  transactionPrice: number | undefined,
  extra: Record<string, unknown> = {},
) {
  return {
    name,
    share: 50_000,
    change,
    filingDate: transactionDate,
    transactionDate,
    transactionCode,
    ...(transactionPrice === undefined ? {} : { transactionPrice }),
    id: "0000000000-26-000001",
    symbol: "AAPL",
    ...extra,
  };
}

/** 정리된 거래 한 건. 단가를 안 주면 100달러예요 */
function trade(name: string, date: string, code: string, shares: number, price: number | null = 100): InsiderTrade {
  return { name, date, filingDate: date, code, shares, price, value: price === null ? null : Math.round(shares * price), sharesAfter: 0 };
}

const NONE = { count: 0, shares: 0, value: 0, people: 0 };

describe("Finnhub 내부자 거래 정리", () => {
  it("주식 수는 부호 없이, 금액은 1달러 단위로 맞추고 최근 거래부터 줘요", () => {
    const trades = parseInsiderTrades({
      symbol: "AAPL",
      data: [
        row("DOE  JANE ", "2026-11-03", "S", -10_000, 227.6325, { share: 90_000, filingDate: "2026-11-05" }),
        row("Roe Richard", "2026-11-20", "p", 5_000, 24.5, { share: 15_000, filingDate: "2026-11-21" }),
        row("Poe Sam", "2026-10-01T00:00:00", "P", 7, 10.07, { share: 7, filingDate: "2026-10-02T00:00:00" }),
      ],
    });
    expect(trades).toEqual([
      { name: "Roe Richard", date: "2026-11-20", filingDate: "2026-11-21", code: "P", shares: 5_000, price: 24.5, value: 122_500, sharesAfter: 15_000 },
      { name: "DOE JANE", date: "2026-11-03", filingDate: "2026-11-05", code: "S", shares: 10_000, price: 227.6325, value: 2_276_325, sharesAfter: 90_000 },
      // 7 × 10.07 = 70.49 → 70
      { name: "Poe Sam", date: "2026-10-01", filingDate: "2026-10-02", code: "P", shares: 7, price: 10.07, value: 70, sharesAfter: 7 },
    ]);
  });

  it("단가가 0 이거나 없으면 단가와 금액을 null 로 둬요", () => {
    const trades = parseInsiderTrades({
      data: [
        row("Doe Jane", "2026-10-01", "A", 20_000, 0), // 보상으로 받은 주식
        row("Poe Sam", "2026-09-15", "G", -500, undefined), // 증여
        row("Roe Richard", "2026-09-01", "S", -100, -5), // 말이 안 되는 단가
      ],
    });
    expect(trades.map((t) => [t.code, t.shares, t.price, t.value])).toEqual([
      ["A", 20_000, null, null],
      ["G", 500, null, null],
      ["S", 100, null, null],
    ]);
  });

  it("주식 수가 바뀌지 않았거나 거래일이 없는 줄은 버려요", () => {
    const trades = parseInsiderTrades({
      data: [
        row("Zero Change", "2026-11-10", "M", 0, 10),
        row("No Change Field", "2026-11-10", "M", Number.NaN, 10),
        row("Empty Date", "", "P", 100, 10),
        row("Broken Date", "2026-13-45", "P", 100, 10),
        { name: "Missing Date", share: 1, change: 100, filingDate: "2026-11-30", transactionCode: "P", transactionPrice: 10 },
        row("Kept", "2026-11-10", "P", 100, 10),
      ],
    });
    expect(trades.map((t) => t.name)).toEqual(["Kept"]);
  });

  it("빠진 값은 비워 두고(공시일 null, 이름·코드 빈 글자, 보유 수 0) 거래는 남겨요", () => {
    expect(parseInsiderTrades({ data: [{ change: -300, transactionDate: "2026-11-10" }] })).toEqual([
      { name: "", date: "2026-11-10", filingDate: null, code: "", shares: 300, price: null, value: null, sharesAfter: 0 },
    ]);
  });

  it("같은 날 거래는 나중에 공시된 것부터, 그것도 같으면 받은 순서대로 줘요", () => {
    const trades = parseInsiderTrades({
      data: [
        row("First", "2026-11-10", "S", -1, 10, { filingDate: "2026-11-11" }),
        row("Second", "2026-11-10", "S", -1, 10, { filingDate: "2026-11-12" }),
        row("Third", "2026-11-10", "S", -1, 10, { filingDate: "2026-11-11" }),
        row("Newest", "2026-11-12", "S", -1, 10, { filingDate: "2026-11-12" }),
      ],
    });
    expect(trades.map((t) => t.name)).toEqual(["Newest", "Second", "First", "Third"]);
  });

  it("응답이 비었거나 모양이 다르면 빈 목록이에요", () => {
    expect(parseInsiderTrades(null)).toEqual([]);
    expect(parseInsiderTrades(undefined)).toEqual([]);
    expect(parseInsiderTrades({})).toEqual([]);
    expect(parseInsiderTrades({ data: [] })).toEqual([]);
    expect(parseInsiderTrades({ data: "없음" } as never)).toEqual([]);
    expect(parseInsiderTrades({ data: [null, "x"] } as never)).toEqual([]);
  });
});

describe("Finnhub 내부자 거래 요약", () => {
  it("90일·365일 창의 양 끝 날짜를 포함하고, 그 밖과 미래 날짜는 빼요", () => {
    const s = summarizeInsiderTrades(
      [
        trade("Kim Alex", "2026-12-07", "P", 100, 10), // 오늘
        trade("Kim Alex", "2026-09-08", "P", 200, 10), // 딱 90일 전 → 90일 창 안
        trade("Lee Jordan", "2026-09-07", "P", 400, 10), // 91일 전 → 365일 창에만
        trade("Lee Jordan", "2025-12-07", "S", 800, 10), // 딱 365일 전 → 365일 창 안
        trade("Park Casey", "2025-12-06", "S", 1_600, 10), // 366일 전 → 밖
        trade("Park Casey", "2026-12-08", "P", 3_200, 10), // 내일 날짜(공시 오타) → 밖
        trade("Kim Alex", "2026-11-01", "A", 50, null), // 기타: 두 창 모두
        trade("Kim Alex", "2026-06-01", "F", 50, null), // 기타: 365일 창에만
      ],
      NOW,
    );
    expect(s.last90d).toEqual({ buys: { count: 2, shares: 300, value: 3_000, people: 1 }, sells: NONE, otherCount: 1 });
    expect(s.last365d).toEqual({
      buys: { count: 3, shares: 700, value: 7_000, people: 2 },
      sells: { count: 1, shares: 800, value: 8_000, people: 1 },
      otherCount: 2,
    });
    expect(s.lastOpenMarketBuy).toBe("2026-12-07");
  });

  it("공개시장 매수(P)·매도(S)만 따로 세고 나머지 코드는 건수만 남겨요", () => {
    const s = summarizeInsiderTrades(
      [
        trade("Kim Alex", "2026-11-20", "P", 1_000, 24.5),
        trade("Kim Alex", "2026-11-21", "P", 500, 25),
        trade("Lee Jordan", "2026-11-22", "S", 2_000, 30),
        trade("Lee Jordan", "2026-11-23", "A", 9_000, null),
        trade("Lee Jordan", "2026-11-23", "M", 9_000, 5),
        trade("Lee Jordan", "2026-11-23", "F", 4_000, 30),
        trade("Park Casey", "2026-11-24", "G", 100, null),
        trade("Park Casey", "2026-11-25", "", 100, null),
      ],
      NOW,
    );
    expect(s.last90d).toEqual({
      buys: { count: 2, shares: 1_500, value: 37_000, people: 1 }, // 24,500 + 12,500
      sells: { count: 1, shares: 2_000, value: 60_000, people: 1 },
      otherCount: 5,
    });
    expect(s.last365d).toEqual(s.last90d);
  });

  it("단가를 모르는 거래는 건수와 주식 수에만 넣고, 금액은 1달러 단위로 반올림해요", () => {
    const s = summarizeInsiderTrades(
      [
        { ...trade("Kim Alex", "2026-11-20", "S", 10), value: 100.4 },
        { ...trade("Lee Jordan", "2026-11-21", "S", 20), value: 200.4 },
        trade("Park Casey", "2026-11-22", "S", 30, null),
      ],
      NOW,
    );
    expect(s.last90d.sells).toEqual({ count: 3, shares: 60, value: 301, people: 3 }); // 300.8 → 301
    expect(s.largest.map((t) => [t.name, t.value])).toEqual([
      ["Lee Jordan", 200],
      ["Kim Alex", 100],
    ]);
  });

  it("같은 사람은 이름의 대소문자·띄어쓰기가 달라도 한 명으로 세요", () => {
    const s = summarizeInsiderTrades(
      [trade("KIM ALEX", "2026-11-20", "P", 1), trade("Kim  Alex", "2026-11-21", "P", 1), trade("kim alex ", "2026-11-22", "P", 1)],
      NOW,
    );
    expect(s.last90d.buys).toMatchObject({ count: 3, people: 1 });
    expect(s.clusterBuy).toBe(false);
  });

  describe("여럿이 함께 산 신호 (clusterBuy)", () => {
    const cluster = (trades: InsiderTrade[]) => summarizeInsiderTrades(trades, NOW).clusterBuy;
    const buy = (name: string, date: string) => trade(name, date, "P", 1);
    const kim = (date: string) => buy("Kim Alex", date);
    const lee = (date: string) => buy("Lee Jordan", date);
    const park = (date: string) => buy("Park Casey", date);

    it("서로 다른 3명이 30일 간격 안에 사면 true 예요", () => {
      // 10월 1일 → 10월 31일 = 30일
      expect(cluster([kim("2026-10-01"), lee("2026-10-15"), park("2026-10-31")])).toBe(true);
    });

    it("31일에 걸쳐 있으면 false 예요", () => {
      expect(cluster([kim("2026-10-01"), lee("2026-10-15"), park("2026-11-01")])).toBe(false);
    });

    it("첫 매수가 아니라 어느 30일을 잡아도 3명이 모이면 true 예요", () => {
      // Kim(0일) · Lee(20일) · Park(40일) · Choi(45일) → Lee~Choi 가 25일 안
      expect(cluster([kim("2026-08-01"), lee("2026-08-21"), park("2026-09-10"), buy("Choi Morgan", "2026-09-15")])).toBe(true);
      // Choi 가 없으면 어느 30일에도 2명뿐
      expect(cluster([kim("2026-08-01"), lee("2026-08-21"), park("2026-09-10")])).toBe(false);
    });

    it("두 명이 여러 번 산 것, 매도, 보상으로 받은 주식은 세지 않아요", () => {
      expect(cluster([kim("2026-10-01"), lee("2026-10-02"), kim("2026-10-03")])).toBe(false);
      const sold = (name: string, date: string) => trade(name, date, "S", 1);
      expect(cluster([sold("Kim Alex", "2026-10-01"), sold("Lee Jordan", "2026-10-02"), sold("Park Casey", "2026-10-03")])).toBe(false);
      expect(cluster([kim("2026-10-01"), lee("2026-10-02"), trade("Park Casey", "2026-10-03", "A", 1)])).toBe(false);
    });

    it("최근 365일 안의 매수만 봐요", () => {
      // 세 명 모두 365일 밖
      expect(cluster([kim("2025-10-01"), lee("2025-10-02"), park("2025-10-03")])).toBe(false);
      // 한 명이 365일 창 바로 밖(2025-12-06)
      expect(cluster([kim("2025-12-06"), lee("2025-12-07"), park("2025-12-08")])).toBe(false);
      // 세 명 모두 창 안
      expect(cluster([kim("2025-12-07"), lee("2025-12-08"), park("2025-12-09")])).toBe(true);
    });

    it("오늘보다 뒤 날짜로 적힌 매수는 세지 않아요", () => {
      expect(cluster([kim("2026-12-06"), lee("2026-12-07"), park("2026-12-08")])).toBe(false);
    });
  });

  it("최근 365일의 매수·매도 가운데 금액이 큰 5건을 큰 순서로 골라요", () => {
    const s = summarizeInsiderTrades(
      [
        trade("A", "2026-11-01", "S", 1_000), // 100,000
        trade("B", "2026-10-01", "P", 300), // 30,000
        trade("C", "2026-09-01", "S", 5_000), // 500,000
        trade("D", "2026-08-01", "S", 200), // 20,000
        trade("E", "2026-07-01", "P", 4_000), // 400,000
        trade("F", "2026-06-01", "S", 100), // 10,000 → 6번째라 빠져요
        trade("G", "2026-05-01", "A", 90_000), // 기타 코드 → 빠져요
        trade("H", "2026-04-01", "S", 90_000, null), // 단가를 몰라요 → 빠져요
        trade("I", "2025-11-01", "S", 90_000), // 365일 밖 → 빠져요
      ],
      NOW,
    );
    expect(s.largest).toEqual([
      { name: "C", date: "2026-09-01", code: "S", shares: 5_000, price: 100, value: 500_000 },
      { name: "E", date: "2026-07-01", code: "P", shares: 4_000, price: 100, value: 400_000 },
      { name: "A", date: "2026-11-01", code: "S", shares: 1_000, price: 100, value: 100_000 },
      { name: "B", date: "2026-10-01", code: "P", shares: 300, price: 100, value: 30_000 },
      { name: "D", date: "2026-08-01", code: "S", shares: 200, price: 100, value: 20_000 },
    ]);
  });

  it("금액이 같으면 최근 거래를 먼저 골라요", () => {
    const s = summarizeInsiderTrades([trade("Old", "2026-06-01", "S", 10), trade("New", "2026-11-01", "P", 10)], NOW);
    expect(s.largest.map((t) => t.name)).toEqual(["New", "Old"]);
  });

  it("가장 최근 공개시장 매수일은 365일보다 오래됐어도 알려주고, 없으면 null 이에요", () => {
    const old = summarizeInsiderTrades(
      [trade("Kim Alex", "2024-03-01", "P", 10), trade("Kim Alex", "2023-01-01", "P", 10), trade("Lee Jordan", "2026-11-01", "S", 10)],
      NOW,
    );
    expect(old.lastOpenMarketBuy).toBe("2024-03-01");
    expect(old.last365d.buys).toEqual(NONE);

    expect(summarizeInsiderTrades([trade("Lee Jordan", "2026-11-01", "S", 10)], NOW).lastOpenMarketBuy).toBeNull();
    // 미래 날짜로 적힌 매수는 믿지 않아요
    expect(summarizeInsiderTrades([trade("Lee Jordan", "2027-01-01", "P", 10)], NOW).lastOpenMarketBuy).toBeNull();
  });

  it("거래가 없으면 모두 0 이에요", () => {
    expect(summarizeInsiderTrades([], NOW)).toEqual({
      last90d: { buys: NONE, sells: NONE, otherCount: 0 },
      last365d: { buys: NONE, sells: NONE, otherCount: 0 },
      clusterBuy: false,
      largest: [],
      lastOpenMarketBuy: null,
    });
  });

  it("정리한 응답을 그대로 넣어 요약할 수 있어요", () => {
    const trades = parseInsiderTrades({
      data: [
        row("Kim Alex", "2026-11-18", "P", 2_000, 25),
        row("Lee Jordan", "2026-11-20", "P", 1_000, 24),
        row("Park Casey", "2026-12-01", "P", 4_000, 26),
        row("Kim Alex", "2026-08-03", "S", -10_000, 30),
        row("Kim Alex", "2026-08-03", "A", 20_000, 0),
      ],
    });
    expect(summarizeInsiderTrades(trades, NOW)).toEqual({
      last90d: { buys: { count: 3, shares: 7_000, value: 178_000, people: 3 }, sells: NONE, otherCount: 0 },
      last365d: {
        buys: { count: 3, shares: 7_000, value: 178_000, people: 3 },
        sells: { count: 1, shares: 10_000, value: 300_000, people: 1 },
        otherCount: 1,
      },
      clusterBuy: true,
      largest: [
        { name: "Kim Alex", date: "2026-08-03", code: "S", shares: 10_000, price: 30, value: 300_000 },
        { name: "Park Casey", date: "2026-12-01", code: "P", shares: 4_000, price: 26, value: 104_000 },
        { name: "Kim Alex", date: "2026-11-18", code: "P", shares: 2_000, price: 25, value: 50_000 },
        { name: "Lee Jordan", date: "2026-11-20", code: "P", shares: 1_000, price: 24, value: 24_000 },
      ],
      lastOpenMarketBuy: "2026-12-01",
    });
  });
});

describe("Finnhub 같은 업종 종목", () => {
  it("대문자로 맞추고 자기 자신·중복·빈 값을 빼요", () => {
    expect(parsePeers(["AAPL", "DELL", "hpq", " wdc ", "DELL", "", 42, null], "aapl")).toEqual(["DELL", "HPQ", "WDC"]);
  });

  it("자기 자신을 뺀 뒤 10개까지만 남겨요", () => {
    const others = Array.from({ length: 12 }, (_, i) => `T${i + 1}`);
    expect(parsePeers(["AAPL", ...others], "AAPL")).toEqual(others.slice(0, 10));
    // 자기 자신이 목록 뒤쪽에 있어도 10개를 채워요
    expect(parsePeers([...others.slice(0, 10), "AAPL"], "AAPL")).toEqual(others.slice(0, 10));
  });

  it("클래스 주식은 BRK-B 와 BRK.B 를 같은 종목으로 봐요", () => {
    expect(parsePeers(["BRK.B", "JPM", "BRK.A"], "BRK-B")).toEqual(["JPM"]);
    // 같은 회사의 다른 클래스는 경쟁사가 아니에요. 클래스 표시가 없는 종목은 그대로 둬요.
    expect(parsePeers(["BRK.A", "BRK-A", "BF.B", "CODI"], "BRK.B")).toEqual(["BF.B", "CODI"]);
    expect(parsePeers(["GOOG", "META", "BRK.A"], "GOOGL")).toEqual(["GOOG", "META", "BRK.A"]);
    expect(parsePeers(["BRK-B", "JPM"], "BRK.B")).toEqual(["JPM"]);
  });

  it("응답이 목록이 아니면 빈 목록이에요", () => {
    expect(parsePeers(null, "AAPL")).toEqual([]);
    expect(parsePeers({ error: "x" }, "AAPL")).toEqual([]);
  });
});

describe("Finnhub 클라이언트: 내부자 거래·같은 업종·시장 뉴스", () => {
  const insiderBody = {
    symbol: "AAPL",
    data: [row("Kim Alex", "2026-11-18", "P", 2_000, 25), row("Lee Jordan", "2026-08-03", "S", -10_000, 30), row("Zero Change", "2026-08-03", "M", 0, 5)],
  };

  it("내부자 거래를 최근 365일로 묻고, 키는 헤더로 보내요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/stock/insider-transactions": () => json(insiderBody) });
    const fh = new FinnhubClient("secret-key", fetchImpl, noSleep, 0);
    const trades = await fh.insiderTransactions("AAPL", NOW);
    expect(trades).toEqual([
      { name: "Kim Alex", date: "2026-11-18", filingDate: "2026-11-18", code: "P", shares: 2_000, price: 25, value: 50_000, sharesAfter: 50_000 },
      { name: "Lee Jordan", date: "2026-08-03", filingDate: "2026-08-03", code: "S", shares: 10_000, price: 30, value: 300_000, sharesAfter: 50_000 },
    ]);
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/api/v1/stock/insider-transactions");
    expect(Object.fromEntries(url.searchParams)).toEqual({ symbol: "AAPL", from: "2025-12-07", to: "2026-12-07" });
    expect(requests[0]!.url).not.toContain("secret-key");
    expect(requests[0]!.headers["X-Finnhub-Token"]).toBe("secret-key");
  });

  it("내부자 거래를 볼 기간을 바꿀 수 있고, 클래스 주식은 점으로 물어봐요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/stock/insider-transactions": () => json(insiderBody) });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    await fh.insiderTransactions("BRK-B", NOW, 90);
    expect(Object.fromEntries(new URL(requests[0]!.url).searchParams)).toEqual({ symbol: "BRK.B", from: "2026-09-08", to: "2026-12-07" });
  });

  it("응답이 100건 한도에 걸렸는지 알려줘요", async () => {
    let rows = 0;
    const { fetchImpl, requests } = fakeUsFetch({
      // 첫 줄은 주식 수가 바뀌지 않아 버려지는 줄이에요
      "finnhub.io/api/v1/stock/insider-transactions": () =>
        json({ data: Array.from({ length: rows }, (_, i) => row(`Person ${i}`, "2026-11-18", i === 0 ? "M" : "S", i === 0 ? 0 : -10, 30)) }),
    });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    const page = async (n: number) => {
      rows = n;
      return fh.insiderTransactionsPage("AAPL", NOW);
    };

    // 버린 줄이 있어도, 받은 줄 수(100)로 판단해요
    const full = await page(INSIDER_TRADES_PER_CALL);
    expect(full.trades).toHaveLength(99);
    expect(full.capped).toBe(true);

    const fewer = await page(INSIDER_TRADES_PER_CALL - 1);
    expect(fewer.trades).toHaveLength(98);
    expect(fewer.capped).toBe(false);

    // 100건보다 많이 왔으면 한도가 걸리지 않은 응답이에요
    expect((await page(INSIDER_TRADES_PER_CALL + 1)).capped).toBe(false);
    expect((await page(0)).capped).toBe(false);

    // 한 번만 요청해요 (다음 쪽을 알아서 더 받지 않아요)
    expect(requests).toHaveLength(4);
    expect(Object.fromEntries(new URL(requests[0]!.url).searchParams)).toEqual({ symbol: "AAPL", from: "2025-12-07", to: "2026-12-07" });
  });

  it("내부자 거래가 요금제로 막혀 있으면 그 자료만 실패하고, 이번 실행 동안 다시 묻지 않아요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({
      "finnhub.io/api/v1/stock/insider-transactions": () => new Response("{}", { status: 403 }),
      "finnhub.io/api/v1/stock/peers": () => json(["AAPL", "DELL"]),
    });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    await expect(fh.insiderTransactions("AAPL", NOW)).rejects.toThrow(/요금제/);
    await expect(fh.insiderTransactionsPage("MSFT", NOW)).rejects.toThrow(/요금제/);
    expect(requests).toHaveLength(1);
    expect(await fh.peers("AAPL")).toEqual(["DELL"]);
  });

  it("같은 업종 종목에서 자기 자신과 같은 회사의 다른 클래스를 빼고 돌려줘요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/stock/peers": () => json(["BRK.B", "jpm", "BAC", "BRK.A"]) });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    expect(await fh.peers("BRK-B")).toEqual(["JPM", "BAC"]);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/api/v1/stock/peers");
    expect(Object.fromEntries(url.searchParams)).toEqual({ symbol: "BRK.B" });
  });

  it("같은 업종 종목 응답이 목록이 아니면 빈 목록이에요", async () => {
    const { fetchImpl } = fakeUsFetch({ "finnhub.io/api/v1/stock/peers": () => json({}) });
    expect(await new FinnhubClient("k", fetchImpl, noSleep, 0).peers("AAPL")).toEqual([]);
  });

  it("시장 뉴스는 general 분류로 받아서 종목 뉴스와 같은 방식으로 골라요", async () => {
    const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const story = (id: number, datetime: number, headline: string, source: string) => ({
      category: "top news",
      datetime,
      headline,
      id,
      image: "",
      related: "",
      source,
      summary: `<p>${headline} summary</p>`,
      url: `https://example.com/${id}`,
    });
    const body = [
      story(1, at("2026-11-20T09:00:00Z"), "Old market story", "CNBC"), // 3일보다 오래됨 → 빠져요
      story(2, at("2026-12-06T09:00:00Z"), "Chipmakers rally on demand outlook", "CNBC"),
      story(4, at("2026-12-07T14:00:00Z"), "Fed holds rates steady", "Reuters"),
      story(3, at("2026-12-07T13:00:00Z"), "Fed  holds RATES steady", "MarketWatch"), // 같은 제목 → 빠져요
    ];
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/news": () => json(body) });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    const items = await fh.marketNews({ lookbackDays: 3, limit: 15, now: NOW });
    expect(items).toEqual([
      { title: "Fed holds rates steady", summary: "Fed holds rates steady summary", publishedAt: "2026-12-07 23:00", url: "https://example.com/4", source: "Reuters" },
      {
        title: "Chipmakers rally on demand outlook",
        summary: "Chipmakers rally on demand outlook summary",
        publishedAt: "2026-12-06 18:00",
        url: "https://example.com/2",
        source: "CNBC",
      },
    ]);
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/api/v1/news");
    expect(Object.fromEntries(url.searchParams)).toEqual({ category: "general" });
    expect(requests[0]!.headers["X-Finnhub-Token"]).toBe("k");

    // 개수 제한도 종목 뉴스처럼 지켜요
    expect(await fh.marketNews({ lookbackDays: 3, limit: 1, now: NOW })).toHaveLength(1);
  });

  it("시장 뉴스를 0건 달라고 하면 요청하지 않고, 응답이 목록이 아니면 빈 목록이에요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/news": () => json({ error: "x" }) });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    expect(await fh.marketNews({ lookbackDays: 14, limit: 0, now: NOW })).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(await fh.marketNews({ lookbackDays: 14, limit: 5, now: NOW })).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});
