// 공매도 잔고(FINRA)·변동성 구조(CBOE) 테스트. 네트워크를 쓰지 않아요.
// 가짜 응답은 2026-12-08 에 받은 실제 응답에서 몇 줄씩 옮겨 왔어요.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  buildVolatility,
  CboeClient,
  finraSymbol,
  FinraClient,
  parseCboeHistory,
  parsePutCall,
  parseShortInterest,
  summarizeShortInterest,
  type CboeClose,
  type ShortInterestPoint,
} from "../src/data/positioning";

const NOW = new Date("2026-12-08T09:00:00+09:00"); // UTC 로는 2026-12-08 00:00 (화요일, 미국은 월요일 저녁)
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const noSleep = async () => {};
const tempDirs: string[] = [];
const tempCacheDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-bot-positioning-"));
  tempDirs.push(dir);
  return dir;
};
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** date 의 days 일 전 (YYYY-MM-DD) */
const daysBefore = (date: string, days: number) => iso(Date.parse(date) - days * DAY_MS);
/** 캐시 파일에 적힌 내용 */
const readCacheFile = async (dir: string, name: string) =>
  JSON.parse(await readFile(join(dir, name), "utf8")) as { fetchedAt: number; data: unknown };

/** Date.now() 를 NOW 에 멈춰 둬요 (요청 간격과 쉬는 시간 시험용). afterEach 가 되돌려요. */
const freezeClock = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
};
/** 기다리는 대신 멈춰 둔 시계를 그만큼 앞으로 돌리고, 기다린 시간을 waits 에 적어요. */
const clockSleep = (waits: number[]) => async (ms: number) => {
  waits.push(ms);
  vi.setSystemTime(Date.now() + ms);
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const status = (code: number, body = "") => new Response(body, { status: code });
const networkDown = (): Response => {
  throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
};

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// ── FINRA 가짜 응답 ─────────────────────────────────────

/** FINRA 가 실제로 준 INTC 행 (준 순서 그대로라 날짜순이 아니에요) */
const INTC_RAW = [
  {
    stockSplitFlag: null,
    previousShortPositionQuantity: 152248752,
    averageDailyVolumeQuantity: 90284162,
    issueName: "Intel Corporation Common Stock",
    currentShortPositionQuantity: 158808750,
    changePreviousNumber: 6559998,
    accountingYearMonthNumber: 20260915,
    settlementDate: "2026-09-15",
    marketClassCode: "NNM",
    symbolCode: "INTC",
    daysToCoverQuantity: 1.76,
    issuerServicesGroupExchangeCode: "R",
    revisionFlag: null,
    changePercent: 4.31,
  },
  {
    stockSplitFlag: null,
    previousShortPositionQuantity: 158808750,
    averageDailyVolumeQuantity: 120610361,
    issueName: "Intel Corporation Common Stock",
    currentShortPositionQuantity: 167199908,
    changePreviousNumber: 8391158,
    accountingYearMonthNumber: 20260930,
    settlementDate: "2026-09-30",
    marketClassCode: "NNM",
    symbolCode: "INTC",
    daysToCoverQuantity: 1.39,
    issuerServicesGroupExchangeCode: "R",
    revisionFlag: null,
    changePercent: 5.28,
  },
  {
    stockSplitFlag: null,
    previousShortPositionQuantity: 135685200,
    averageDailyVolumeQuantity: 90250656,
    issueName: "Intel Corporation Common Stock",
    currentShortPositionQuantity: 152248752,
    changePreviousNumber: 16563552,
    accountingYearMonthNumber: 20260831,
    settlementDate: "2026-08-31",
    marketClassCode: "NNM",
    symbolCode: "INTC",
    daysToCoverQuantity: 1.69,
    issuerServicesGroupExchangeCode: "R",
    revisionFlag: null,
    changePercent: 12.21,
  },
];

type Tuple = [
  date: string,
  shortShares: number,
  avgDailyVolume: number,
  daysToCover: number,
  flags?: { split?: boolean; revised?: boolean },
];

/** 줄인 표기를 FINRA 응답과 같은 모양의 행으로 펼쳐요. */
function finraRows(symbol: string, issueName: string, series: Tuple[], market = "NNM") {
  return series.map(([date, cur, adv, dtc, flags], i) => {
    const prev = series[i + 1]?.[1] ?? cur;
    return {
      stockSplitFlag: flags?.split ? "S" : null,
      previousShortPositionQuantity: prev,
      averageDailyVolumeQuantity: adv,
      issueName,
      currentShortPositionQuantity: cur,
      changePreviousNumber: cur - prev,
      accountingYearMonthNumber: Number(date.replaceAll("-", "")),
      settlementDate: date,
      marketClassCode: market,
      symbolCode: symbol,
      daysToCoverQuantity: dtc,
      issuerServicesGroupExchangeCode: market === "NYSE" ? "A" : "R",
      revisionFlag: flags?.revised ? "R" : null,
      changePercent: prev > 0 ? Math.round((cur / prev - 1) * 10000) / 100 : 0,
    };
  });
}

/** INTC 의 실제 보고치 53개 (2024-09-13 ~ 2026-11-13, 최신이 먼저): 결제일, 잔고, 평균 거래량, FINRA 의 daysToCover */
const INTC_SERIES: Tuple[] = [
  ["2026-11-13", 169995067, 155477060, 1.09],
  ["2026-10-30", 152855264, 129841521, 1.18],
  ["2026-10-15", 148504504, 96644158, 1.54],
  ["2026-09-30", 167199908, 120610361, 1.39],
  ["2026-09-15", 158808750, 90284162, 1.76],
  ["2026-08-31", 152248752, 90250656, 1.69],
  ["2026-08-14", 135685200, 107891781, 1.26],
  ["2026-07-31", 125100834, 124852102, 1],
  ["2026-07-15", 120963181, 103825959, 1.17],
  ["2026-06-30", 127787110, 127904196, 1],
  ["2026-06-15", 143868544, 131318405, 1.1],
  ["2026-05-29", 134957829, 124879443, 1.08],
  ["2026-05-15", 141034491, 152951541, 1],
  ["2026-04-30", 138829000, 149082854, 1],
  ["2026-04-15", 144272202, 119430905, 1.21],
  ["2026-03-31", 119356759, 90059476, 1.33],
  ["2026-03-13", 114951944, 77785588, 1.48],
  ["2026-02-27", 120145448, 67457902, 1.78],
  ["2026-02-13", 117811424, 102507732, 1.15],
  ["2026-01-30", 111648636, 166040763, 1],
  ["2026-01-15", 133999256, 122933144, 1.09],
  ["2025-12-31", 115946126, 57885023, 2],
  ["2025-12-15", 128600305, 88551197, 1.45],
  ["2025-11-28", 132752358, 79151015, 1.68],
  ["2025-11-14", 131905538, 75711769, 1.74],
  ["2025-10-31", 115142507, 117820720, 1],
  ["2025-10-15", 116134131, 122511888, 1],
  ["2025-09-30", 121832917, 192475213, 1],
  ["2025-09-15", 101515016, 56338002, 1.8],
  ["2025-08-29", 107666292, 140989550, 1],
  ["2025-08-15", 107682899, 126389300, 1],
  ["2025-07-31", 120279305, 88729638, 1.36],
  ["2025-07-15", 121707181, 76064835, 1.6],
  ["2025-06-30", 128334650, 90748858, 1.41],
  ["2025-06-13", 113828878, 93294725, 1.22],
  ["2025-05-30", 103167891, 64863336, 1.59],
  ["2025-05-15", 122812769, 67389001, 1.82],
  ["2025-04-30", 118701378, 92100758, 1.29],
  ["2025-04-15", 115029056, 134598580, 1],
  ["2025-03-31", 113621570, 86034397, 1.32],
  ["2025-03-14", 133759348, 123858071, 1.08],
  ["2025-02-28", 125523910, 125920288, 1],
  ["2025-02-14", 137757192, 115554613, 1.19],
  ["2025-01-31", 108567230, 86169054, 1.26],
  ["2025-01-15", 132689345, 56484088, 2.35, { revised: true }],
  ["2024-12-31", 116394307, 60955851, 1.91],
  ["2024-12-13", 105175582, 99767088, 1.05],
  ["2024-11-29", 113436506, 57122467, 1.99],
  ["2024-11-15", 117711214, 82615289, 1.42],
  ["2024-10-31", 105534514, 55986788, 1.88],
  ["2024-10-15", 103263136, 53622435, 1.93],
  ["2024-09-30", 117683577, 134121408, 1],
  ["2024-09-13", 116716222, 71074264, 1.64],
];

/** NVDA 의 실제 보고치: 2024-06-10 에 10대 1 로 나뉘어서 06-14 보고에 분할 표시가 붙었어요. */
const NVDA_SPLIT: Tuple[] = [
  ["2024-07-15", 280295880, 252621975, 1.11],
  ["2024-06-28", 300415949, 396651136, 1],
  ["2024-06-14", 315033985, 382568606, 1, { split: true }],
  ["2024-05-31", 29202972, 49227322, 1],
  ["2024-05-15", 27890572, 37894878, 1],
];

/** BRK.B 의 실제 최근 보고치 (FINRA 는 "BRKB" 로 적어요) */
const BRKB_SERIES: Tuple[] = [
  ["2026-11-13", 16584564, 6000772, 2.76],
  ["2026-10-30", 15232424, 4459554, 3.42],
  ["2026-10-15", 13769255, 4139681, 3.33],
];

const FINRA_ROWS: Record<string, unknown[]> = {
  // FINRA 는 정렬해 주지 않아서, 일부러 오래된 것부터 줘요.
  INTC: finraRows("INTC", "Intel Corporation Common Stock", INTC_SERIES).reverse(),
  BRKB: finraRows("BRKB", "BERKSHIRE HATHAWAY Class B", BRKB_SERIES, "NYSE"),
};

interface FinraRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: {
    compareFilters?: { compareType: string; fieldName: string; fieldValue: string }[];
    dateRangeFilters?: { fieldName: string; startDate: string; endDate: string }[];
    limit?: number;
  };
}

