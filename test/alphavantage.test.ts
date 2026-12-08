// Alpha Vantage 클라이언트 테스트. 네트워크를 전혀 쓰지 않아요 (가짜 fetch).
// 가짜 응답은 2026-12-08 에 demo 키로 받은 실제 응답(IBM)에서 몇 줄만 남긴 거예요.
// 실제 응답은 값이 없을 때 null 이나 "n/a" 를 썼고, "None"·"-" 는 다른 항목에서 쓰는 표기라 따로 시험해요.
// 실적 설명회 원문은 구조(speaker·title·content·sentiment)만 그대로 두고 내용은 짧은 문장으로 바꿨어요.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  AlphaVantageClient,
  AlphaVantageError,
  candidateQuarters,
  parseEstimates,
  parseHoldings,
  parseTranscript,
} from "../src/data/alphavantage";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-08T15:35:00Z");
const after = (days: number) => new Date(NOW.getTime() + days * DAY_MS);
const KEY = "TESTKEY9Z8Y7X6W5";

// ── 가짜 응답 ───────────────────────────────────────────

const estimatesBody = {
  symbol: "IBM",
  estimates: [
    {
      date: "2027-12-31",
      horizon: "fiscal year",
      eps_estimate_average: "13.2427",
      eps_estimate_high: "13.6733",
      eps_estimate_low: "12.3018",
      eps_estimate_analyst_count: "25.0000",
      eps_estimate_average_7_days_ago: "13.2427",
      eps_estimate_average_30_days_ago: "13.2340",
      eps_estimate_average_60_days_ago: "13.1477",
      eps_estimate_average_90_days_ago: "13.1624",
      eps_estimate_revision_up_trailing_7_days: "1.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "17.0000",
      eps_estimate_revision_down_trailing_30_days: "5.0000",
      revenue_estimate_average: "73210543910.00",
      revenue_estimate_high: "74446000000.00",
      revenue_estimate_low: "71325270790.00",
      revenue_estimate_analyst_count: "24.00",
    },
    {
      date: "2026-12-31",
      horizon: "fiscal year",
      eps_estimate_average: "12.4164",
      eps_estimate_high: "12.5680",
      eps_estimate_low: "12.1629",
      eps_estimate_analyst_count: "25.0000",
      eps_estimate_average_7_days_ago: "12.4164",
      eps_estimate_average_30_days_ago: "12.4190",
      eps_estimate_average_60_days_ago: "12.3104",
      eps_estimate_average_90_days_ago: "12.3208",
      eps_estimate_revision_up_trailing_7_days: "1.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "18.0000",
      eps_estimate_revision_down_trailing_30_days: "4.0000",
      revenue_estimate_average: "70544422260.00",
      revenue_estimate_high: "70910103870.00",
      revenue_estimate_low: "70024671520.00",
      revenue_estimate_analyst_count: "24.00",
    },
    {
      date: "2027-03-31",
      horizon: "fiscal quarter",
      eps_estimate_average: "2.1473",
      eps_estimate_high: "2.4700",
      eps_estimate_low: "1.8700",
      eps_estimate_analyst_count: "15.0000",
      eps_estimate_average_7_days_ago: "2.1473",
      eps_estimate_average_30_days_ago: "2.1473",
      eps_estimate_average_60_days_ago: "2.1489",
      eps_estimate_average_90_days_ago: "2.1390",
      eps_estimate_revision_up_trailing_7_days: "5.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "5.0000",
      eps_estimate_revision_down_trailing_30_days: "5.0000",
      revenue_estimate_average: "16547732460.00",
      revenue_estimate_high: "16842000000.00",
      revenue_estimate_low: "16319189530.00",
      revenue_estimate_analyst_count: "12.00",
    },
    {
      date: "2026-12-31",
      horizon: "fiscal quarter",
      eps_estimate_average: "4.6257",
      eps_estimate_high: "4.7780",
      eps_estimate_low: "4.5000",
      eps_estimate_analyst_count: "19.0000",
      eps_estimate_average_7_days_ago: "4.6257",
      eps_estimate_average_30_days_ago: "4.6257",
      eps_estimate_average_60_days_ago: "4.6151",
      eps_estimate_average_90_days_ago: "4.6017",
      eps_estimate_revision_up_trailing_7_days: "0.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "7.0000",
      eps_estimate_revision_down_trailing_30_days: "8.0000",
      revenue_estimate_average: "20382528670.00",
      revenue_estimate_high: "20728103870.00",
      revenue_estimate_low: "20130000000.00",
      revenue_estimate_analyst_count: "17.00",
    },
    // 여기부터는 이미 실적이 나온 분기의 옛 추정치예요 (실제 응답에는 2017년까지 40줄쯤 이어져요).
    {
      date: "2026-09-30",
      horizon: "fiscal quarter",
      eps_estimate_average: "2.8722",
      eps_estimate_high: "3.1200",
      eps_estimate_low: "2.7500",
      eps_estimate_analyst_count: "21.0000",
      eps_estimate_average_7_days_ago: "2.8701",
      eps_estimate_average_30_days_ago: "2.8881",
      eps_estimate_average_60_days_ago: "2.8881",
      eps_estimate_average_90_days_ago: "2.8729",
      eps_estimate_revision_up_trailing_7_days: "0.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "0.0000",
      eps_estimate_revision_down_trailing_30_days: "3.0000",
      revenue_estimate_average: "16842959380.00",
      revenue_estimate_high: "17050000000.00",
      revenue_estimate_low: "16669833600.00",
      revenue_estimate_analyst_count: "19.00",
    },
    {
      date: "2026-06-30",
      horizon: "fiscal quarter",
      eps_estimate_average: "2.9331",
      eps_estimate_high: "2.9600",
      eps_estimate_low: "2.9279",
      eps_estimate_analyst_count: "9.0000",
      eps_estimate_average_7_days_ago: "3.0223",
      eps_estimate_average_30_days_ago: "3.0185",
      eps_estimate_average_60_days_ago: "3.0318",
      eps_estimate_average_90_days_ago: "3.0255",
      eps_estimate_revision_up_trailing_7_days: "2.0000",
      eps_estimate_revision_down_trailing_7_days: null,
      eps_estimate_revision_up_trailing_30_days: "2.0000",
      eps_estimate_revision_down_trailing_30_days: "0.0000",
      revenue_estimate_average: "17178737000.00",
      revenue_estimate_high: "17219000000.00",
      revenue_estimate_low: "17110000000.00",
      revenue_estimate_analyst_count: "9.00",
    },
  ],
};

const holder = (holder_name: string, shares_held: string, shares_changed: string, pct: string, change_type: string, last_reported: string) => ({
  holder_name,
  shares_held,
  shares_changed,
  shares_changed_percentage: pct,
  change_type,
  last_reported,
});

const holdingsBody = {
  symbol: "IBM",
  total_institutional_holders: "3939",
  total_institutional_shares: "698121138",
  holders_with_increased_holdings: "1681",
  shares_with_increased_holdings: "27568045",
  holders_with_decreased_holdings: "1851",
  shares_with_decreased_holdings: "41203151",
  holders_with_unchanged_holdings: "407",
  shares_with_unchanged_holdings: "629349942",
  total_institutional_ownership_percentage: "74%",
  holdings: [
    // 맨 위 줄은 2025년 말 뒤로 보고가 없는 옛 법인이에요 (실제 응답에도 이렇게 남아 있어요).
    holder("VANGUARD GROUP INC", "97216131", "1439824", "1.50%", "increased", "2025-12-31"),
    holder("BLACKROCK", "75972691", "-790790", "-1.03%", "decreased", "2026-09-30"),
    holder("VANGUARD CAPITAL MANAGEMENT LLC", "61668152", "282786", "0.46%", "increased", "2026-09-30"),
    holder("STATE STREET CORP", "55859074", "-185981", "-0.33%", "decreased", "2026-09-30"),
    holder("VANGUARD PORTFOLIO MANAGEMENT LLC", "28494218", "145923", "0.52%", "increased", "2026-09-30"),
    holder("GEODE CAPITAL MANAGEMENT", "23948239", "499739", "2.13%", "increased", "2026-09-30"),
    holder("MORGAN STANLEY", "16929285", "-530543", "-3.04%", "decreased", "2026-09-30"),
    holder("BANK OF AMERICA CORP", "15699618", "711290", "4.75%", "increased", "2026-09-30"),
    holder("CAPITAL WORLD INVESTORS", "10939006", "-5268899", "-32.51%", "decreased", "2026-09-30"),
    holder("JPMORGAN CHASE & CO", "10708997", "-1736414", "-13.95%", "decreased", "2026-09-30"),
    holder("NORTHERN TRUST CORP", "9444636", "-783095", "-7.66%", "decreased", "2026-09-30"),
    holder("NORGES BANK", "8416339", "157236", "1.90%", "increased", "2026-06-30"),
    holder("BANK OF NEW YORK MELLON CORP", "8151570", "-1118307", "-12.06%", "decreased", "2026-09-30"),
    holder("TCTC HOLDINGS", "353804", "0", "0.00%", "unchanged", "2026-09-30"),
    holder("ACHMEA INVESTMENT MANAGEMENT B.V.", "200108", "200108", "n/a", "initiated", "2026-09-30"),
    holder("1015 CAPITAL PARTNERS", "0", "-684", "-100.00%", "sold out", "2026-09-30"),
  ],
};

