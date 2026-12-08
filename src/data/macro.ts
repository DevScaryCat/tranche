// 미국 세인트루이스 연준의 FRED(Federal Reserve Economic Data)에서 금리·수익률 곡선·신용 스프레드·변동성·
// 물가·고용·금융여건 지표를 받아, AI 가 한눈에 볼 거시 요약과 "시장이 얼마나 불안한지" 점수를 만든다.
//
// 받는 길은 두 가지다.
//  1) 키 없이 받는 CSV: https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=2020-01-01
//     2026-12-08 확인: curl 과 Node 의 기본 User-Agent 그대로 HTTP 200 이다 (헤더를 따로 붙이지 않아도 된다).
//     첫 줄은 "observation_date,DGS10" 이고, 빠진 값은 "." 이 아니라 빈칸("2025-10-01,")으로 온다.
//     없는 지표를 물으면 HTTP 404 다.
//  2) 공식 API (무료 키, .env 의 FRED_API_KEY): https://fred.stlouisfed.org/docs/api/fred/series_observations.html
//     응답은 { observations: [{ date, value }] } 이고 빠진 값은 "." 이다. 키가 틀리면 HTTP 400 과 함께
//     "… api_key …" 라는 error_message 가 온다. 키는 주소(api_key=)로만 보낼 수 있어서, 오류 메시지에
//     주소나 키가 섞여 나가지 않게 한다.
//
// ICE BofA 회사채 스프레드(BAMLH0A0HYM2, BAMLC0A0CM)는 2026-04 부터 FRED 가 최근 3년치만 준다.
// 그래서 이 둘의 percentile5y 는 실제로는 3년 백분위이고, MacroSeries.note 에 그렇게 적어 둔다.
// 3년 안에서의 위치는 긴 역사에 견주면 뜻이 크게 달라진다 (3년 중 가장 넓은 스프레드도 역사적으로는 좁을 수 있다).
// 그래서 "시장이 얼마나 불안한지" 점수는 백분위가 아니라 지표의 절대 수준으로 매긴다 (computeStress).

import { join } from "node:path";
import { errorMessage, isoDate, kstDateTime, num, readJson, roundTo, sleep as realSleep, writeJsonAtomic } from "../util";

const CSV_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv";
const API_URL = "https://api.stlouisfed.org/fred/series/observations";
/** 요청과 요청 사이에 두는 최소 간격 */
const MIN_GAP_MS = 300;
const TIMEOUT_MS = 20_000;
/** 지표마다 받아 둔 자료를 다시 쓰는 시간 */
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
/** 5년 백분위와 1년 전 비교에 넉넉하도록, 6년 전 1월 1일 자료부터 받는다. */
const HISTORY_YEARS = 6;
const PERCENTILE_YEARS = 5;
/** 받은 자료가 이보다 짧으면 "백분위가 5년 기준이 아니다" 라고 note 에 적는다. */
const MIN_HISTORY_YEARS = 4.5;
/** "약 N일 전" 값으로 쓸 관측값이 기준일에서 이보다 멀면 쓰지 않는다. */
const MAX_DRIFT_DAYS = 7;
/** 전년 대비 상승률: 1년 전 달의 값이 없을 때, 기준일에서 이 안에 있는 가장 가까운 달과 견줘 1년 기준으로 환산한다. */
const YOY_NEIGHBOR_DAYS = 45;
/** 연결 자체가 연달아 이만큼 실패하면 남은 지표는 기다리지 않고 건너뛴다 (지표 17개 × 20초를 기다리지 않게). */
const MAX_CONNECT_FAILURES = 2;

export interface Observation {
  date: string; // YYYY-MM-DD
  value: number;
}