/** overrides 의 키는 FINRA 식 심볼이에요. "*" 는 모든 요청에 적용돼요. 자료가 없는 심볼은 실제처럼 204 를 줘요. */
function fakeFinra(overrides: Record<string, () => Response> = {}) {
  const requests: FinraRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as FinraRequest["body"];
    requests.push({
      url: String(input instanceof Request ? input.url : input),
      method: init?.method,
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body,
    });
    const symbol = body.compareFilters?.[0]?.fieldValue ?? "";
    const override = overrides[symbol] ?? overrides["*"];
    if (override) return override();
    const rows = FINRA_ROWS[symbol];
    return rows ? json(rows) : new Response(null, { status: 204 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

async function finraFor(fetchImpl: typeof fetch, cacheDir?: string, sleepImpl: (ms: number) => Promise<void> = noSleep) {
  const dir = cacheDir ?? (await tempCacheDir());
  return { client: new FinraClient({ cacheDir: dir, fetchImpl, sleepImpl }), cacheDir: dir };
}

/** 계산 시험용 보고치: 최신이 먼저. 거래량은 잔고의 절반으로 둬요 (daysToCover 2). */
const pt = (date: string, shortShares: number): ShortInterestPoint => ({
  date,
  shortShares,
  avgDailyVolume: shortShares / 2,
  daysToCover: shortShares > 0 ? 2 : null,
});

// ── 공매도 잔고: 응답 읽기 ──────────────────────────────

describe("FINRA 공매도 잔고 응답 읽기", () => {
  it("결제일이 최신인 것부터 놓고, 잔고·평균 거래량·daysToCover 를 꺼내요", () => {
    expect(parseShortInterest(INTC_RAW)).toEqual([
      { date: "2026-09-30", shortShares: 167199908, avgDailyVolume: 120610361, daysToCover: 1.39 },
      { date: "2026-09-15", shortShares: 158808750, avgDailyVolume: 90284162, daysToCover: 1.76 },
      { date: "2026-08-31", shortShares: 152248752, avgDailyVolume: 90250656, daysToCover: 1.69 },
    ]);
  });

  it("FINRA 가 1 로 올려 적은 daysToCover 는 실제 비율로 계산해요", () => {
    // 2024-06-28: 잔고 300,415,949 ÷ 평균 거래량 396,651,136 = 0.76 인데 FINRA 는 1 이라고 줘요.
    const points = parseShortInterest(finraRows("NVDA", "NVIDIA Corporation Common Stoc", NVDA_SPLIT));
    expect(points.map((p) => p.daysToCover)).toEqual([1.11, 0.76, 0.82, 0.59, 0.74]);
  });

  it("주식 분할이 반영된 보고에는 split 표시를 달아요", () => {
    const points = parseShortInterest(finraRows("NVDA", "NVIDIA Corporation Common Stoc", NVDA_SPLIT));
    expect(points.map((p) => [p.date, p.split])).toEqual([
      ["2024-07-15", undefined],
      ["2024-06-28", undefined],
      ["2024-06-14", true],
      ["2024-05-31", undefined],
      ["2024-05-15", undefined],
    ]);
  });

  it("거래량이 0 이면 daysToCover 는 null 이에요 (FINRA 의 999.99 를 그대로 쓰지 않아요)", () => {
    // 실제 행: Asahi Co Ltd (AAHIF), 2026-11-13
    const points = parseShortInterest([
      {
        stockSplitFlag: null,
        previousShortPositionQuantity: 99832,
        averageDailyVolumeQuantity: 0,
        issueName: "Asahi Co Ltd Osaka Ordinary Sh",
        currentShortPositionQuantity: 66732,
        changePreviousNumber: -33100,
        accountingYearMonthNumber: 20261113,
        settlementDate: "2026-11-13",
        marketClassCode: "OTC",
        symbolCode: "AAHIF",
        daysToCoverQuantity: 999.99,
        issuerServicesGroupExchangeCode: "S",
        revisionFlag: null,
        changePercent: -33.16,
      },
    ]);
    expect(points).toEqual([{ date: "2026-11-13", shortShares: 66732, avgDailyVolume: 0, daysToCover: null }]);
  });

  it("평균 거래량 칸이 없으면 FINRA 가 준 daysToCover 를 써요", () => {
    const row = { settlementDate: "2026-11-13", currentShortPositionQuantity: 1000 };
    expect(parseShortInterest([{ ...row, daysToCoverQuantity: 3.2 }])).toEqual([
      { date: "2026-11-13", shortShares: 1000, avgDailyVolume: null, daysToCover: 3.2 },
    ]);
    // "셀 수 없음"(999.99)은 쓰지 않아요
    expect(parseShortInterest([{ ...row, daysToCoverQuantity: 999.99 }])[0]!.daysToCover).toBeNull();
  });

  it("숫자가 글자로 와도 읽고, 날짜나 잔고가 이상한 행은 버려요", () => {
    const points = parseShortInterest([
      null,
      "text",
      { settlementDate: "2026-11-13", currentShortPositionQuantity: "169995067", averageDailyVolumeQuantity: "155,477,060" },
      { settlementDate: "2026-10-30T00:00:00", currentShortPositionQuantity: 152855264, averageDailyVolumeQuantity: 129841521 },
      { settlementDate: "11/13/2026", currentShortPositionQuantity: 1 }, // 날짜 형식이 달라요
      { settlementDate: "2026-02-30", currentShortPositionQuantity: 1 }, // 달력에 없는 날
      { currentShortPositionQuantity: 1 }, // 날짜가 없어요
      { settlementDate: "2026-10-15" }, // 잔고가 없어요
      { settlementDate: "2026-09-30", currentShortPositionQuantity: "n/a" },
      { settlementDate: "2026-09-15", currentShortPositionQuantity: -5 },
    ]);
    expect(points).toEqual([
      { date: "2026-11-13", shortShares: 169995067, avgDailyVolume: 155477060, daysToCover: 1.09 },
      { date: "2026-10-30", shortShares: 152855264, avgDailyVolume: 129841521, daysToCover: 1.18 },
    ]);
  });

  it("같은 결제일이 두 번 오면 뒤에 온 행을 써요", () => {
    const points = parseShortInterest([
      { settlementDate: "2026-11-13", currentShortPositionQuantity: 100, averageDailyVolumeQuantity: 50 },
      { settlementDate: "2026-11-13", currentShortPositionQuantity: 120, averageDailyVolumeQuantity: 60, revisionFlag: "R" },
    ]);
    expect(points).toEqual([{ date: "2026-11-13", shortShares: 120, avgDailyVolume: 60, daysToCover: 2 }]);
  });

  it("목록이 아니면 빈 목록이에요", () => {
    expect(parseShortInterest(null)).toEqual([]);
    expect(parseShortInterest({ statusCode: 400, message: "Bad Request" })).toEqual([]);
    expect(parseShortInterest("")).toEqual([]);
  });

  it("클래스 주식은 FINRA 식으로 구분 기호를 빼요", () => {
    expect(finraSymbol("BRK.B")).toBe("BRKB");
    expect(finraSymbol("brk-b")).toBe("BRKB");
    expect(finraSymbol("BRK/B")).toBe("BRKB");
    expect(finraSymbol(" intc ")).toBe("INTC");
  });
});

// ── 공매도 잔고: 요약 계산 ──────────────────────────────

describe("공매도 잔고 요약", () => {
  it("실제 INTC 보고치로 변화율·백분위·발행 주식 대비 비율을 계산해요", () => {
    const points = parseShortInterest(FINRA_ROWS.INTC);
    expect(points).toHaveLength(53);
    const s = summarizeShortInterest(points, 4_400_000_000)!;
    expect(s.asOf).toBe("2026-11-13");
    expect(s.shortShares).toBe(169995067);
    expect(s.daysToCover).toBe(1.09);
    expect(s.pctOfShares).toBe(0.0386); // 169,995,067 ÷ 4,400,000,000
    expect(s.changePrev).toBe(0.1121); // 2026-10-30 의 152,855,264 대비
    expect(s.change3m).toBe(0.2529); // 91일 전인 2026-08-14 의 135,685,200 대비
    // 365일 전(2025-11-13)에는 보고가 없어서, 그 전의 가장 가까운 보고인 2025-10-31 의 115,142,507 과 견줘요
    expect(s.change1y).toBe(0.4764);
    expect(s.percentile2y).toBe(1); // 2년(2024-11-15 부터 49개) 중 가장 높아요
    expect(s.recent).toEqual(points.slice(0, 6));
    expect(s.recent[0]).toEqual({ date: "2026-11-13", shortShares: 169995067, avgDailyVolume: 155477060, daysToCover: 1.09 });
    expect(s.recent[5]!.date).toBe("2026-08-31");
    expect(s.note).toBeUndefined();
  });

  it("백분위는 지난 2년의 다른 보고치 중 지금보다 낮았던 비율이에요 (같은 값은 낮은 게 아니에요)", () => {
    // 14일 간격 13개: 최신 500, 나머지 12개 중 5개가 더 낮고 1개는 같아요 → 5 ÷ 12
    const others = [100, 200, 300, 400, 450, 500, 600, 700, 800, 900, 950, 990];
    const points = [pt("2026-11-13", 500), ...others.map((v, i) => pt(daysBefore("2026-11-13", (i + 1) * 14), v))];
    expect(summarizeShortInterest(points)!.percentile2y).toBe(0.4167);
    // 가장 낮으면 0
    expect(summarizeShortInterest([pt("2026-11-13", 50), ...points.slice(1)])!.percentile2y).toBe(0);
  });

  it("2년보다 오래된 보고치는 백분위에 넣지 않아요", () => {
    const recent = Array.from({ length: 12 }, (_, i) => pt(daysBefore("2026-11-13", i * 14), 1000 + i));
    const old = Array.from({ length: 5 }, (_, i) => pt(daysBefore("2024-11-12", i * 14), 1));
    // 최신 1000 은 2년 안에서는 가장 낮아요. 2년 넘은 값(1)들이 섞였다면 0 이 아니었을 거예요.
    expect(summarizeShortInterest([...recent, ...old])!.percentile2y).toBe(0);
  });

  it("보고치가 너무 적으면 비교 값들은 null 이에요", () => {
    const one = summarizeShortInterest([pt("2026-11-13", 1000)])!;
    expect(one).toEqual({
      asOf: "2026-11-13",
      shortShares: 1000,
      daysToCover: 2,
      pctOfShares: null,
      changePrev: null,
      change3m: null,
      change1y: null,
      percentile2y: null,
      recent: [pt("2026-11-13", 1000)],
    });

    // 11개(약 5개월치): 직전 대비와 3개월 전 대비는 나오지만, 1년 전 대비와 백분위는 없어요
    const eleven = Array.from({ length: 11 }, (_, i) => pt(daysBefore("2026-11-13", i * 14), 1000 + i * 100));
    const s = summarizeShortInterest(eleven)!;
    expect(s.changePrev).toBe(-0.0909); // 1000 ÷ 1100 − 1
    expect(s.change3m).toBe(-0.4118); // 91일 전(08-14)이나 그 전의 가장 가까운 보고 = 98일 전(08-07)의 1700 대비
    expect(s.change1y).toBeNull();
    expect(s.percentile2y).toBeNull();
    expect(s.recent).toHaveLength(6);

    expect(summarizeShortInterest([])).toBeNull();
  });

  it("보고가 12개 이상이어도 2년에 한참 못 미치면 note 로 알려줘요", () => {
    const points = Array.from({ length: 13 }, (_, i) => pt(daysBefore("2026-11-13", i * 14), 1000 + i));
    const s = summarizeShortInterest(points)!;
    expect(s.percentile2y).toBe(0);
    expect(s.note).toBe("보고치가 약 6개월치(13개)뿐이라 percentile2y 는 2년이 아니라 그 기간 기준이에요");
  });

  it("견줄 보고가 기준일에서 너무 멀면 비교하지 않아요", () => {
    // 직전 보고가 두 달 전이고, 3개월 전·1년 전 기준일 근처에는 보고가 없어요
    const far = [pt("2026-11-13", 1000), pt("2026-09-15", 800), pt("2026-06-30", 500), pt("2025-09-30", 400)];
    const s = summarizeShortInterest(far)!;
    expect(s.changePrev).toBeNull(); // 59일 전
    expect(s.change3m).toBeNull(); // 기준일 2026-08-14 에서 45일 떨어진 06-30
    expect(s.change1y).toBeNull(); // 기준일 2025-11-13 에서 44일 떨어진 09-30
    // 보고 하나가 빠진 정도(35일 안)면 비교해요
    const near = [pt("2026-11-13", 1000), pt("2026-10-15", 800), pt("2026-07-15", 500), pt("2025-10-15", 400)];
    const ok = summarizeShortInterest(near)!;
    expect(ok.changePrev).toBe(0.25);
    expect(ok.change3m).toBe(1);
    expect(ok.change1y).toBe(1.5);
  });

  it("예전 잔고가 0 이면 변화율을 내지 않아요", () => {
    const s = summarizeShortInterest([pt("2026-11-13", 1000), pt("2026-10-30", 0)])!;
    expect(s.changePrev).toBeNull();
  });

  // 실제 SPCX: 2026-06-12 에 상장했는데, FINRA 에는 그 전에 같은 티커를 쓰던 ETF 의 기록(잔고 7천 주 안팎)이 섞여 와요.
  const reusedTicker = [
    pt("2026-11-13", 137_068_748),
    pt("2026-10-30", 141_051_437),
    pt("2026-08-14", 184_389_672),
    pt("2026-06-30", 111_298_613),
    pt("2026-06-15", 23_341_117),
    pt("2026-03-31", 9_711),
    pt("2025-11-14", 6_456),
    pt("2025-10-31", 7_250),
  ];

  it("상장일을 주면 그 전의 보고치(같은 티커를 쓰던 다른 종목)는 빼요", () => {
    const s = summarizeShortInterest(reusedTicker, null, "2026-06-12")!;
    expect(s.asOf).toBe("2026-11-13");
    expect(s.change3m).toBe(-0.2566); // 2026-08-14 보고와 견줘요
    expect(s.change1y).toBeNull(); // 1년 전엔 이 종목이 없었어요
    expect(s.recent.map((p) => p.date)).toEqual(["2026-11-13", "2026-10-30", "2026-08-14", "2026-06-30", "2026-06-15"]);
    expect(s.note).toContain("상장일(2026-06-12) 전의 보고치 3개는 같은 티커를 쓰던 다른 종목의 기록이라 뺐어요");
    // 상장일이 보고치보다 다 늦으면 자료 없음이에요
    expect(summarizeShortInterest(reusedTicker.slice(5), null, "2026-06-12")).toBeNull();
    // 오래된 회사는 달라지는 게 없고, 날짜 모양이 아니면 무시해요
    expect(summarizeShortInterest(reusedTicker, null, "1971-10-13")!.recent).toHaveLength(6);
    expect(summarizeShortInterest(reusedTicker, null, "N/A")!.recent).toHaveLength(6);
  });

  it("상장일을 몰라도, 잔고가 100배 넘게 늘었다는 변화율은 내지 않고 note 로 알려요", () => {
    const s = summarizeShortInterest(reusedTicker)!;
    expect(s.change1y).toBeNull(); // 6,456 주 → 1.37억 주 (+2,123,000%)는 같은 종목의 변화가 아니에요
    expect(s.change3m).toBe(-0.2566);
    expect(s.note).toContain("예전 보고치가 지금의 1%도 안 되는 비교는 변화율을 내지 않았어요");
    // 100배 안쪽이면 그대로 내요
    expect(summarizeShortInterest([pt("2026-11-13", 50_000), pt("2026-10-30", 1_000)])!.changePrev).toBe(49);
  });

  it("상장일을 넘기면 클라이언트도 그 전 기록을 빼요", async () => {
    const series = reusedTicker.map((p): Tuple => [p.date, p.shortShares, 1_000_000, 1]);
    const { fetchImpl } = fakeFinra({ SPCX: () => json(finraRows("SPCX", "Space Exploration Technologies", series)) });
    const { client } = await finraFor(fetchImpl);
    const s = await client.shortInterest("SPCX", NOW, null, "2026-06-12");
    expect(s?.change1y).toBeNull();
    expect(s?.recent).toHaveLength(5);
    expect(s?.note).toContain("상장일(2026-06-12) 전의 보고치 3개");
  });

  it("순서가 뒤섞여 들어와도 최신 보고를 기준으로 삼아요", () => {
    const s = summarizeShortInterest([pt("2026-10-15", 800), pt("2026-11-13", 1000), pt("2026-10-30", 900)])!;
    expect(s.asOf).toBe("2026-11-13");
    expect(s.changePrev).toBe(0.1111);
    expect(s.recent.map((p) => p.date)).toEqual(["2026-11-13", "2026-10-30", "2026-10-15"]);
  });

  it("주식 분할이 반영된 보고부터만 견줘요 (분할 전 주식 수와 섞으면 엉뚱한 변화율이 나와요)", () => {
    const points = parseShortInterest(finraRows("NVDA", "NVIDIA Corporation Common Stoc", NVDA_SPLIT));
    const s = summarizeShortInterest(points)!;
    expect(s.asOf).toBe("2024-07-15");
    expect(s.changePrev).toBe(-0.067); // 280,295,880 ÷ 300,415,949 − 1
    expect(s.change3m).toBeNull(); // 3개월 전 보고는 분할 전이에요
    expect(s.recent.map((p) => p.date)).toEqual(["2024-07-15", "2024-06-28", "2024-06-14"]);
    expect(s.recent[2]!.split).toBe(true);
    expect(s.note).toContain("2024-06-14 보고부터 주식 분할");

    // 분할이 반영된 보고가 가장 최근 것이면 견줄 보고가 없어요 (2,920만 → 3억 1,503만 주를 +979% 로 읽으면 안 돼요)
    const atSplit = summarizeShortInterest(points.slice(2))!;
    expect(atSplit.asOf).toBe("2024-06-14");
    expect(atSplit.changePrev).toBeNull();
    expect(atSplit.recent).toHaveLength(1);
  });

  it("발행 주식 수가 있을 때만 pctOfShares 를 내고, 단위가 틀린 것 같으면 내지 않아요", () => {
    const points = [pt("2026-11-13", 5_000_000), pt("2026-10-30", 4_000_000)];
    expect(summarizeShortInterest(points)!.pctOfShares).toBeNull();
    expect(summarizeShortInterest(points, null)!.pctOfShares).toBeNull();
    expect(summarizeShortInterest(points, 0)!.pctOfShares).toBeNull();
    expect(summarizeShortInterest(points, Number.NaN)!.pctOfShares).toBeNull();
    expect(summarizeShortInterest(points, 100_000_000)!.pctOfShares).toBe(0.05);
    // 발행 주식 수를 백만 주 단위(100)로 잘못 넘긴 경우
    const wrongUnit = summarizeShortInterest(points, 100)!;
    expect(wrongUnit.pctOfShares).toBeNull();
    expect(wrongUnit.note).toContain("pctOfShares");
  });
});

// ── FINRA 클라이언트 ────────────────────────────────────

describe("FINRA 클라이언트", () => {
  it("BRK.B 는 BRKB 로, 기간과 개수를 정해서 POST 로 물어봐요", async () => {
    const { fetchImpl, requests } = fakeFinra();
    const { client, cacheDir } = await finraFor(fetchImpl);
    const s = await client.shortInterest("BRK.B", NOW);
    expect(s).toMatchObject({
      asOf: "2026-11-13",
      shortShares: 16584564,
      daysToCover: 2.76,
      changePrev: 0.0888,
      change3m: null,
      percentile2y: null,
    });
    expect(s!.recent).toHaveLength(3);

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe("https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest");
    expect(req.method).toBe("POST");
    expect(req.headers.Accept).toBe("application/json"); // 안 보내면 CSV 가 와요
    expect(req.headers["Content-Type"]).toBe("application/json");
    expect(req.body).toEqual({
      compareFilters: [{ compareType: "EQUAL", fieldName: "symbolCode", fieldValue: "BRKB" }],
      dateRangeFilters: [{ fieldName: "settlementDate", startDate: "2024-09-29", endDate: "2026-12-08" }],
      limit: 1000,
    });
    expect(existsSync(join(cacheDir, "finra-si-BRKB.json"))).toBe(true);
  });

  it("3일 안에는 캐시를 쓰고, 지나면 다시 받아요", async () => {
    const { fetchImpl, requests } = fakeFinra();
    const { client, cacheDir } = await finraFor(fetchImpl);
    const first = await client.shortInterest("INTC", NOW);
    expect(first!.change1y).toBe(0.4764);
    expect(requests).toHaveLength(1);

    // 다른 클라이언트(다음 실행)도 디스크 캐시를 읽어요. 발행 주식 수는 그때그때 받은 값으로 계산해요.
    const next = new FinraClient({ cacheDir, fetchImpl, sleepImpl: noSleep });
    const again = await next.shortInterest("intc", later(3 * DAY_MS - 1000), 4_400_000_000);
    expect(requests).toHaveLength(1);
    expect(again).toEqual({ ...first, pctOfShares: 0.0386 });

    await next.shortInterest("INTC", later(3 * DAY_MS + 1000));
    expect(requests).toHaveLength(2);
  });

  it("새로 받지 못하면 오래된 캐시라도 돌려주고 note 에 적어요", async () => {
    let fail = false;
    const { fetchImpl, requests } = fakeFinra({ "*": () => (fail ? status(500) : json(FINRA_ROWS.INTC)) });
    const { client } = await finraFor(fetchImpl);
    await client.shortInterest("INTC", NOW);

    fail = true;
    const stale = await client.shortInterest("INTC", later(10 * DAY_MS));
    expect(requests).toHaveLength(2);
    expect(stale).toMatchObject({ asOf: "2026-11-13", shortShares: 169995067, changePrev: 0.1121 });
    const warning = "새로 받지 못해서 2026-12-08 09:00 에 받아 둔 자료를 썼어요 (FINRA 요청 실패 (HTTP 500))";
    expect(stale!.note).toBe(warning);

    // 얼마나 오래됐든 돌려주되, 보고치가 묵었다는 것도 같이 알려요
    const older = await client.shortInterest("INTC", later(60 * DAY_MS));
    expect(older!.shortShares).toBe(169995067);
    expect(older!.note).toBe(`${warning}. 가장 최근 보고가 85일 전(2026-11-13) 것이라 지금과 다를 수 있어요`);
  });

  it("가장 최근 보고가 45일 넘게 묵었으면 note 로 알려줘요", async () => {
    const { client } = await finraFor(fakeFinra().fetchImpl);
    // 결제일 2026-11-13 에서 45일째인 12-28 까지는 알리지 않아요
    expect((await client.shortInterest("INTC", new Date("2026-12-28T12:00:00Z")))!.note).toBeUndefined();
    const old = await client.shortInterest("INTC", new Date("2026-12-29T12:00:00Z"));
    expect(old!.note).toBe("가장 최근 보고가 46일 전(2026-11-13) 것이라 지금과 다를 수 있어요");
  });

  it("캐시도 없으면 이유를 담아 던져요", async () => {
    const { fetchImpl } = fakeFinra({ "*": () => status(500, "Internal Server Error") });
    const { client } = await finraFor(fetchImpl);
    await expect(client.shortInterest("INTC", NOW)).rejects.toThrow("FINRA 요청 실패 (HTTP 500)");
  });

  it("요청 한도(429)에 걸리면 5분 동안은 다른 종목도 묻지 않아요", async () => {
    freezeClock();
    let limited = true;
    const reply = () => (limited ? status(429, "Too Many Requests") : json(FINRA_ROWS.INTC));
    const { fetchImpl, requests } = fakeFinra({ "*": reply });
    const { client } = await finraFor(fetchImpl);
    await expect(client.shortInterest("INTC", NOW)).rejects.toThrow(
      "FINRA 요청 한도를 넘었어요 (HTTP 429). 5분 동안은 다시 묻지 않아요",
    );
    await expect(client.shortInterest("HOOD", NOW)).rejects.toThrow("FINRA 요청 한도를 넘어서 건너뛰었어요 (HTTP 429)");
    expect(requests).toHaveLength(1);

    // 5분이 지나면 다시 물어봐요
    limited = false;
    vi.setSystemTime(NOW.getTime() + 5 * 60 * 1000);
    expect((await client.shortInterest("INTC", NOW))!.asOf).toBe("2026-11-13");
    expect(requests).toHaveLength(2);
  });

  it("401·403 은 '키 없이 받을 수 없다'고 알리고, 그 뒤로는 다시 묻지 않아요", async () => {
    for (const code of [401, 403]) {
      let blocked = false;
      const reply = () => (blocked ? status(code, "<html>Forbidden</html>") : json(FINRA_ROWS.INTC));
      const { fetchImpl, requests } = fakeFinra({ "*": reply });
      const { client } = await finraFor(fetchImpl);
      await client.shortInterest("INTC", NOW); // 캐시에 넣어 둬요

      blocked = true;
      await expect(client.shortInterest("HOOD", NOW)).rejects.toThrow(new RegExp(`키 없이 받을 수 없어요 \\(HTTP ${code}\\)`));
      expect(requests).toHaveLength(2);
      await expect(client.shortInterest("RBLX", NOW)).rejects.toThrow(/키 없이 받을 수 없어요/);
      expect(requests).toHaveLength(2); // 막힌 걸 알았으니 더 묻지 않아요

      // 받아 둔 자료가 있는 종목은 그걸 돌려줘요
      const stale = await client.shortInterest("INTC", later(10 * DAY_MS));
      expect(stale!.asOf).toBe("2026-11-13");
      expect(stale!.note).toContain("키 없이 받을 수 없어요");
      expect(requests).toHaveLength(2);
    }
  });

  it("FINRA 에 없는 종목(204)은 null 이고, 그것도 캐시해요", async () => {
    const { fetchImpl, requests } = fakeFinra();
    const { client, cacheDir } = await finraFor(fetchImpl);
    expect(await client.shortInterest("005930", NOW)).toBeNull();
    expect(await client.shortInterest("005930", later(DAY_MS))).toBeNull();
    expect(requests).toHaveLength(1);
    expect(existsSync(join(cacheDir, "finra-si-005930.json"))).toBe(true);

    // 빈 목록(HTTP 200 에 [])이 와도 마찬가지예요
    const empty = await finraFor(fakeFinra({ "*": () => json([]) }).fetchImpl);
    expect(await empty.client.shortInterest("ZZZZ", NOW)).toBeNull();
  });

  it("전에 받은 보고치가 있는데 갑자기 빈 응답이 오면, 덮어쓰지 않고 받아 둔 걸 써요", async () => {
    let empty = false;
    const reply = () => (empty ? new Response(null, { status: 204 }) : json(FINRA_ROWS.INTC));
    const { client, cacheDir } = await finraFor(fakeFinra({ "*": reply }).fetchImpl);
    await client.shortInterest("INTC", NOW);
    empty = true;
    const s = await client.shortInterest("INTC", later(4 * DAY_MS));
    expect(s!.asOf).toBe("2026-11-13");
    expect(s!.note).toContain("이번에는 이 종목의 보고치를 주지 않았어요");
    const cache = await readCacheFile(cacheDir, "finra-si-INTC.json");
    expect(cache.fetchedAt).toBe(NOW.getTime());
    expect(cache.data).toHaveLength(53);
  });

  it("캐시에 저장하지 못해도 받은 자료는 돌려주고 note 에 적어요", async () => {
    const dir = await tempCacheDir();
    await writeFile(join(dir, "file"), "폴더가 아니에요");
    const { client } = await finraFor(fakeFinra().fetchImpl, join(dir, "file", "cache"));
    const s = await client.shortInterest("INTC", NOW);
    expect(s).toMatchObject({ asOf: "2026-11-13", shortShares: 169995067, change1y: 0.4764 });
    expect(s!.note).toContain("받은 자료를 캐시에 저장하지 못했어요");
  });

  it("응답 형식이 달라지면 빈 자료로 넘기지 않고 알려줘요", async () => {
    const page = () => new Response("<html>Just a moment...</html>", { status: 200 });
    const html = await finraFor(fakeFinra({ "*": page }).fetchImpl);
    await expect(html.client.shortInterest("INTC", NOW)).rejects.toThrow(/JSON 목록이 아니에요/);
    const renamed = await finraFor(fakeFinra({ "*": () => json([{ settleDate: "2026-11-13", shortQty: 1 }]) }).fetchImpl);
    await expect(renamed.client.shortInterest("INTC", NOW)).rejects.toThrow(/형식이 바뀌었을 수 있어요/);
  });

  it("연결이 안 되면 이유를 알려주고, 두 번 연달아 안 되면 남은 종목은 기다리지 않고 건너뛰어요", async () => {
    const { fetchImpl, requests } = fakeFinra({ "*": networkDown });
    const { client } = await finraFor(fetchImpl);
    await expect(client.shortInterest("INTC", NOW)).rejects.toThrow("FINRA 에 연결하지 못했어요 (fetch failed: ENOTFOUND)");
    await expect(client.shortInterest("HOOD", NOW)).rejects.toThrow(/연결하지 못했어요/);
    await expect(client.shortInterest("RBLX", NOW)).rejects.toThrow("FINRA 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)");
    expect(requests).toHaveLength(2);
  });

  it("시간 안에 응답이 없으면 그렇게 알려줘요", async () => {
    const timeout = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const { client } = await finraFor(fakeFinra({ "*": timeout }).fetchImpl);
    await expect(client.shortInterest("INTC", NOW)).rejects.toThrow("FINRA 에 연결하지 못했어요 (20초 안에 응답이 없었어요)");
  });

  it("요청 사이를 300ms 띄워요 (동시에 불려도 한 번에 하나씩 보내요)", async () => {
    freezeClock();
    const waits: number[] = [];
    const { fetchImpl, requests } = fakeFinra();
    const { client } = await finraFor(fetchImpl, undefined, clockSleep(waits));
    await Promise.all(["INTC", "BRK.B", "HOOD"].map((symbol) => client.shortInterest(symbol, NOW)));
    // 캐시를 읽고 나서 묻기 때문에, 셋 중 누가 먼저 물을지는 정해져 있지 않아요
    expect(requests.map((r) => r.body.compareFilters?.[0]?.fieldValue).sort()).toEqual(["BRKB", "HOOD", "INTC"]);
    expect(waits).toEqual([300, 300]);
  });

  it("깨진 캐시는 없는 셈 치고 새로 받아요", async () => {
    const { fetchImpl, requests } = fakeFinra();
    const { client, cacheDir } = await finraFor(fetchImpl);
    await writeFile(join(cacheDir, "finra-si-INTC.json"), "{ 깨진 파일");
    expect((await client.shortInterest("INTC", NOW))!.asOf).toBe("2026-11-13");
    await writeFile(join(cacheDir, "finra-si-BRKB.json"), JSON.stringify({ fetchedAt: "어제", data: [] }));
    expect((await client.shortInterest("BRK.B", NOW))!.asOf).toBe("2026-11-13");
    expect(requests).toHaveLength(2);
  });

  it("심볼로 쓸 수 없는 글자는 요청하지 않고 거절해요", async () => {
    const { fetchImpl, requests } = fakeFinra();
    const { client } = await finraFor(fetchImpl);
    await expect(client.shortInterest("../..", NOW)).rejects.toThrow(/종목 심볼/);
    await expect(client.shortInterest("", NOW)).rejects.toThrow(/종목 심볼/);
    await expect(client.shortInterest("ABCDEFGHIJKLMNOP", NOW)).rejects.toThrow(/종목 심볼/);
    expect(requests).toHaveLength(0);
  });
});

// ── CBOE 가짜 응답 ──────────────────────────────────────

/** 실제 파일의 마지막 네 줄 (2026-12-08 에 받은 것) */
const VIX_TAIL = [
  "12/02/2026,19.860000,19.930000,18.190000,18.210000",
  "12/03/2026,18.610000,21.870000,18.060000,18.460000",
  "12/04/2026,21.490000,22.420000,18.980000,21.670000",
  "12/07/2026,22.240000,24.710000,21.330000,23.260000",
];
const VIX9D_TAIL = [
  "12/02/2026,19.740000,20.160000,17.380000,17.760000",
  "12/03/2026,20.660000,20.700000,17.730000,17.990000",
  "12/04/2026,20.500000,23.700000,19.550000,22.550000",
  "12/07/2026,26.010000,27.470000,24.670000,25.380000",
];
const VIX3M_TAIL = [
  "12/02/2026,21.030000,21.200000,20.170000,20.250000",
  "12/03/2026,21.110000,21.240000,20.160000,20.310000",
  "12/04/2026,21.300000,22.690000,20.900000,22.540000",
  "12/07/2026,23.370000,24.610000,22.950000,23.800000",
];
const VVIX_TAIL = ["12/02/2026,86.950000", "12/03/2026,88.180000", "12/04/2026,101.440000", "12/07/2026,105.570000"];
const SKEW_TAIL = ["12/02/2026,152.800000", "12/03/2026,155.070000", "12/04/2026,152.230000", "12/07/2026,146.930000"];

const OHLC_HEADER = "DATE,OPEN,HIGH,LOW,CLOSE";
/** 파일 맨 앞에 붙어 오기도 하는 바이트 순서 표시 (BOM) */
const BOM = String.fromCharCode(0xfeff);

/** from 부터 to 까지의 평일을 MM/DD/YYYY 로 */
function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY_MS) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const [y, m, day] = iso(t).split("-");
    out.push(`${m}/${day}/${y}`);
  }
  return out;
}