const turn = (speaker: string, title: string, content: string, sentiment: string) => ({ speaker, title, content, sentiment });

const transcriptBody = (quarter: string, intro = "Welcome to the earnings presentation.") => ({
  symbol: "IBM",
  quarter,
  transcript: [
    turn("Olympia McNerney", "Global Head of Investor Relations", intro, "0.6"),
    turn("Arvind Krishna", "CEO", "Thank you for joining us. We had solid performance across revenue and cash flow.", "0.7"),
    turn("James Kavanaugh", "CFO", "Revenue grew and free cash flow was the strongest first quarter in years.", "0.5"),
    turn("Operator", "Operator", "Our first question comes from an analyst.", "0.0"),
    turn("Amit Daryanani", "Analyst", "Could you talk about consulting demand this quarter?", "0.3"),
    turn("James Kavanaugh", "CFO", "Consulting was below our model, but backlog remains healthy.", "0.4"),
  ],
});

const noTranscript = (quarter: string) => ({ symbol: "IBM", quarter, transcript: [] });

// Alpha Vantage 가 HTTP 200 으로 돌려주는 안내문들이에요.
// demo 키로는 이런 답을 받아 볼 수 없어서, 널리 알려진 문구를 옮겨 적었어요 (직접 받아서 확인한 건 아니에요).
const PREMIUM =
  "Thank you for using Alpha Vantage! This is a premium endpoint. You may subscribe to any of the premium plans at https://www.alphavantage.co/premium/ to instantly unlock all premium endpoints";
const DAILY_LIMIT = `We have detected your API key as ${KEY} and our standard API rate limit is 25 requests per day. Please subscribe to any of the premium plans at https://www.alphavantage.co/premium/ to instantly remove all daily rate limits.`;
const BURST =
  "Thank you for using Alpha Vantage! Please consider spreading out your free API requests more sparingly (1 request per second). You may subscribe to any of the premium plans at https://www.alphavantage.co/premium/ to lift the free key rate limit (25 requests per day), raise the per-second burst limit, and instantly unlock all premium endpoints";
const OLD_NOTE =
  "Thank you for using Alpha Vantage! Our standard API call frequency is 5 calls per minute and 500 calls per day. Please visit https://www.alphavantage.co/premium/ if you would like to target a higher API call frequency.";
const INVALID_CALL = "Invalid API call. Please retry or visit the documentation (https://www.alphavantage.co/documentation/) for EARNINGS_ESTIMATES.";
const BAD_KEY =
  "the parameter apikey is invalid or missing. Please claim your free API key on (https://www.alphavantage.co/support/#api-key). It should take less than 20 seconds.";

// ── 가짜 fetch ──────────────────────────────────────────

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Handler = (url: URL, n: number) => Response | Promise<Response>;

/** 기본 응답: 추정치·기관 보유는 위 자료, 원문은 2026Q2 만 있고 2026Q3 은 아직 없어요. */
const demo: Handler = (url) => {
  const quarter = url.searchParams.get("quarter") ?? "";
  switch (url.searchParams.get("function")) {
    case "EARNINGS_ESTIMATES":
      return json(estimatesBody);
    case "INSTITUTIONAL_HOLDINGS":
      return json(holdingsBody);
    case "EARNINGS_CALL_TRANSCRIPT":
      return json(quarter === "2026Q2" ? transcriptBody(quarter) : noTranscript(quarter));
    default:
      return json({ "Error Message": INVALID_CALL });
  }
};

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * 새 임시 캐시 폴더와 가짜 fetch 로 클라이언트를 만들어요.
 * make() 는 같은 폴더를 쓰는 새 클라이언트예요 (프로그램을 다시 켠 것과 같아요). state.handler 를 바꾸면 그 뒤 응답이 바뀌어요.
 */
async function setup(handler: Handler = demo, opts: { dailyBudget?: number } = {}) {
  const cacheDir = await mkdtemp(join(tmpdir(), "av-test-"));
  tempDirs.push(cacheDir);
  const requests: URL[] = [];
  const waits: number[] = [];
  const state = { handler };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    requests.push(url);
    return state.handler(url, requests.length);
  }) as typeof fetch;
  const sleepImpl = async (ms: number) => {
    waits.push(ms);
    if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + ms); // 가짜 시계를 쓰는 테스트에서는 기다린 만큼 시계를 앞으로 돌려요
  };
  const make = () => new AlphaVantageClient(KEY, cacheDir, { fetchImpl, sleepImpl, ...opts });
  return { cacheDir, requests, waits, state, make, av: make() };
}

/** 던진 오류를 받아요. 던지지 않으면 테스트가 실패해요. */
async function failure(p: Promise<unknown>): Promise<AlphaVantageError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AlphaVantageError);
  return err as AlphaVantageError;
}

const fn = (url: URL | undefined) => url?.searchParams.get("function");

// ── 응답 정리 ───────────────────────────────────────────