export interface MacroSeries {
  id: string; // FRED 지표 ID
  label: string;
  unit: string; // "%", "%p", "지수", "천 건"
  /** 가장 최근 관측일 */
  asOf: string;
  value: number;
  /** 약 1개월(30일)·3개월(91일)·1년(365일) 전 값과의 차이 (지표 단위 그대로). 비교할 값이 없으면 null */
  change1m: number | null;
  change3m: number | null;
  change1y: number | null;
  /**
   * 최근 5년 관측값 가운데 최신 값보다 낮은 것의 비율 (0~1). 자료가 5년보다 짧으면 있는 만큼으로 계산하고 note 에 적는다.
   * 물가 지수(yoy 가 있는 지표)는 지수 수준이 늘 오르기만 해서, 수준이 아니라 전년 대비 상승률의 위치다.
   */
  percentile5y: number | null;
  /**
   * 물가 지수(CPIAUCSL, PCEPILFE)만: 전년 대비 상승률 (0.031 = 3.1%).
   * 1년 전 달의 값이 발표되지 않았으면 가장 가까운 달과 견줘 1년 기준으로 환산하고 note 에 적는다. 그것도 없으면 null
   */
  yoy?: number | null;
  /** 물가 지수만: 전년 대비 상승률이 약 1개월·1년 전보다 얼마나 달라졌는지 (0.003 = +0.3%p). 비교할 값이 없으면 null */
  yoyChange1m?: number | null;
  yoyChange1y?: number | null;
  /** 숫자를 읽을 때 알아야 할 점이 있을 때만 있다 (예: 자료가 3년치뿐이라 백분위가 3년 기준) */
  note?: string;
}

export interface MarketStress {
  level: "calm" | "normal" | "elevated" | "high" | "extreme";
  /** 0(평온) ~ 100(극심한 불안). 지표의 절대 수준을 기준점에 견줘 매긴 대략적인 요약 */
  score: number;
  components: {
    /** 지표 값과, 그 값을 0~100 으로 옮긴 점수. 지표를 못 받았으면 둘 다 null */
    vix: number | null;
    vixScore: number | null;
    hyOas: number | null;
    hyOasScore: number | null;
    nfci: number | null;
    nfciScore: number | null;
    /** 참고용: 최근 5년(하이일드 스프레드는 3년) 안에서의 위치. 점수에는 쓰지 않는다 */
    vixPercentile5y: number | null;
    hyOasPercentile5y: number | null;
  };
  /** 왜 이 단계인지 한 문장으로 */
  note: string;
}

export interface MacroSnapshot {
  /** 담긴 지표들의 최근 관측일 가운데 가장 늦은 날. 지표를 하나도 못 받았으면 요청한 날(UTC) */
  asOf: string;
  series: MacroSeries[];
  stress: MarketStress | null;
  /**
   * 받지 못했거나 예전 자료로 대신한 지표 (AI 가 빈 자료를 '문제 없음'으로 오해하지 않게 알려준다).
   * 키가 거절됐거나 캐시에 저장하지 못한 것도 여기에 적는다. 다 잘 받았으면 비어 있다.
   */
  issues: string[];
}