/** 2025-01-02 부터 2026-12-01 까지는 지어낸 값, 마지막 네 줄은 실제 값이에요. */
const OLD_DAYS = weekdays("2025-01-02", "2026-12-01");
/** VIX: 2026-02-01 전에는 30(지금보다 높음), 그 뒤로는 15(지금보다 낮음) */
const oldVix = (day: string) => (`${day.slice(6)}-${day.slice(0, 2)}` < "2026-02" ? "30.000000" : "15.000000");
/** 시가·고가·저가·종가가 모두 같은 줄 */
const flatDay = (day: string, value: string) => `${day},${value},${value},${value},${value}`;
const CSV: Record<string, string> = {
  VIX: [OHLC_HEADER, ...OLD_DAYS.map((d) => flatDay(d, oldVix(d))), ...VIX_TAIL].join("\n") + "\n",
  VIX9D: [OHLC_HEADER, ...VIX9D_TAIL].join("\n") + "\n",
  VIX3M: [OHLC_HEADER, ...VIX3M_TAIL].join("\n") + "\n",
  VVIX: ["DATE,VVIX", ...VVIX_TAIL].join("\n") + "\n",
  // SKEW: 지어낸 날은 모두 160 (지금 146.93 보다 높음)
  SKEW: ["DATE,SKEW", ...OLD_DAYS.map((d) => `${d},160.000000`), ...SKEW_TAIL].join("\n") + "\n",
};