describe("Alpha Vantage 추정치 정리", () => {
  it("아직 실적이 나오지 않은 기간만 가까운 순서로 골라요 (분기 2개 + 회계연도 2개)", () => {
    const s = parseEstimates(estimatesBody, "2026-12-08")!;
    expect(s.asOf).toBe("2026-12-08");
    expect(s.periods.map((p) => `${p.date} ${p.horizon}`)).toEqual([
      "2026-12-31 fiscal quarter",
      "2026-12-31 fiscal year",
      "2027-03-31 fiscal quarter",
      "2027-12-31 fiscal year",
    ]);
    expect(s.periods[0]).toEqual({
      date: "2026-12-31",
      horizon: "fiscal quarter",
      epsAvg: 4.6257,
      epsHigh: 4.778,
      epsLow: 4.5,
      epsAnalysts: 19,
      eps7dAgo: 4.6257,
      eps30dAgo: 4.6257,
      eps60dAgo: 4.6151,
      eps90dAgo: 4.6017,
      epsRevision30d: 0,
      epsRevision90d: 0.0052,
      revisionsUp7d: 0,
      revisionsDown7d: null, // 실제 응답이 null 로 줘요
      revisionsUp30d: 7,
      revisionsDown30d: 8,
      revenueAvg: 20_382_528_670,
      revenueHigh: 20_728_103_870,
      revenueLow: 20_130_000_000,
      revenueAnalysts: 17,
    });
    // 회계연도 추정치: 30일 전 12.4190 → 12.4164 (-0.02%), 90일 전 12.3208 → 12.4164 (+0.78%)
    expect(s.periods[1]).toMatchObject({ epsAvg: 12.4164, epsRevision30d: -0.0002, epsRevision90d: 0.0078, revenueAvg: 70_544_422_260 });
  });

  it("분기가 끝났어도 실적 발표 전이면 그 분기를 계속 보여줘요", () => {
    // 2027-01-15: 12월 분기는 끝났지만 아직 발표 전이라, 끝나지 않은 분기가 하나(3월)만 남아 있어요.
    const s = parseEstimates(estimatesBody, "2027-01-15")!;
    expect(s.periods.map((p) => `${p.date} ${p.horizon}`)).toEqual([
      "2026-12-31 fiscal quarter",
      "2026-12-31 fiscal year",
      "2027-03-31 fiscal quarter",
      "2027-12-31 fiscal year",
    ]);
  });

  it("끝난 지 90일이 넘은 기간은 발표를 기다리는 것으로 보지 않아요", () => {
    const labels = (today: string) => parseEstimates(estimatesBody, today)?.periods.map((p) => `${p.date} ${p.horizon}`);
    // 2027-03-30: 12월에 끝난 분기·회계연도는 89일 전이라 아직 넣어요
    expect(labels("2027-03-30")).toEqual(["2026-12-31 fiscal quarter", "2026-12-31 fiscal year", "2027-03-31 fiscal quarter", "2027-12-31 fiscal year"]);
    // 2027-04-01: 91일 전이라 빼요.
    // 분기는 아직 끝나지 않은 줄이 하나도 없어서(앞날의 추정치가 없는 응답) 지난 분기를 끼워 넣지 않아요.
    expect(labels("2027-04-01")).toEqual(["2027-12-31 fiscal year"]);
    // 전부 지난 기간이면 null
    expect(parseEstimates(estimatesBody, "2029-01-01")).toBeNull();
  });

  it("앞으로의 기간이 하나만 있는 응답에서는 끝난 지 얼마 안 된 기간까지만 같이 줘요", () => {
    const row = (date: string) => ({ date, horizon: "fiscal quarter", eps_estimate_average: "1.00" });
    const body = { estimates: [row("2026-12-31"), row("2026-09-30"), row("2026-06-30")] };
    const dates = (today: string) => parseEstimates(body, today)?.periods.map((p) => p.date);
    expect(dates("2026-12-08")).toEqual(["2026-09-30", "2026-12-31"]);
    expect(dates("2026-12-31")).toEqual(["2026-12-31"]); // 9월 분기는 끝난 지 92일
    expect(dates("2027-01-01")).toBeUndefined(); // 아직 끝나지 않은 기간이 없어요
  });

  it("기간 종류가 next·current·historical 로 적혀 와도 알아봐요", () => {
    const row = (date: string, horizon: string) => ({ date, horizon, eps_estimate_average: "1.00" });
    const s = parseEstimates(
      {
        estimates: [
          row("2027-12-31", "next fiscal year"),
          row("2026-12-31", "current fiscal year"),
          row("2027-03-31", "next fiscal quarter"),
          row("2026-12-31", "current fiscal quarter"),
          row("2026-12-31", "historical fiscal quarter"), // 겹치는 옛 줄은 빼요
          row("2026-09-30", "historical fiscal quarter"),
          row("2025-12-31", "historical fiscal year"),
        ],
      },
      "2026-12-08",
    )!;
    expect(s.periods.map((p) => `${p.date} ${p.horizon}`)).toEqual([
      "2026-12-31 current fiscal quarter",
      "2026-12-31 current fiscal year",
      "2027-03-31 next fiscal quarter",
      "2027-12-31 next fiscal year",
    ]);
  });

  it("추정치 변화율: 올라가면 양수, 적자가 줄어도 양수, 부호가 바뀌거나 예전 값이 0 이면 null", () => {
    const rev = (now: unknown, d30: unknown, d90: unknown) => {
      const s = parseEstimates(
        {
          estimates: [
            { date: "2027-03-31", horizon: "fiscal quarter", eps_estimate_average: now, eps_estimate_average_30_days_ago: d30, eps_estimate_average_90_days_ago: d90 },
            { date: "2027-06-30", horizon: "fiscal quarter", eps_estimate_average: "1" },
          ],
        },
        "2026-12-08",
      )!;
      return [s.periods[0]!.epsRevision30d, s.periods[0]!.epsRevision90d];
    };
    expect(rev("1.10", "1.00", "1.25")).toEqual([0.1, -0.12]);
    // 적자 추정: -0.60 → -0.50 은 적자가 줄어든 것(+16.67%), -0.40 → -0.50 은 늘어난 것(-25%)
    expect(rev("-0.50", "-0.60", "-0.40")).toEqual([0.1667, -0.25]);
    // 흑자·적자가 뒤바뀌면 비율이 뜻이 없어서 null, 예전 값이 0 이어도 null
    expect(rev("0.05", "-0.02", "0")).toEqual([null, null]);
    expect(rev("-0.05", "0.02", "0.0000")).toEqual([null, null]);
    // 추정치가 0 이 된 것은 -100%
    expect(rev("0", "0.20", "-0.20")).toEqual([-1, 1]);
    // 값이 없으면 null
    expect(rev("1.10", "None", undefined)).toEqual([null, null]);
  });

  it('"None"·"-"·빈칸·없는 항목은 null 로 두고, 숫자로 와도 받아요', () => {
    const s = parseEstimates(
      {
        symbol: "X",
        estimates: [
          {
            date: "2027-03-31",
            horizon: "fiscal quarter",
            eps_estimate_average: "None",
            eps_estimate_high: "-",
            eps_estimate_low: "",
            eps_estimate_analyst_count: "n/a",
            eps_estimate_average_7_days_ago: null,
            eps_estimate_average_30_days_ago: "0.9500",
            eps_estimate_revision_up_trailing_7_days: "3.0000",
            revenue_estimate_average: 1_234_500_000,
            revenue_estimate_high: "1,300,000,000.00",
            revenue_estimate_low: "abc",
          },
        ],
      },
      "2026-12-08",
    )!;
    expect(s.periods).toHaveLength(1);
    expect(s.periods[0]).toEqual({
      date: "2027-03-31",
      horizon: "fiscal quarter",
      epsAvg: null,
      epsHigh: null,
      epsLow: null,
      epsAnalysts: null,
      eps7dAgo: null,
      eps30dAgo: 0.95,
      eps60dAgo: null,
      eps90dAgo: null,
      epsRevision30d: null, // 지금 추정치가 없으면 변화율도 없어요
      epsRevision90d: null,
      revisionsUp7d: 3,
      revisionsDown7d: null,
      revisionsUp30d: null,
      revisionsDown30d: null,
      revenueAvg: 1_234_500_000,
      revenueHigh: 1_300_000_000,
      revenueLow: null,
      revenueAnalysts: null,
    });
  });

  it("이상한 입력에는 던지지 않고 null 을 줘요", () => {
    for (const body of [null, undefined, 42, "text", [], {}, { estimates: "None" }, { estimates: [] }, { estimates: [null, 3, "x", {}, { date: "soon" }] }]) {
      expect(parseEstimates(body, "2026-12-08")).toBeNull();
    }
    // 숫자가 하나도 없는 줄, 없는 날짜(2월 31일)는 건너뛰어요
    const unusable = [
      { date: "2027-03-31", horizon: "fiscal quarter" },
      { date: "2027-02-31", eps_estimate_average: "1" },
    ];
    expect(parseEstimates({ estimates: unusable }, "2026-12-08")).toBeNull();
    expect(parseEstimates(estimatesBody, "not a date")).toBeNull();
    expect(parseEstimates({ Information: PREMIUM }, "2026-12-08")).toBeNull();
  });
});

