// `npm run backtest`: 봇의 코드 규칙을 과거 폭락 구간에 돌려 보고, 한 번에 사기·매주 같은 금액과 비교한다.
// 주문은 내지 않고 AI 도 부르지 않는다. 계산은 engine/backtest.ts 가 맡고, 여기는 자료를 모으고 결과를 보여 준다.
// 과거 일봉은 봇이 저장해 둔 파일(data/cache)을 먼저 쓰고, 없거나 기간이 모자라면 토스증권에서 시세만 받아 저장한다.
// VIX 는 CBOE 에서 키 없이 받는다.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Paths, Strategy } from "./config";
import { loadLongCandles, readCachedBars } from "./data/candle-cache";
import { parseCboeHistory } from "./data/positioning";
import { runBacktest, type BacktestResult, type DailyClose, type StrategyKind, type StrategyOutcome } from "./engine/backtest";
import type { Broker } from "./toss/types";
import { errorMessage, kstStamp, num, readJson, writeJsonAtomic } from "./util";

export interface BacktestPeriod {
  name: string;
  from: string;
  to: string;
}

/**
 * 기본으로 돌려 보는 구간. 폭락 구간은 S&P 500 이 고점을 찍은 날에 시작한다.
 * 바닥이 어디인지 모르고 꼭대기에서 사기 시작하는, 나눠 사기가 가장 필요한 상황이다.
 * 마지막 구간은 계속 오르기만 한 시기로, 나눠 사기 때문에 덜 버는 쪽도 보여 주려고 넣었다.
 */
export const DEFAULT_PERIODS: BacktestPeriod[] = [
  { name: "닷컴 버블 붕괴", from: "2000-03-24", to: "2003-03-24" },
  { name: "금융위기", from: "2007-10-09", to: "2010-10-08" },
  { name: "코로나 폭락", from: "2020-02-19", to: "2021-02-19" },
  { name: "2022년 하락장", from: "2022-01-03", to: "2024-01-03" },
  { name: "2023~2024년 상승장 (비교용)", from: "2023-01-03", to: "2024-12-31" },
];

