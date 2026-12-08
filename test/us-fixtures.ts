// 미국 자료(SEC·Finnhub) 테스트용 가짜 응답. 실제 응답 형식을 따라 줄여 만들었어요.

type Fact = { start?: string; end: string; val: number; frame?: string; filed?: string; form?: string };

const q = (start: string, end: string, val: number, frame?: string): Fact => ({ start, end, val, ...(frame ? { frame } : {}) });
const at = (end: string, val: number, frame?: string): Fact => ({ end, val, ...(frame ? { frame } : {}) });
const M = 1_000_000;

/** 9월 말 결산 회사 (회계 1~3분기만 분기 숫자가 있고 4분기는 연간에만 있어요) */
export const companyFacts = {
  cik: 320193,
  entityName: "Apple Inc.",
  facts: {
    "us-gaap": {
      // 옛 계정 (2018년까지만 씀)
      Revenues: { units: { USD: [q("2018-07-01", "2018-09-29", 62_900 * M, "CY2018Q3")] } },
      RevenueFromContractWithCustomerExcludingAssessedTax: {
        units: {
          USD: [
            q("2024-09-29", "2025-09-27", 416_161 * M, "CY2025"),
            q("2024-09-29", "2024-12-28", 124_300 * M, "CY2024Q4"),
            q("2024-12-29", "2025-03-29", 95_359 * M, "CY2025Q1"),
            q("2025-03-30", "2025-06-28", 94_036 * M, "CY2025Q2"),
            q("2025-09-28", "2026-09-26", 478_834 * M, "CY2026"),
            q("2025-09-28", "2025-12-27", 143_756 * M, "CY2025Q4"),
            q("2025-12-28", "2026-03-28", 111_184 * M, "CY2026Q1"),
            q("2026-03-29", "2026-06-27", 109_417 * M, "CY2026Q2"),
            // frame 이 없는 중복 숫자는 무시해야 해요
            q("2025-12-28", "2026-06-27", 220_601 * M),
          ],
        },
      },
      NetIncomeLoss: {
        units: {
          USD: [
            q("2025-09-28", "2026-09-26", 132_175 * M, "CY2026"),
            q("2025-09-28", "2025-12-27", 42_097 * M, "CY2025Q4"),
            q("2025-12-28", "2026-03-28", 29_578 * M, "CY2026Q1"),
            q("2026-03-29", "2026-06-27", 29_789 * M, "CY2026Q2"),
          ],
        },
      },
      EarningsPerShareDiluted: {
        units: {
          "USD/shares": [q("2025-12-28", "2026-03-28", 2.0123, "CY2026Q1"), q("2026-03-29", "2026-06-27", 2.02, "CY2026Q2")],
        },
      },
      NetCashProvidedByUsedInOperatingActivities: {
        units: {
          USD: [
            q("2024-09-29", "2025-09-27", 111_482 * M, "CY2025"),
            q("2025-09-28", "2026-09-26", 145_097 * M, "CY2026"),
            // 1분기만 3개월짜리라 분기 frame 이 붙지만, 분기 표에는 넣지 않아요
            q("2025-09-28", "2025-12-27", 53_925 * M, "CY2025Q4"),
          ],
        },
      },
      Assets: {
        units: {
          USD: [
            at("2025-09-27", 359_241 * M, "CY2025Q3I"),
            at("2026-06-27", 383_266 * M, "CY2026Q2I"),
            at("2026-09-26", 404_548 * M, "CY2026Q3I"),
          ],
        },
      },
      CashAndCashEquivalentsAtCarryingValue: { units: { USD: [at("2026-09-26", 36_305 * M, "CY2026Q3I")] } },
    },
  },
};

