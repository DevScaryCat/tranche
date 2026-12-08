// FRED 거시 지표 테스트. 네트워크를 쓰지 않아요. 가짜 응답은 2026-12-08 에 본 실제 응답 형식을 따라 줄여 만들었어요.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  computeStress,
  withFresherVix,
  FredClient,
  parseFredCsv,
  parseFredJson,
  summarizeSeries,
  type MacroSeries,
  type Observation,
} from "../src/data/macro";

const NOW = new Date("2026-12-08T09:00:00+09:00"); // UTC 로는 2026-12-08 00:00
const HOUR_MS = 3_600_000;
const hoursLater = (h: number) => new Date(NOW.getTime() + h * HOUR_MS);
const noSleep = async () => {};
const tempDirs: string[] = [];
const tempCacheDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-bot-macro-"));
  tempDirs.push(dir);
  return dir;
};
const o = (date: string, value: number): Observation => ({ date, value });

const IDS = [
  "DGS10",
  "DGS2",
  "T10Y2Y",
  "T10Y3M",
  "DFF",
  "BAMLH0A0HYM2",
  "BAMLC0A0CM",
  "VIXCLS",
  "DTWEXBGS",
  "CPIAUCSL",
  "PCEPILFE",
  "UNRATE",
  "ICSA",
  "NFCI",
  "T10YIE",
  "DFII10",
  "SAHMREALTIME",
];

// ── 가짜 FRED ───────────────────────────────────────────

type Row = [date: string, value: string];
/** 따로 정하지 않은 지표가 받는 값. 가운데 줄은 빠진 값이에요. */
const DEFAULT_ROWS: Row[] = [
  ["2026-11-04", "1.5"],
  ["2026-12-03", ""],
  ["2026-12-04", "2.5"],
];
const ROWS: Record<string, Row[]> = {
  T10Y2Y: [
    ["2026-12-04", "0.20"],
    ["2026-12-07", "0.22"],
  ],
  // 최신 값 3.5 보다 낮은 건 4개 중 1개 → 백분위 0.25
  BAMLH0A0HYM2: [
    ["2026-12-01", "3.0"],
    ["2026-12-02", "5.0"],
    ["2026-12-03", "4.0"],
    ["2026-12-04", "3.5"],
  ],
  // 최신 값 20 보다 낮은 건 4개 중 3개 → 백분위 0.75
  VIXCLS: [
    ["2026-12-01", "10"],
    ["2026-12-02", "12"],
    ["2026-12-03", "14"],
    ["2026-12-04", "20"],
  ],
  CPIAUCSL: [
    ["2025-10-01", "320"],
    ["2026-09-01", "328"],
    ["2026-10-01", "329.6"],
  ],
  ICSA: [
    ["2026-11-21", "191000"],
    ["2026-11-28", "181000"],
  ],
  NFCI: [
    ["2026-11-20", "-0.1"],
    ["2026-11-27", "0.25"],
  ],
};
const rowsFor = (id: string) => ROWS[id] ?? DEFAULT_ROWS;

/** 키 없이 받는 CSV 는 빠진 값을 빈칸으로 줘요. */
const csvBody = (id: string) =>
  `observation_date,${id}\n${rowsFor(id)
    .map(([date, value]) => `${date},${value}`)
    .join("\n")}\n`;

/** 공식 API 는 빠진 값을 "." 으로 줘요. */
const jsonBody = (id: string) => ({
  realtime_start: "2026-12-08",
  realtime_end: "2026-12-08",
  observation_start: "2020-01-01",
  observation_end: "9999-12-31",
  units: "lin",
  output_type: 1,
  file_type: "json",
  order_by: "observation_date",
  sort_order: "asc",
  count: rowsFor(id).length,
  offset: 0,
  limit: 100000,
  observations: rowsFor(id).map(([date, value]) => ({
    realtime_start: "2026-12-08",
    realtime_end: "2026-12-08",
    date,
    value: value === "" ? "." : value,
  })),
});

const csvResponse = (id: string) => new Response(csvBody(id), { status: 200, headers: { "content-type": "application/csv" } });
const jsonResponse = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });
const status = (code: number, body = "") => new Response(body, { status: code });

type Handler = (url: URL) => Response;

/** overrides 의 키는 지표 ID 예요. "*" 는 모든 요청에 적용돼요. */
function fakeFred(overrides: Record<string, Handler> = {}) {
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push(url);
    const u = new URL(url);
    const id = u.searchParams.get("id") ?? u.searchParams.get("series_id") ?? "";
    const override = overrides[id] ?? overrides["*"];
    if (override) return override(u);
    switch (`${u.host}${u.pathname}`) {
      case "fred.stlouisfed.org/graph/fredgraph.csv":
        return csvResponse(id);
      case "api.stlouisfed.org/fred/series/observations":
        return jsonResponse(jsonBody(id));
      default:
        return status(404, "not found");
    }
  }) as typeof fetch;
  return { fetchImpl, requests };
}

/** 기다리지 않는 클라이언트. cacheDir 를 주지 않으면 새 임시 폴더를 써요. */
async function clientFor(fetchImpl: typeof fetch, opts: { apiKey?: string; cacheDir?: string } = {}) {
  const cacheDir = opts.cacheDir ?? (await tempCacheDir());
  return new FredClient({ apiKey: opts.apiKey, cacheDir, fetchImpl, sleepImpl: noSleep });
}