export interface BacktestOptions {
  symbols: string[];
  periods: BacktestPeriod[];
  /** AI 대신 쓰는 목표 비중. 없으면 종목당 최대 비중 */
  weight: number | null;
  dcaWeeks: number;
  /** 저장해 둔 일봉이 있어도 토스증권에서 다시 받는다 */
  refresh: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SYMBOL_RE = /^[A-Za-z0-9.\-]{1,12}$/;

/** 명령줄 인자를 읽는다. 틀린 값은 이유를 담아 던진다. */
export function parseBacktestArgs(args: string[], today: string): BacktestOptions {
  const symbols: string[] = [];
  let from: string | null = null;
  let to: string | null = null;
  let weight: number | null = null;
  let dcaWeeks = 8;
  let refresh = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} 뒤에 값을 적어 주세요`);
      return v;
    };
    if (a === "--from") from = value();
    else if (a === "--to") to = value();
    else if (a === "--weight") weight = Number(value());
    else if (a === "--dca-weeks") dcaWeeks = Number(value());
    else if (a === "--refresh") refresh = true;
    else if (a.startsWith("--")) throw new Error(`모르는 옵션이에요: ${a}`);
    else if (SYMBOL_RE.test(a)) symbols.push(a.toUpperCase());
    else throw new Error(`종목 심볼이 아니에요: ${a}`);
  }
  for (const [name, d] of [["--from", from], ["--to", to]] as const) {
    if (d !== null && !(DATE_RE.test(d) && !Number.isNaN(Date.parse(d)))) throw new Error(`${name} 는 YYYY-MM-DD 로 적어 주세요`);
  }
  if (to !== null && from === null) throw new Error("--to 를 쓰려면 --from 도 적어 주세요");
  if (from !== null && from > (to ?? today)) throw new Error("--from 이 --to 보다 늦어요");
  if (weight !== null && !(weight > 0 && weight <= 1)) throw new Error("--weight 는 0 보다 크고 1 이하로 적어 주세요 (0.4 = 40%)");
  if (!(Number.isInteger(dcaWeeks) && dcaWeeks >= 1 && dcaWeeks <= 52)) throw new Error("--dca-weeks 는 1~52 사이 정수로 적어 주세요");
  const periods = from !== null ? [{ name: "직접 정한 기간", from, to: to ?? today }] : DEFAULT_PERIODS;
  return { symbols: [...new Set(symbols)], periods, weight, dcaWeeks, refresh };
}

export interface BacktestDeps {
  paths: Pick<Paths, "cacheDir" | "reportsDir">;
  /** 저장해 둔 일봉이 모자랄 때만 만든다 (토스증권 키가 필요하다) */
  broker: () => Pick<Broker, "getDailyCandles">;
  now: Date;
  fetchImpl?: typeof fetch;
  print: (line: string) => void;
}

export interface BacktestRun {
  results: { period: BacktestPeriod; result: BacktestResult }[];
  skipped: { period: BacktestPeriod; symbol: string; reason: string }[];
  notes: string[];
  reportPath: string | null;
}

export const VIX_HISTORY_URL = "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv";
/** 저장해 둔 VIX·일봉을 새로 받지 않고 쓰는 기간 */
const CACHE_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** 지표(200일선·1년 변동성)를 계산하려면 시작일 전에 있으면 좋은 거래일 수 */
const WARMUP_BARS = 252;

export async function runBacktestCommand(strategy: Strategy, opts: BacktestOptions, deps: BacktestDeps): Promise<BacktestRun> {
  if (strategy.market !== "US") throw new Error("백테스트는 미국 주식 설정(market: US)에서만 돌려요");
  const benchmark = strategy.benchmarks?.[0] ?? "SPY";
  const symbols = opts.symbols.length > 0 ? opts.symbols : [...new Set([...(strategy.benchmarks ?? ["SPY", "QQQ"]), ...strategy.universe])];
  const weight = opts.weight ?? strategy.maxWeightPerStock;
  const notes: string[] = [];
  const latestTo = opts.periods.reduce((a, p) => (p.to > a ? p.to : a), "");

  const closes = new Map<string, DailyClose[]>();
  for (const symbol of [...new Set([benchmark, ...symbols])]) {
    try {
      closes.set(symbol, await loadCloses(symbol, latestTo, opts.refresh, deps));
    } catch (err) {
      notes.push(`${symbol} 일봉을 받지 못했어요: ${errorMessage(err)}`);
    }
  }
  const vix = await loadVix(deps);
  if (!vix) notes.push("VIX 를 받지 못해서 시장 국면을 기준 지수 추세만으로 매겼어요");
  const bench = closes.get(benchmark);
  if (!bench) notes.push(`기준 지수 ${benchmark} 일봉이 없어서 시장 국면 없이 돌렸어요 (하락장 절반 규칙이 빠져요)`);

  const results: BacktestRun["results"] = [];
  const skipped: BacktestRun["skipped"] = [];
  for (const period of opts.periods) {
    for (const symbol of symbols) {
      const rows = closes.get(symbol);
      if (!rows || rows.length === 0) {
        skipped.push({ period, symbol, reason: "일봉이 없어요" });
        continue;
      }
      const first = rows[0]!.date;
      if (first > period.from) {
        skipped.push({ period, symbol, reason: `자료가 ${first} 부터라 이 기간을 처음부터 볼 수 없어요` });
        continue;
      }
      const before = rows.filter((r) => r.date < period.from).length;
      if (before < WARMUP_BARS) notes.push(`${symbol}: ${period.name} 시작 전 자료가 ${before}거래일뿐이라 변동성 상한을 짧은 기간으로 계산했어요`);
      try {
        const result = runBacktest(
          {
            symbol,
            closes: rows,
            benchmark: bench ? { symbol: benchmark, closes: bench } : null,
            vix,
            from: period.from,
            to: period.to,
            targetWeight: weight,
            dcaWeeks: opts.dcaWeeks,
          },
          strategy,
        );
        results.push({ period, result });
      } catch (err) {
        skipped.push({ period, symbol, reason: errorMessage(err) });
      }
    }
  }

  const text = renderText(results, skipped, notes, { weight, dcaWeeks: opts.dcaWeeks, strategy, benchmark });
  for (const line of text) deps.print(line);

  let reportPath: string | null = null;
  if (results.length > 0) {
    try {
      await mkdir(deps.paths.reportsDir, { recursive: true });
      reportPath = join(deps.paths.reportsDir, `backtest-${kstStamp(deps.now)}.md`);
      await writeFile(reportPath, renderMarkdown(results, skipped, notes, { weight, dcaWeeks: opts.dcaWeeks, strategy, benchmark }));
      deps.print(`\n결과를 ${reportPath} 에 저장했어요`);
    } catch (err) {
      reportPath = null;
      deps.print(`\n결과 파일을 저장하지 못했어요: ${errorMessage(err)}`);
    }
  }
  return { results, skipped, notes, reportPath };
}

/** 저장해 둔 장기 일봉을 쓰고, 없거나 until 까지 닿지 않으면 토스증권에서 받는다 (시세 조회만, 주문 없음). */
async function loadCloses(symbol: string, until: string, refresh: boolean, deps: BacktestDeps): Promise<DailyClose[]> {
  if (!refresh) {
    const cached = await readCachedBars(deps.paths.cacheDir, symbol);
    const newest = cached?.bars[0]?.t.slice(0, 10) ?? "";
    const fresh = cached ? deps.now.getTime() - Date.parse(cached.savedAt) < CACHE_FRESH_MS : false;
    if (cached && (newest >= until || fresh)) return toCloses(cached.bars.map((b) => ({ date: b.t, close: b.c })));
  }
  const { candles } = await loadLongCandles(deps.broker(), symbol, [], deps.paths.cacheDir, deps.now);
  return toCloses(candles.map((c) => ({ date: c.timestamp, close: num(c.closePrice) })));
}

function toCloses(rows: { date: string; close: number }[]): DailyClose[] {
  return rows
    .map((r) => ({ date: r.date.slice(0, 10), close: r.close }))
    .filter((r) => r.close > 0 && DATE_RE.test(r.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** 1990년부터의 VIX 종가. 7일 동안은 저장분을 쓰고, 받지 못하면 저장분(오래됐어도)이나 null */
async function loadVix(deps: BacktestDeps): Promise<DailyClose[] | null> {
  const path = join(deps.paths.cacheDir, "backtest-VIX.json");
  const cached = await readJson<{ fetchedAt: number; data: DailyClose[] } | null>(path, null).catch(() => null);
  if (cached && Array.isArray(cached.data) && deps.now.getTime() - cached.fetchedAt < CACHE_FRESH_MS) return cached.data;
  try {
    const res = await (deps.fetchImpl ?? fetch)(VIX_HISTORY_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = parseCboeHistory(await res.text());
    if (data.length === 0) throw new Error("VIX 자료가 비어 있어요");
    await mkdir(deps.paths.cacheDir, { recursive: true });
    await writeJsonAtomic(path, { fetchedAt: deps.now.getTime(), data }).catch(() => {});
    return data;
  } catch {
    return cached && Array.isArray(cached.data) ? cached.data : null;
  }
}

// ── 결과 보여 주기 ─────────────────────────────────────

interface RenderContext {
  weight: number;
  dcaWeeks: number;
  strategy: Strategy;
  benchmark: string;
}

const ORDER: StrategyKind[] = ["bot", "noStep", "lump", "dca"];

function strategyLabel(kind: StrategyKind, dcaWeeks: number): string {
  switch (kind) {
    case "bot":
      return "봇 규칙";
    case "noStep":
      return "나눠 사기만 끔";
    case "lump":
      return "첫날 한 번에";
    case "dca":
      return `매주 같은 금액 (${dcaWeeks}주)`;
  }
}

/** 소수 1자리 퍼센트. 반올림해서 0.0 이 되면 부호를 붙이지 않는다 */
function signed(v: number | null, unit = "%"): string {
  if (v === null || !Number.isFinite(v)) return "-";
  const t = (v * 100).toFixed(1);
  if (t === "0.0" || t === "-0.0") return `0.0${unit}`;
  return `${v > 0 ? "+" : ""}${t}${unit}`;
}

function cells(o: StrategyOutcome, r: BacktestResult): string[] {
  // 원금보다 0.05% 넘게 내려간 적이 없으면 손실 없음으로 본다 (표에 0.0% 로 찍히는 손실)
  const lossless = o.worstVsBudget > -0.0005;
  return [
    signed(o.finalReturn),
    lossless ? "손실 없음" : signed(o.worstVsBudget),
    o.avgCost === null ? "-" : signed(o.avgCost / r.startPrice - 1),
    lossless ? "손실 없음" : (o.recoveredOn ?? "기간 안에 못 함"),
    `${o.buyCount}·${o.sellCount}`,
  ];
}

const HEADERS = ["", "끝 자산", "원금 대비 최저", "평균 단가 (시작가 대비)", "원금 회복", "매수·매도"];

function headline(r: BacktestResult): string {
  const bear = r.regimeCount.bear;
  return `${r.symbol} · ${r.from} ~ ${r.to} · 종목 ${signed(r.stockReturn)} (가장 낮을 때 ${signed(r.stockWorst)}, ${r.stockWorstDate}) · 판단 ${r.decisions}번${bear > 0 ? `, 그중 하락장 ${bear}번` : ""}`;
}

function assumptions(ctx: RenderContext): string[] {
  const s = ctx.strategy;
  return [
    `AI 대신 '판단할 때마다 목표 비중 ${signed(ctx.weight).replace("+", "")}'로 두고, 봇의 코드 규칙만 돌렸어요 (AI 판단은 과거에 돌릴 수 없어요)`,
    `규칙: 판단 ${s.rebalanceEveryDays}일마다 (${Math.round(s.reviewOnMove * 100)}% 넘게 움직이면 앞당김), 나눠 사기 한 번에 +${Math.round(s.maxBuyStepPerDecision * 100)}%p (하락장 ×${s.bearMarketBuyStepFactor}), 변동성 상한 비중×변동성 ≤ ${s.maxRiskPerStock}, 오른 종목 덜 팔기 ${s.holdWinners ? "켬" : "끔"}, 손실 한도 예산의 ${Math.round(s.stopIfEquityBelow * 100)}%`,
    `시장 국면은 ${ctx.benchmark} 추세와 VIX 로 매겼어요 (실제 봇이 함께 보는 시장 긴장도는 빠졌어요)`,
    "주문은 그날 종가에 체결된다고 보고 수수료·환율은 넣지 않았어요. 예산은 설정 그대로이고, 결과는 예산 대비 비율이에요",
  ];
}

function renderText(
  results: BacktestRun["results"],
  skipped: BacktestRun["skipped"],
  notes: string[],
  ctx: RenderContext,
): string[] {
  const out: string[] = ["백테스트 (주문 없음, AI 호출 없음)", ...assumptions(ctx).map((a) => `  - ${a}`)];
  let current: BacktestPeriod | null = null;
  for (const { period, result } of results) {
    if (period !== current) {
      current = period;
      out.push("", `━━ ${period.name} (${period.from} ~ ${period.to})`);
    }
    out.push("", headline(result));
    const rows = [HEADERS, ...ORDER.map((k) => {
      const o = result.outcomes.find((x) => x.kind === k)!;
      return [strategyLabel(k, ctx.dcaWeeks), ...cells(o, result)];
    })];
    out.push(...table(rows));
    const halted = result.outcomes.filter((o) => o.haltedOn);
    for (const o of halted) out.push(`  ※ ${strategyLabel(o.kind, ctx.dcaWeeks)}: 손실 한도에 걸려 ${o.haltedOn} 에 멈췄어요 (그 뒤로는 들고만 있어요)`);
  }
  out.push("", ...summary(results, ctx).map((l) => l));
  if (skipped.length > 0) {
    out.push("", "건너뛴 것:");
    for (const s of skipped) out.push(`  - ${s.period.name} · ${s.symbol}: ${s.reason}`);
  }
  if (notes.length > 0) {
    out.push("", "참고:");
    for (const n of [...new Set(notes)]) out.push(`  - ${n}`);
  }
  return out;
}

/** 구간별로 봇 규칙이 다른 방법보다 나았던 종목 수와 평균 차이 */
function summary(results: BacktestRun["results"], ctx: RenderContext): string[] {
  if (results.length === 0) return ["돌린 결과가 없어요"];
  const lines = ["요약 (봇 규칙 - 비교 대상, 끝 자산 기준. 양수면 봇 규칙이 나았어요)"];
  const byPeriod = new Map<BacktestPeriod, BacktestResult[]>();
  for (const { period, result } of results) byPeriod.set(period, [...(byPeriod.get(period) ?? []), result]);
  for (const [period, rs] of byPeriod) {
    const parts = (["lump", "dca", "noStep"] as const).map((k) => {
      const diffs = rs.map((r) => outcomeOf(r, "bot").finalReturn - outcomeOf(r, k).finalReturn);
      const wins = diffs.filter((d) => d > 0).length;
      return `${strategyLabel(k, ctx.dcaWeeks)}보다 평균 ${signed(mean(diffs), "%p")} (${rs.length}개 중 ${wins}개 나음)`;
    });
    lines.push(`  - ${period.name}: ${parts.join(" / ")}`);
  }
  return lines;
}

function outcomeOf(r: BacktestResult, kind: StrategyKind): StrategyOutcome {
  return r.outcomes.find((o) => o.kind === kind)!;
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}


/** 한글은 두 칸으로 세서 열을 맞춘다. 첫 열은 왼쪽, 나머지는 오른쪽 정렬 */
function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => displayWidth(r[c]!))));
  return rows.map((r) =>
    "  " + r.map((cell, c) => (c === 0 ? padEnd(cell, widths[c]!) : padStart(cell, widths[c]!))).join("  ").trimEnd(),
  );
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᇿ㄰-㆏가-힣　-〿＀-￯]/.test(ch) ? 2 : 1;
  return w;
}

function padEnd(s: string, w: number): string {
  return s + " ".repeat(Math.max(0, w - displayWidth(s)));
}

function padStart(s: string, w: number): string {
  return " ".repeat(Math.max(0, w - displayWidth(s))) + s;
}

function renderMarkdown(
  results: BacktestRun["results"],
  skipped: BacktestRun["skipped"],
  notes: string[],
  ctx: RenderContext,
): string {
  const out: string[] = ["# 백테스트 결과", "", ...assumptions(ctx).map((a) => `- ${a}`)];
  let current: BacktestPeriod | null = null;
  for (const { period, result } of results) {
    if (period !== current) {
      current = period;
      out.push("", `## ${period.name} (${period.from} ~ ${period.to})`);
    }
    out.push("", `**${headline(result)}**`, "", `| ${HEADERS.join(" | ")} |`, `|${HEADERS.map((_, i) => (i === 0 ? " --- " : " ---: ")).join("|")}|`);
    for (const k of ORDER) {
      const o = outcomeOf(result, k);
      out.push(`| ${[strategyLabel(k, ctx.dcaWeeks), ...cells(o, result)].join(" | ")} |`);
    }
    for (const o of result.outcomes.filter((x) => x.haltedOn)) {
      out.push("", `- ${strategyLabel(o.kind, ctx.dcaWeeks)}: 손실 한도에 걸려 ${o.haltedOn} 에 멈췄어요`);
    }
  }
  out.push("", "## 요약", "", ...summary(results, ctx).slice(1).map((l) => l.trimStart()));
  if (skipped.length > 0) out.push("", "## 건너뛴 것", "", ...skipped.map((s) => `- ${s.period.name} · ${s.symbol}: ${s.reason}`));
  if (notes.length > 0) out.push("", "## 참고", "", ...[...new Set(notes)].map((n) => `- ${n}`));
  return `${out.join("\n")}\n`;
}