/** 공시 제출일을 붙여요. 같은 기간이 여러 번 공시되면 나중에 제출된 숫자가 정정된 값이에요. */
const filedOn = (filed: string, fact: Fact): Fact & { filed: string } => ({ ...fact, filed });
const FY21: [string, string] = ["2020-07-01", "2021-06-30"];
const FY22: [string, string] = ["2021-07-01", "2022-06-30"];
const FY23: [string, string] = ["2022-07-01", "2023-06-30"];
const FY25: [string, string] = ["2024-07-01", "2025-06-30"];
const FY26: [string, string] = ["2025-07-01", "2026-06-30"];
const Q1_FY26: [string, string] = ["2025-07-01", "2025-09-30"];
const Q1_FY27: [string, string] = ["2026-07-01", "2026-09-30"];
const only = (period: [string, string], val: number, frame: string) => ({ units: { USD: [q(...period, val, frame)] } });

/**
 * 6월 말 결산 회사 (장기 재무 테스트용). 회계연도가 달력 연도와 어긋나요.
 * - 2024 회계연도(2023-07 ~ 2024-06)는 공시 숫자가 통째로 없어요
 * - 2022 회계연도는 frame 을 못 받았어요 (52·53주 결산 회사에서 실제로 생기는 일)
 * - 2024년에 1주를 2주로 나눴어요: 2023 회계연도 주식 수가 2025년 보고서에 두 배로 다시 적혔어요
 * - 2025 회계연도 순이익은 다음 해 보고서에서 150 → 140 으로 정정됐어요
 */