describe("Alpha Vantage 실적 설명회 원문 정리", () => {
  it("발언을 순서대로 담고 감성 점수를 숫자로 바꿔요", () => {
    const t = parseTranscript(transcriptBody("2024Q1"), "2024Q1", 45_000)!;
    expect(t.quarter).toBe("2024Q1");
    expect(t.truncated).toBe(false);
    expect(t.turns).toHaveLength(6);
    expect(t.turns[0]).toEqual({
      speaker: "Olympia McNerney",
      title: "Global Head of Investor Relations",
      text: "Welcome to the earnings presentation.",
      sentiment: 0.6,
    });
    expect(t.turns[3]).toMatchObject({ speaker: "Operator", title: "Operator", sentiment: 0 });
    expect(t.totalChars).toBe(t.turns.reduce((sum, x) => sum + x.text.length, 0));
  });

  it("maxChars 를 넘으면 앞에서부터 발언 단위로 잘라요", () => {
    const body = {
      symbol: "IBM",
      quarter: "2026Q2",
      transcript: [
        turn("A", "CEO", "a".repeat(100), "0.5"),
        turn("B", "CFO", "b".repeat(200), "0.5"),
        turn("C", "Analyst", "c".repeat(300), "0.5"),
        turn("D", "CEO", "d".repeat(50), "0.5"),
      ],
    };
    const t = parseTranscript(body, "2026Q2", 350)!;
    // 셋째 발언(300자)을 넣으면 600자가 돼서, 둘째 발언까지만 담아요. 뒤의 짧은 발언을 끼워 넣지도 않아요.
    expect(t.turns.map((x) => x.speaker)).toEqual(["A", "B"]);
    expect(t.turns[1]!.text).toHaveLength(200);
    expect(t).toMatchObject({ truncated: true, totalChars: 650 });
    // 딱 맞으면 자르지 않아요
    expect(parseTranscript(body, "2026Q2", 650)).toMatchObject({ truncated: false, totalChars: 650 });
    expect(parseTranscript(body, "2026Q2", 300)!.turns.map((x) => x.speaker)).toEqual(["A", "B"]);
    expect(parseTranscript(body, "2026Q2", 299)!.turns.map((x) => x.speaker)).toEqual(["A"]);
    // 첫 발언 하나가 한도보다 길면 그 발언을 한도까지만 담아요
    const tiny = parseTranscript(body, "2026Q2", 40)!;
    expect(tiny.turns).toHaveLength(1);
    expect(tiny.turns[0]).toMatchObject({ speaker: "A", text: "a".repeat(40) });
    expect(tiny.truncated).toBe(true);
  });

  it('직함이 "None" 이거나 없으면 null, 내용이 빈 발언은 빼요', () => {
    const t = parseTranscript(
      {
        transcript: [
          { speaker: "Operator", title: "None", content: "  Good   day,\n everyone. ", sentiment: "None" },
          { speaker: "Jane Doe", content: "Thanks.", sentiment: 0.4 },
          { speaker: "Nobody", title: "CEO", content: "   " },
          { title: "CFO", content: "No speaker name here.", sentiment: "-" },
          "not a turn",
          null,
        ],
      },
      "2026Q3",
      1_000,
    )!;
    expect(t.turns).toEqual([
      { speaker: "Operator", title: null, text: "Good day, everyone.", sentiment: null },
      { speaker: "Jane Doe", title: null, text: "Thanks.", sentiment: 0.4 },
      { speaker: "(이름 없음)", title: "CFO", text: "No speaker name here.", sentiment: null },
    ]);
  });

  it("원문이 없거나 이상한 입력이면 null 을 줘요", () => {
    for (const body of [null, undefined, "text", 7, [], {}, noTranscript("2026Q3"), { transcript: "None" }, { transcript: [{ speaker: "A" }] }, { Note: OLD_NOTE }]) {
      expect(parseTranscript(body, "2026Q3", 45_000)).toBeNull();
    }
  });
});

describe("Alpha Vantage 기관 보유 정리", () => {
  const h = parseHoldings(holdingsBody)!;

  it("요약 수치를 숫자로 바꿔요 (퍼센트는 퍼센트 숫자)", () => {
    expect(h.totals).toEqual({
      totalInstitutionalHolders: 3939,
      totalInstitutionalShares: 698_121_138,
      holdersWithIncreasedHoldings: 1681,
      sharesWithIncreasedHoldings: 27_568_045,
      holdersWithDecreasedHoldings: 1851,
      sharesWithDecreasedHoldings: 41_203_151,
      holdersWithUnchangedHoldings: 407,
      sharesWithUnchangedHoldings: 629_349_942,
      totalInstitutionalOwnershipPercentage: 74,
    });
  });

  it("보유량 상위 10곳을 주고, 보고가 끊긴 지 오래된 기관은 빼요", () => {
    expect(h.asOf).toBe("2026-09-30");
    expect(h.top).toHaveLength(10);
    expect(h.top.map((x) => x.holder)).toEqual([
      "BLACKROCK",
      "VANGUARD CAPITAL MANAGEMENT LLC",
      "STATE STREET CORP",
      "VANGUARD PORTFOLIO MANAGEMENT LLC",
      "GEODE CAPITAL MANAGEMENT",
      "MORGAN STANLEY",
      "BANK OF AMERICA CORP",
      "CAPITAL WORLD INVESTORS",
      "JPMORGAN CHASE & CO",
      "NORTHERN TRUST CORP",
    ]);
    expect(h.top[0]).toEqual({ holder: "BLACKROCK", shares: 75_972_691, value: null, changeShares: -790_790, changePct: -1.03 });
  });

  it("한 분기 늦은 보고는 남기고, 새로 산 기관의 변화율(n/a)은 null 이에요", () => {
    const keep = ["VANGUARD GROUP INC", "NORGES BANK", "TCTC HOLDINGS", "ACHMEA INVESTMENT MANAGEMENT B.V.", "1015 CAPITAL PARTNERS"];
    const small = parseHoldings({ ...holdingsBody, holdings: holdingsBody.holdings.filter((x) => keep.includes(x.holder_name)) })!;
    expect(small.asOf).toBe("2026-09-30");
    expect(small.top).toEqual([
      { holder: "NORGES BANK", shares: 8_416_339, value: null, changeShares: 157_236, changePct: 1.9 },
      { holder: "TCTC HOLDINGS", shares: 353_804, value: null, changeShares: 0, changePct: 0 },
      { holder: "ACHMEA INVESTMENT MANAGEMENT B.V.", shares: 200_108, value: null, changeShares: 200_108, changePct: null },
    ]); // 다 판 기관(0주)과 2025년 말 뒤로 보고가 없는 기관은 없어요
  });

  it("순서가 섞여 와도 보유량 순으로 맞추고, 없는 값은 null 로 둬요", () => {
    const odd = parseHoldings({
      symbol: "X",
      cik: "0000051143",
      total_institutional_ownership_percentage: "None",
      holdings: [
        { holder_name: "SMALL", shares_held: "10", shares_changed: "None", shares_changed_percentage: "-", last_reported: "2026-09-30", market_value: "2,500.50" },
        { holder_name: "BIG", shares_held: 500, last_reported: "None" },
        { holder_name: "None", shares_held: "999" },
        { shares_held: "999" },
        { holder_name: "NO SHARES", shares_held: "-" },
        "junk",
      ],
    })!;
    expect(odd.totals).toEqual({});
    expect(odd.asOf).toBe("2026-09-30");
    expect(odd.top).toEqual([
      { holder: "BIG", shares: 500, value: null, changeShares: null, changePct: null },
      { holder: "SMALL", shares: 10, value: 2500.5, changeShares: null, changePct: null },
    ]);
  });

  it("자료가 없거나 이상한 입력이면 null 을 줘요", () => {
    for (const body of [null, undefined, "text", 3, [], {}, { symbol: "ZZZZ" }, { symbol: "ZZZZ", holdings: [] }, { holdings: "None" }, { Information: PREMIUM }]) {
      expect(parseHoldings(body)).toBeNull();
    }
    // 요약 수치만 있어도 돌려줘요
    expect(parseHoldings({ symbol: "X", total_institutional_holders: "12", holdings: [] })).toEqual({
      asOf: null,
      totals: { totalInstitutionalHolders: 12 },
      top: [],
    });
  });
});