/** 클라이언트를 만들어 snapshot 을 한 번 받아요. */
async function snapshotWith(fetchImpl: typeof fetch, opts: { apiKey?: string; cacheDir?: string; now?: Date } = {}) {
  return (await clientFor(fetchImpl, opts)).snapshot(opts.now ?? NOW);
}

const pick = (series: MacroSeries[], id: string) => series.find((s) => s.id === id);

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// ── 응답 읽기 ───────────────────────────────────────────

describe("FRED CSV 읽기", () => {
  it("제목 줄과 빠진 값(빈칸·점)을 건너뛰고 날짜순으로 놓아요", () => {
    const csv = [
      "observation_date,DGS10",
      "2026-12-01,5.06",
      "2026-12-02,", // 요즘 FRED 는 빠진 값을 빈칸으로 줘요
      "2026-12-03,.", // 예전 형식과 공식 API 는 점으로 줘요
      "2026-12-04,5.01",
      "2026-11-30,4.93",
      "",
    ].join("\n");
    expect(parseFredCsv(csv)).toEqual([o("2026-11-30", 4.93), o("2026-12-01", 5.06), o("2026-12-04", 5.01)]);
  });

  it("예전 제목(DATE)·윈도우식 줄바꿈·음수도 읽어요", () => {
    expect(parseFredCsv("DATE,NFCI\r\n2026-11-20,-0.420\r\n2026-11-27,-0.407\r\n")).toEqual([
      o("2026-11-20", -0.42),
      o("2026-11-27", -0.407),
    ]);
  });

  it("숫자나 날짜가 아닌 줄은 버리고, CSV 가 아닌 응답이면 빈 목록이에요", () => {
    const messy = "observation_date,X\n2026-12-04,abc\nnot-a-date,1.0\n2026-13-45,1.0\n2026-12-05,3\n";
    expect(parseFredCsv(messy)).toEqual([o("2026-12-05", 3)]);
    expect(parseFredCsv("<!DOCTYPE html>\n<html><head><title>Error - St. Louis Fed</title></head></html>")).toEqual([]);
    expect(parseFredCsv("")).toEqual([]);
  });
});

describe("FRED API 응답 읽기", () => {
  it("observations 에서 날짜와 값을 꺼내고 빠진 값(점)은 건너뛰어요", () => {
    const realtime = { realtime_start: "2026-12-08", realtime_end: "2026-12-08" };
    const body = {
      ...realtime,
      count: 4,
      observations: [
        { ...realtime, date: "2026-12-03", value: "5.08" },
        { ...realtime, date: "2026-12-04", value: "." },
        { ...realtime, date: "2026-12-02", value: "5.07" },
        { ...realtime, date: "2026-11-28", value: "181000" },
      ],
    };
    expect(parseFredJson(body)).toEqual([o("2026-11-28", 181_000), o("2026-12-02", 5.07), o("2026-12-03", 5.08)]);
  });

  it("오류 응답이나 엉뚱한 모양이면 빈 목록이에요", () => {
    expect(parseFredJson({ error_code: 400, error_message: "Bad Request.  Variable api_key is not set." })).toEqual([]);
    expect(parseFredJson(null)).toEqual([]);
    expect(parseFredJson("oops")).toEqual([]);
    const junk = [null, { date: 5, value: "1" }, { date: "2026-12-01" }, { date: "2026-12-02", value: "" }];
    expect(parseFredJson({ observations: junk })).toEqual([]);
  });
});

// ── 지표 하나 요약 ──────────────────────────────────────