export interface FredClientOptions {
  /** FRED 무료 API 키. 없으면 키 없이 받는 CSV 주소를 쓴다. */
  apiKey?: string;
  cacheDir: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface SeriesDef {
  id: string;
  label: string;
  unit: string;
  /** FRED 값을 이 수로 나눠서 unit 에 맞춘다 (ICSA: 건 → 천 건) */
  divisor?: number;
  /** 지수 수준으로 나오는 물가 지표라 전년 대비 상승률(yoy)도 계산한다 */
  yoy?: boolean;
}

/** snapshot 에 담는 지표 (이 순서대로 나온다). 2026-12-08 에 17개 모두 FRED 에서 받아지는 것을 확인했다. */
const SERIES: SeriesDef[] = [
  { id: "DGS10", label: "미국 10년물 국채 금리", unit: "%" },
  { id: "DGS2", label: "미국 2년물 국채 금리", unit: "%" },
  { id: "T10Y2Y", label: "장단기 금리차 10년물 − 2년물 (음수면 역전)", unit: "%p" },
  { id: "T10Y3M", label: "장단기 금리차 10년물 − 3개월물 (음수면 역전)", unit: "%p" },
  { id: "DFF", label: "연방기금 실효금리", unit: "%" },
  { id: "BAMLH0A0HYM2", label: "하이일드 회사채 스프레드 (OAS)", unit: "%p" },
  { id: "BAMLC0A0CM", label: "투자등급 회사채 스프레드 (OAS)", unit: "%p" },
  { id: "VIXCLS", label: "VIX 변동성 지수", unit: "지수" },
  { id: "DTWEXBGS", label: "달러 지수 (연준 광의 무역가중)", unit: "지수" },
  { id: "CPIAUCSL", label: "소비자물가지수 (CPI)", unit: "지수", yoy: true },
  { id: "PCEPILFE", label: "근원 PCE 물가지수", unit: "지수", yoy: true },
  { id: "UNRATE", label: "실업률", unit: "%" },
  { id: "ICSA", label: "주간 신규 실업수당 청구", unit: "천 건", divisor: 1000 },
  { id: "NFCI", label: "시카고 연은 금융여건지수 NFCI (0보다 높으면 평균보다 긴축)", unit: "지수" },
  { id: "T10YIE", label: "10년 기대 인플레이션 (BEI)", unit: "%" },
  { id: "DFII10", label: "미국 10년물 실질 금리 (물가연동채)", unit: "%" },
  { id: "SAHMREALTIME", label: "삼의 법칙 침체 지표 (0.5 이상이면 침체 신호)", unit: "%p" },
];
const SERIES_BY_ID = new Map(SERIES.map((s) => [s.id, s]));

const VIX_ID = "VIXCLS";
const HY_OAS_ID = "BAMLH0A0HYM2";
const NFCI_ID = "NFCI";

// ── 응답 읽기 (테스트하기 쉽게 따로 뺐다) ──────────────

/** 키 없이 받는 CSV: 첫 줄은 제목, 그 뒤로 "날짜,값". 빠진 값("." 또는 빈칸)은 건너뛴다. */
export function parseFredCsv(text: string): Observation[] {
  const rows: Observation[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [date = "", raw] = line.split(",");
    const value = fredValue(raw);
    if (value !== null) rows.push({ date: date.trim(), value });
  }
  return tidy(rows);
}

/** 공식 API 응답: { observations: [{ date, value }] }. 빠진 값은 "." 이다. */
export function parseFredJson(body: unknown): Observation[] {
  const list = (body as { observations?: unknown } | null | undefined)?.observations;
  if (!Array.isArray(list)) return [];
  const rows: unknown[] = [];
  for (const item of list) {
    const row = (item ?? {}) as { date?: unknown; value?: unknown };
    const value = fredValue(row.value);
    if (value !== null) rows.push({ date: row.date, value });
  }
  return tidy(rows);
}

function fredValue(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s === "" || s === ".") return null;
  const n = num(s, Number.NaN);
  return Number.isFinite(n) ? n : null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** 날짜와 값이 멀쩡한 것만 남겨 날짜순으로 놓는다. 같은 날짜가 겹치면 뒤에 온 값을 쓴다. */
function tidy(rows: readonly unknown[]): Observation[] {
  const byDate = new Map<string, number>();
  for (const row of rows) {
    const { date, value } = (row ?? {}) as { date?: unknown; value?: unknown };
    if (typeof date !== "string" || !ISO_DAY.test(date) || Number.isNaN(dayMs(date))) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    byDate.set(date, value);
  }
  return [...byDate].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, value]) => ({ date, value }));
}

// ── 지표 하나 요약 ──────────────────────────────────────