/** 실제 하루치 옵션 통계에서 앞부분만 옮겼어요 (ratios 는 27개, 상품별 표는 26개가 와요). */
const optionsBody = (total: string, index: string, etp: string, equity: string, vix: string) => ({
  ratios: [
    { name: "TOTAL PUT/CALL RATIO", value: total },
    { name: "INDEX PUT/CALL RATIO", value: index },
    { name: "EXCHANGE TRADED PRODUCTS PUT/CALL RATIO", value: etp },
    { name: "EQUITY PUT/CALL RATIO", value: equity },
    { name: "CBOE VOLATILITY INDEX (VIX) PUT/CALL RATIO", value: vix },
    { name: "OEX PUT/CALL RATIO", value: "0.00" },
  ],
  "SUM OF ALL PRODUCTS": [
    { name: "VOLUME", call: 7022106, put: 6459395, total: 13481501 },
    { name: "OPEN INTEREST", call: 404673951, put: 302062654, total: 706736605 },
  ],
  "EQUITY OPTIONS": [
    { name: "VOLUME", call: 2156513, put: 1297433, total: 3453946 },
    { name: "OPEN INTEREST", call: 281564249, put: 176813022, total: 458377271 },
  ],
});
const OPTIONS: Record<string, unknown> = {
  "2026-12-07": optionsBody("0.92", "1.03", "1.13", "0.60", "0.67"),
  "2026-12-04": optionsBody("0.91", "1.08", "0.97", "0.64", "0.43"),
  "2026-11-25": optionsBody("0.98", "1.04", "1.31", "0.64", "1.56"),
};