describe("시도할 분기 고르기", () => {
  const at = (day: string) => new Date(`${day}T12:00:00Z`);

  it("끝난 지 10일이 지난 가장 최근 분기부터 3개를 줘요", () => {
    expect(candidateQuarters(NOW)).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(NOW, null)).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    // 분기 말 앞뒤: 4분기가 끝난 직후에는 아직 3분기부터예요
    expect(candidateQuarters(at("2026-12-31"))).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2027-01-01"))).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2027-01-09"))).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2027-01-10"))).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    // 해가 바뀌는 곳
    expect(candidateQuarters(at("2027-04-09"))).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    expect(candidateQuarters(at("2027-04-10"))).toEqual(["2027Q1", "2026Q4", "2026Q3"]);
    expect(candidateQuarters(at("2027-07-10"))).toEqual(["2027Q2", "2027Q1", "2026Q4"]);
    expect(candidateQuarters(at("2026-10-10"))).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2026-10-09"))).toEqual(["2026Q2", "2026Q1", "2025Q4"]);
  });

  it("가장 최근에 실적이 나온 분기를 알면 그 분기부터 시작해요", () => {
    // 4분기가 끝났지만 아직 3분기까지만 발표됐으면, 없는 4분기 원문을 묻지 않아요.
    expect(candidateQuarters(at("2027-01-20"), "2026-09-30")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    // 4분기 실적이 나오면 4분기부터
    expect(candidateQuarters(at("2027-01-28"), "2026-12-31")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    // 아직 10일이 안 지났어도 발표됐다고 하면 그 분기부터
    expect(candidateQuarters(at("2027-01-05"), "2026-12-31")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    // 52·53주 결산이라 분기 말이 달 말과 며칠 어긋나도 같은 분기로 봐요
    expect(candidateQuarters(NOW, "2026-09-26")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2027-02-01"), "2027-01-02")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    expect(candidateQuarters(at("2026-07-20"), "2026-06-13")).toEqual(["2026Q2", "2026Q1", "2025Q4"]);
  });

  it("그 정보가 낡았으면 달력 기준으로 골라요", () => {
    // 4분기가 끝난 지 60일이 넘었는데 3분기까지만 발표됐다고 하면 믿지 않아요
    expect(candidateQuarters(at("2027-02-28"), "2026-09-30")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(at("2027-03-01"), "2026-09-30")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    // 두 분기 넘게 뒤처진 정보, 앞날의 날짜, 날짜가 아닌 값은 넘겨요
    expect(candidateQuarters(NOW, "2026-03-31")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(NOW, "2026-12-31")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(NOW, "soon")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(NOW, "2026-02-31")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
  });

  it("12월 결산이 아닌 회사는 회계연도 말일을 받아 회계 분기 이름으로 바꿔요", () => {
    // 애플(9월 결산): 2026-09-26 에 끝난 분기는 회계 2026년 4분기
    expect(candidateQuarters(NOW, "2026-09-26", "2026-09-26")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    expect(candidateQuarters(at("2027-02-05"), "2026-12-26", "2025-09-27")).toEqual(["2027Q1", "2026Q4", "2026Q3"]);
    // 마이크로소프트(6월 결산): 2026-09-30 에 끝난 분기는 회계 2027년 1분기
    expect(candidateQuarters(NOW, "2026-09-30", "2026-06-30")).toEqual(["2027Q1", "2026Q4", "2026Q3"]);
    // 엔비디아(1월 결산): 2026-10-25 에 끝난 분기는 회계 2027년 3분기
    expect(candidateQuarters(NOW, "2026-10-25", "2027-01-31")).toEqual(["2027Q3", "2027Q2", "2027Q1"]);
    expect(candidateQuarters(NOW, "2026-10-31", "2026-01-25")).toEqual(["2027Q3", "2027Q2", "2027Q1"]);
    // 회계연도 말일이 다음 달 초로 넘어가는 회사 (2026-11-01 은 10월 결산)
    expect(candidateQuarters(NOW, "2026-11-01", "2026-11-01")).toEqual(["2026Q4", "2026Q3", "2026Q2"]);
    // 발표 정보가 없으면 회계 달력으로, 끝난 지 10일이 지난 분기부터
    expect(candidateQuarters(NOW, null, "2027-01-31")).toEqual(["2027Q3", "2027Q2", "2027Q1"]);
    expect(candidateQuarters(at("2026-11-05"), null, "2027-01-31")).toEqual(["2027Q2", "2027Q1", "2026Q4"]);
    // 12월 결산이면 넘기지 않았을 때와 같아요
    expect(candidateQuarters(NOW, "2026-09-30", "2025-12-31")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(candidateQuarters(NOW, "2026-09-30", "not a date")).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
  });

  it("분기 말일이 회계 달력과 맞지 않으면 분기 이름을 알 수 없어서 빈 목록을 줘요", () => {
    // 회계연도 말일 없이 10월·11월·1월에 끝나는 분기: 12월 결산이 아닌 게 분명해요
    expect(candidateQuarters(NOW, "2026-10-25")).toEqual([]);
    expect(candidateQuarters(NOW, "2026-10-31")).toEqual([]);
    expect(candidateQuarters(NOW, "2026-11-30")).toEqual([]);
    expect(candidateQuarters(at("2027-03-01"), "2027-01-31")).toEqual([]);
    expect(candidateQuarters(at("2026-10-10"), "2026-08-31")).toEqual([]);
    // 넘겨준 회계 달력과 맞지 않아도 마찬가지예요
    expect(candidateQuarters(NOW, "2026-09-30", "2027-01-31")).toEqual([]);
    // 기준일이 날짜가 아니면 빈 목록
    expect(candidateQuarters(new Date(Number.NaN))).toEqual([]);
  });
});

// ── 클라이언트 ──────────────────────────────────────────

describe("Alpha Vantage 클라이언트: 캐시", () => {
  it("7일 안에는 받아 둔 추정치를 쓰고 다시 요청하지 않아요", async () => {
    const { av, make, requests, cacheDir } = await setup();
    const first = await av.earningsEstimates("IBM", NOW);
    expect(first?.periods).toHaveLength(4);
    expect(requests).toHaveLength(1);
    expect(fn(requests[0])).toBe("EARNINGS_ESTIMATES");
    expect(requests[0]!.searchParams.get("symbol")).toBe("IBM");
    expect(requests[0]!.searchParams.get("apikey")).toBe(KEY);
    expect(`${requests[0]!.origin}${requests[0]!.pathname}`).toBe("https://www.alphavantage.co/query");

    expect(await av.earningsEstimates("IBM", after(1))).toEqual(first);
    // 프로그램을 다시 켜도 디스크의 캐시를 읽어요
    expect(await make().earningsEstimates("ibm", after(6.9))).toEqual(first);
    expect(requests).toHaveLength(1);

    const saved = JSON.parse(await readFile(join(cacheDir, "av-estimates-IBM.json"), "utf8"));
    expect(saved.savedAt).toBe(NOW.toISOString());
    expect(saved.symbol).toBe("IBM");

    // 7일이 지나면 새로 받아요 (asOf 가 새 날짜로 바뀌어요)
    const later = await av.earningsEstimates("IBM", after(7));
    expect(requests).toHaveLength(2);
    expect(later?.asOf).toBe("2026-12-15");
  });

  it("기관 보유는 30일 동안 다시 묻지 않아요", async () => {
    const { av, requests, cacheDir } = await setup();
    const first = await av.institutionalHoldings("IBM", NOW);
    expect(first?.top).toHaveLength(10);
    expect(await av.institutionalHoldings("IBM", after(29))).toEqual(first);
    expect(requests).toHaveLength(1);
    expect(existsSync(join(cacheDir, "av-holdings-IBM.json"))).toBe(true);
    await av.institutionalHoldings("IBM", after(31));
    expect(requests).toHaveLength(2);
    expect(fn(requests[1])).toBe("INSTITUTIONAL_HOLDINGS");
  });

  it("자료가 없다는 답도 3일 동안 기억해요", async () => {
    const { av, requests } = await setup(() => json({}));
    expect(await av.earningsEstimates("ANT", NOW)).toBeNull();
    expect(await av.institutionalHoldings("ANT", NOW)).toBeNull();
    expect(await av.earningsEstimates("ANT", after(2))).toBeNull();
    expect(await av.institutionalHoldings("ANT", after(2))).toBeNull();
    expect(requests).toHaveLength(2);
    await av.earningsEstimates("ANT", after(4));
    expect(requests).toHaveLength(3);
  });

  it("클래스가 나뉜 주식은 BRK-B 처럼 하이픈으로 물어보고, 캐시 파일 이름도 그렇게 써요", async () => {
    const { av, requests, cacheDir } = await setup();
    await av.earningsEstimates("BRK.B", NOW);
    expect(requests[0]!.searchParams.get("symbol")).toBe("BRK-B");
    expect(existsSync(join(cacheDir, "av-estimates-BRK-B.json"))).toBe(true);
    await av.earningsEstimates("brk-b", NOW);
    expect(requests).toHaveLength(1);
    await av.latestTranscript("BRK.B", ["2026Q2"], NOW);
    expect(requests[1]!.searchParams.get("symbol")).toBe("BRK-B");
    expect(existsSync(join(cacheDir, "av-transcript-BRK-B-2026Q2.json"))).toBe(true);
  });

  it("종목 심볼이 이상하면 요청을 보내지 않아요", async () => {
    const { av, requests } = await setup();
    for (const symbol of ["", "  ", "../../etc/passwd", "A B", "IBM&apikey=x"]) {
      expect((await failure(av.earningsEstimates(symbol, NOW))).kind).toBe("bad-request");
      expect((await failure(av.latestTranscript(symbol, ["2026Q2"], NOW))).kind).toBe("bad-request");
    }
    expect(requests).toHaveLength(0);
  });

  it("깨진 캐시 파일은 없는 것으로 보고 새로 받아요", async () => {
    const { av, requests, cacheDir } = await setup();
    await writeFile(join(cacheDir, "av-estimates-IBM.json"), "{ not json");
    await writeFile(join(cacheDir, "av-holdings-IBM.json"), JSON.stringify({ savedAt: NOW.toISOString(), symbol: "IBM", data: { wrong: true } }));
    expect((await av.earningsEstimates("IBM", NOW))?.periods).toHaveLength(4);
    expect((await av.institutionalHoldings("IBM", NOW))?.top).toHaveLength(10);
    expect(requests).toHaveLength(2);
  });

  it("받은 시각이 지금보다 미래인 캐시는 믿지 않고 새로 받아요", async () => {
    const { av, requests, state } = await setup();
    await av.earningsEstimates("IBM", after(10)); // 시계가 열흘 앞서 있을 때 저장된 캐시
    const fresh = await av.earningsEstimates("IBM", NOW);
    expect(requests).toHaveLength(2);
    expect(fresh?.asOf).toBe("2026-12-08");
    // 새로 받지 못할 때는 그 캐시라도 써요
    await av.institutionalHoldings("IBM", after(10));
    state.handler = () => new Response("", { status: 500 });
    expect((await av.institutionalHoldings("IBM", NOW))?.top).toHaveLength(10);
    expect(requests).toHaveLength(4);
  });

  it("같은 자료를 동시에 불러도 한 번만 요청해요", async () => {
    const { av, requests } = await setup();
    const [a, b] = await Promise.all([av.earningsEstimates("IBM", NOW), av.earningsEstimates("IBM", NOW)]);
    expect(a).toEqual(b);
    expect(requests).toHaveLength(1);
  });

  it("앞 응답을 다 받은 때부터 2초를 띄워요", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { av, waits, requests, state } = await setup();
    await av.earningsEstimates("IBM", NOW);
    expect(waits).toEqual([]); // 첫 요청은 바로 보내요
    await av.institutionalHoldings("IBM", NOW);
    expect(waits).toEqual([2_000]);
    // 0.5초가 지난 뒤면 남은 1.5초만 기다려요
    vi.setSystemTime(Date.now() + 500);
    await av.earningsEstimates("INTC", NOW);
    expect(waits).toEqual([2_000, 1_500]);
    // 응답이 3초 걸렸으면, 보낸 때가 아니라 다 받은 때부터 2초를 다시 기다려요
    const slow = state.handler;
    state.handler = (url, n) => {
      vi.setSystemTime(Date.now() + 3_000);
      return slow(url, n);
    };
    vi.setSystemTime(Date.now() + 5_000);
    await av.earningsEstimates("HOOD", NOW);
    state.handler = slow;
    await av.earningsEstimates("MSFT", NOW);
    expect(waits).toEqual([2_000, 1_500, 2_000]);
    // 충분히 지났으면 기다리지 않아요. 캐시에서 꺼낼 때도 기다리지 않아요.
    vi.setSystemTime(Date.now() + 5_000);
    await av.earningsEstimates("AAPL", NOW);
    await av.earningsEstimates("IBM", NOW);
    expect(waits).toEqual([2_000, 1_500, 2_000]);
    expect(requests).toHaveLength(6);
  });
});

describe("Alpha Vantage 클라이언트: 실적 설명회 원문", () => {
  it("최신 분기부터 묻고, 아직 없는 분기는 3일 동안 다시 묻지 않아요", async () => {
    const { av, requests, state, cacheDir } = await setup();
    const quarters = ["2026Q3", "2026Q2"];
    const first = await av.latestTranscript("IBM", quarters, NOW);
    expect(first).toMatchObject({ quarter: "2026Q2", truncated: false });
    expect(first?.turns).toHaveLength(6);
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2"]);
    expect(fn(requests[0])).toBe("EARNINGS_CALL_TRANSCRIPT");
    expect(existsSync(join(cacheDir, "av-transcript-IBM-2026Q3.json"))).toBe(true);
    expect(existsSync(join(cacheDir, "av-transcript-IBM-2026Q2.json"))).toBe(true);

    // 3일 안: 아무것도 묻지 않아요
    expect(await av.latestTranscript("IBM", quarters, after(1))).toEqual(first);
    expect(await av.latestTranscript("IBM", quarters, after(2.9))).toEqual(first);
    expect(requests).toHaveLength(2);

    // 3일 뒤: 없던 분기만 다시 물어요 (찾아 둔 분기는 다시 받지 않아요)
    expect(await av.latestTranscript("IBM", quarters, after(3))).toEqual(first);
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2", "2026Q3"]);

    // 새 분기 원문이 올라오면 그걸 돌려주고, 그 뒤로는 영구 캐시예요
    state.handler = (url) => json(transcriptBody(url.searchParams.get("quarter") ?? "", "Welcome to the third quarter call."));
    expect(await av.latestTranscript("IBM", quarters, after(4))).toEqual(first); // 아직 '없음'을 기억하는 중
    const newer = await av.latestTranscript("IBM", quarters, after(6));
    expect(newer?.quarter).toBe("2026Q3");
    expect(newer?.turns[0]?.text).toBe("Welcome to the third quarter call.");
    expect(requests).toHaveLength(4);
    expect((await av.latestTranscript("IBM", quarters, after(400)))?.quarter).toBe("2026Q3");
    expect(requests).toHaveLength(4);
  });

  it("어느 분기에도 원문이 없으면 null 이고, 3일 동안 다시 묻지 않아요", async () => {
    const { av, requests } = await setup((url) => json(noTranscript(url.searchParams.get("quarter") ?? "")));
    const quarters = candidateQuarters(NOW);
    expect(await av.latestTranscript("BRK.B", quarters, NOW)).toBeNull();
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2", "2026Q1"]);
    expect(await av.latestTranscript("BRK.B", quarters, after(2))).toBeNull();
    expect(requests).toHaveLength(3);
  });

  it("후보가 없거나 분기 표기가 아니면 묻지 않아요", async () => {
    const { av, requests } = await setup();
    expect(await av.latestTranscript("IBM", [], NOW)).toBeNull();
    expect(await av.latestTranscript("IBM", ["2026", "Q3", "2026Q5", "latest"], NOW)).toBeNull();
    expect(requests).toHaveLength(0);
    // 겹치는 후보는 한 번만, 소문자도 받아요
    await av.latestTranscript("IBM", ["2026q3", "2026Q3", " 2026Q2 "], NOW);
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2"]);
  });

  it("원문 전체를 저장해 두고, 돌려줄 때 maxChars 에 맞춰 발언 단위로 잘라요", async () => {
    const long = {
      symbol: "IBM",
      quarter: "2026Q2",
      transcript: [
        turn("A", "CEO", "a".repeat(30_000), "0.5"),
        turn("B", "CFO", "b".repeat(14_000), "0.5"),
        turn("C", "Analyst", "c".repeat(2_000), "0.5"),
      ],
    };
    const { av, requests } = await setup(() => json(long));
    // 기본 한도는 45,000자: 셋째 발언을 넣으면 46,000자라 둘째까지만 담아요
    const byDefault = await av.latestTranscript("IBM", ["2026Q2"], NOW);
    expect(byDefault).toMatchObject({ truncated: true, totalChars: 46_000 });
    expect(byDefault?.turns.map((t) => t.speaker)).toEqual(["A", "B"]);
    const short = await av.latestTranscript("IBM", ["2026Q2"], NOW, 31_000);
    expect(short?.turns.map((t) => t.speaker)).toEqual(["A"]);
    const full = await av.latestTranscript("IBM", ["2026Q2"], NOW, 50_000);
    expect(full).toMatchObject({ truncated: false, totalChars: 46_000 });
    expect(full?.turns).toHaveLength(3);
    expect(requests).toHaveLength(1);
  });

  it("다시 묻지 못할 때 예전에 '없음'이라고 들은 분기뿐이면 null, 한 번도 묻지 못한 분기가 있으면 던져요", async () => {
    const { av, requests, state } = await setup((url) => json(noTranscript(url.searchParams.get("quarter") ?? "")));
    const quarters = ["2026Q3", "2026Q2", "2026Q1"];
    expect(await av.latestTranscript("BRK.B", quarters, NOW)).toBeNull();
    expect(requests).toHaveLength(3);
    state.handler = () => {
      throw new TypeError("fetch failed");
    };
    // 5일 뒤: '없음' 기록이 낡아서 다시 물어보지만 연결이 안 돼요. 한 번만 시도하고, 예전 답(없음)을 그대로 써요.
    expect(await av.latestTranscript("BRK.B", quarters, after(5))).toBeNull();
    expect(requests).toHaveLength(4);
    // 새 후보(2026Q4)는 물어본 적이 없어서 '없다'고 할 수 없어요
    const err = await failure(av.latestTranscript("BRK.B", ["2026Q4", ...quarters], after(5)));
    expect(err.kind).toBe("http");
    expect(requests).toHaveLength(5);
  });

  it('없는 분기를 "Error Message" 로 답해도 그 앞 분기를 이어서 물어봐요', async () => {
    const { av, requests } = await setup((url) => {
      const quarter = url.searchParams.get("quarter") ?? "";
      return json(quarter === "2026Q2" ? transcriptBody(quarter) : { "Error Message": INVALID_CALL.replace("EARNINGS_ESTIMATES", "EARNINGS_CALL_TRANSCRIPT") });
    });
    const quarters = ["2026Q3", "2026Q2"];
    const t = await av.latestTranscript("IBM", quarters, NOW);
    expect(t?.quarter).toBe("2026Q2");
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2"]);
    // 거절당한 분기도 '없음'으로 3일 동안 기억해요
    expect((await av.latestTranscript("IBM", quarters, after(2)))?.quarter).toBe("2026Q2");
    expect(requests).toHaveLength(2);
    await av.latestTranscript("IBM", quarters, after(3));
    expect(requests.map((r) => r.searchParams.get("quarter"))).toEqual(["2026Q3", "2026Q2", "2026Q3"]);
    // 모든 후보가 그렇게 거절되면 원문이 없는 종목으로 봐요
    expect(await av.latestTranscript("BRK.B", ["2026Q3", "2026Q1"], NOW)).toBeNull();
    expect(requests).toHaveLength(5);
  });

  it("무슨 뜻인지 모르는 안내문은 '없음'으로 넘기지 않고 던져요", async () => {
    const { av, requests } = await setup(() => json({ Information: "Something we have never seen before." }));
    const err = await failure(av.latestTranscript("IBM", ["2026Q3", "2026Q2"], NOW));
    expect(err.kind).toBe("bad-request");
    expect(err.message).toContain("Something we have never seen before.");
    expect(requests).toHaveLength(1);
  });

  it("새 분기를 묻다가 실패하면 받아 둔 예전 분기 원문을 돌려줘요", async () => {
    const { av, requests, state } = await setup();
    await av.latestTranscript("IBM", ["2026Q2"], NOW);
    expect(requests).toHaveLength(1);
    state.handler = () => {
      throw new TypeError("fetch failed");
    };
    const t = await av.latestTranscript("IBM", ["2026Q3", "2026Q2"], after(1));
    expect(t?.quarter).toBe("2026Q2");
    expect(requests).toHaveLength(2);
    // 받아 둔 게 없으면 던져요. 한 번 실패한 뒤에는 나머지 후보를 더 묻지 않아요.
    const err = await failure(av.latestTranscript("AAPL", ["2026Q3", "2026Q2", "2026Q1"], after(1)));
    expect(err.kind).toBe("http");
    expect(requests).toHaveLength(3);
  });
});

describe("Alpha Vantage 클라이언트: 하루 예산", () => {
  it("예산만큼만 요청하고, 다 쓰면 fetch 를 부르지 않아요", async () => {
    const { av, make, requests, cacheDir } = await setup(demo, { dailyBudget: 3 });
    expect(await av.remainingToday(NOW)).toBe(3);
    await av.earningsEstimates("IBM", NOW);
    await av.institutionalHoldings("IBM", NOW);
    expect(await av.remainingToday(NOW)).toBe(1);
    await av.earningsEstimates("INTC", NOW);
    expect(await av.remainingToday(NOW)).toBe(0);
    expect(JSON.parse(await readFile(join(cacheDir, "alphavantage-usage.json"), "utf8"))).toEqual({ date: "2026-12-08", count: 3 });

    // 예산을 다 쓰면: 받아 둔 게 없는 자료는 daily-limit 로 던져요
    const err = await failure(av.earningsEstimates("HOOD", NOW));
    expect(err.kind).toBe("daily-limit");
    expect(err.message).toContain("3번");
    expect((await failure(av.institutionalHoldings("HOOD", NOW))).kind).toBe("daily-limit");
    expect((await failure(av.latestTranscript("HOOD", ["2026Q3", "2026Q2"], NOW))).kind).toBe("daily-limit");
    // 받아 둔 자료는 그대로 줘요
    expect((await av.earningsEstimates("IBM", NOW))?.periods).toHaveLength(4);
    // 프로그램을 다시 켜도 사용량은 디스크에 남아 있어요
    expect(await make().remainingToday(NOW)).toBe(0);
    expect((await failure(make().earningsEstimates("RBLX", NOW))).kind).toBe("daily-limit");
    expect(requests).toHaveLength(3);

    // 날짜(UTC)가 바뀌면 다시 3번
    expect(await av.remainingToday(after(1))).toBe(3);
    await av.earningsEstimates("HOOD", after(1));
    expect(requests).toHaveLength(4);
    expect(await av.remainingToday(after(1))).toBe(2);
  });

  it("예산을 다 썼을 때 기한이 지난 캐시가 있으면 그걸 돌려줘요", async () => {
    const { av, requests } = await setup(demo, { dailyBudget: 2 });
    const old = await av.earningsEstimates("IBM", NOW);
    const oldHoldings = await av.institutionalHoldings("IBM", NOW);
    await av.latestTranscript("IBM", ["2026Q2"], after(1));
    expect(requests).toHaveLength(3);

    // 40일 뒤, 다른 종목에 예산을 다 써요
    const day = after(40);
    await av.earningsEstimates("INTC", day);
    await av.earningsEstimates("HOOD", day);
    expect(await av.remainingToday(day)).toBe(0);
    expect(requests).toHaveLength(5);

    // 추정치(7일)·기관 보유(30일) 모두 기한이 지났지만, 새로 못 받으니 예전 것을 줘요
    const stale = await av.earningsEstimates("IBM", day);
    expect(stale?.asOf).toBe("2026-12-08");
    expect(stale).toEqual(old);
    expect(await av.institutionalHoldings("IBM", day)).toEqual(oldHoldings);
    // 새 분기 원문은 못 묻지만 받아 둔 분기를 줘요
    expect((await av.latestTranscript("IBM", ["2026Q4", "2026Q3", "2026Q2"], day))?.quarter).toBe("2026Q2");
    expect(requests).toHaveLength(5);
  });

  it("오래된 추정치를 돌려줄 때는 그사이 지나간 기간을 빼요", async () => {
    const { av, state } = await setup();
    await av.earningsEstimates("IBM", NOW);
    state.handler = () => new Response("", { status: 503 });
    // 200일 뒤(2027-06-26): 2026-12-31 에 끝난 기간은 이미 발표됐을 테니 빼요
    const stale = await av.earningsEstimates("IBM", after(200));
    expect(stale?.asOf).toBe("2026-12-08");
    expect(stale?.periods.map((p) => p.date)).toEqual(["2027-03-31", "2027-12-31"]);
    // 남는 기간이 하나도 없으면 쓸 수 없는 캐시라 오류를 그대로 던져요
    expect((await failure(av.earningsEstimates("IBM", after(900)))).kind).toBe("http");
  });

  it("서버가 하루 한도에 걸렸다고 하면 오늘은 더 보내지 않아요", async () => {
    const { av, make, requests } = await setup(() => json({ Information: DAILY_LIMIT }));
    const err = await failure(av.earningsEstimates("IBM", NOW));
    expect(err.kind).toBe("daily-limit");
    expect(err.message).toContain("하루 요청 한도");
    expect(await av.remainingToday(NOW)).toBe(0);
    expect((await failure(av.institutionalHoldings("IBM", NOW))).kind).toBe("daily-limit");
    expect((await failure(make().earningsEstimates("INTC", NOW))).kind).toBe("daily-limit");
    expect(requests).toHaveLength(1);
    expect(await av.remainingToday(after(1))).toBe(22);
  });

  it("사용량 기록이 깨져 있으면 오늘은 보내지 않고, 다음 날부터 다시 세요", async () => {
    const { av, requests, cacheDir } = await setup();
    await writeFile(join(cacheDir, "alphavantage-usage.json"), "{ broken");
    expect(await av.remainingToday(NOW)).toBe(0);
    expect((await failure(av.earningsEstimates("IBM", NOW))).kind).toBe("daily-limit");
    expect(requests).toHaveLength(0);
    expect(await av.remainingToday(after(1))).toBe(22);
    await av.earningsEstimates("IBM", after(1));
    expect(requests).toHaveLength(1);

    await writeFile(join(cacheDir, "alphavantage-usage.json"), JSON.stringify({ date: "2026-12-10", count: "many" }));
    expect(await av.remainingToday(after(2))).toBe(0);
  });

  it("기본 예산은 하루 22번이에요", async () => {
    const { av } = await setup();
    expect(await av.remainingToday(NOW)).toBe(22);
    await av.earningsEstimates("IBM", NOW);
    expect(await av.remainingToday(NOW)).toBe(21);
  });
});

describe("Alpha Vantage 클라이언트: 실패 구분", () => {
  it("유료 전용 자료는 premium 으로 던지고, 이번 실행 동안 그 자료는 다시 묻지 않아요", async () => {
    const { av, make, requests } = await setup((url) => (fn(url) === "INSTITUTIONAL_HOLDINGS" ? json({ Information: PREMIUM }) : demo(url, 0)));
    const err = await failure(av.institutionalHoldings("IBM", NOW));
    expect(err.kind).toBe("premium");
    expect(err.message).toContain("유료 요금제");
    expect((await failure(av.institutionalHoldings("INTC", NOW))).kind).toBe("premium");
    expect(requests).toHaveLength(1);
    // 다른 자료는 계속 받아요
    expect((await av.earningsEstimates("IBM", NOW))?.periods).toHaveLength(4);
    expect(requests).toHaveLength(2);
    // 유료 전용이라는 답은 하루 한도와 달라서 예산을 막지 않아요
    expect(await av.remainingToday(NOW)).toBe(20);
    // 다음 실행(새 클라이언트)에서는 한 번 다시 물어봐요
    expect((await failure(make().institutionalHoldings("IBM", NOW))).kind).toBe("premium");
    expect(requests).toHaveLength(3);
  });

  it("요청이 너무 잦다는 답은 15초 쉬고 한 번만 다시 보내고, 또 거절되면 rate-limit 로 던져요", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const replies: unknown[] = [{ Note: OLD_NOTE }, { Information: BURST }, estimatesBody];
    const { av, requests, waits } = await setup((_url, n) => (n === 3 ? new Response("", { status: 429 }) : json(replies[n > 3 ? 2 : n - 1])));
    // 분당 한도 안내문(Note) → 15초 쉬고 다시 → 초당 한도 안내문. 두 번 다 거절이라 던져요.
    // 초당 한도 안내문에는 premium·per day 라는 말도 들어 있지만 rate-limit 이에요
    const note = await failure(av.earningsEstimates("IBM", NOW));
    expect(note.kind).toBe("rate-limit");
    expect(note.message).toContain("너무 잦다고");
    expect(requests).toHaveLength(2);
    // HTTP 429 → 15초 쉬고 다시 → 이번엔 받아요
    expect((await av.earningsEstimates("IBM", NOW))?.periods).toHaveLength(4);
    expect(requests).toHaveLength(4);
    // 하루 한도로 잘못 알고 예산을 막지 않아요. 다시 보낸 것도 한 번으로 쳐요.
    expect(await av.remainingToday(NOW)).toBe(18);
    expect(waits).toEqual([15_000, 15_000, 15_000]);
  });

  it("잘못된 요청은 bad-request 로 서버가 한 말과 함께 던져요", async () => {
    const { av, requests } = await setup(() => json({ "Error Message": INVALID_CALL }));
    const err = await failure(av.earningsEstimates("IBM", NOW));
    expect(err.kind).toBe("bad-request");
    expect(err.message).toContain("받아 주지 않았어요");
    expect(err.message).toContain("Invalid API call");
    // 실패는 캐시하지 않아요
    await failure(av.earningsEstimates("IBM", NOW));
    expect(requests).toHaveLength(2);
  });

  it("키가 틀리면 .env 를 확인하라고 알려주고, 한 번만 물어요", async () => {
    const { av, requests } = await setup(() => json({ "Error Message": BAD_KEY }));
    const err = await failure(av.earningsEstimates("IBM", NOW));
    expect(err.kind).toBe("bad-request");
    expect(err.message).toContain("ALPHAVANTAGE_API_KEY");
    expect((await failure(av.institutionalHoldings("IBM", NOW))).message).toContain("ALPHAVANTAGE_API_KEY");
    expect((await failure(av.latestTranscript("IBM", ["2026Q3"], NOW))).message).toContain("ALPHAVANTAGE_API_KEY");
    expect(requests).toHaveLength(1);
  });

  it("HTTP 오류와 읽을 수 없는 응답은 http 로 던져요", async () => {
    const { av, state } = await setup(() => new Response("upstream down", { status: 503 }));
    const err = await failure(av.earningsEstimates("IBM", NOW));
    expect(err.kind).toBe("http");
    expect(err.message).toContain("HTTP 503");
    state.handler = () => new Response("<html>maintenance</html>", { status: 200 });
    const html = await failure(av.earningsEstimates("IBM", NOW));
    expect(html.kind).toBe("http");
    expect(html.message).toContain("JSON");
    state.handler = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const slow = await failure(av.earningsEstimates("IBM", NOW));
    expect(slow.kind).toBe("http");
    expect(slow.message).toContain("30초");
  });

  it("자료와 안내문이 같이 오면 자료를 써요", async () => {
    const { av } = await setup(() => json({ ...estimatesBody, Information: "Data provided for demo purposes." }));
    expect((await av.earningsEstimates("IBM", NOW))?.periods).toHaveLength(4);
  });

  it("연결이 안 되면 기한이 지난 캐시라도 돌려주고, 캐시가 없으면 던져요", async () => {
    const { av, requests, state } = await setup();
    const est = await av.earningsEstimates("IBM", NOW);
    const hold = await av.institutionalHoldings("IBM", NOW);
    state.handler = () => {
      throw new TypeError("fetch failed");
    };
    expect(await av.earningsEstimates("IBM", after(8))).toEqual(est);
    expect(await av.institutionalHoldings("IBM", after(31))).toEqual(hold);
    expect(requests).toHaveLength(4); // 두 번 다 새로 받으려고 해 봤어요
    const err = await failure(av.earningsEstimates("INTC", after(8)));
    expect(err.kind).toBe("http");
    expect(err.message).toContain("연결하지 못했어요");
    // 연결이 돌아오면 새로 받아요
    state.handler = demo;
    expect((await av.earningsEstimates("IBM", after(8)))?.asOf).toBe("2026-12-16");
  });

  it("어떤 오류 문구에도 키가 들어가지 않아요", async () => {
    const leaky: Handler[] = [
      () => {
        throw new TypeError(`fetch failed: https://www.alphavantage.co/query?function=EARNINGS_ESTIMATES&symbol=IBM&apikey=${KEY}`);
      },
      () => {
        throw new Error(`getaddrinfo ENOTFOUND while calling apikey=${encodeURIComponent(KEY)}&x=1 (${KEY})`);
      },
      () => json({ Information: `We could not process the request for API key ${KEY}. Please contact support.` }),
      () => json({ "Error Message": `Invalid API call for apikey=${KEY}.` }),
      () => json({ Information: DAILY_LIMIT }),
      () => json({ Information: PREMIUM }),
      () => json({ Note: OLD_NOTE }),
      () => json({ "Error Message": BAD_KEY }),
      () => new Response(`denied for ${KEY}`, { status: 403 }),
      () => new Response(`<html>${KEY}</html>`, { status: 200 }),
    ];
    for (const handler of leaky) {
      const { av } = await setup(handler);
      for (const call of [
        () => av.earningsEstimates("IBM", NOW),
        () => av.latestTranscript("IBM", ["2026Q3", "2026Q2"], NOW),
        () => av.institutionalHoldings("IBM", NOW),
      ]) {
        const err = await failure(call());
        expect(err.message).not.toContain(KEY);
        expect(err.message).not.toContain(KEY.toLowerCase());
        expect(String(err.stack)).not.toContain(KEY);
        expect(JSON.stringify(err)).not.toContain(KEY);
        expect(err.cause).toBeUndefined();
      }
    }
    // 서버가 한 말을 그대로 옮기는 문구에서도 키 자리는 *** 로 바꿔요
    const { av } = await setup(() => json({ "Error Message": `Unable to serve ${KEY} right now.` }));
    const err = await failure(av.institutionalHoldings("IBM", NOW));
    expect(err.message).toContain("Unable to serve *** right now.");
    expect(err.message).not.toContain(KEY);
  });
});