export const juneFacts = {
  cik: 1,
  entityName: "June Year-End Corp",
  facts: {
    dei: {
      // 연간 보고서 표지의 주식 수 (결산 25일 뒤 날짜)
      EntityCommonStockSharesOutstanding: { units: { shares: [filedOn("2025-08-01", at("2025-07-25", 98 * M))] } },
    },
    "us-gaap": {
      RevenueFromContractWithCustomerExcludingAssessedTax: {
        units: {
          USD: [
            q(...FY21, 1_000 * M, "CY2021"),
            q(...FY22, 1_100 * M),
            q(...FY23, 1_200 * M, "CY2023"),
            q(...FY25, 1_500 * M, "CY2025"),
            q(...FY26, 1_800 * M, "CY2026"),
            q(...Q1_FY26, 400 * M, "CY2025Q3"),
            q(...Q1_FY27, 500 * M, "CY2026Q3"),
          ],
        },
      },
      NetIncomeLoss: {
        units: {
          USD: [
            q(...FY21, 100 * M, "CY2021"),
            q(...FY22, 110 * M),
            q(...FY23, 120 * M, "CY2023"),
            filedOn("2025-08-01", q(...FY25, 150 * M)),
            filedOn("2026-08-01", q(...FY25, 140 * M, "CY2025")),
            q(...FY26, 200 * M, "CY2026"),
            q(...Q1_FY26, 40 * M, "CY2025Q3"),
            q(...Q1_FY27, 60 * M, "CY2026Q3"),
          ],
        },
      },
      EarningsPerShareDiluted: {
        units: {
          "USD/shares": [
            filedOn("2021-08-01", q(...FY21, 2, "CY2021")), // 분할 전 기준
            filedOn("2026-08-01", q(...FY26, 2, "CY2026")),
            filedOn("2025-11-01", q(...Q1_FY26, 0.4, "CY2025Q3")),
            filedOn("2026-11-01", q(...Q1_FY27, 0.6, "CY2026Q3")),
          ],
        },
      },
      WeightedAverageNumberOfDilutedSharesOutstanding: {
        units: {
          shares: [
            filedOn("2021-08-01", q(...FY21, 50 * M, "CY2021")),
            filedOn("2022-08-01", q(...FY22, 50 * M)),
            filedOn("2023-08-01", q(...FY23, 50 * M)),
            filedOn("2025-08-01", q(...FY23, 100 * M, "CY2023")), // 분할 뒤 기준으로 다시 적은 숫자
            filedOn("2025-08-01", q(...FY25, 100 * M, "CY2025")),
            filedOn("2026-08-01", q(...FY26, 100 * M, "CY2026")),
            filedOn("2025-11-01", q(...Q1_FY26, 100 * M, "CY2025Q3")),
            filedOn("2026-11-01", q(...Q1_FY27, 100 * M, "CY2026Q3")),
          ],
        },
      },
      NetCashProvidedByUsedInOperatingActivities: {
        units: { USD: [q(...FY25, 250 * M, "CY2025"), q(...FY26, 300 * M, "CY2026")] },
      },
      // 장기 재무에서만 보는 계정들
      PaymentsToAcquireOtherProductiveAssets: only(FY26, 30 * M, "CY2026"),
      CostOfRevenue: only(FY26, 700 * M, "CY2026"),
      InterestExpense: only(FY26, 20 * M, "CY2026"),
      ResearchAndDevelopmentExpense: only(FY26, 90 * M, "CY2026"),
      IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest: only(FY26, 250 * M, "CY2026"),
      IncomeTaxExpenseBenefit: only(FY26, 50 * M, "CY2026"),
      Depreciation: only(FY26, 40 * M, "CY2026"),
      AmortizationOfIntangibleAssets: only(FY26, 10 * M, "CY2026"),
      ShareBasedCompensation: only(FY26, 25 * M, "CY2026"),
      PaymentsForRepurchaseOfCommonStock: only(FY26, 60 * M, "CY2026"),
      PaymentsOfDividends: only(FY26, 15 * M, "CY2026"),
      Assets: {
        units: {
          USD: [
            at("2021-06-30", 2_500 * M, "CY2021Q2I"),
            at("2022-06-30", 2_800 * M, "CY2022Q2I"),
            at("2023-06-30", 3_000 * M, "CY2023Q2I"),
            at("2025-06-30", 4_200 * M, "CY2025Q2I"),
            at("2025-09-30", 4_300 * M, "CY2025Q3I"),
            at("2026-06-30", 4_800 * M, "CY2026Q2I"),
            at("2026-09-30", 5_000 * M, "CY2026Q3I"),
          ],
        },
      },
      StockholdersEquity: { units: { USD: [at("2026-06-30", 3_000 * M, "CY2026Q2I"), at("2026-09-30", 3_100 * M, "CY2026Q3I")] } },
      AssetsCurrent: { units: { USD: [at("2026-06-30", 1_900 * M, "CY2026Q2I"), at("2026-09-30", 2_000 * M, "CY2026Q3I")] } },
      LiabilitiesCurrent: { units: { USD: [at("2026-06-30", 950 * M, "CY2026Q2I"), at("2026-09-30", 1_000 * M, "CY2026Q3I")] } },
      RetainedEarningsAccumulatedDeficit: { units: { USD: [at("2026-06-30", 1_200 * M, "CY2026Q2I")] } },
      CommonStockSharesOutstanding: {
        units: {
          shares: [filedOn("2021-08-01", at("2021-06-30", 48 * M, "CY2021Q2I")), filedOn("2026-08-01", at("2026-06-30", 99 * M, "CY2026Q2I"))],
        },
      },
    },
  },
};

export const submissions = {
  cik: "320193",
  name: "Apple Inc.",
  sic: "3571",
  sicDescription: "Electronic Computers",
  filings: {
    recent: {
      accessionNumber: [
        "0001140361-26-042798",
        "0000320193-26-000026",
        "0000320193-26-000024",
        "0000320193-26-000099",
        "0000320193-26-000020",
        "0000320193-25-000010",
      ],
      filingDate: ["2026-11-09", "2026-11-03", "2026-11-02", "2026-11-01", "2026-07-31", "2025-01-30"],
      form: ["8-K", "10-K", "8-K", "4", "10-Q", "8-K"],
      items: ["8.01,9.01", "", "2.02,9.01", "", "", "2.02,9.01"],
    },
  },
};

export const filingIndex = {
  directory: {
    item: [
      { name: "0000320193-26-000024-index.html" },
      { name: "a8-kex991q4202609262026.htm" },
      { name: "aapl-20261102.htm" },
    ],
  },
};