/** 없는 파일을 물으면 CBOE 의 파일 창고(S3)가 주는 응답 */
const s3Denied = () =>
  new Response(
    '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>AccessDenied</Code><Message>Access Denied</Message>' +
      "<RequestId>3KC96NGKTASM9RG5</RequestId><HostId>czVuH7</HostId></Error>",
    { status: 403, headers: { "content-type": "application/xml" } },
  );
/** 접속을 막을 때 나오는 안내 페이지 */
const challenge = () =>
  new Response("<!DOCTYPE html><html><head><title>Just a moment...</title></head><body></body></html>", {
    status: 403,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });

type Handler = (url: URL) => Response;

/** overrides 의 키는 파일 이름이에요 ("VIX_History.csv", "2026-12-07_daily_options"). "*" 는 모든 요청에 적용돼요. */
function fakeCboe(overrides: Record<string, Handler> = {}) {
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push(url);
    const u = new URL(url);
    const file = u.pathname.split("/").at(-1) ?? "";
    const override = overrides[file] ?? overrides["*"];
    if (override) return override(u);
    if (u.host === "cdn.cboe.com" && u.pathname.startsWith("/api/global/us_indices/daily_prices/")) {
      const body = CSV[file.replace("_History.csv", "")];
      return body ? new Response(body, { status: 200, headers: { "content-type": "text/csv" } }) : s3Denied();
    }
    if (u.host === "cdn.cboe.com" && u.pathname.startsWith("/data/us/options/market_statistics/daily/")) {
      const body = OPTIONS[file.replace("_daily_options", "")];
      return body ? json(body) : s3Denied();
    }
    return status(404, "not found");
  }) as typeof fetch;
  const files = () => requests.map((r) => r.split("/").at(-1));
  return { fetchImpl, requests, files };
}

async function cboeFor(fetchImpl: typeof fetch, cacheDir?: string, sleepImpl: (ms: number) => Promise<void> = noSleep) {
  const dir = cacheDir ?? (await tempCacheDir());
  return { client: new CboeClient({ cacheDir: dir, fetchImpl, sleepImpl }), cacheDir: dir };
}

const INDEX_FILES = ["VIX_History.csv", "VIX9D_History.csv", "VIX3M_History.csv", "VVIX_History.csv", "SKEW_History.csv"];
/** 그 날짜들의 옵션 통계 파일 이름 */
const optionFiles = (...days: string[]) => days.map((day) => `${day}_daily_options`);

/** 아무것도 받지 못했을 때의 값들 (asOf 와 issues 는 따로 견줘요) */
const NOTHING = {
  vix: null,
  vix9d: null,
  vix3m: null,
  vvix: null,
  skew: null,
  vixTo3m: null,
  backwardation: null,
  vixPercentile1y: null,
  skewPercentile1y: null,
  putCall: null,
};

/** VIX 의 1년(2025-12-08 ~ 2026-12-07) 창: 평일 261일. 그중 2026-02-01 전의 지어낸 값(30)만 지금(23.26)보다 높아요. */
const YEAR_DAYS = [...OLD_DAYS, "12/02/2026", "12/03/2026", "12/04/2026", "12/07/2026"].filter(
  (d) => `${d.slice(6)}-${d.slice(0, 2)}-${d.slice(3, 5)}` > "2025-12-07",
);
const HIGH_DAYS = YEAR_DAYS.filter((d) => `${d.slice(6)}-${d.slice(0, 2)}` < "2026-02").length;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** n일치 종가를 asOf 에서 하루씩 거슬러 올라가며 만들어요 (values[0] 이 asOf 날 값). */
const closes = (asOf: string, values: number[]): CboeClose[] =>
  values.map((close, i) => ({ date: iso(Date.parse(asOf) - i * DAY_MS), close })).reverse();

// ── CBOE: 응답 읽기 ─────────────────────────────────────