describe("지표 요약", () => {
  it("약 1개월·3개월·1년 전 값(그날이나 그 전의 가장 가까운 값)과의 차이, 5년 백분위를 계산해요", () => {
    const summary = summarizeSeries("DGS10", [
      // 순서가 뒤섞여 있어도 돼요
      o("2026-12-04", 5.0), // 최신
      o("2021-12-03", 1.0), // 5년 창(2021-12-04 이후) 밖이라 백분위에 안 들어가요
      o("2021-12-06", 6.5),
      o("2025-12-01", 4.0), // 1년 전 기준일 2025-12-04 → 그 전의 가장 가까운 값
      o("2025-12-05", 9.9), // 기준일 다음 날은 쓰지 않아요
      o("2026-06-01", 5.0), // 최신 값과 같으면 '낮은 값'이 아니에요
      o("2026-09-04", 4.5), // 3개월(91일) 전 기준일과 같은 날
      o("2026-11-03", 4.8), // 1개월(30일) 전 기준일 2026-11-04 → 그 전날
      o("2026-11-05", 4.9),
    ]);
    // 5년 창 안 8개 가운데 5.0 보다 낮은 건 4.0·4.5·4.8·4.9 → 4/8
    expect(summary).toEqual({
      id: "DGS10",
      label: "미국 10년물 국채 금리",
      unit: "%",
      asOf: "2026-12-04",
      value: 5,
      change1m: 0.2,
      change3m: 0.5,
      change1y: 1,
      percentile5y: 0.5,
    });
    expect(summary).not.toHaveProperty("yoy");
    expect(summary).not.toHaveProperty("note");
  });

  it("관측값이 없으면 null, 하나뿐이면 변화와 백분위가 null 이에요", () => {
    expect(summarizeSeries("DGS10", [])).toBeNull();
    expect(summarizeSeries("DGS10", [o("엉뚱한 날짜", 1), o("2026-12-04", Number.NaN)])).toBeNull();
    expect(summarizeSeries("DGS10", [o("2026-12-04", 5)])).toEqual({
      id: "DGS10",
      label: "미국 10년물 국채 금리",
      unit: "%",
      asOf: "2026-12-04",
      value: 5,
      change1m: null,
      change3m: null,
      change1y: null,
      percentile5y: null,
    });
  });

  it("월간 자료: 3월 1일의 30일 전은 1월 30일이지만, 1월이 아니라 2월 값과 비교해요", () => {
    const monthly = [o("2025-12-01", 4.5), o("2026-01-01", 4.3), o("2026-02-01", 4.4), o("2026-03-01", 4.6)];
    const summary = summarizeSeries("UNRATE", monthly);
    expect(summary).toMatchObject({ asOf: "2026-03-01", value: 4.6, change1m: 0.2, change3m: 0.1, change1y: null });
    expect(summary).not.toHaveProperty("yoy");
  });

  it("물가 지수는 전년 대비 상승률(yoy)도 줘요", () => {
    const summary = summarizeSeries("CPIAUCSL", [
      o("2025-09-01", 318),
      o("2025-10-01", 320),
      o("2025-11-01", 321),
      o("2026-09-01", 328),
      o("2026-10-01", 329.6),
    ]);
    expect(summary).toMatchObject({
      label: "소비자물가지수 (CPI)",
      unit: "지수",
      asOf: "2026-10-01",
      value: 329.6,
      change1m: 1.6,
      change3m: null, // 7월 값이 없어요
      change1y: 9.6,
      yoy: 0.03,
    });
    expect(summarizeSeries("PCEPILFE", [o("2025-10-01", 127.165), o("2026-10-01", 131.312)])?.yoy).toBe(0.0326);
  });

  it("1년 전 달의 값이 빠져 있으면 가장 가까운 달과 견줘 1년 기준으로 환산하고, 그렇게 했다고 적어요", () => {
    // 2026-12 실제 상황: 2025년 10월 CPI 는 발표되지 않았어요
    const summary = summarizeSeries("CPIAUCSL", [
      o("2024-09-01", 314.851),
      o("2025-09-01", 324.245),
      o("2025-11-01", 325.063),
      o("2026-09-01", 336.298),
      o("2026-10-01", 337.476),
    ]);
    // 2025-09-01 → 2026-10-01 은 395일: (337.476 / 324.245) ^ (365 / 395) − 1 = 3.76%
    expect(summary).toMatchObject({ asOf: "2026-10-01", change1m: 1.178, change1y: null, yoy: 0.0376 });
    expect(summary?.note).toContain("2025-09-01 값과 견줘 1년 기준으로 환산한 상승률이에요");
    // 한 달 전(2026-09)의 상승률은 336.298 / 324.245 − 1 = 3.72% → 반올림 전 차이 +0.048%p. 1년 전(2025-10)은 값이 없어 견주지 못해요
    expect(summary).toMatchObject({ yoyChange1m: 0.0005, yoyChange1y: null });
  });

  it("가까운 달도 없으면 전년 대비 상승률은 null 이에요", () => {
    const summary = summarizeSeries("CPIAUCSL", [o("2025-06-01", 322), o("2026-09-01", 336.298), o("2026-10-01", 337.476)]);
    expect(summary).toMatchObject({ yoy: null, percentile5y: null, yoyChange1m: null, yoyChange1y: null });
    expect(summary?.note).toContain("1년 전 값이 없어서 전년 대비 상승률을 계산하지 못했어요");
  });

  it("물가 지수의 5년 중 위치는 지수 값이 아니라 전년 대비 상승률로 매겨요", () => {
    // 지수는 계속 올라 늘 최고치지만, 상승률은 5% → 3% → 2% → 4% → 3.5% 로 움직여요
    const summary = summarizeSeries("PCEPILFE", [
      o("2021-10-01", 100),
      o("2022-10-01", 105), // +5%
      o("2023-10-01", 108.15), // +3%
      o("2024-10-01", 110.313), // +2%
      o("2025-10-01", 114.7255), // +4%
      o("2026-10-01", 118.7409), // +3.5%
    ]);
    // 5년 창(2021-10-01 뒤) 안의 상승률 5개(5·3·2·4·3.5%) 가운데 지금(3.5%)보다 낮은 건 3%·2% 둘 → 2/5
    expect(summary).toMatchObject({ yoy: 0.035, percentile5y: 0.4, yoyChange1y: -0.005, yoyChange1m: null });
    // 상승률은 자료의 첫 1년에 없어서, 5년치 자료로는 4년치 상승률만 나와요
    expect(summary?.note).toContain("자료가 약 4.0년치뿐이라 백분위는 5년이 아니라 그 기간 기준이에요");
  });

  it("FRED 값이 '건' 단위인 실업수당 청구는 '천 건'으로 바꿔요", () => {
    const summary = summarizeSeries("ICSA", [o("2026-10-24", 213_000), o("2026-11-21", 191_000), o("2026-11-28", 181_000)]);
    // 30일 전 기준일 2026-10-29 → 그 전 토요일(10-24) 값
    expect(summary).toMatchObject({ unit: "천 건", asOf: "2026-11-28", value: 181, change1m: -32, percentile5y: 0 });
  });

  it("자료가 5년보다 많이 짧으면 백분위가 그 기간 기준이라고 note 에 적어요", () => {
    // ICE BofA 스프레드는 FRED 가 최근 3년치만 줘요
    const summary = summarizeSeries("BAMLH0A0HYM2", [o("2023-12-08", 3.75), o("2025-12-04", 3.0), o("2026-12-04", 3.55)]);
    expect(summary).toMatchObject({ unit: "%p", value: 3.55, change1y: 0.55, percentile5y: 0.3333 });
    expect(summary?.note).toBe("자료가 약 3.0년치뿐이라 백분위는 5년이 아니라 그 기간 기준이에요");
  });

  it("목록에 없는 지표는 ID 를 이름으로 써요", () => {
    const summary = summarizeSeries("SOMETHING", [o("2026-12-03", 1), o("2026-12-04", 2)]);
    expect(summary).toMatchObject({ id: "SOMETHING", label: "SOMETHING", unit: "", value: 2, percentile5y: 0.5 });
  });
});