export const pressReleaseHtml = `<html><head><title>Document</title><style>p{color:red}</style></head><body>
<p>Apple reports fourth quarter results</p>
<p>Quarterly revenue of $114.5&#160;billion, up 12 percent.</p>
<table><tr><td>Total net sales</td><td></td><td>$</td><td>114,477</td><td></td><td>$</td><td>102,466</td></tr></table>
</body></html>`;

const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

export const finnhub = {
  news: [
    { datetime: sec("2026-12-07T14:00:00Z"), headline: "Apple unveils new chip", summary: "Apple said…", source: "Reuters", url: "https://example.com/a" },
    { datetime: sec("2026-12-07T13:00:00Z"), headline: "Apple  unveils NEW chip", summary: "dup", source: "Yahoo", url: "https://example.com/b" },
    { datetime: sec("2026-12-07T12:00:00Z"), headline: "Analysts weigh Apple outlook", summary: "x".repeat(400), source: "MarketWatch", url: "https://example.com/c" },
    { datetime: sec("2026-12-07T11:00:00Z"), headline: "Third story of the day", summary: "", source: "Benzinga", url: "https://example.com/d" },
    { datetime: sec("2026-12-05T09:00:00Z"), headline: "Apple supplier update", summary: "s", source: "Reuters", url: "https://example.com/e" },
    { datetime: sec("2026-11-01T09:00:00Z"), headline: "Old story", summary: "", source: "Reuters", url: "https://example.com/f" },
  ],
  profile: {
    country: "US",
    currency: "USD",
    exchange: "NASDAQ NMS - GLOBAL MARKET",
    finnhubIndustry: "Technology",
    ipo: "1980-12-12",
    marketCapitalization: 3_400_123.4,
    name: "Apple Inc",
    ticker: "AAPL",
  },
  metric: { metric: { peTTM: 33.123456, grossMarginTTM: 46.91, beta: 1.0912, someOtherThing: 5 }, metricType: "all", symbol: "AAPL" },
  recommendation: [
    { symbol: "AAPL", period: "2026-10-01", strongBuy: 13, buy: 22, hold: 9, sell: 1, strongSell: 0 },
    { symbol: "AAPL", period: "2026-12-01", strongBuy: 14, buy: 24, hold: 7, sell: 0, strongSell: 0 },
    { symbol: "AAPL", period: "2026-11-01", strongBuy: 14, buy: 23, hold: 8, sell: 0, strongSell: 0 },
    { symbol: "AAPL", period: "2026-09-01", strongBuy: 12, buy: 22, hold: 10, sell: 1, strongSell: 0 },
  ],
  earnings: [
    { actual: 2.1, estimate: 1.98, period: "2026-09-30", quarter: 4, surprise: 0.12, surprisePercent: 6.0606, symbol: "AAPL", year: 2026 },
    { actual: 2.02, estimate: 2.05, period: "2026-06-30", quarter: 3, surprise: -0.03, surprisePercent: -1.4634, symbol: "AAPL", year: 2026 },
  ],
  calendar: {
    earningsCalendar: [
      { date: "2026-11-02", hour: "amc", epsEstimate: 1.98, revenueEstimate: 110e9, symbol: "AAPL", quarter: 4, year: 2026 },
      { date: "2027-01-28", hour: "amc", epsEstimate: 2.65, revenueEstimate: 138_000_000_000, symbol: "AAPL", quarter: 1, year: 2027 },
      { date: "2027-04-29", hour: "amc", epsEstimate: null, revenueEstimate: null, symbol: "AAPL", quarter: 2, year: 2027 },
    ],
  },
  insider: {
    symbol: "AAPL",
    data: [
      { symbol: "AAPL", year: 2026, month: 6, change: -100, mspr: -12.345 },
      { symbol: "AAPL", year: 2026, month: 11, change: 5000, mspr: 40 },
    ],
  },
  // 내부자 거래 내역: 장내 매수(P) 1건, 장내 매도(S) 1건, 주식 보상(A) 1건
  insiderTransactions: {
    symbol: "AAPL",
    data: [
      { name: "COOK TIMOTHY D", share: 3_300_000, change: -50_000, filingDate: "2026-10-05", transactionDate: "2026-10-02", transactionCode: "S", transactionPrice: 255.5 },
      { name: "LEVINSON ARTHUR D", share: 4_100_000, change: 2_000, filingDate: "2026-11-12", transactionDate: "2026-11-10", transactionCode: "P", transactionPrice: 240 },
      { name: "OBRIEN DEIRDRE", share: 140_000, change: 30_000, filingDate: "2026-10-03", transactionDate: "2026-10-01", transactionCode: "A", transactionPrice: 0 },
    ],
  },
  // 자기 자신도 목록에 들어 있어요. 증권사에 없는 종목(DELL)은 조용히 빠져야 해요
  peers: ["AAPL", "MSFT", "DELL"],
  marketNews: [
    { category: "general", datetime: sec("2026-12-07T15:00:00Z"), headline: "Fed seen holding rates", summary: "Traders expect…", source: "Reuters", url: "https://example.com/m1" },
    { category: "general", datetime: sec("2026-12-07T10:00:00Z"), headline: "Chip stocks slide", summary: "", source: "CNBC", url: "https://example.com/m2" },
  ],
};

