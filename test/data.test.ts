import { describe, expect, it } from "vitest";
import { parseCorpCodeXml } from "../src/data/dart";
import { computePriceStats, summarizeInvestorFlows } from "../src/data/indicators";
import { parseNaverNews, stripHtml } from "../src/data/news";
import type { Candle, InvestorTradingRecord } from "../src/toss/types";

describe("네이버 뉴스 파싱", () => {
  const now = new Date("2026-12-07T10:00:00+09:00");
  const item = (title: string, pubDate: string) => ({
    title,
    originallink: "https://news.example/a",
    link: "https://n.news.example/a",
    description: "<b>요약</b> &quot;인용&quot;",
    pubDate,
  });

  it("기간 밖 기사·중복 제목을 빼고 HTML 을 지워요", () => {
    const items = parseNaverNews(
      {
        items: [
          item("<b>가나전자</b>, 3분기 실적 발표", "Mon, 07 Dec 2026 08:30:00 +0900"),
          item("가나전자, 3분기 실적 발표", "Mon, 07 Dec 2026 08:00:00 +0900"),
          item("오래된 기사", "Mon, 02 Nov 2026 08:00:00 +0900"),
        ],
      },
      { lookbackDays: 14, limit: 10, now },
    );
    expect(items).toEqual([
      { title: "가나전자, 3분기 실적 발표", summary: '요약 "인용"', publishedAt: "2026-12-07 08:30", url: "https://news.example/a" },
    ]);
  });

  it("개수 제한을 지켜요", () => {
    const items = parseNaverNews(
      { items: [item("a", "Mon, 07 Dec 2026 08:30:00 +0900"), item("b", "Mon, 07 Dec 2026 08:00:00 +0900")] },
      { lookbackDays: 14, limit: 1, now },
    );
    expect(items).toHaveLength(1);
  });

  it("HTML 엔티티를 풀어요", () => {
    expect(stripHtml("A&amp;B &#39;x&#39; &#x27;y&#x27; <i>z</i>")).toBe("A&B 'x' 'y' z");
  });
});

describe("DART 고유번호 파일", () => {
  it("상장사만 골라 종목코드 → 고유번호로 만들어요", () => {
    const xml = `<result>
      <list><corp_code>00126380</corp_code><corp_name>가나</corp_name><stock_code>111111</stock_code></list>
      <list><corp_code>00999999</corp_code><corp_name>비상장</corp_name><stock_code> </stock_code></list>
    </result>`;
    expect(parseCorpCodeXml(xml)).toEqual({ "111111": "00126380" });
  });
});

describe("지표 계산", () => {
  it("수익률·이동평균·고점 대비를 계산해요", () => {
    // 1 → 300 까지 매일 1씩 오르는 300개 봉 (최신이 먼저)
    const candles: Candle[] = Array.from({ length: 300 }, (_, i) => {
      const close = 300 - i;
      return {
        timestamp: `2026-01-01T15:30:00+09:00`,
        openPrice: String(close),
        highPrice: String(close),
        lowPrice: String(close),
        closePrice: String(close),
        volume: "10",
        currency: "KRW",
      };
    });
    const s = computePriceStats(candles)!;
    expect(s.lastClose).toBe(300);
    expect(s.returns.w1).toBeCloseTo(300 / 295 - 1, 4);
    expect(s.ma20).toBeCloseTo(290.5, 2);
    expect(s.fromHigh52w).toBe(0);
    expect(s.maxDrawdown1y).toBe(0);
    expect(s.bars).toBe(300);
  });

  it("봉이 부족하면 null 이에요", () => {
    expect(computePriceStats([])).toBeNull();
  });

  it("외국인·기관 순매수를 5일·20일로 합쳐요", () => {
    const flow = (n: number) => ({ buyVolume: "0", sellVolume: "0", netBuyVolume: String(n) });
    const records: InvestorTradingRecord[] = Array.from({ length: 20 }, (_, i) => ({
      date: `d${i}`,
      individual: null,
      foreigner: flow(10),
      institution: flow(-5),
      otherCorporation: null,
      foreignerHolding: { holdingQuantity: "1", limitQuantity: "1", holdingRate: i === 0 ? "0.52" : "0.50" },
    }));
    const s = summarizeInvestorFlows(records)!;
    expect(s).toMatchObject({ foreignerNet5d: 50, foreignerNet20d: 200, institutionNet5d: -25, institutionNet20d: -100, days: 20 });
  });
});