// ── 시장 불안 점수 ──────────────────────────────────────

describe("시장 불안 점수", () => {
  const series = (id: string, value: number, percentile5y: number | null = 0.5): MacroSeries => ({
    id,
    label: id,
    unit: id === "BAMLH0A0HYM2" ? "%p" : "지수",
    asOf: "2026-12-04",
    value,
    change1m: null,
    change3m: null,
    change1y: null,
    percentile5y,
  });
  const vix = (value: number, p: number | null = 0.5) => series("VIXCLS", value, p);
  const hy = (value: number, p: number | null = 0.5) => series("BAMLH0A0HYM2", value, p);
  const nfci = (value: number) => series("NFCI", value);
  const stress = (v: number, h: number, n: number) => computeStress([vix(v), hy(h), nfci(n)])!;

  it("지표의 절대 수준을 기준점에 견줘 점수를 매기고 4 : 4 : 2 로 합쳐요", () => {
    // VIX 20 → 40점, 하이일드 스프레드 3.5%p → 20점, NFCI 0 → 45점 → 0.4×40 + 0.4×20 + 0.2×45 = 33
    expect(stress(20, 3.5, 0)).toEqual({
      level: "normal",
      score: 33,
      components: {
        vix: 20,
        vixScore: 40,
        hyOas: 3.5,
        hyOasScore: 20,
        nfci: 0,
        nfciScore: 45,
        vixPercentile5y: 0.5,
        hyOasPercentile5y: 0.5,
      },
      note:
        "VIX 20 (40점), 하이일드 스프레드 3.5%p (20점), 금융여건지수 NFCI 0 (45점)을 합친 점수가 33점이어서 '보통' 단계예요." +
        " 지표의 절대 수준을 경험칙 기준에 견준 대략적인 요약이에요.",
    });
    // 기준점 사이는 직선으로 이어요: VIX 22.5 는 20(40점)과 25(55점)의 가운데 → 47.5점
    expect(stress(22.5, 3.5, 0).components.vixScore).toBe(47.5);
    expect(stress(20, 4.25, 0).components.hyOasScore).toBe(30);
    expect(stress(20, 3.5, 0.25).components.nfciScore).toBe(57.5);
  });

  it("3년 중 가장 넓은 스프레드라도 절대 수준이 낮으면 불안하다고 보지 않아요", () => {
    // 2026-12-08 실제 값: VIX 21.67, 하이일드 스프레드 3.55%p (3년 백분위 93%), NFCI -0.407
    const s = computeStress([vix(21.67, 0.7455), hy(3.55, 0.9324), nfci(-0.407)])!;
    expect(s.level).toBe("normal");
    expect(s.score).toBeCloseTo(30.2, 1);
    expect(s.components.hyOasPercentile5y).toBe(0.9324); // 백분위는 참고용으로만 남겨요
  });

  it("과거 장면에 넣어 보면 단계가 상식과 맞아요", () => {
    expect(stress(11, 3.2, -0.75)).toMatchObject({ level: "calm" }); // 2017 년처럼 조용한 강세장
    expect(stress(17, 4.0, -0.4)).toMatchObject({ level: "normal" });
    expect(stress(28, 5.5, -0.1)).toMatchObject({ level: "elevated" }); // 보통의 조정
    expect(stress(40, 7.5, 0.1)).toMatchObject({ level: "high" }); // 2011·2018 년 급락
    expect(stress(82, 10.9, 0.3)).toMatchObject({ level: "extreme" }); // 2020 년 3월
    expect(stress(80, 20, 2.9)).toEqual(expect.objectContaining({ level: "extreme", score: 100 })); // 2008 년
    expect(stress(9, 2.4, -1)).toMatchObject({ level: "calm", score: 0 });
  });

  it("단계 경계: 25 미만 calm, 45 미만 normal, 60 미만 elevated, 80 미만 high, 그 이상 extreme", () => {
    // VIX 만 있으면 VIX 점수가 그대로 점수예요.
    const at = (v: number) => {
      const s = computeStress([vix(v)])!;
      return [s.score, s.level];
    };
    expect(at(12)).toEqual([0, "calm"]);
    expect(at(16)).toEqual([24, "calm"]);
    expect(at(16.25)).toEqual([25, "normal"]);
    expect(at(21)).toEqual([43, "normal"]);
    expect(at(22)).toEqual([46, "elevated"]);
    expect(at(26)).toEqual([58, "elevated"]);
    expect(at(27)).toEqual([61, "high"]);
    expect(at(36)).toEqual([79, "high"]);
    expect(at(40)).toEqual([85, "extreme"]);
    expect(at(90)).toEqual([100, "extreme"]);
  });

  it("못 받은 지표는 빼고 남은 비중으로 나눠요", () => {
    // 하이일드 20점(비중 0.4) + NFCI 57.5점(비중 0.2) → (8 + 11.5) ÷ 0.6 = 32.5
    expect(computeStress([hy(3.5), nfci(0.25)])).toMatchObject({
      level: "normal",
      score: 32.5,
      components: { vix: null, vixScore: null, vixPercentile5y: null, hyOas: 3.5, hyOasScore: 20, nfci: 0.25, nfciScore: 57.5 },
    });
    expect(computeStress([hy(3.5), nfci(0.25)])!.note).toContain("(VIX은(는) 받지 못해서 뺐어요)");
    expect(computeStress([vix(30)])).toMatchObject({ level: "high", score: 70, components: { hyOas: null, nfci: null } });
    expect(computeStress([vix(30)])!.note).toBe(
      "VIX 30 (70점)만으로 낸 점수가 70점이어서 '높은 불안' 단계예요. 지표의 절대 수준을 경험칙 기준에 견준 대략적인 요약이에요." +
        " (하이일드 스프레드·금융여건지수 NFCI은(는) 받지 못해서 뺐어요)",
    );
    // 백분위가 없어도 값만 있으면 계산해요
    expect(computeStress([vix(20, null), hy(3.5, null)])).toMatchObject({ score: 30, components: { vixPercentile5y: null } });
  });

  it("VIX 도 하이일드 스프레드도 없으면 null 이에요", () => {
    expect(computeStress([])).toBeNull();
    expect(computeStress([nfci(1.5), series("DGS10", 5, 0.9)])).toBeNull();
  });

  it("더 최근 날짜의 VIX 를 주면 그 값으로 매기고, FRED 값이 더 최근이거나 같으면 그대로 둬요", () => {
    const fred = [{ ...vix(21.67, 0.7455), asOf: "2026-12-04" }, hy(3.55), nfci(-0.407)];
    const base = computeStress(fred)!;
    // 2026-12-08 실제 상황: FRED 는 12-04 값(21.67), CBOE 는 12-07 값(23.26)
    const fresher = computeStress(fred, { value: 23.26, asOf: "2026-12-07" })!;
    expect(fresher.components).toMatchObject({ vix: 23.26, vixPercentile5y: null, hyOas: 3.55 });
    expect(fresher.components.vixScore).toBeCloseTo(49.8, 1); // 20(40점)과 25(55점) 사이
    expect(fresher.score).toBeGreaterThan(base.score);
    expect(fresher.note).toContain("VIX 23.26 (50점)");
    // 같은 날이거나 더 예전 값이면 FRED 값을 그대로 써요. 값이 이상해도요
    expect(computeStress(fred, { value: 99, asOf: "2026-12-04" })).toEqual(base);
    expect(computeStress(fred, { value: 99, asOf: "2026-12-01" })).toEqual(base);
    expect(computeStress(fred, { value: Number.NaN, asOf: "2026-12-07" })).toEqual(base);
    expect(computeStress(fred, null)).toEqual(base);
    // FRED 에서 VIX 를 못 받았으면 CBOE 값으로 채워요
    expect(computeStress([hy(3.5), nfci(0)], { value: 20, asOf: "2026-12-07" })).toMatchObject({ score: 33, components: { vix: 20 } });
    expect(computeStress([hy(3.5), nfci(0)], { value: 20, asOf: "2026-12-07" })!.note).not.toContain("받지 못해서");
    // withFresherVix 는 긴장도만 바꾸고 지표 목록은 그대로 둬요
    const snap = { asOf: "2026-12-07", series: fred, stress: base, issues: [] };
    expect(withFresherVix(snap, { value: 23.26, asOf: "2026-12-07" })).toEqual({ ...snap, stress: fresher });
    expect(withFresherVix(snap, null)).toBe(snap);
  });
});