describe("CBOE 지수 CSV 읽기", () => {
  it("MM/DD/YYYY 를 YYYY-MM-DD 로 바꾸고 종가(CLOSE)만 오래된 것부터 놓아요", () => {
    // 실제 VIX_History.csv 의 첫 두 줄과 마지막 줄
    const csv = [
      OHLC_HEADER,
      "01/02/1990,17.240000,17.240000,17.240000,17.240000",
      "01/03/1990,18.190000,18.190000,18.190000,18.190000",
      VIX_TAIL[3],
    ].join("\n");
    expect(parseCboeHistory(`${csv}\n`)).toEqual([
      { date: "1990-01-02", close: 17.24 },
      { date: "1990-01-03", close: 18.19 },
      { date: "2026-12-07", close: 23.26 },
    ]);
  });

  it("값이 한 칸뿐인 파일(VVIX·SKEW)도 읽어요", () => {
    // 실제 VVIX_History.csv 와 SKEW_History.csv 의 첫 줄들
    expect(parseCboeHistory("DATE,VVIX\n03/06/2006,71.730000\n03/15/2006,15.710000\n")).toEqual([
      { date: "2006-03-06", close: 71.73 },
      { date: "2006-03-15", close: 15.71 },
    ]);
    expect(parseCboeHistory("DATE,SKEW\n01/02/1990,126.090000\n01/03/1990,123.340000\n")).toEqual([
      { date: "1990-01-02", close: 126.09 },
      { date: "1990-01-03", close: 123.34 },
    ]);
  });

  it("CLOSE 칸이 맨 끝이 아니어도 제목 줄을 보고 찾아요", () => {
    expect(parseCboeHistory("DATE,CLOSE,VOLUME\n12/07/2026,23.26,1000\n")).toEqual([{ date: "2026-12-07", close: 23.26 }]);
  });

  it("순서가 뒤섞였거나 줄이 깨져 있어도 쓸 수 있는 줄만 날짜순으로 남겨요", () => {
    const csv = [
      `${BOM}DATE,OPEN,HIGH,LOW,CLOSE\r`,
      "12/07/2026,22.24,24.71,21.33,23.26\r",
      "12/04/2026,21.49,22.42,18.98,21.67\r",
      "\r",
      "13/45/2026,1,1,1,1\r", // 달력에 없는 날
      "02/30/2026,1,1,1,1\r", // 2월 30일
      "12/03/2026,18.61,21.87,18.06,n/a\r", // 종가가 숫자가 아니에요
      "12/02/2026,19.86,19.93,18.19,0\r", // 0 은 값이 아니에요
      "12/01/2026\r", // 값이 없어요
      "1/5/2026,14.5,14.9,14.1,14.75\r", // 한 자리 월·일
      "2026-01-06,15,15,15,15.5\r", // 이미 YYYY-MM-DD
      "12/04/2026,21.49,22.42,18.98,21.99\r", // 같은 날이 다시 오면 뒤의 값
      "<html>error</html>",
    ].join("\n");
    expect(parseCboeHistory(csv)).toEqual([
      { date: "2026-01-05", close: 14.75 },
      { date: "2026-01-06", close: 15.5 },
      { date: "2026-12-04", close: 21.99 },
      { date: "2026-12-07", close: 23.26 },
    ]);
  });

  it("값이 하나도 없으면 빈 목록이에요", () => {
    expect(parseCboeHistory("")).toEqual([]);
    expect(parseCboeHistory("<!DOCTYPE html><html><title>Just a moment...</title></html>")).toEqual([]);
    expect(parseCboeHistory(OHLC_HEADER)).toEqual([]);
  });
});

describe("CBOE 풋/콜 비율 읽기", () => {
  it("전체·주식·지수 비율을 이름으로 찾아요", () => {
    expect(parsePutCall(OPTIONS["2026-12-07"], "2026-12-07")).toEqual({ date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 });
    expect(parsePutCall(OPTIONS["2026-12-04"], "2026-12-04")).toEqual({ date: "2026-12-04", total: 0.91, equity: 0.64, index: 1.08 });
  });

  it("빠진 비율은 null, 0.00(거래 없음)도 null 이에요", () => {
    const body = {
      ratios: [
        { name: "TOTAL PUT/CALL RATIO", value: "0.92" },
        { name: "EQUITY PUT/CALL RATIO", value: "0.00" },
        { name: "index put/call ratio ", value: 1.03 }, // 이름의 대소문자·빈칸이나 값의 형식이 조금 달라도 읽어요
      ],
    };
    expect(parsePutCall(body, "2026-12-07")).toEqual({ date: "2026-12-07", total: 0.92, equity: null, index: 1.03 });
  });

  it("세 비율이 다 없으면 null 이에요", () => {
    expect(parsePutCall({ ratios: [{ name: "OEX PUT/CALL RATIO", value: "0.50" }] }, "2026-12-07")).toBeNull();
    expect(parsePutCall({ ratios: "none" }, "2026-12-07")).toBeNull();
    expect(parsePutCall(null, "2026-12-07")).toBeNull();
    expect(parsePutCall({}, "2026-12-07")).toBeNull();
  });
});

// ── CBOE: 변동성 구조 계산 ──────────────────────────────

describe("변동성 구조 계산", () => {
  const D = "2026-12-07";
  const one = (close: number, date = D): CboeClose[] => [{ date, close }];

  it("VIX 가 VIX3M 보다 낮으면 백워데이션이 아니에요 (2026-12-07 의 실제 값)", () => {
    const real = { VIX: one(23.26), VIX9D: one(25.38), VIX3M: one(23.8), VVIX: one(105.57), SKEW: one(146.93) };
    const v = buildVolatility(real, null, NOW);
    expect(v).toEqual({
      asOf: D,
      vix: 23.26,
      vix9d: 25.38,
      vix3m: 23.8,
      vvix: 105.57,
      skew: 146.93,
      vixTo3m: 0.9773,
      backwardation: false,
      vixPercentile1y: null,
      skewPercentile1y: null,
      putCall: null,
      issues: [],
    });
  });

  it("VIX 가 VIX3M 보다 높으면 백워데이션이에요", () => {
    const v = buildVolatility({ VIX: one(30.12), VIX3M: one(27.5) }, null, NOW);
    expect(v.vixTo3m).toBe(1.0953);
    expect(v.backwardation).toBe(true);
    // 아주 조금만 높아도요
    expect(buildVolatility({ VIX: one(20.01), VIX3M: one(20) }, null, NOW).backwardation).toBe(true);
  });

  it("둘이 같으면 1 이고 백워데이션이 아니에요. 하나라도 없으면 둘 다 null 이에요", () => {
    const same = buildVolatility({ VIX: one(20), VIX3M: one(20) }, null, NOW);
    expect(same.vixTo3m).toBe(1);
    expect(same.backwardation).toBe(false);
    const noVix3m = buildVolatility({ VIX: one(20) }, null, NOW);
    expect(noVix3m.vixTo3m).toBeNull();
    expect(noVix3m.backwardation).toBeNull();
    const noVix = buildVolatility({ VIX3M: one(20) }, null, NOW);
    expect(noVix.vix).toBeNull();
    expect(noVix.vixTo3m).toBeNull();
    expect(noVix.backwardation).toBeNull();
    expect(noVix.asOf).toBe(D); // VIX 가 없으면 다른 지수의 날짜가 기준이에요
  });

  it("1년 백분위: 지난 1년의 다른 날 가운데 지금보다 낮았던 날의 비율이에요", () => {
    // 201일치: 오늘 20, 그 전 200일 중 150일이 10(낮음), 50일이 40(높음) → 150 ÷ 200
    const vix = closes(D, [20, ...Array<number>(150).fill(10), ...Array<number>(50).fill(40)]);
    // SKEW: 오늘이 1년 중 가장 높아요 → 1
    const skew = closes(D, [150, ...Array<number>(260).fill(120)]);
    const v = buildVolatility({ VIX: vix, SKEW: skew }, null, NOW);
    expect(v.vixPercentile1y).toBe(0.75);
    expect(v.skewPercentile1y).toBe(1);
    // 같은 값은 낮은 날이 아니에요
    expect(buildVolatility({ VIX: closes(D, Array<number>(250).fill(20)) }, null, NOW).vixPercentile1y).toBe(0);
  });

  it("1년이 넘은 값은 백분위에 넣지 않고, 1년치가 200거래일보다 적으면 null 이에요", () => {
    // 최근 365일은 모두 30, 그보다 오래된 100일은 5 → 오늘(30)보다 낮은 날이 1년 안에는 없어요
    const withOld = closes(D, [...Array<number>(365).fill(30), ...Array<number>(100).fill(5)]);
    expect(buildVolatility({ VIX: withOld }, null, NOW).vixPercentile1y).toBe(0);
    expect(buildVolatility({ VIX: closes(D, Array<number>(200).fill(20)) }, null, NOW).vixPercentile1y).toBe(0);
    expect(buildVolatility({ VIX: closes(D, Array<number>(199).fill(20)) }, null, NOW).vixPercentile1y).toBeNull();
  });

  it("다섯 지수 모두 기준일(VIX 의 최근 거래일) 종가만 써요. 파일마다 날짜가 달라도 섞지 않아요", () => {
    const v = buildVolatility(
      {
        VIX: [...one(21.67, "2026-12-04"), ...one(23.26)],
        // VIX3M 파일만 하루 먼저 올라온 경우: 기준일 값을 골라 써요
        VIX3M: [...one(23.8), ...one(25.1, "2026-12-08")],
        // SKEW 파일은 하루 늦은 경우: 기준일 값이 없으니 비워 두고 알려요
        SKEW: [...one(155.07, "2026-12-03"), ...one(152.23, "2026-12-04")],
      },
      null,
      NOW,
    );
    expect(v.asOf).toBe(D);
    expect(v.vix).toBe(23.26);
    expect(v.vix3m).toBe(23.8);
    expect(v.vixTo3m).toBe(0.9773);
    expect(v.skew).toBeNull();
    expect(v.skewPercentile1y).toBeNull();
    expect(v.issues).toEqual(["SKEW (급락 대비 수요): 2026-12-07 값이 없어요 (가장 최근 값은 2026-12-04 의 152.23)"]);
  });

  it("VIX 파일에만 줄이 있는 미국 휴장일은 건너뛰고 그 앞 거래일을 기준일로 삼아요", () => {
    // 2026-11-26(추수감사절) 앞뒤의 실제 값이에요. 휴장일에는 VIX 파일에만 줄이 붙어요.
    const holiday = buildVolatility(
      {
        VIX: [...one(28.29, "2026-11-25"), ...one(26.8, "2026-11-26")],
        VIX9D: one(29.61, "2026-11-25"),
        VIX3M: one(26.29, "2026-11-25"),
        VVIX: one(115.38, "2026-11-25"),
        SKEW: one(142.06, "2026-11-25"),
      },
      null,
      new Date("2026-11-27T15:35:00Z"),
    );
    expect(holiday).toMatchObject({ asOf: "2026-11-25", vix: 28.29, vix9d: 29.61, vix3m: 26.29, vvix: 115.38, skew: 142.06 });
    expect(holiday).toMatchObject({ vixTo3m: 1.0761, backwardation: true, issues: [] });

    // 휴장 다음 거래일 저녁: 먼저 올라오는 VIX3M 파일에 그날(11-27) 줄이 붙어도, VIX 가 따라올 때까지 기준일은 그대로예요.
    const evening = buildVolatility(
      {
        VIX: [...one(28.29, "2026-11-25"), ...one(26.8, "2026-11-26")],
        VIX3M: [...one(26.29, "2026-11-25"), ...one(23.82, "2026-11-27")],
      },
      null,
      new Date("2026-11-27T23:00:00Z"),
    );
    expect(evening).toMatchObject({ asOf: "2026-11-25", vix: 28.29, vix3m: 26.29, vixTo3m: 1.0761, issues: [] });

    // 다른 지수가 하루보다 더 뒤처졌으면 휴장일이 아니라 못 받은 거예요. VIX 는 최신 값을 쓰고, 나머지는 비우고 알려요.
    const vix = [...one(26.36, "2026-11-24"), ...one(28.29, "2026-11-25"), ...one(26.8, "2026-11-26"), ...one(23.76, "2026-11-27")];
    const lagging = buildVolatility({ VIX: vix, VIX3M: one(25.47, "2026-11-24") }, null, new Date("2026-11-28T15:35:00Z"));
    expect(lagging).toMatchObject({ asOf: "2026-11-27", vix: 23.76, vix3m: null, vixTo3m: null, backwardation: null });
    expect(lagging.issues).toEqual(["VIX3M (3개월): 2026-11-27 값이 없어요 (가장 최근 값은 2026-11-24 의 25.47)"]);
  });

  it("지수 값이 일주일 넘게 멈춰 있으면 알려줘요", () => {
    const stale = buildVolatility({ VIX: one(18.5, "2026-11-27"), VIX3M: one(20.1, "2026-11-27") }, null, NOW);
    expect(stale.asOf).toBe("2026-11-27");
    expect(stale.vix).toBe(18.5);
    expect(stale.issues).toEqual(["지수 값이 2026-11-27 것이에요. 그 뒤 11일 동안 새 값을 받지 못했어요"]);
    // 연휴를 낀 정도(7일 안)는 알리지 않아요
    expect(buildVolatility({ VIX: one(18.5, "2026-12-01") }, null, NOW).issues).toEqual([]);
  });

  it("아무것도 없으면 요청한 날(UTC)을 기준일로 두고 모두 null 이에요", () => {
    expect(buildVolatility({}, null, NOW)).toEqual({ asOf: "2026-12-08", ...NOTHING, issues: [] });
    // 풋/콜만 있으면 그 날짜가 기준일이에요
    const pc = { date: "2026-12-04", total: 0.91, equity: 0.64, index: 1.08 };
    expect(buildVolatility({}, pc, NOW)).toMatchObject({ asOf: "2026-12-04", vix: null, putCall: pc });
  });
});