/** 관측값 목록을 최신 값·변화·백분위로 줄인다. 쓸 수 있는 관측값이 없으면 null. */
export function summarizeSeries(id: string, obs: Observation[]): MacroSeries | null {
  const def = SERIES_BY_ID.get(id);
  const rows = tidy(obs);
  const first = rows[0];
  const latest = rows.at(-1);
  if (!first || !latest) return null;
  const divisor = def?.divisor ?? 1;

  const change = (daysBack: number): number | null => {
    const past = valueAround(rows, latest, daysBack);
    return past === null ? null : roundTo((latest.value - past) / divisor, 4);
  };

  // 최신 관측일에서 5년 전 같은 날 이후의 관측값 (날짜가 YYYY-MM-DD 라 글자 비교로 충분하다)
  const cutoff = `${Number(latest.date.slice(0, 4)) - PERCENTILE_YEARS}${latest.date.slice(4)}`;
  const recent = rows.filter((o) => o.date > cutoff);
  const below = recent.filter((o) => o.value < latest.value).length;
  const percentile5y = recent.length >= 2 ? roundTo(below / recent.length, 4) : null;

  const summary: MacroSeries = {
    id,
    label: def?.label ?? id,
    unit: def?.unit ?? "",
    asOf: latest.date,
    value: roundTo(latest.value / divisor, 4),
    change1m: change(30),
    change3m: change(91),
    change1y: change(365),
    percentile5y,
  };

  const notes: string[] = [];
  let years = (dayMs(latest.date) - dayMs(first.date)) / (365.25 * DAY_MS);
  if (def?.yoy) {
    const now = yoyAt(rows, latest);
    summary.yoy = now ? roundTo(now.rate, 4) : null;
    // 지수 수준의 위치는 뜻이 없어서(늘 최고치 근처), 상승률의 위치로 바꾼다. 상승률은 자료의 첫 1년에는 없다.
    const rates = recent.map((o) => yoyAt(rows, o)?.rate).filter((r): r is number => r !== undefined);
    summary.percentile5y = now && rates.length >= 2 ? roundTo(rates.filter((r) => r < now.rate).length / rates.length, 4) : null;
    years -= 1;
    const versus = (daysBack: number): number | null => {
      const past = observationAround(rows, latest, daysBack);
      const then = past ? yoyAt(rows, past) : null;
      return now && then ? roundTo(now.rate - then.rate, 4) : null;
    };
    summary.yoyChange1m = versus(30);
    summary.yoyChange1y = versus(365);
    if (!now) notes.push("1년 전 값이 없어서 전년 대비 상승률을 계산하지 못했어요");
    else if (now.basis) {
      notes.push(
        `1년 전 달의 값이 발표되지 않아 ${now.basis} 값과 견줘 1년 기준으로 환산한 상승률이에요 (공식 전년 대비 수치와 조금 다를 수 있어요)`,
      );
    }
  }
  if (summary.percentile5y !== null && years < MIN_HISTORY_YEARS) {
    notes.unshift(`자료가 약 ${Math.max(0, years).toFixed(1)}년치뿐이라 백분위는 5년이 아니라 그 기간 기준이에요`);
  }
  if (notes.length > 0) summary.note = notes.join(". ");
  return summary;
}

/**
 * 관측값 하나의 전년 대비 상승률. 1년 전 달의 값이 있으면 그대로 견준다.
 * 없으면(2025년 10월 CPI 처럼 발표가 빠진 달) 기준일 앞뒤 45일 안의 가장 가까운 달과 견준 뒤,
 * 그 사이 날수에 맞춰 1년 기준으로 환산하고 어느 달과 견줬는지(basis)를 함께 돌려준다.
 */
function yoyAt(rows: Observation[], at: Observation): { rate: number; basis?: string } | null {
  const yearAgo = observationAround(rows, at, 365);
  if (yearAgo) return yearAgo.value > 0 ? { rate: at.value / yearAgo.value - 1 } : null;
  const target = isoDate(new Date(dayMs(at.date) - 365 * DAY_MS));
  let nearest: Observation | null = null;
  let nearestGap = YOY_NEIGHBOR_DAYS + 1;
  for (const o of rows) {
    if (o.date >= at.date) break;
    const gap = Math.abs(daysBetween(o.date, target));
    if (gap < nearestGap) [nearest, nearestGap] = [o, gap];
  }
  if (!nearest || nearest.value <= 0 || at.value <= 0) return null;
  const days = daysBetween(nearest.date, at.date);
  return { rate: (at.value / nearest.value) ** (365 / days) - 1, basis: nearest.date };
}