// ── FRED 클라이언트 ─────────────────────────────────────

describe("FRED 클라이언트", () => {
  it("키가 없으면 CSV 주소로 17개 지표를 받아 요약하고, 지표마다 캐시에 저장해요", async () => {
    const cacheDir = await tempCacheDir();
    const { fetchImpl, requests } = fakeFred();
    const snap = await snapshotWith(fetchImpl, { cacheDir });

    expect(requests).toHaveLength(17);
    expect(requests[0]).toBe("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=2020-01-01");
    expect(requests.some((u) => u.includes("api_key") || u.includes("api.stlouisfed.org"))).toBe(false);

    expect(snap.issues).toEqual([]);
    expect(snap.series.map((s) => s.id)).toEqual(IDS);
    expect(snap.asOf).toBe("2026-12-07"); // 가장 늦은 관측일 (T10Y2Y)
    expect(pick(snap.series, "DGS10")).toMatchObject({
      label: "미국 10년물 국채 금리",
      unit: "%",
      asOf: "2026-12-04",
      value: 2.5,
      change1m: 1,
      change3m: null,
      change1y: null,
      percentile5y: 0.5,
    });
    expect(pick(snap.series, "ICSA")).toMatchObject({ unit: "천 건", value: 181, asOf: "2026-11-28" });
    expect(pick(snap.series, "CPIAUCSL")).toMatchObject({ value: 329.6, yoy: 0.03 });
    // VIX 20 → 40점, 하이일드 스프레드 3.5%p → 20점, NFCI 0.25 → 57.5점 → 16 + 8 + 11.5 = 35.5
    expect(snap.stress).toMatchObject({
      level: "normal",
      score: 35.5,
      components: { vixPercentile5y: 0.75, hyOasPercentile5y: 0.25, nfci: 0.25, vix: 20, hyOas: 3.5 },
    });

    for (const id of IDS) expect(existsSync(join(cacheDir, `macro-${id}.json`))).toBe(true);
    expect(JSON.parse(await readFile(join(cacheDir, "macro-DGS10.json"), "utf8"))).toEqual({
      fetchedAt: NOW.getTime(),
      observations: [o("2026-11-04", 1.5), o("2026-12-04", 2.5)],
    });
  });

  it("키가 있으면 공식 API 로 받아요 (주소에 api_key). 결과는 CSV 로 받았을 때와 같아요", async () => {
    const key = "0123456789abcdef0123456789abcdef";
    const { fetchImpl, requests } = fakeFred();
    const snap = await snapshotWith(fetchImpl, { apiKey: key });

    expect(requests).toHaveLength(17);
    expect(requests[0]).toBe(
      "https://api.stlouisfed.org/fred/series/observations" +
        `?series_id=DGS10&api_key=${key}&file_type=json&observation_start=2020-01-01`,
    );
    expect(requests.every((u) => u.startsWith("https://api.stlouisfed.org/") && u.includes(`api_key=${key}`))).toBe(true);
    expect(snap.issues).toEqual([]);
    expect(snap.series).toHaveLength(17);

    expect(snap).toEqual(await snapshotWith(fakeFred().fetchImpl));
  });

  it("키가 빈칸이면 없는 것으로 봐요", async () => {
    const { fetchImpl, requests } = fakeFred();
    await snapshotWith(fetchImpl, { apiKey: "  " });
    expect(requests).toHaveLength(17);
    expect(requests.every((u) => u.startsWith("https://fred.stlouisfed.org/graph/fredgraph.csv?"))).toBe(true);
  });

  it("지표 하나가 실패해도 던지지 않고 issues 에 적은 뒤 나머지를 계속 받아요", async () => {
    const { fetchImpl, requests } = fakeFred({
      DGS2: () => new Response("<html>잠시 후 다시 시도하세요</html>", { status: 200 }),
      UNRATE: () => status(500, "oops"),
      SAHMREALTIME: () => status(404, "<!DOCTYPE html><title>Error - St. Louis Fed</title>"),
    });
    const snap = await snapshotWith(fetchImpl);

    expect(requests).toHaveLength(17);
    expect(snap.series.map((s) => s.id)).toEqual(IDS.filter((id) => !["DGS2", "UNRATE", "SAHMREALTIME"].includes(id)));
    expect(snap.issues).toEqual([
      "DGS2 미국 2년물 국채 금리: FRED 응답에 관측값이 없어요",
      "UNRATE 실업률: FRED 요청 실패 (HTTP 500)",
      "SAHMREALTIME 삼의 법칙 침체 지표 (0.5 이상이면 침체 신호): FRED 에 없는 지표예요 (HTTP 404)",
    ]);
    expect(snap.stress?.level).toBe("normal");
  });

  it("불안 점수에 쓰는 지표가 빠지면 남은 것으로 계산하고, 둘 다 빠지면 null 이에요", async () => {
    const noVix = await snapshotWith(fakeFred({ VIXCLS: () => status(500) }).fetchImpl);
    expect(noVix.stress).toMatchObject({
      score: 32.5, // 하이일드 스프레드 20점(비중 0.4) + NFCI 57.5점(비중 0.2) → 19.5 ÷ 0.6
      level: "normal",
      components: { vixPercentile5y: null, vix: null, hyOasPercentile5y: 0.25 },
    });

    const neither = await snapshotWith(fakeFred({ VIXCLS: () => status(500), BAMLH0A0HYM2: () => status(500) }).fetchImpl);
    expect(neither.stress).toBeNull();
    expect(neither.series).toHaveLength(15);
  });

  it("모든 지표가 실패하면 series 는 비고 issues 만 남아요", async () => {
    const snap = await snapshotWith(fakeFred({ "*": () => status(429) }).fetchImpl);
    expect(snap.series).toEqual([]);
    expect(snap.stress).toBeNull();
    expect(snap.asOf).toBe("2026-12-08");
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues[0]).toBe("DGS10 미국 10년물 국채 금리: FRED 요청 한도를 넘었어요 (HTTP 429). 다음 실행 때 다시 받아요");
  });

  it("키 없이 받는 길이 막히면(403) FRED_API_KEY 를 넣어 보라고 알려요", async () => {
    const snap = await snapshotWith(fakeFred({ "*": () => status(403, "Access Denied") }).fetchImpl);
    expect(snap.series).toEqual([]);
    expect(snap.issues[0]).toContain("HTTP 403");
    expect(snap.issues[0]).toContain("FRED_API_KEY");
  });

  it("12시간 안에는 캐시를 쓰고 다시 받지 않아요", async () => {
    const cacheDir = await tempCacheDir();
    const { fetchImpl, requests } = fakeFred();
    const first = await snapshotWith(fetchImpl, { cacheDir });
    expect(requests).toHaveLength(17);

    const again = await snapshotWith(fetchImpl, { cacheDir, now: hoursLater(11) });
    expect(requests).toHaveLength(17); // 캐시에서 읽어요
    expect(again).toEqual(first);

    await snapshotWith(fetchImpl, { cacheDir, now: hoursLater(13) });
    expect(requests).toHaveLength(34); // 12시간이 지나면 새로 받아요
  });

  it("받은 시각이 지금보다 미래인 캐시는 믿지 않고 새로 받아요", async () => {
    const cacheDir = await tempCacheDir();
    const { fetchImpl, requests } = fakeFred();
    await snapshotWith(fetchImpl, { cacheDir });
    await snapshotWith(fetchImpl, { cacheDir, now: hoursLater(-1) });
    expect(requests).toHaveLength(34);
  });

  it("새로 받다가 실패하면 예전에 받아 둔 자료를 쓰고 issues 에 알려요", async () => {
    const cacheDir = await tempCacheDir();
    const first = await snapshotWith(fakeFred().fetchImpl, { cacheDir });

    const down = fakeFred({ "*": () => status(503) });
    const snap = await snapshotWith(down.fetchImpl, { cacheDir, now: hoursLater(13) });

    expect(down.requests).toHaveLength(17);
    expect(snap.series).toEqual(first.series);
    expect(snap.stress).toEqual(first.stress);
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues[0]).toBe(
      "DGS10 미국 10년물 국채 금리: 새로 받지 못해서 2026-12-08 09:00 에 받아 둔 자료를 썼어요 (FRED 요청 실패 (HTTP 503))",
    );
    // 실패한 뒤에도 캐시는 예전 그대로라, 다음 실행 때 다시 받아 봐요
    const cached = JSON.parse(await readFile(join(cacheDir, "macro-DGS10.json"), "utf8")) as { fetchedAt: number };
    expect(cached.fetchedAt).toBe(NOW.getTime());
  });

  it("일부만 실패하면 그 지표만 예전 자료로 대신해요", async () => {
    const cacheDir = await tempCacheDir();
    await snapshotWith(fakeFred().fetchImpl, { cacheDir });
    const snap = await snapshotWith(fakeFred({ VIXCLS: () => status(500) }).fetchImpl, { cacheDir, now: hoursLater(24) });
    expect(snap.series).toHaveLength(17);
    expect(snap.issues).toEqual([
      "VIXCLS VIX 변동성 지수: 새로 받지 못해서 2026-12-08 09:00 에 받아 둔 자료를 썼어요 (FRED 요청 실패 (HTTP 500))",
    ]);
  });

  it("깨진 캐시 파일은 무시하고 새로 받아요", async () => {
    const cacheDir = await tempCacheDir();
    await writeFile(join(cacheDir, "macro-DGS10.json"), "{ 깨진 파일");
    await writeFile(join(cacheDir, "macro-DGS2.json"), JSON.stringify({ fetchedAt: NOW.getTime(), observations: "엉뚱한 모양" }));
    const { fetchImpl, requests } = fakeFred();
    const snap = await snapshotWith(fetchImpl, { cacheDir });
    expect(requests).toHaveLength(17);
    expect(snap.issues).toEqual([]);
    expect(snap.series).toHaveLength(17);
    const rewritten = JSON.parse(await readFile(join(cacheDir, "macro-DGS10.json"), "utf8")) as { fetchedAt: number };
    expect(rewritten.fetchedAt).toBe(NOW.getTime());
  });

  it("캐시에 저장하지 못해도 받은 자료는 써요", async () => {
    const dir = await tempCacheDir();
    await writeFile(join(dir, "file"), "폴더가 아니에요");
    const snap = await snapshotWith(fakeFred().fetchImpl, { cacheDir: join(dir, "file", "cache") });
    expect(snap.series).toHaveLength(17);
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues[0]).toContain("DGS10 미국 10년물 국채 금리: 받은 자료를 캐시에 저장하지 못했어요");
  });

  it("키가 거절되면 키 없이 받는 길로 바꾸고 FRED_API_KEY 를 확인하라고 알려요", async () => {
    const key = "ffffffffffffffffffffffffffffffff";
    // 2026-12-08 에 등록되지 않은 키로 물었을 때 실제로 온 응답이에요 (HTTP 400)
    const rejected = {
      error_code: 400,
      error_message:
        "Bad Request.  The value for variable api_key is not registered.  " +
        "Read https://fred.stlouisfed.org/docs/api/api_key.html for more information.",
    };
    const { fetchImpl, requests } = fakeFred({
      "*": (u) => (u.host === "api.stlouisfed.org" ? jsonResponse(rejected, 400) : csvResponse(u.searchParams.get("id") ?? "")),
    });
    const client = await clientFor(fetchImpl, { apiKey: key });
    const snap = await client.snapshot(NOW);

    // 처음 한 번만 API 에 묻고, 그 뒤로는 전부 CSV 로 받아요
    expect(requests.filter((u) => u.includes("api_key"))).toHaveLength(1);
    expect(requests).toHaveLength(18);
    expect(snap.series).toHaveLength(17);
    expect(snap.issues).toEqual([
      "FRED 가 API 키를 받아 주지 않았어요 (HTTP 400). 이번에는 키 없이 받는 길로 받았어요. .env 의 FRED_API_KEY 를 확인해 주세요",
    ]);

    // 같은 클라이언트는 다음에도 키 없이 받고, 키 문제를 계속 알려요
    const next = await client.snapshot(hoursLater(13));
    expect(requests.filter((u) => u.includes("api_key"))).toHaveLength(1);
    expect(requests).toHaveLength(35);
    expect(next.issues).toHaveLength(1);
    expect(next.issues[0]).toContain("FRED_API_KEY");
  });

  it("API 가 없는 지표라고 하면 그 지표만 실패해요 (CSV 로 다시 묻지 않아요)", async () => {
    // FRED 문서에 나온 오류 형식이에요 (키가 없어서 실제 응답으로 확인하지는 못했어요)
    const missing = { error_code: 400, error_message: "Bad Request.  The series does not exist." };
    const { fetchImpl, requests } = fakeFred({ DFII10: () => jsonResponse(missing, 400) });
    const snap = await snapshotWith(fetchImpl, { apiKey: "k" });
    expect(requests).toHaveLength(17);
    expect(snap.series).toHaveLength(16);
    expect(snap.issues).toEqual(["DFII10 미국 10년물 실질 금리 (물가연동채): FRED 에 없는 지표예요 (HTTP 400)"]);
  });

  it("연결이 연달아 두 번 안 되면 남은 지표는 기다리지 않고 건너뛰어요", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      const cause = Object.assign(new Error("getaddrinfo ENOTFOUND fred.stlouisfed.org"), { code: "ENOTFOUND" });
      throw new TypeError("fetch failed", { cause });
    }) as typeof fetch;
    const client = await clientFor(fetchImpl);
    const snap = await client.snapshot(NOW);

    expect(calls).toBe(2);
    expect(snap.series).toEqual([]);
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues[0]).toBe("DGS10 미국 10년물 국채 금리: FRED 에 연결하지 못했어요 (fetch failed: ENOTFOUND)");
    expect(snap.issues[1]).toBe("DGS2 미국 2년물 국채 금리: FRED 에 연결하지 못했어요 (fetch failed: ENOTFOUND)");
    expect(snap.issues[2]).toBe(
      "T10Y2Y 장단기 금리차 10년물 − 2년물 (음수면 역전): FRED 에 연결이 안 돼서 건너뛰었어요 (fetch failed: ENOTFOUND)",
    );

    // 다음 snapshot 에서는 다시 시도해요
    await client.snapshot(NOW);
    expect(calls).toBe(4);
  });

  it("연결이 안 될 때도 받아 둔 자료가 있으면 그걸 써요", async () => {
    const cacheDir = await tempCacheDir();
    const first = await snapshotWith(fakeFred().fetchImpl, { cacheDir });
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const snap = await snapshotWith(fetchImpl, { cacheDir, now: hoursLater(13) });
    expect(snap.series).toEqual(first.series);
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues[16]).toContain("2026-12-08 09:00 에 받아 둔 자료를 썼어요 (FRED 에 연결이 안 돼서 건너뛰었어요 (fetch failed))");
  });

  it("한 번 시간 초과가 났다가 다시 되면 계속 받아요", async () => {
    const ok = fakeFred();
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (++calls === 1) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return ok.fetchImpl(input, init);
    }) as typeof fetch;
    const snap = await snapshotWith(fetchImpl);
    expect(snap.series).toHaveLength(16);
    expect(snap.issues).toEqual(["DGS10 미국 10년물 국채 금리: FRED 에 연결하지 못했어요 (20초 안에 응답이 없었어요)"]);
  });

  it("오류 메시지에 API 키가 섞여 나가지 않아요", async () => {
    const key = "0123456789abcdef0123456789abcdef";
    const fetchImpl = (async (input: string | URL | Request) => {
      throw new Error(`request to ${String(input)} failed`);
    }) as typeof fetch;
    const snap = await snapshotWith(fetchImpl, { apiKey: key });
    expect(snap.issues).toHaveLength(17);
    expect(snap.issues.join("\n")).not.toContain(key);
    expect(snap.issues[0]).toContain("api_key=***");
  });

  it("요청과 요청 사이를 300ms 띄워요", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const waits: number[] = [];
    const { fetchImpl, requests } = fakeFred();
    const client = new FredClient({
      cacheDir: await tempCacheDir(),
      fetchImpl,
      // 기다린 만큼 시계를 앞으로 돌려요
      sleepImpl: async (ms) => {
        waits.push(ms);
        vi.setSystemTime(Date.now() + ms);
      },
    });
    await client.snapshot(NOW);
    expect(requests).toHaveLength(17);
    expect(waits).toEqual(Array.from({ length: 16 }, () => 300));
  });
});