export interface FakeRequest {
  url: string;
  headers: Record<string, string>;
}

/** URL 에 따라 위 가짜 응답을 돌려주는 fetch. 받은 요청을 requests 에 남겨요. */
export function fakeUsFetch(overrides: Record<string, () => Response> = {}) {
  const requests: FakeRequest[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, headers: { ...(init?.headers as Record<string, string> | undefined) } });
    const u = new URL(url);
    const key = `${u.host}${u.pathname}`;
    const override = overrides[key];
    if (override) return override();
    const symbol = u.searchParams.get("symbol");
    switch (key) {
      case "www.sec.gov/files/company_tickers.json":
        return json({
          "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
          "1": { cik_str: 1067983, ticker: "BRK-B", title: "BERKSHIRE HATHAWAY INC" },
        });
      case "data.sec.gov/submissions/CIK0000320193.json":
        return json(submissions);
      case "data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json":
        return json(companyFacts);
      case "www.sec.gov/Archives/edgar/data/320193/000032019326000024/index.json":
        return json(filingIndex);
      case "www.sec.gov/Archives/edgar/data/320193/000032019326000024/a8-kex991q4202609262026.htm":
        return new Response(pressReleaseHtml, { status: 200, headers: { "content-type": "text/html" } });
      case "finnhub.io/api/v1/company-news":
        return json(symbol === "AAPL" ? finnhub.news : [finnhub.news[0]]);
      case "finnhub.io/api/v1/stock/profile2":
        return json(symbol === "AAPL" ? finnhub.profile : {});
      case "finnhub.io/api/v1/stock/metric":
        return json(finnhub.metric);
      case "finnhub.io/api/v1/stock/recommendation":
        return json(finnhub.recommendation);
      case "finnhub.io/api/v1/stock/earnings":
        return json(finnhub.earnings);
      case "finnhub.io/api/v1/calendar/earnings":
        return json(finnhub.calendar);
      case "finnhub.io/api/v1/stock/insider-sentiment":
        return json(finnhub.insider);
      case "finnhub.io/api/v1/stock/insider-transactions":
        return json(symbol === "AAPL" ? finnhub.insiderTransactions : { symbol, data: [] });
      case "finnhub.io/api/v1/stock/peers":
        return json(symbol === "AAPL" ? finnhub.peers : []);
      case "finnhub.io/api/v1/news":
        return json(finnhub.marketNews);
      default:
        return json({ error: "not found" }, 404);
    }
  }) as typeof fetch;
  return { fetchImpl, requests };
}