/**
 * "약 N일 전" 값: 기준일(최신 관측일 − N일)이나 그 전의 가장 가까운 관측값.
 * 일간·주간 자료는 늘 이걸로 정해진다 (휴일·주말이면 그 전 영업일).
 * 다만 그 관측값이 기준일에서 7일 넘게 떨어져 있으면 비교 기간이 달라져 버린다. 월간 자료가 그렇다:
 * 3월 1일의 30일 전은 1월 30일이라 2월이 아니라 1월 값이 잡히고, 2025년 10월처럼 발표가 빠진 달이
 * 기준일이면 13개월 전 값이 잡힌다. 그럴 땐 기준일 바로 뒤 7일 안의 관측값을 쓰고, 그것도 없으면 null 이다.
 */
function valueAround(rows: Observation[], latest: Observation, daysBack: number): number | null {
  return observationAround(rows, latest, daysBack)?.value ?? null;
}

function observationAround(rows: Observation[], latest: Observation, daysBack: number): Observation | null {
  const target = isoDate(new Date(dayMs(latest.date) - daysBack * DAY_MS));
  const before = rows.findLast((o) => o.date <= target);
  if (before && daysBetween(before.date, target) <= MAX_DRIFT_DAYS) return before;
  const after = rows.find((o) => o.date > target);
  if (after && after.date < latest.date && daysBetween(target, after.date) <= MAX_DRIFT_DAYS) return after;
  return null;
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function daysBetween(from: string, to: string): number {
  return Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
}

// ── 시장 불안 점수 ──────────────────────────────────────

const LEVEL_LABELS: Record<MarketStress["level"], string> = {
  calm: "평온",
  normal: "보통",
  elevated: "경계",
  high: "높은 불안",
  extreme: "극심한 불안",
};

/** [지표 값, 점수] 기준점. 사이는 직선으로 잇고, 양 끝 밖은 끝 점수로 자른다. */
type Anchors = readonly (readonly [number, number])[];
/**
 * 지표의 절대 수준을 0~100 점으로 옮기는 기준점. 통계에서 뽑은 값이 아니라 널리 쓰이는 경험칙이다.
 *   VIX: 장기 평균이 20 안팎, 30 을 넘으면 큰 불안, 40 을 넘으면 공황 (2008·2020 년에는 80 안팎)
 *   하이일드 스프레드(%p): 3.5 아래면 좁은 편, 장기 평균이 5 안팎, 8 을 넘으면 침체를 반영하는 수준, 10 을 넘으면 위기
 *   NFCI: 0 이 1971 년 이후 평균, 0 보다 높으면 평균보다 긴축 (2008 년에 3 안팎)
 */
const VIX_ANCHORS: Anchors = [[12, 0], [15, 20], [20, 40], [25, 55], [30, 70], [40, 85], [60, 100]];
const HY_OAS_ANCHORS: Anchors = [[2.5, 0], [3.5, 20], [5, 40], [6.5, 60], [8, 75], [10, 90], [15, 100]];
const NFCI_ANCHORS: Anchors = [[-0.7, 0], [-0.4, 20], [0, 45], [0.5, 70], [1, 85], [2, 100]];
/** 점수를 합칠 때의 비중 (VIX 4 : 하이일드 스프레드 4 : NFCI 2) */
const STRESS_WEIGHTS = { vix: 0.4, hyOas: 0.4, nfci: 0.2 };

function anchoredScore(value: number, anchors: Anchors): number {
  const first = anchors[0]!;
  const last = anchors.at(-1)!;
  if (value <= first[0]) return first[1];
  if (value >= last[0]) return last[1];
  for (let i = 1; i < anchors.length; i++) {
    const [x1, y1] = anchors[i]!;
    if (value <= x1) {
      const [x0, y0] = anchors[i - 1]!;
      return y0 + ((value - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return last[1];
}

/**
 * 시장이 얼마나 불안한지 0~100 점으로 나타낸다. 단순하고, 같은 입력이면 늘 같은 답이 나온다.
 *   지표별 점수 = VIX·하이일드 스프레드·금융여건지수(NFCI)의 지금 값을 위 기준점에 견줘 0~100 으로 옮긴 값
 *   점수        = 지표별 점수를 4 : 4 : 2 로 합친 값 (못 받은 지표는 빼고 남은 비중으로 나눈다. 소수 첫째 자리로 반올림)
 *   단계        = 점수가 25 미만 calm · 45 미만 normal · 60 미만 elevated · 80 미만 high · 그 이상 extreme
 * VIX 와 하이일드 스프레드를 둘 다 못 받았으면 null 이다 (NFCI 는 주간 자료라 혼자서는 쓰지 않는다).
 * 백분위를 쓰지 않는 이유: 하이일드 스프레드는 FRED 가 3년치만 줘서, 그 안에서의 위치로는 과거 위기와 견줄 수 없다.
 * FRED 의 VIX 는 하루 이틀 늦게 올라온다. 더 최근 날짜의 VIX(CBOE 에서 받은 값)를 fresherVix 로 주면 그 값으로 매긴다.
 */
export function computeStress(series: MacroSeries[], fresherVix?: { value: number; asOf: string } | null): MarketStress | null {
  const find = (id: string) => series.find((s) => s.id === id) ?? null;
  const fredVix = find(VIX_ID);
  const useFresher =
    !!fresherVix && Number.isFinite(fresherVix.value) && fresherVix.value > 0 && (!fredVix || fresherVix.asOf > fredVix.asOf);
  // 백분위는 FRED 값의 것이라, 다른 날의 값을 쓸 때는 비워 둔다.
  const vix = useFresher ? { value: roundTo(fresherVix.value, 2), percentile5y: null } : fredVix;
  const hy = find(HY_OAS_ID);
  const nfci = find(NFCI_ID);
  if (!vix && !hy) return null;

  const vixScore = vix ? anchoredScore(vix.value, VIX_ANCHORS) : null;
  const hyScore = hy ? anchoredScore(hy.value, HY_OAS_ANCHORS) : null;
  const nfciScore = nfci ? anchoredScore(nfci.value, NFCI_ANCHORS) : null;

  const parts: { weight: number; score: number; text: string }[] = [];
  if (vix && vixScore !== null) parts.push({ weight: STRESS_WEIGHTS.vix, score: vixScore, text: `VIX ${vix.value}` });
  if (hy && hyScore !== null) {
    parts.push({ weight: STRESS_WEIGHTS.hyOas, score: hyScore, text: `하이일드 스프레드 ${hy.value}${hy.unit}` });
  }
  if (nfci && nfciScore !== null) {
    parts.push({ weight: STRESS_WEIGHTS.nfci, score: nfciScore, text: `금융여건지수 NFCI ${nfci.value}` });
  }
  const totalWeight = parts.reduce((a, x) => a + x.weight, 0);
  const score = roundTo(parts.reduce((a, x) => a + x.weight * x.score, 0) / totalWeight, 1);
  const level: MarketStress["level"] =
    score < 25 ? "calm" : score < 45 ? "normal" : score < 60 ? "elevated" : score < 80 ? "high" : "extreme";

  const missing = [!vix ? "VIX" : null, !hy ? "하이일드 스프레드" : null, !nfci ? "금융여건지수 NFCI" : null].filter(
    (x): x is string => x !== null,
  );
  const basis = parts.map((x) => `${x.text} (${Math.round(x.score)}점)`).join(", ");
  return {
    level,
    score,
    components: {
      vix: vix?.value ?? null,
      vixScore: vixScore === null ? null : roundTo(vixScore, 1),
      hyOas: hy?.value ?? null,
      hyOasScore: hyScore === null ? null : roundTo(hyScore, 1),
      nfci: nfci?.value ?? null,
      nfciScore: nfciScore === null ? null : roundTo(nfciScore, 1),
      vixPercentile5y: vix?.percentile5y ?? null,
      hyOasPercentile5y: hy?.percentile5y ?? null,
    },
    note:
      `${basis}${parts.length > 1 ? "을 합친" : "만으로 낸"} 점수가 ${score}점이어서 '${LEVEL_LABELS[level]}' 단계예요.` +
      ` 지표의 절대 수준을 경험칙 기준에 견준 대략적인 요약이에요.` +
      (missing.length > 0 ? ` (${missing.join("·")}은(는) 받지 못해서 뺐어요)` : ""),
  };
}

// ── FRED 에서 받기 ──────────────────────────────────────

interface CacheFile {
  /** 받은 시각 (ms) */
  fetchedAt: number;
  observations: Observation[];
}

/** 같은 거시 요약에서 시장 긴장도만, 더 최근 날짜의 VIX 로 다시 매긴다 (FRED 의 VIX 가 더 최근이거나 같으면 그대로다). */
export function withFresherVix(snapshot: MacroSnapshot, vix: { value: number; asOf: string } | null): MacroSnapshot {
  if (!vix) return snapshot;
  return { ...snapshot, stress: computeStress(snapshot.series, vix) };
}

/** API 키가 거절됐을 때. 그 뒤로는 키 없이 받는 길을 쓴다. */
class KeyRejected extends Error {}

export class FredClient {
  private readonly apiKey: string | null;
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private lastAt = 0;
  /** 키가 거절된 사정. 한 번 거절되면 이 클라이언트는 계속 키 없이 받는다. */
  private keyProblem: string | null = null;
  /** 연결이 연달아 안 된 횟수와, 포기했을 때의 이유 (snapshot 마다 새로 센다) */
  private connectFailures = 0;
  private unreachable: string | null = null;

  constructor(opts: FredClientOptions) {
    this.apiKey = opts.apiKey?.trim() || null;
    this.cacheDir = opts.cacheDir;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleepImpl = opts.sleepImpl ?? realSleep;
  }

  /** 지표 하나가 실패해도 던지지 않는다. 실패한 지표는 issues 에 적고 나머지를 계속 받는다. */
  async snapshot(now: Date): Promise<MacroSnapshot> {
    this.connectFailures = 0;
    this.unreachable = null;
    const series: MacroSeries[] = [];
    const issues: string[] = [];
    for (const def of SERIES) {
      const name = `${def.id} ${def.label}`;
      try {
        const loaded = await this.load(def.id, now);
        if (loaded.warning) issues.push(`${name}: ${loaded.warning}`);
        const summary = summarizeSeries(def.id, loaded.observations);
        if (summary) series.push(summary);
        else issues.push(`${name}: 쓸 수 있는 관측값이 없어요`);
      } catch (err) {
        issues.push(`${name}: ${errorMessage(err)}`);
      }
    }
    if (this.keyProblem) issues.unshift(this.keyProblem);
    const asOf = series.reduce((max, s) => (s.asOf > max ? s.asOf : max), "") || isoDate(now);
    return { asOf, series, stress: computeStress(series), issues };
  }

  /** 12시간 안에 받아 둔 게 있으면 그걸 쓰고, 새로 받다가 실패하면 예전 자료라도 쓴다. */
  private async load(id: string, now: Date): Promise<{ observations: Observation[]; warning?: string }> {
    const path = join(this.cacheDir, `macro-${id}.json`);
    const cached = await readCache(path);
    // 받은 시각이 지금보다 미래인 캐시(시계가 틀렸던 때 저장된 것)는 믿지 않고 새로 받는다.
    const age = cached ? now.getTime() - cached.fetchedAt : Number.NaN;
    if (cached && age >= 0 && age < CACHE_TTL_MS) return { observations: cached.observations };

    let observations: Observation[];
    try {
      observations = await this.fetchSeries(id, now);
    } catch (err) {
      if (!cached) throw err;
      const when = kstDateTime(new Date(cached.fetchedAt));
      return { observations: cached.observations, warning: `새로 받지 못해서 ${when} 에 받아 둔 자료를 썼어요 (${errorMessage(err)})` };
    }
    try {
      await writeJsonAtomic(path, { fetchedAt: now.getTime(), observations } satisfies CacheFile);
    } catch (err) {
      return { observations, warning: `받은 자료를 캐시에 저장하지 못했어요 (${errorMessage(err)})` };
    }
    return { observations };
  }

  private async fetchSeries(id: string, now: Date): Promise<Observation[]> {
    const start = `${now.getUTCFullYear() - HISTORY_YEARS}-01-01`;
    let observations: Observation[] | null = null;
    if (this.apiKey && !this.keyProblem) {
      try {
        observations = await this.fetchApi(id, start, this.apiKey);
      } catch (err) {
        if (!(err instanceof KeyRejected)) throw err;
        this.keyProblem = `${err.message}. 이번에는 키 없이 받는 길로 받았어요. .env 의 FRED_API_KEY 를 확인해 주세요`;
      }
    }
    observations ??= await this.fetchCsv(id, start);
    if (observations.length === 0) throw new Error("FRED 응답에 관측값이 없어요");
    return observations;
  }

  private async fetchApi(id: string, start: string, apiKey: string): Promise<Observation[]> {
    const url = new URL(API_URL);
    url.searchParams.set("series_id", id);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("file_type", "json");
    url.searchParams.set("observation_start", start);
    const res = await this.get(url.toString());
    const body = safeJson(res.text);
    if (!res.ok) {
      const detail = String((body as { error_message?: unknown } | null)?.error_message ?? "");
      if (/api_key/i.test(detail)) throw new KeyRejected(`FRED 가 API 키를 받아 주지 않았어요 (HTTP ${res.status})`);
      if (/series does not exist/i.test(detail)) throw new Error(`FRED 에 없는 지표예요 (HTTP ${res.status})`);
      throw httpError(res.status);
    }
    return parseFredJson(body);
  }

  private async fetchCsv(id: string, start: string): Promise<Observation[]> {
    const url = new URL(CSV_URL);
    url.searchParams.set("id", id);
    url.searchParams.set("cosd", start);
    const res = await this.get(url.toString());
    if (res.status === 404) throw new Error("FRED 에 없는 지표예요 (HTTP 404)");
    if (res.status === 403) {
      throw new Error(
        "FRED 가 요청을 거절했어요 (HTTP 403). 키 없이 받는 길이 막혔을 수 있으니, 무료 키를 받아 .env 의 FRED_API_KEY 에 넣어 보세요",
      );
    }
    if (!res.ok) throw httpError(res.status);
    return parseFredCsv(res.text);
  }

  /** 본문까지 다 읽어서 돌려준다. 연결 실패·시간 초과는 주소(키가 들어 있을 수 있다) 없이 이유만 담아 던진다. */
  private async get(url: string): Promise<{ status: number; ok: boolean; text: string }> {
    if (this.unreachable) throw new Error(`FRED 에 연결이 안 돼서 건너뛰었어요 (${this.unreachable})`);
    const wait = this.lastAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await this.sleepImpl(wait);
    this.lastAt = Date.now();
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      this.connectFailures = 0;
      return { status: res.status, ok: res.ok, text };
    } catch (err) {
      const reason = this.scrub(failureReason(err));
      if (++this.connectFailures >= MAX_CONNECT_FAILURES) this.unreachable = reason;
      throw new Error(`FRED 에 연결하지 못했어요 (${reason})`);
    }
  }

  private scrub(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("***") : text;
  }
}

/** 깨졌거나 형식이 다른 캐시는 없는 셈 치고 새로 받는다. */
async function readCache(path: string): Promise<CacheFile | null> {
  try {
    const raw = await readJson<Partial<CacheFile> | null>(path, null);
    if (!raw || typeof raw.fetchedAt !== "number" || !Array.isArray(raw.observations)) return null;
    const observations = tidy(raw.observations);
    return observations.length > 0 ? { fetchedAt: raw.fetchedAt, observations } : null;
  } catch {
    return null;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function httpError(status: number): Error {
  if (status === 429) return new Error("FRED 요청 한도를 넘었어요 (HTTP 429). 다음 실행 때 다시 받아요");
  return new Error(`FRED 요청 실패 (HTTP ${status})`);
}

function failureReason(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return `${TIMEOUT_MS / 1000}초 안에 응답이 없었어요`;
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" ? `${errorMessage(err)}: ${code}` : errorMessage(err);
}