// ── CBOE 클라이언트 ─────────────────────────────────────

describe("CBOE 클라이언트", () => {
  it("지수 다섯 개와 풋/콜 비율을 받아 한 묶음으로 돌려줘요", async () => {
    const { fetchImpl, requests, files } = fakeCboe();
    const { client, cacheDir } = await cboeFor(fetchImpl);
    const v = await client.volatility(NOW);

    expect(YEAR_DAYS).toHaveLength(261);
    expect(v).toEqual({
      asOf: "2026-12-07",
      vix: 23.26,
      vix9d: 25.38,
      vix3m: 23.8,
      vvix: 105.57,
      skew: 146.93,
      vixTo3m: 0.9773,
      backwardation: false,
      // 1년 창의 다른 260일 가운데 2026-02-01 전의 날(30)만 지금보다 높아요
      vixPercentile1y: round4((260 - HIGH_DAYS) / 260),
      // 다른 260일 가운데 실제 값 세 개(152.80·155.07·152.23)와 지어낸 160 모두 지금(146.93)보다 높아요
      skewPercentile1y: 0,
      putCall: { date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 },
      issues: [],
    });
    expect(v.vixPercentile1y).toBeGreaterThan(0.8);

    // 오늘(UTC 12-08, 화요일) 통계는 아직 없어서(403) 하루 전 것을 받아요
    expect(files()).toEqual([...INDEX_FILES, ...optionFiles("2026-12-08", "2026-12-07")]);
    expect(requests[0]).toBe("https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv");
    expect(requests[6]).toBe("https://cdn.cboe.com/data/us/options/market_statistics/daily/2026-12-07_daily_options");

    for (const name of ["VIX", "VIX9D", "VIX3M", "VVIX", "SKEW", "PUTCALL"]) {
      expect(existsSync(join(cacheDir, `cboe-${name}.json`))).toBe(true);
    }
    // 캐시에는 최근 400일치만 남겨요 (실제 파일은 1990년부터 9천 줄이 넘어요)
    const cached = await readCacheFile(cacheDir, "cboe-VIX.json");
    const rows = cached.data as CboeClose[];
    expect(cached.fetchedAt).toBe(NOW.getTime());
    expect(rows[0]!.date).toBe("2025-11-03"); // 2026-12-07 의 400일 전(2025-11-02, 일요일) 다음 평일
    expect(rows.at(-1)).toEqual({ date: "2026-12-07", close: 23.26 });
    expect(await readCacheFile(cacheDir, "cboe-PUTCALL.json")).toEqual({
      fetchedAt: NOW.getTime(),
      data: { date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 },
    });
  });

  it("12시간 안에는 캐시를 쓰고, 지나면 다시 받아요", async () => {
    const { fetchImpl, requests } = fakeCboe();
    const { client, cacheDir } = await cboeFor(fetchImpl);
    const first = await client.volatility(NOW);
    expect(requests).toHaveLength(7);

    const next = new CboeClient({ cacheDir, fetchImpl, sleepImpl: noSleep }); // 다음 실행
    expect(await next.volatility(later(12 * HOUR_MS - 1000))).toEqual(first);
    expect(requests).toHaveLength(7);

    await next.volatility(later(12 * HOUR_MS + 1000));
    expect(requests).toHaveLength(14);
  });

  it("조각 하나가 실패하면 그 값만 비우고 issues 에 이유를 남겨요", async () => {
    const { fetchImpl, requests } = fakeCboe({ "VVIX_History.csv": () => status(500, "Internal Server Error") });
    const { client } = await cboeFor(fetchImpl);
    const v = await client.volatility(NOW);
    expect(v.vvix).toBeNull();
    expect(v.issues).toEqual(["VVIX (VIX 의 변동성): CBOE 요청 실패 (HTTP 500)"]);
    expect(v).toMatchObject({
      asOf: "2026-12-07",
      vix: 23.26,
      vix9d: 25.38,
      vix3m: 23.8,
      skew: 146.93,
      vixTo3m: 0.9773,
      backwardation: false,
    });
    expect(v.putCall).toEqual({ date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 });
    expect(requests).toHaveLength(7); // 나머지는 그대로 받아요
  });

  it("VIX3M 을 못 받으면 기간 구조(vixTo3m·backwardation)는 null 이에요", async () => {
    const { fetchImpl } = fakeCboe({ "VIX3M_History.csv": () => s3Denied() });
    const { client } = await cboeFor(fetchImpl);
    const v = await client.volatility(NOW);
    expect(v).toMatchObject({ vix: 23.26, vix3m: null, vixTo3m: null, backwardation: null });
    expect(v.issues).toEqual(["VIX3M (3개월): CBOE 에 VIX3M_History.csv 파일이 없어요 (HTTP 403)"]);
  });

  it("풋/콜 통계는 장이 없던 날을 건너 거슬러 올라가요 (주말은 묻지도 않아요)", async () => {
    // 월요일 장중(UTC 2026-12-07 15:35): 월요일 통계는 아직 없고, 토·일은 건너뛰고, 금요일 것을 받아요
    const monday = fakeCboe({ "2026-12-07_daily_options": () => s3Denied() });
    const v = await (await cboeFor(monday.fetchImpl)).client.volatility(new Date("2026-12-07T15:35:00Z"));
    expect(v.putCall).toEqual({ date: "2026-12-04", total: 0.91, equity: 0.64, index: 1.08 });
    expect(monday.files().slice(5)).toEqual(optionFiles("2026-12-07", "2026-12-04"));
    expect(v.issues).toEqual([]);
  });

  it("휴장일 다음 날에는 휴장 전 거래일로 맞춰요 (2026년 추수감사절 앞뒤의 실제 값)", async () => {
    // 11-26(목)은 추수감사절이에요. VIX 파일에만 그날 줄이 있고, 옵션 통계 파일은 없어요.
    const csv = (...lines: string[]) => () => new Response(`${lines.join("\n")}\n`, { status: 200 });
    const { fetchImpl, files } = fakeCboe({
      "VIX_History.csv": csv(
        OHLC_HEADER,
        "11/24/2026,26.520000,32.380000,25.980000,26.360000",
        "11/25/2026,28.160000,34.950000,27.490000,28.290000",
        "11/26/2026,27.180000,27.540000,26.570000,26.800000",
      ),
      "VIX9D_History.csv": csv(
        OHLC_HEADER,
        "11/24/2026,31.430000,32.280000,26.230000,26.680000",
        "11/25/2026,35.410000,39.970000,28.670000,29.610000",
      ),
      "VIX3M_History.csv": csv(
        OHLC_HEADER,
        "11/24/2026,26.950000,27.300000,25.210000,25.470000",
        "11/25/2026,28.360000,29.930000,25.890000,26.290000",
      ),
      "VVIX_History.csv": csv("DATE,VVIX", "11/24/2026,114.070000", "11/25/2026,115.380000"),
      "SKEW_History.csv": csv("DATE,SKEW", "11/24/2026,139.160000", "11/25/2026,142.060000"),
    });
    // 금요일 장이 열린 직후 (미국 동부 10:35): 금요일 통계는 아직 없고, 목요일은 휴장이라 수요일 것을 받아요
    const v = await (await cboeFor(fetchImpl)).client.volatility(new Date("2026-11-27T15:35:00Z"));
    expect(v).toEqual({
      asOf: "2026-11-25",
      vix: 28.29,
      vix9d: 29.61,
      vix3m: 26.29,
      vvix: 115.38,
      skew: 142.06,
      vixTo3m: 1.0761, // 실제로 백워데이션이던 날이에요
      backwardation: true,
      vixPercentile1y: null, // 가짜 파일에는 줄이 몇 개뿐이에요
      skewPercentile1y: null,
      putCall: { date: "2026-11-25", total: 0.98, equity: 0.64, index: 1.04 },
      issues: [],
    });
    expect(files().slice(5)).toEqual(optionFiles("2026-11-27", "2026-11-26", "2026-11-25"));
  });

  it("일주일을 거슬러 올라가도 통계가 없으면 그만두고 알려줘요", async () => {
    const { fetchImpl, files } = fakeCboe();
    const { client } = await cboeFor(fetchImpl);
    const v = await client.volatility(new Date("2027-01-15T00:00:00Z")); // 금요일
    expect(v.putCall).toBeNull();
    expect(v.issues).toContain("풋/콜 비율: 최근 7일 동안의 CBOE 옵션 통계 파일을 찾지 못했어요");
    // 01-15(금)부터 01-09(토)까지 가운데 평일 다섯 날만 물어봐요
    expect(files().slice(5)).toEqual(optionFiles("2027-01-15", "2027-01-14", "2027-01-13", "2027-01-12", "2027-01-11"));
  });

  it("풋/콜 통계의 형식이 달라지면 더 거슬러 올라가지 않고 알려줘요", async () => {
    const renamed = () => json({ ratios: [{ name: "SOMETHING ELSE", value: "1.00" }] });
    const { fetchImpl, files } = fakeCboe({ "2026-12-07_daily_options": renamed });
    const v = await (await cboeFor(fetchImpl)).client.volatility(NOW);
    expect(v.putCall).toBeNull();
    expect(v.issues).toEqual(["풋/콜 비율: CBOE 옵션 통계(2026-12-07)에서 풋/콜 비율을 찾지 못했어요 (형식이 바뀌었을 수 있어요)"]);
    expect(files().slice(5)).toEqual(optionFiles("2026-12-08", "2026-12-07"));
  });

  it("접속이 막히면(403 안내 페이지) 그 자리에서 멈추고 남은 자료는 요청하지 않아요", async () => {
    const { fetchImpl, requests } = fakeCboe({ "*": () => challenge() });
    const { client } = await cboeFor(fetchImpl);
    const v = await client.volatility(NOW);
    expect(requests).toHaveLength(1);
    expect(v).toMatchObject({ asOf: "2026-12-08", ...NOTHING });
    expect(v.issues).toEqual([
      "VIX (30일 변동성 지수): CBOE 가 요청을 거절했어요 (HTTP 403). 접속을 막은 것 같아서 남은 자료도 이번에는 요청하지 않아요",
      "VIX9D (9일): CBOE 가 접속을 막아서 건너뛰었어요 (HTTP 403)",
      "VIX3M (3개월): CBOE 가 접속을 막아서 건너뛰었어요 (HTTP 403)",
      "VVIX (VIX 의 변동성): CBOE 가 접속을 막아서 건너뛰었어요 (HTTP 403)",
      "SKEW (급락 대비 수요): CBOE 가 접속을 막아서 건너뛰었어요 (HTTP 403)",
      "풋/콜 비율: CBOE 가 접속을 막아서 건너뛰었어요 (HTTP 403)",
    ]);

    // 다음 번에는 다시 물어봐요
    await client.volatility(NOW);
    expect(requests).toHaveLength(2);
  });

  it("풋/콜 통계에서 접속이 막히면 날짜를 바꿔 가며 두드리지 않아요", async () => {
    const { fetchImpl, files } = fakeCboe({ "2026-12-08_daily_options": () => challenge() });
    const v = await (await cboeFor(fetchImpl)).client.volatility(NOW);
    expect(v.vix).toBe(23.26);
    expect(v.putCall).toBeNull();
    expect(v.issues).toEqual(["풋/콜 비율: CBOE 가 요청을 거절했어요 (HTTP 403). 접속을 막은 것 같아서 남은 자료도 이번에는 요청하지 않아요"]);
    expect(files().slice(5)).toEqual(optionFiles("2026-12-08"));
  });

  it("전부 실패해도 던지지 않고 null 값들과 issues 만 돌려줘요 (연결이 두 번 연달아 안 되면 나머지는 건너뛰어요)", async () => {
    const { fetchImpl, requests } = fakeCboe({ "*": networkDown });
    const { client } = await cboeFor(fetchImpl);
    const v = await client.volatility(NOW);
    expect(requests).toHaveLength(2);
    expect(v).toEqual({
      asOf: "2026-12-08",
      ...NOTHING,
      issues: [
        "VIX (30일 변동성 지수): CBOE 에 연결하지 못했어요 (fetch failed: ENOTFOUND)",
        "VIX9D (9일): CBOE 에 연결하지 못했어요 (fetch failed: ENOTFOUND)",
        "VIX3M (3개월): CBOE 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)",
        "VVIX (VIX 의 변동성): CBOE 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)",
        "SKEW (급락 대비 수요): CBOE 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)",
        "풋/콜 비율: CBOE 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)",
      ],
    });
  });

  it("새로 받지 못한 조각은 닷새 안에 받아 둔 캐시로 대신하고 issues 에 적어요. 더 오래됐으면 비워요", async () => {
    let fail = false;
    const base = fakeCboe();
    // 처음에는 멀쩡히 주다가, fail 을 켜면 모든 요청에 503 을 줘요.
    const flaky = (async (input: string | URL | Request, init?: RequestInit) =>
      fail ? status(503, "Service Unavailable") : base.fetchImpl(input, init)) as typeof fetch;
    const { client } = await cboeFor(flaky);
    const fresh = await client.volatility(NOW);
    expect(fresh.issues).toEqual([]);

    // 주말에 휴일이 하루 붙은 연휴 뒤(4일 뒤)에도 받아 둔 걸 써요
    fail = true;
    const stale = await client.volatility(later(4 * DAY_MS));
    expect(stale).toMatchObject({ asOf: "2026-12-07", vix: 23.26, vix3m: 23.8, vixTo3m: 0.9773, backwardation: false });
    expect(stale.putCall).toEqual({ date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 });
    const reused = "새로 받지 못해서 2026-12-08 09:00 에 받아 둔 자료를 썼어요 (CBOE 요청 실패 (HTTP 503))";
    expect(stale.issues).toEqual([
      `VIX (30일 변동성 지수): ${reused}`,
      `VIX9D (9일): ${reused}`,
      `VIX3M (3개월): ${reused}`,
      `VVIX (VIX 의 변동성): ${reused}`,
      `SKEW (급락 대비 수요): ${reused}`,
      `풋/콜 비율: ${reused}`,
    ]);

    const tooOld = await client.volatility(later(6 * DAY_MS));
    expect(tooOld).toMatchObject({ asOf: "2026-12-14", ...NOTHING });
    expect(tooOld.issues).toHaveLength(6);
    expect(tooOld.issues[0]).toBe("VIX (30일 변동성 지수): CBOE 요청 실패 (HTTP 503)");
  });

  it("캐시에 저장하지 못해도 받은 값은 돌려주고 issues 에 적어요", async () => {
    const dir = await tempCacheDir();
    await writeFile(join(dir, "file"), "폴더가 아니에요");
    const { client } = await cboeFor(fakeCboe().fetchImpl, join(dir, "file", "cache"));
    const v = await client.volatility(NOW);
    expect(v).toMatchObject({ asOf: "2026-12-07", vix: 23.26, vix3m: 23.8, vixTo3m: 0.9773 });
    expect(v.putCall).toEqual({ date: "2026-12-07", total: 0.92, equity: 0.6, index: 1.03 });
    expect(v.issues).toHaveLength(6);
    expect(v.issues[0]).toContain("VIX (30일 변동성 지수): 받은 자료를 캐시에 저장하지 못했어요");
    expect(v.issues[5]).toContain("풋/콜 비율: 받은 자료를 캐시에 저장하지 못했어요");
  });

  it("한 지수의 파일만 하루 늦으면 그 지수만 비우고 알려줘요", async () => {
    const lagging = ["DATE,SKEW", ...SKEW_TAIL.slice(0, 3)].join("\n");
    const { fetchImpl } = fakeCboe({ "SKEW_History.csv": () => new Response(lagging, { status: 200 }) });
    const v = await (await cboeFor(fetchImpl)).client.volatility(NOW);
    expect(v).toMatchObject({ asOf: "2026-12-07", vix: 23.26, skew: null, skewPercentile1y: null });
    expect(v.issues).toEqual(["SKEW (급락 대비 수요): 2026-12-07 값이 없어요 (가장 최근 값은 2026-12-04 의 152.23)"]);
  });

  it("CSV 대신 다른 게 오면(형식 변경) 그 조각만 실패로 남겨요", async () => {
    const { fetchImpl } = fakeCboe({ "VIX9D_History.csv": () => new Response("<html>maintenance</html>", { status: 200 }) });
    const v = await (await cboeFor(fetchImpl)).client.volatility(NOW);
    expect(v.vix9d).toBeNull();
    expect(v.vix).toBe(23.26);
    expect(v.issues).toEqual(["VIX9D (9일): CBOE 응답에서 지수 값을 찾지 못했어요 (형식이 바뀌었을 수 있어요)"]);
  });

  it("요청 사이를 300ms 띄워요", async () => {
    freezeClock();
    const waits: number[] = [];
    const { fetchImpl, requests } = fakeCboe();
    const { client } = await cboeFor(fetchImpl, undefined, clockSleep(waits));
    await client.volatility(NOW);
    expect(requests).toHaveLength(7);
    expect(waits).toEqual(Array.from({ length: 6 }, () => 300)); // 요청 7번 사이의 6번
  });
});
