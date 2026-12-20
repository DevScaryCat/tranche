import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { AnalystResult, Decision, PortfolioView } from "./ai/analyst";
import { MARKET_SUBJECT, type ResearchResult } from "./ai/research";
import type { Strategy } from "./config";
import type { Benchmark, Dossier } from "./data/dossier";
import type { InsiderTradeTotals } from "./data/finnhub";
import type { DrawdownEpisode } from "./data/long-history";
import type { MacroSeries, MacroSnapshot } from "./data/macro";
import type { VolatilityStructure } from "./data/positioning";
import type { GateShadow } from "./engine/crash-gate";
import type { ExecResult, ExecuteOutcome } from "./engine/executor";
import type { MultipleRange } from "./engine/fundamentals";
import { firstBySymbol, type Targets } from "./engine/guardrails";
import type { Plan, PlannedOrder } from "./engine/rebalance";
import { scenarioValue } from "./engine/scenarios";
import type { MarketRegime } from "./engine/regime";
import type { ShadowView } from "./engine/shadow";
import type { TrackRecord } from "./engine/track-record";
import { formatMoney, kstDate, kstDateTime, pct } from "./util";

export interface ReportInput {
  now: Date;
  live: boolean;
  strategy: Strategy;
  /** 이번 판단에 쓴 운용 금액 = 보유 평가액 + 쓸 수 있는 현금 */
  sleeveEquity: number;
  /** 예산 대비 성과를 볼 때 쓰는 금액 = 장부상 보유 평가액 + 예산 잔여분 */
  performanceEquity: number;
  botCash: number;
  positions: PortfolioView["positions"];
  dossiers: Dossier[];
  analysis: AnalystResult | null;
  analysisError?: string;
  targets: Targets | null;
  plan: Plan | null;
  execution: ExecuteOutcome | null;
  notes: string[];
  usdKrw: number | null;
  /** 시장 흐름 참고용 기준 종목 */
  benchmarks?: Benchmark[];
  /** 이번에 판단한 이유 (정기 판단, 앞당긴 판단 등) */
  reviewReason?: string;
  /** 판단을 앞당긴 가격 조건 */
  triggers?: string[];
  /** 이번 달 AI 비용 추정 합계와 한도 (USD) */
  aiMonth?: { spent: number; budget: number };
  /** 거시 지표와 시장 긴장도 (FRED) */
  macro?: MacroSnapshot | null;
  /** 변동성 지수 기간 구조·풋/콜 비율 (CBOE) */
  volatility?: VolatilityStructure | null;
  /** 지난 판단들이 그 뒤 어떻게 됐는지 */
  trackRecord?: TrackRecord | null;
  /** 판단 전에 AI 가 웹에서 조사한 메모 */
  research?: ResearchResult | null;
  /** 코드가 매긴 시장 국면 */
  regime?: MarketRegime | null;
  /** 국면 때문에 코드가 바꾼 것 */
  regimeNote?: string | null;
  /** 정직한 성적표: 같은 돈으로 굴린 가상 계좌들과의 누적 수익률 비교 */
  scorecard?: ShadowView | null;
  /** 칼날 거르기 기록 (아직 매매에는 쓰지 않는다) */
  gates?: GateShadow[];
  /** 봇 몫 전체의 기준 지수 대비 베타: 판단 전 비중 기준과 최종 목표 비중 기준 */
  portfolioBeta?: { benchmark: string; now: number; target: number; unknown: string[] } | null;
}

const CONVICTION: Record<string, string> = { low: "낮음", medium: "중간", high: "높음" };
const SCENARIO: Record<string, string> = { bull: "강세", base: "기본", bear: "약세" };
const STRESS: Record<string, string> = { calm: "평온", normal: "보통", elevated: "경계", high: "높은 불안", extreme: "극심한 불안" };
const EXEC_LABEL: Record<ExecResult["status"], string> = {
  DRY_RUN: "주문 안 냄 (실전 스위치 꺼짐)",
  FILLED: "체결",
  PARTIAL: "일부 체결",
  PENDING: "체결 대기",
  SKIPPED: "건너뜀",
  FAILED: "실패",
};

export function renderReport(r: ReportInput): string {
  const market = r.strategy.market;
  const money = (v: number) => formatMoney(v, market);
  const budget = r.strategy.budget;
  const nameOf = new Map(r.dossiers.map((d) => [d.symbol, d.name]));
  const priceOf = new Map(r.dossiers.map((d) => [d.symbol, d.lastPrice]));
  const label = (s: string) => (nameOf.get(s) && nameOf.get(s) !== s ? `${nameOf.get(s)} (${s})` : s);
  const out: string[] = [];
  const push = (...lines: string[]) => out.push(...lines);

  push(`# AI 리밸런싱 리포트 — ${kstDateTime(r.now)} (KST)`, "");
  push(`- 모드: ${r.live ? "**실전** — 실제로 주문했어요" : "실전 스위치 꺼짐 — 계획만 세우고 주문은 내지 않았어요"}`);
  push(`- 시장: ${market} · 예산 ${money(budget)}`);
  push(`- 봇 평가 금액: ${money(r.performanceEquity)} (예산 대비 ${signedPct(r.performanceEquity / budget - 1)})`);
  const held = r.positions.reduce((a, p) => a + p.value, 0);
  push(`- 이번 운용 금액: ${money(r.sleeveEquity)} = 보유 종목 ${money(held)} + 쓸 수 있는 현금 ${money(r.botCash)}`);
  if (r.reviewReason) push(`- 판단 이유: ${oneLine(r.reviewReason)}`);
  if (r.analysis) {
    const a = r.analysis;
    const cost =
      a.estimatedCostUsd === null
        ? "비용 추정 불가"
        : `약 $${a.estimatedCostUsd.toFixed(3)}${r.usdKrw ? ` (≈ ${Math.round(a.estimatedCostUsd * r.usdKrw).toLocaleString("ko-KR")}원)` : ""}`;
    const u = a.usage;
    const cached =
      (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) > 0
        ? ` (캐시 읽기 ${(u.cacheReadTokens ?? 0).toLocaleString()} · 캐시 쓰기 ${(u.cacheWriteTokens ?? 0).toLocaleString()} 별도)`
        : "";
    const how = a.debate ? ` · 강세·약세 토론 후 매니저 결정 (${a.calls ?? 3}번 호출)` : "";
    push(
      `- AI: ${a.model}${a.fallbackUsed ? " (안전 분류기 때문에 대체 모델이 이어서 답했어요)" : ""}${how} · 입력 ${u.inputTokens.toLocaleString()}${cached} / 출력 ${u.outputTokens.toLocaleString()} 토큰 · ${cost}`,
    );
  }
  if (r.research) {
    const x = r.research;
    const cost = x.estimatedCostUsd === null ? "비용 추정 불가" : `약 $${x.estimatedCostUsd.toFixed(3)}`;
    const xu = x.usage;
    const xCached =
      (xu.cacheReadTokens ?? 0) + (xu.cacheWriteTokens ?? 0) > 0
        ? ` (캐시 읽기 ${(xu.cacheReadTokens ?? 0).toLocaleString()} · 캐시 쓰기 ${(xu.cacheWriteTokens ?? 0).toLocaleString()} 별도)`
        : "";
    push(
      `- AI 웹 조사: ${x.memos.length}건${x.issues.length > 0 ? ` (실패 ${x.issues.length}건)` : ""} · 검색 ${x.searches}회 · 입력 ${xu.inputTokens.toLocaleString()}${xCached} / 출력 ${xu.outputTokens.toLocaleString()} 토큰 · ${cost}`,
    );
  }
  if (r.aiMonth && r.aiMonth.budget > 0) {
    push(`- 이번 달 AI 비용: 약 $${r.aiMonth.spent.toFixed(2)} / 한도 $${r.aiMonth.budget}`);
  }
  if (r.benchmarks && r.benchmarks.length > 0) {
    const ret = (v: number | null) => (v === null ? "-" : signedPct(v));
    push(
      `- 시장 흐름: ${r.benchmarks.map((b) => `${b.symbol} 1개월 ${ret(b.price.returns.m1)} · 3개월 ${ret(b.price.returns.m3)} · 1년 ${ret(b.price.returns.y1)}`).join(" / ")}`,
    );
  }
  push("");

  if (r.analysisError) {
    push("## AI 판단 실패", "", r.analysisError, "", "이번 회차는 매매하지 않았어요. 다음 실행 때 다시 시도해요.", "");
  }

  if (r.analysis) {
    const d = r.analysis.decision;
    push("## AI 판단", "", d.summary, "", `**시장 판단** — ${d.market_view}`, "");
    const debate = r.analysis.debate;
    if (debate) {
      if (debate.bull) push(`**강세 측 주장** — ${oneLine(debate.bull.summary)}`, "");
      if (debate.bear) push(`**약세 측 주장** — ${oneLine(debate.bear.summary)}`, "");
      for (const n of debate.notes) push(`> ${oneLine(n)}`, "");
    }
    const lessons = (d.lessons ?? []).map(oneLine).filter((x) => x.length > 0);
    if (lessons.length > 0) {
      push("**AI 가 스스로 정리한 교훈** (다음 판단 때 다시 봐요)", "", ...lessons.map((l) => `- ${l}`), "");
    }
  }

  pushMarketEnvironment(r, push);
  pushLongTerm(r, label, push);
  pushFundamentals(r, label, push);
  pushFlows(r, label, push);
  pushEstimates(r, label, push);

  const quant = r.dossiers.filter((d) => d.quant);
  if (quant.length > 0) {
    const bench = quant.find((d) => d.quant?.excessReturn)?.quant?.excessReturn?.benchmark;
    const sig = (v: number | null | undefined) => (v === null || v === undefined ? "-" : signedPct(v));
    push(
      "## 퀀트 지표 (코드 계산)",
      "",
      `| 종목 | 12-1 모멘텀 | 200일선 대비 | ${bench ?? "기준"} 대비 6개월 | 연 변동성 | 최대 비중 | 베타 |`,
      "|---|---:|---:|---:|---:|---:|---:|",
    );
    for (const d of quant) {
      const q = d.quant!;
      const vol =
        q.volatility === null
          ? "모름"
          : `${pct(q.volatility, 0)}${q.volatilityWindow === "1y" ? " (1년)" : q.volatilityDays < 60 ? ` (${q.volatilityDays}일)` : ""}`;
      push(
        `| ${cell(label(d.symbol))} | ${sig(q.momentum12_1)} | ${sig(q.vsMa200)} | ${sig(q.excessReturn?.m6)} | ${vol} | ${pct(q.maxWeight, 0)} | ${betaCell(q.beta)} |`,
      );
    }
    push("", "_빈 칸(-)은 상장한 지 얼마 안 돼 계산할 수 없는 값이에요. 최대 비중은 변동성이 클수록 낮아져요._");
    const pb = r.portfolioBeta;
    if (pb) {
      const unknown = pb.unknown.length > 0 ? ` (베타를 모르는 ${pb.unknown.join(", ")} 은(는) 빼고 계산)` : "";
      push(
        `_베타는 ${pb.benchmark} 가 1 움직일 때 평균적으로 움직인 정도예요 (최근 1년 일봉, 일봉이 짧으면 Finnhub 값에 * 표시). 봇 몫 전체(현금은 0): 판단 전 ${pb.now} → 목표 비중 ${pb.target}${unknown}. 1.5 면 ${pb.benchmark} 가 10% 빠질 때 봇 몫이 평균 15%쯤 빠져요._`,
      );
    }
    push("");
  }

  if (r.targets) {
    // 같은 종목이 두 번 나오면 안전장치처럼 처음 값을 보여 준다
    const decided = firstBySymbol(r.analysis?.decision.positions ?? []);
    const debate = r.analysis?.debate;
    const side = (d: Decision | null | undefined) =>
      new Map((d?.positions ?? []).map((p) => [p.symbol.trim().toUpperCase(), p]));
    const bull = side(debate?.bull);
    const bear = side(debate?.bear);
    const current = new Map(r.positions.map((p) => [p.symbol, p]));
    const w = (p: { target_weight: number } | undefined) => (p ? pct(p.target_weight) : "-");
    if (debate) {
      push(
        "## 종목별 목표 비중",
        "",
        "| 종목 | 지금 | 목표 | AI 제안 | 강세 측 | 약세 측 | 확신 |",
        "|---|---:|---:|---:|---:|---:|:---:|",
      );
    } else {
      push("## 종목별 목표 비중", "", "| 종목 | 지금 | 목표 | AI 제안 | 확신 |", "|---|---:|---:|---:|:---:|");
    }
    for (const [symbol, target] of r.targets.weights) {
      const p = decided.get(symbol);
      const sides = debate ? ` ${w(bull.get(symbol))} | ${w(bear.get(symbol))} |` : "";
      const tag = r.targets.challenge?.has(symbol) ? " (도전 몫)" : "";
      push(
        `| ${cell(label(symbol))}${tag} | ${pct(current.get(symbol)?.weight ?? 0)} | ${pct(target)} | ${w(p)} |${sides} ${p ? (CONVICTION[p.conviction] ?? p.conviction) : "-"} |`,
      );
    }
    if (r.targets.challenge?.size) {
      push("", "_도전 몫: 근거가 엇갈려도 성장 여지가 커서 작게 먼저 담은 비중이에요. 코드가 종목당·합계 한도까지만 사요._");
    }
    const cashSides = debate
      ? ` ${debate.bull ? pct(debate.bull.cash_weight) : "-"} | ${debate.bear ? pct(debate.bear.cash_weight) : "-"} |`
      : "";
    push(`| 현금 | | ${pct(r.targets.cashWeight)} | ${r.analysis ? pct(r.analysis.decision.cash_weight) : "-"} |${cashSides} |`, "");

    for (const [symbol] of r.targets.weights) {
      const p = decided.get(symbol);
      if (!p) continue;
      push(`### ${label(symbol)}`, "", `- 이유: ${oneLine(p.thesis)}`, `- 위험: ${oneLine(p.risks)}`);
      const b = bull.get(symbol);
      const s = bear.get(symbol);
      if (b) push(`- 강세 측: ${oneLine(b.thesis)}`);
      if (s) push(`- 약세 측: ${oneLine(s.thesis)}`);
      if (p.evidence.length > 0) {
        push("- 근거:");
        for (const e of p.evidence) push(`  - ${oneLine(e)}`);
      }
      const scenarios = p.scenarios ?? [];
      if (scenarios.length > 0) {
        const price = priceOf.get(symbol) ?? null;
        push("- 3년 뒤 시나리오 (AI 추정):");
        for (const sc of scenarios) {
          const ret = price && price > 0 ? ` (지금보다 ${signedPct(sc.price_in_3y / price - 1)})` : "";
          push(`  - ${SCENARIO[sc.case] ?? sc.case} · 확률 ${pct(sc.probability, 0)} · ${money(sc.price_in_3y)}${ret} — ${oneLine(sc.story)}`);
        }
        const v = scenarioValue(scenarios, price);
        push(
          v
            ? `  - 확률로 가중한 기대값 (코드 계산): ${money(v.expectedPrice)} · 3년 ${signedPct(v.expectedReturn)} · 연 ${signedPct(v.annualized)}`
            : "  - 확률 합이 100% 와 많이 다르거나 지금 가격을 몰라서 기대값은 계산하지 않았어요.",
        );
      }
      const sellTriggers = p.sell_triggers ?? [];
      if (sellTriggers.length > 0) {
        push("- 이렇게 되면 줄이거나 팔아요 (미리 정해 둔 조건):");
        for (const t of sellTriggers) push(`  - ${oneLine(t)}`);
      }
      const watch = p.watch ?? [];
      if (watch.length > 0) {
        push("- 다음 판단까지 지켜볼 것:");
        for (const t of watch) push(`  - ${oneLine(t)}`);
      }
      push("");
    }
  }

  if (r.plan) {
    const results = new Map<PlannedOrder, ExecResult>((r.execution?.results ?? []).map((x) => [x.order, x]));
    push("## 주문", "");
    if (r.plan.orders.length === 0) {
      push(
        noMoney(r)
          ? `쓸 수 있는 현금이 없어서 주문하지 않았어요 (매수에 쓸 수 있는 돈 ${money(r.botCash)}).${market === "US" ? " 토스증권 앱에서 원화를 달러로 바꿔 두세요." : ""}`
          : "목표와 지금 비중의 차이가 작아서 이번엔 주문하지 않았어요.",
        "",
      );
    } else {
      push("| 종목 | 구분 | 수량·금액 | 예상 금액 | 결과 | 메모 |", "|---|:---:|---:|---:|---|---|");
      for (const o of r.plan.orders) {
        const x = results.get(o);
        const size = o.quantity !== null ? `${o.quantity}주` : o.amount !== null ? money(o.amount) : "-";
        const filled =
          x && (x.filledQuantity ?? 0) > 0 ? ` · ${x.filledQuantity}주 체결 ${money(x.filledAmount ?? 0)}` : "";
        push(
          `| ${cell(label(o.symbol))} | ${o.side === "BUY" ? "매수" : o.fullExit ? "전량 매도" : "매도"} | ${size} | ${money(o.estValue)} | ${x ? EXEC_LABEL[x.status] : "실행 안 됨"}${filled} | ${cell(x?.detail ?? o.reason)} |`,
        );
      }
      push("");
    }
    if (r.execution?.haltReason) {
      push(`> 🛑 봇을 멈췄어요: ${oneLine(r.execution.haltReason)}`, "");
    }
    if (r.plan.skipped.length > 0) {
      push("## 이번에 하지 않은 것", "");
      for (const s of r.plan.skipped) push(`- ${label(s.symbol)}: ${oneLine(s.reason)}`);
      push("");
    }
  }

  if (r.targets && r.targets.notes.length > 0) {
    push("## AI 결정을 자동으로 고친 부분", "");
    for (const n of r.targets.notes) push(`- ${oneLine(n)}`);
    push("");
  }

  pushScorecard(r, push);
  pushGates(r, label, push);
  pushTrackRecord(r, push);
  pushResearch(r, label, push);

  if (r.notes.length > 0) {
    push("## 참고", "");
    for (const n of r.notes) push(`- ${oneLine(n)}`);
    push("");
  }

  const issues = r.dossiers.filter((d) => d.dataIssues.length > 0 || d.flags.length > 0);
  if (issues.length > 0) {
    push("## 자료 수집 문제·주의 사항", "");
    for (const d of issues) {
      const parts = [...d.flags.map((f) => `주의: ${f}`), ...d.dataIssues];
      push(`- ${label(d.symbol)}${d.buyBlocked ? " [매수 제한]" : ""}: ${parts.map(oneLine).join(" / ")}`);
    }
    push("");
  }

  push("---", "이 리포트는 봇이 자동으로 만들었어요. AI 판단은 틀릴 수 있고, 투자 결과는 본인 책임이에요.", "");
  return out.join("\n");
}

export async function writeReport(dir: string, runId: string, markdown: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${runId}.md`);
  await writeFile(path, markdown, "utf8");
  return path;
}

/** 알림용 짧은 요약 */
export function summarizeForNotice(r: ReportInput): string {
  const money = (v: number) => formatMoney(v, r.strategy.market);
  const lines: string[] = [];
  if (r.triggers && r.triggers.length > 0) lines.push(`가격 조건: ${r.triggers.join(" / ")}`);
  lines.push(`평가 금액 ${money(r.performanceEquity)} (예산 대비 ${signedPct(r.performanceEquity / r.strategy.budget - 1)})`);
  const results = r.execution?.results ?? [];
  if (results.length === 0) {
    lines.push(noMoney(r) ? "주문 없음 (쓸 수 있는 현금이 없어요)" : "주문 없음");
  } else {
    for (const x of results) {
      const side = x.order.side === "BUY" ? "매수" : "매도";
      const size = x.order.quantity !== null ? `${x.order.quantity}주` : x.order.amount !== null ? money(x.order.amount) : "";
      lines.push(`${side} ${x.order.symbol} ${size} → ${EXEC_LABEL[x.status]}`);
    }
  }
  if (r.analysis) lines.push("", r.analysis.decision.summary);
  return lines.join("\n");
}

const TG_STATUS: Record<ExecResult["status"], string> = {
  DRY_RUN: "(시험, 주문 안 냄)",
  FILLED: "체결",
  PARTIAL: "일부 체결",
  PENDING: "체결 대기",
  SKIPPED: "건너뜀",
  FAILED: "실패",
};

/** HTML(텔레그램 알림·리포트의 펼침 블록)에 넣을 글자를 이스케이프한다. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 텔레그램 알림 (HTML). 휴대폰에서 한눈에 보이게 아이콘 없이 핵심만 담는다:
 * 한 줄 정리(AI 요약의 첫 문장), 주문·비중·계좌·시장 한 줄씩, 나머지 설명은 눌러서 펼친다.
 */
export function telegramSummary(r: ReportInput, opts: { title: string; haltReason?: string }): string {
  const money = (v: number) => formatMoney(v, r.strategy.market);
  const w = (v: number) => `${Math.round(v * 100)}%`;
  const row = (label: string, text: string) => `<b>${label}</b>  ${text}`;
  const out: string[] = [`<b>${escapeHtml(opts.title)}</b>`];
  // 판단 이유에는 앞당긴 가격 조건도 들어 있다 ("앞당긴 판단 — ...").
  const [why, ...trigger] = (r.reviewReason ?? "정기 판단").split(" — ");
  out.push(escapeHtml(`${kstShort(r.now)} · ${why}`));

  const [headline, rest] = splitHeadline(r.analysis?.decision.summary ?? "");
  if (headline) out.push("", `<b>${escapeHtml(headline)}</b>`);

  out.push("");
  if (trigger.length > 0) out.push(row("조건", escapeHtml(trigger.join(" — "))));
  const results = r.execution?.results ?? [];
  const orders = results.map((x) => {
    const size = x.order.quantity !== null ? `${x.order.quantity}주` : x.order.amount !== null ? money(x.order.amount) : "";
    return escapeHtml(`${x.order.side === "BUY" ? "매수" : "매도"} ${x.order.symbol} ${size} ${TG_STATUS[x.status]}`.replace(/\s+/g, " "));
  });
  out.push(row("주문", orders.length > 0 ? orders.join(", ") : noMoney(r) ? "없음 (쓸 수 있는 현금이 없어요)" : "없음"));
  if (r.targets) {
    const current = new Map(r.positions.map((p) => [p.symbol, p.weight]));
    const weights = [...new Set([...r.targets.weights.keys(), ...current.keys()])]
      .map((symbol) => ({ symbol, from: current.get(symbol) ?? 0, to: r.targets!.weights.get(symbol) ?? current.get(symbol) ?? 0 }))
      .filter((x) => x.from >= 0.005 || x.to >= 0.005)
      .sort((a, b) => b.to - a.to || b.from - a.from)
      .map((x) => {
        const tag = r.targets!.challenge?.has(x.symbol) ? " (도전)" : "";
        return escapeHtml(w(x.from) === w(x.to) ? `${x.symbol} ${w(x.to)}${tag}` : `${x.symbol} ${w(x.from)} → ${w(x.to)}${tag}`);
      });
    out.push(row("비중", [...weights, `현금 ${w(r.targets.cashWeight)}`].join(" · ")));
  }
  // 베타를 모르는 종목이 있으면 그만큼 작게 나온 값이라 표시해 둔다
  const beta = r.portfolioBeta ? ` · 베타 ${r.portfolioBeta.target}${r.portfolioBeta.unknown.length > 0 ? " (일부 종목 빠짐)" : ""}` : "";
  out.push(row("계좌", `${money(r.performanceEquity)} (예산 대비 ${signedPct(r.performanceEquity / r.strategy.budget - 1)})${beta}`));
  const sc = r.scorecard;
  if (sc && sc.decisions >= 2) {
    out.push(
      row(
        "성적",
        escapeHtml(
          `${kstDate(new Date(sc.since)).slice(5)}부터 봇 ${signedPct(sc.returns.bot)} · 똑같이 나눠 담기 ${signedPct(sc.returns.equalRules)} · ${sc.benchmarkSymbol} ${signedPct(sc.returns.benchmark)} · 도전 몫 효과 ${signedPct(sc.returns.bot - sc.returns.noChallenge)}`,
        ),
      ),
    );
  }
  const next = opts.haltReason ? "다음 실행 때 다시 판단" : `다음 판단 ${r.strategy.rebalanceEveryDays}일 뒤`;
  out.push(row("시장", r.regime ? `${escapeHtml(r.regime.label)} · ${next}` : next));

  if (opts.haltReason) {
    out.push("", row("멈춤", `${escapeHtml(opts.haltReason)} 남은 주문은 다음 실행 때 증권사 주문 목록에서 자동으로 확인해요.`));
  }
  if (rest) out.push("", `<blockquote expandable>${escapeHtml(rest.length > 1500 ? `${rest.slice(0, 1500)}…` : rest)}</blockquote>`);
  return out.join("\n");
}

/** AI 요약을 첫 문장(한 줄 정리)과 나머지로 나눈다. 첫 문장이 너무 길면 그대로 나머지에 둔다. */
function splitHeadline(summary: string): [string, string] {
  const s = summary.trim();
  if (!s) return ["", ""];
  const m = /^(.+?[.!?])(?:\s+|$)/s.exec(s);
  const first = (m?.[1] ?? s).trim();
  if (first.length > 160) return ["", s];
  return [first, s.slice(m ? m[0].length : s.length).trim()];
}

/** 12월 8일 (화) 00:35 */
function kstShort(d: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.month}월 ${p.day}일 (${p.weekday}) ${p.hour}:${p.minute}`;
}

/** 봇 보유도 없고 살 돈도 없는 상태 (달러 환전 전 등) */
function noMoney(r: ReportInput): boolean {
  return r.positions.length === 0 && r.botCash < Math.max(r.strategy.minTradeAmount, 0.01);
}

function signedPct(v: number): string {
  if (!Number.isFinite(v)) return "-";
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
}

function oneLine(s: string): string {
  return s.replace(/\s*\n+\s*/g, " ").trim();
}

function cell(s: string): string {
  return oneLine(s).replace(/\|/g, "\\|");
}

type Push = (...lines: string[]) => void;

/** 소수 둘째 자리까지, 끝의 0 은 떼고 */
function plain(v: number): string {
  return String(Number(v.toFixed(2)));
}

function macroValue(s: MacroSeries): string {
  // 물가 지수는 지수 값 자체보다 전년 대비 상승률이 뜻이 있다.
  if (s.yoy !== undefined) return s.yoy === null ? "-" : `전년 대비 ${signedPct(s.yoy)}`;
  return `${plain(s.value)}${s.unit === "%" || s.unit === "%p" ? s.unit : s.unit === "천 건" ? "천 건" : ""}`;
}

function macroChange(s: MacroSeries, v: number | null, yoyChange?: number | null): string {
  // 물가 지수는 지수 값의 차이가 아니라, 전년 대비 상승률이 얼마나 달라졌는지를 보여준다.
  if (s.yoy !== undefined) {
    return yoyChange === null || yoyChange === undefined ? "-" : `${yoyChange > 0 ? "+" : ""}${plain(yoyChange * 100)}%p`;
  }
  if (v === null) return "-";
  // 금리·스프레드처럼 % 로 적는 값의 변화는 %p 이다.
  const unit = s.unit === "%" || s.unit === "%p" ? "%p" : s.unit === "천 건" ? "천 건" : "";
  return `${v > 0 ? "+" : ""}${plain(v)}${unit}`;
}

/** 거시 지표와 시장 긴장도 */
function pushMarketEnvironment(r: ReportInput, push: Push): void {
  const m = r.macro;
  const v = r.volatility;
  const g = r.regime;
  if (!m && !v && !g) return;
  push("## 시장 환경 (코드 계산)", "");
  if (g) {
    push(`- 시장 국면: **${g.label}** — ${g.reasons.map(oneLine).join(" · ")} (${g.benchmark} ${g.asOf} 기준)`);
    if (r.regimeNote) push(`  - ${oneLine(r.regimeNote)}`);
  }
  if (m?.stress) {
    push(`- 시장 긴장도: **${m.stress.score}/100 (${STRESS[m.stress.level] ?? m.stress.level})** — ${oneLine(m.stress.note)}`);
  }
  if (v) {
    const parts: string[] = [];
    if (v.vix !== null) parts.push(`VIX ${plain(v.vix)}${v.vixPercentile1y !== null ? ` (최근 1년 중 ${pct(v.vixPercentile1y, 0)} 위치)` : ""}`);
    if (v.vix3m !== null) parts.push(`3개월 VIX ${plain(v.vix3m)}`);
    if (v.vixTo3m !== null) {
      parts.push(
        `VIX ÷ 3개월 VIX ${plain(v.vixTo3m)}${v.backwardation ? " — 1 을 넘어서 지금 당장의 불안이 더 커요(역전)" : ""}`,
      );
    }
    if (v.skew !== null) parts.push(`SKEW ${plain(v.skew)}`);
    if (parts.length > 0) push(`- 변동성 지수: ${parts.join(" · ")} (${v.asOf})`);
    const pc = v.putCall;
    if (pc) {
      const ratios = [
        pc.total !== null ? `전체 ${plain(pc.total)}` : null,
        pc.equity !== null ? `개별 주식 ${plain(pc.equity)}` : null,
        pc.index !== null ? `지수 ${plain(pc.index)}` : null,
      ].filter((x): x is string => x !== null);
      if (ratios.length > 0) push(`- 풋/콜 거래 비율: ${ratios.join(" · ")} (${pc.date}) — 높을수록 하락에 대비하는 거래가 많다는 뜻이에요`);
    }
  }
  if (m && m.series.length > 0) {
    push("", "| 지표 | 값 | 1개월 전보다 | 1년 전보다 | 5년 중 위치 | 기준일 |", "|---|---:|---:|---:|---:|---|");
    const notes: string[] = [];
    for (const s of m.series) {
      if (s.note) notes.push(`${s.label}: ${s.note}`);
      push(
        `| ${cell(s.label)} | ${macroValue(s)} | ${macroChange(s, s.change1m, s.yoyChange1m)} | ${macroChange(s, s.change1y, s.yoyChange1y)} | ${s.percentile5y === null ? "-" : `${pct(s.percentile5y, 0)}${s.note ? " *" : ""}`} | ${s.asOf} |`,
      );
    }
    push(
      "",
      "_5년 중 위치는 최근 5년 가운데 지금보다 낮았던 날의 비율이에요 (90% 면 5년 중 높은 편). 물가 지수는 지수 값이 아니라 전년 대비 상승률로 견줘요._",
    );
    for (const n of notes) push(`_* ${oneLine(n)}_`);
  }
  const issues = [...(m?.issues ?? []), ...(v?.issues ?? [])];
  if (issues.length > 0) push("", `_받지 못한 자료: ${issues.map(oneLine).join(" / ")}_`);
  push("");
}

function drawdownText(e: DrawdownEpisode): string {
  const span = `${e.peakDate.slice(0, 7)} → ${e.troughDate.slice(0, 7)}`;
  const after =
    e.tradingDaysToRecover === null ? "아직 회복 못 함" : `고점 회복까지 ${plain(e.tradingDaysToRecover / 252)}년`;
  return `${pct(e.depth, 0)} (${span}, ${after})`;
}

/** 장기(최대 약 30년) 가격 위치 */
function pushLongTerm(r: ReportInput, label: (s: string) => string, push: Push): void {
  const rows = r.dossiers.filter((d) => d.longTerm);
  if (rows.length === 0) return;
  push(
    "## 장기 가격 위치 (코드 계산)",
    "",
    "| 종목 | 자료 기간 | 역대 고점 대비 | 지금 가격에 처음 닿은 때 | 10년 범위 안 위치 | 5년 연평균 수익률 | 가장 깊었던 하락 |",
    "|---|---:|---:|---|---:|---:|---|",
  );
  for (const d of rows) {
    const t = d.longTerm!;
    const first = t.priceFirstReached
      ? `${t.priceFirstReached.date.slice(0, 7)} (${plain(t.priceFirstReached.yearsAgo)}년 전${t.priceFirstReached.beforeDataStart ? ", 자료가 시작되는 때" : ""})`
      : "지금이 역대 최고가";
    const range =
      t.rangePosition.y10 !== null
        ? pct(t.rangePosition.y10, 0)
        : t.rangePosition.y5 !== null
          ? `${pct(t.rangePosition.y5, 0)} (5년)`
          : "-";
    const deepest = t.drawdowns[0];
    push(
      `| ${cell(label(d.symbol))} | ${plain(t.years)}년 (${t.since.slice(0, 4)}~) | ${signedPct(t.fromAllTimeHigh)} | ${first} | ${range} | ${t.cagr.y5 === null ? "-" : signedPct(t.cagr.y5)} | ${deepest ? drawdownText(deepest) : "-30% 넘는 하락 없음"} |`,
    );
  }
  push(
    "",
    "_액면분할을 반영한 종가 기준이에요 (배당은 반영하지 않았어요). 범위 안 위치는 그 기간 최저가를 0%, 최고가를 100% 로 봤을 때 지금 가격의 자리예요. 가격이 낮다는 것만으로 싸다는 뜻은 아니에요._",
    "",
  );
}

const ALTMAN_ZONE: Record<string, string> = { safe: "안전", grey: "회색", distress: "위험" };

/** 배수 하나: "33.1배" */
function multiple(v: number | null): string {
  return v === null ? "-" : `${plain(Number(v.toFixed(1)))}배`;
}

/** 과거 회계연도 말 배수와 견준 위치: "PSR 기준 10년 중 20%" */
function historyText(name: string, m: MultipleRange): string | null {
  return m.percentile === null ? null : `${name} 기준 ${m.years}년 중 ${pct(m.percentile, 0)}`;
}

/** 재무 체력과 밸류에이션 (SEC 재무제표로 계산) */
function pushFundamentals(r: ReportInput, label: (s: string) => string, push: Push): void {
  const rows = r.dossiers.filter((d) => d.us?.fundamentals);
  if (rows.length === 0) return;
  const sp = (v: number | null) => (v === null ? "-" : signedPct(v));
  push(
    "## 재무 체력·밸류에이션 (코드 계산)",
    "",
    "| 종목 | 매출 성장 (연평균) | 영업이익률 (최근 · 5년 평균) | ROIC | 순현금 | 주식 수 (3년) | 재무 점수 | 부도 위험 Z |",
    "|---|---:|---:|---:|---:|---:|:---:|---:|",
  );
  for (const d of rows) {
    const f = d.us!.fundamentals!;
    const g = f.growth;
    const growth =
      g.revenueCagr5y !== null ? `${signedPct(g.revenueCagr5y)} (5년)` : g.revenueCagr3y !== null ? `${signedPct(g.revenueCagr3y)} (3년)` : "-";
    const om = f.profitability.operatingMargin;
    const z = f.altmanZ;
    push(
      `| ${cell(label(d.symbol))} | ${growth} | ${pct(om.latest)} · ${pct(om.avg5y)} | ${pct(f.profitability.roic.latest)} | ${f.balance.netCash === null ? "-" : usdShort(f.balance.netCash * 1_000_000)} | ${sp(f.shareholders.dilutedSharesChange3y)} | ${f.piotroski.available > 0 ? `${f.piotroski.score}/${f.piotroski.available}` : "-"} | ${z ? `${plain(z.z)} (${ALTMAN_ZONE[z.zone] ?? z.zone})` : "-"} |`,
    );
  }
  push(
    "",
    "| 종목 | PER | PSR | PBR | FCF 수익률 | 과거와 견준 위치 | 가격에 담긴 FCF 성장 (할인율 8% · 10%) |",
    "|---|---:|---:|---:|---:|---|---:|",
  );
  for (const d of rows) {
    const f = d.us!.fundamentals!;
    const v = f.valuation;
    const h = historyText("PER", v.history.pe) ?? historyText("PSR", v.history.ps) ?? historyText("PBR", v.history.pb) ?? "-";
    const dcf = f.reverseDcf;
    const implied = dcf ? `연 ${sp(dcf.impliedGrowth8)} · ${sp(dcf.impliedGrowth10)}` : "-";
    push(
      `| ${cell(label(d.symbol))} | ${v.now.pe === null ? "적자" : multiple(v.now.pe)} | ${multiple(v.now.ps)} | ${multiple(v.now.pb)} | ${sp(v.now.fcfYield)} | ${h} | ${implied} |`,
    );
  }
  push(
    "",
    "_순현금은 현금과 단기투자에서 장기부채를 뺀 값이에요 (−면 빚이 더 많아요). 주식 수가 +면 주주 몫이 그만큼 묽어진 거예요. 재무 점수는 재무가 좋아지는지 보는 9개 항목 중 통과한 수(피오트로스키 점수)예요. Z 는 알트만 Z 점수로 2.99 를 넘으면 안전, 1.81 아래면 위험 구간이에요 (금융업은 계산하지 않아요). 과거와 견준 위치는 지난 회계연도들 가운데 지금보다 배수가 낮았던 해의 비율이에요 (낮을수록 과거보다 싼 편). 가격에 담긴 FCF 성장은 지금 시가총액이 맞으려면 잉여현금흐름이 앞으로 10년 동안 해마다 얼마나 자라야 하는지예요. 모두 공시 숫자로 만든 근사치예요._",
  );
  const notes = rows.filter((d) => d.us!.fundamentals!.notes.length > 0);
  if (notes.length > 0) {
    push("", "<details><summary>계산할 때 주의한 점</summary>", "");
    for (const d of notes) push(`- ${label(d.symbol)}: ${d.us!.fundamentals!.notes.map(oneLine).join(" / ")}`);
    push("", "</details>");
  }
  push("");
}

/** 큰 달러 금액을 짧게 적는다: $1.2B · $340M · $56K */
function usdShort(v: number): string {
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}$${Number((a / 1e9).toFixed(1))}B`;
  if (a >= 1e6) return `${sign}$${Number((a / 1e6).toFixed(1))}M`;
  if (a >= 1e3) return `${sign}$${Math.round(a / 1e3)}K`;
  return `${sign}$${Math.round(a)}`;
}

function insiderCell(t: InsiderTradeTotals): string {
  if (t.count === 0) return "없음";
  return `${t.count}건 · ${t.people}명${t.value > 0 ? ` · ${usdShort(t.value)}` : ""}`;
}

/** 내부자 거래와 공매도 잔고 (회사 안 사람들과 하락에 돈을 건 사람들의 움직임) */
function pushFlows(r: ReportInput, label: (s: string) => string, push: Push): void {
  const rows = r.dossiers.filter((d) => d.us && (d.us.insiderTrades || d.us.shortInterest));
  if (rows.length === 0) return;
  push(
    "## 내부자 거래·공매도 (코드 계산)",
    "",
    "| 종목 | 내부자 장내 매수 (1년) | 내부자 장내 매도 (1년) | 공매도 잔고 | 3개월 전보다 | 2년 중 위치 | 갚는 데 걸리는 날 | 공매도 기준일 |",
    "|---|---|---|---:|---:|---:|---:|---|",
  );
  const notes: string[] = [];
  for (const d of rows) {
    const it = d.us?.insiderTrades ?? null;
    const si = d.us?.shortInterest ?? null;
    const buys = it ? `${insiderCell(it.last365d.buys)}${it.clusterBuy ? " · 여러 명이 비슷한 때 삼" : ""}` : "-";
    const sells = it ? insiderCell(it.last365d.sells) : "-";
    const short = !si
      ? "-"
      : si.pctOfShares !== null
        ? `발행 주식의 ${pct(si.pctOfShares)}`
        : `${Math.round(si.shortShares).toLocaleString("en-US")}주`;
    if (si?.note) notes.push(`${label(d.symbol)}: ${si.note}`);
    push(
      `| ${cell(label(d.symbol))} | ${buys} | ${sells} | ${short}${si?.note ? " *" : ""} | ${si && si.change3m !== null ? signedPct(si.change3m) : "-"} | ${si && si.percentile2y !== null ? pct(si.percentile2y, 0) : "-"} | ${si && si.daysToCover !== null ? `${plain(si.daysToCover)}일` : "-"} | ${si?.asOf ?? "-"} |`,
    );
  }
  push(
    "",
    "_내부자 거래는 임원·이사·대주주가 공개시장에서 직접 사고판 것만 셌어요 (주식 보상·옵션 행사·세금 원천징수는 뺐어요). 매도에는 미리 정해 둔 계획에 따라 판 것도 섞여 있어요. 공매도 잔고는 한 달에 두 번, 2주쯤 늦게 나와요. 2년 중 위치는 지난 2년 가운데 지금보다 적었던 때의 비율이에요._",
  );
  for (const n of notes) push(`_* ${oneLine(n)}_`);
  push("");
}

/** 애널리스트 추정치와 그 변화 (가까운 분기 하나와 회계연도 하나씩) */
function pushEstimates(r: ReportInput, label: (s: string) => string, push: Push): void {
  const rows = r.dossiers.filter((d) => (d.us?.estimates?.periods.length ?? 0) > 0);
  if (rows.length === 0) return;
  push(
    "## 애널리스트 추정치 변화",
    "",
    "| 종목 | 기간 | EPS 추정 평균 | 30일 전보다 | 90일 전보다 | 최근 30일 상향·하향 | 추정한 사람 |",
    "|---|---|---:|---:|---:|:---:|---:|",
  );
  const rev = (v: number | null) => (v === null ? "-" : signedPct(v));
  for (const d of rows) {
    const periods = d.us?.estimates?.periods ?? [];
    const picked = [periods.find((p) => /quarter/i.test(p.horizon)), periods.find((p) => /year|annual/i.test(p.horizon))].filter(
      (p): p is NonNullable<typeof p> => p !== undefined,
    );
    for (const p of picked.length > 0 ? picked : periods.slice(0, 1)) {
      const kind = /quarter/i.test(p.horizon) ? "분기" : /year|annual/i.test(p.horizon) ? "회계연도" : p.horizon || "기간";
      const upDown =
        p.revisionsUp30d === null && p.revisionsDown30d === null ? "-" : `▲${p.revisionsUp30d ?? 0} ▼${p.revisionsDown30d ?? 0}`;
      push(
        `| ${cell(label(d.symbol))} | ${kind} (~${p.date}) | ${p.epsAvg === null ? "-" : `${p.epsAvg < 0 ? "-" : ""}$${plain(Math.abs(p.epsAvg))}`} | ${rev(p.epsRevision30d)} | ${rev(p.epsRevision90d)} | ${upDown} | ${p.epsAnalysts === null ? "-" : `${p.epsAnalysts}명`} |`,
      );
    }
  }
  push(
    "",
    "_아직 실적이 나오지 않은 기간의 주당순이익(EPS) 추정 평균이에요. 변화가 +면 추정치가 올라간 거예요 (적자 추정이 줄어든 것도 +). 흑자와 적자가 뒤바뀐 경우엔 변화율을 계산하지 않아요(-)._",
    "",
  );
}

function betaCell(b: { value: number; source: string } | null | undefined): string {
  if (!b) return "-";
  return `${b.value.toFixed(2)}${b.source === "finnhub" ? "*" : ""}`;
}

const SCORE_ROWS: [keyof ShadowView["returns"], string][] = [
  ["bot", "봇 (실제)"],
  ["equalRules", "7종목 똑같이, 봇과 같은 규칙"],
  ["equalPlain", "7종목 똑같이, 바로 다 담기"],
  ["benchmark", "기준 지수 그대로 들고 있기"],
  ["noChallenge", "봇에서 도전 몫만 뺀 계좌"],
];

/** 정직한 성적표: 같은 돈으로 굴린 가상 계좌들과의 비교 */
function pushScorecard(r: ReportInput, push: Push): void {
  const s = r.scorecard;
  if (!s) return;
  const n = r.strategy.universe.length;
  push("## 성적표 (가상 계좌와 비교, 코드 계산)", "");
  if (s.decisions <= 1) {
    push(
      `이번 판단부터 기록을 시작했어요. 봇과 같은 돈으로 '${n}종목 똑같이 나눠 담기'와 '${s.benchmarkSymbol} 그대로 들고 있기' 가상 계좌를 함께 굴려서, 다음 판단부터 수익률을 견줘요.`,
      "",
    );
    return;
  }
  push(`| 계좌 (${kstDate(new Date(s.since))}부터, 판단 ${s.decisions}번) | 수익률 |`, "|---|---:|");
  for (const [k, name] of SCORE_ROWS) {
    push(`| ${k === "benchmark" ? `${s.benchmarkSymbol} 그대로 들고 있기` : name.replace("7종목", `${n}종목`)} | ${signedPct(s.returns[k])} |`);
  }
  const gap = (a: number, b: number) => signedPct(a - b);
  push(
    "",
    `- AI 가 종목과 현금 비중을 고른 효과 (봇 − 같은 규칙): ${gap(s.returns.bot, s.returns.equalRules)}`,
    `- 나눠 사기·상한의 효과 (같은 규칙 − 바로 다 담기): ${gap(s.returns.equalRules, s.returns.equalPlain)}`,
    `- ${s.benchmarkSymbol} 대비 (봇 − ${s.benchmarkSymbol}): ${gap(s.returns.bot, s.returns.benchmark)}`,
    `- 도전 몫의 효과 (봇 − 도전 몫 뺀 계좌): ${gap(s.returns.bot, s.returns.noChallenge)}`,
    "",
    "_가상 계좌는 판단할 때의 가격으로만 값을 매기고 수수료·배당은 넣지 않아요. 똑같이 나눠 담는 계좌와 기준 지수 계좌는 현금에서 시작했고, 도전 몫 뺀 계좌는 처음에 봇과 똑같이 들고 시작했어요. 몇 주·몇 달의 차이는 운이 커서, 실력 차이로 보려면 몇 년이 필요해요. 크게 뒤처지는 흐름이 이어지는지 보는 용도예요._",
    "",
  );
}

const GATE_LABEL: Record<string, string> = { normal: "평소대로", half: "절반만", hold: "더 사지 않음" };

/** 칼날 거르기 기록 (아직 매매에는 쓰지 않는다) */
function pushGates(r: ReportInput, label: (s: string) => string, push: Push): void {
  const gates = r.gates ?? [];
  if (gates.length === 0) return;
  push(
    "## 칼날 거르기 (기록만, 아직 매매에 쓰지 않아요)",
    "",
    "_시장 몫(베타 × 기준 지수 수익률)을 빼고도 1개월이나 3개월에 15% 넘게 빠진 종목이에요. 이익 추정치가 뚜렷하게 깎이는 중이면 '더 사지 않음', 재무 체력이 약하면 '절반만'으로 매겨요. 몇 번 기록해 보고 맞는지 확인한 뒤에 실제로 쓸지 정해요._",
    "",
    "| 종목 | 매긴 결과 | 이번에 올린 비중 | 썼다면 막았을 비중 | 이유 |",
    "|---|:---:|---:|---:|---|",
  );
  for (const g of gates) {
    push(
      `| ${cell(label(g.symbol))} | ${GATE_LABEL[g.mode] ?? g.mode} | ${g.raised > 0 ? `+${pct(g.raised)}` : "-"} | ${g.wouldBlock > 0 ? pct(g.wouldBlock) : "-"} | ${cell(g.reasons.join(" / "))} |`,
    );
  }
  push("");
}

/** 지난 판단 복기 */
function pushTrackRecord(r: ReportInput, push: Push): void {
  const t = r.trackRecord;
  if (!t || t.decisions.length === 0) return;
  const bench = t.benchmark ?? "기준 지수";
  const opt = (v: number | null) => (v === null ? "-" : signedPct(v));
  push(
    "## 지난 판단 복기 (코드 계산)",
    "",
    `| 판단한 날 | 그때 목표대로 들고 있었다면 | ${bench} | 차이 | 그때 요약 |`,
    "|---|---:|---:|---:|---|",
  );
  for (const d of t.decisions) {
    const diff = d.portfolioReturn !== null && d.benchmarkReturn !== null ? signedPct(d.portfolioReturn - d.benchmarkReturn) : "-";
    const summary = oneLine(d.summary);
    push(
      `| ${kstDate(new Date(d.at))} (${d.daysAgo}일 전) | ${opt(d.portfolioReturn)} | ${opt(d.benchmarkReturn)} | ${diff} | ${cell(summary.length > 90 ? `${summary.slice(0, 90)}…` : summary)} |`,
    );
  }
  const passedLines = t.decisions
    .slice(0, 3)
    .filter((d) => d.passed.some((p) => p.excessReturn !== null))
    .map(
      (d) =>
        `${kstDate(new Date(d.at))}: ${d.passed
          .filter((p) => p.excessReturn !== null)
          .map((p) => `${p.symbol} ${signedPct(p.excessReturn!)}`)
          .join(", ")}`,
    );
  if (passedLines.length > 0) {
    push("", `_사지 않고(0%) 둔 후보가 그 뒤 ${bench} 보다 얼마나 더(+)·덜(-) 올랐는지: ${passedLines.join(" / ")}_`);
  }
  const s = t.scorecard;
  push(
    "",
    s.adds + s.cuts + s.passes > 0
      ? `_${s.minDays}일 넘게 지난 판단만 보면, 비중을 올린 ${s.adds}번 중 ${s.addsBeat}번은 그 뒤 ${bench} 보다 많이 올랐고, 비중을 내린 ${s.cuts}번 중 ${s.cutsLagged}번은 그 뒤 ${bench} 보다 덜 올랐어요. 사지 않고 둔 ${s.passes}번 중 ${s.passesBeat}번은 그 뒤 ${bench} 보다 많이 올랐어요 (기다리다 놓친 경우)._`
      : `_아직 ${s.minDays}일 넘게 지난 판단이 없어서 성적은 내지 않았어요. 며칠 사이의 등락은 실력보다 운이 커요._`,
    `_'그때 목표대로 들고 있었다면'은 현금 몫을 0% 로 계산한 값이라 ${bench} 와 그대로 비교하기는 어려워요. 기록된 판단은 모두 ${t.totalDecisions}번이에요._`,
    "",
  );
}

/** AI 웹 조사 메모 (길어서 접어 둔다) */
function pushResearch(r: ReportInput, label: (s: string) => string, push: Push): void {
  const x = r.research;
  if (!x || (x.memos.length === 0 && x.issues.length === 0)) return;
  const title = (subject: string) => (subject === MARKET_SUBJECT ? "미국 주식 시장 전체" : label(subject));
  push(
    "## AI 웹 조사 메모",
    "",
    "_AI 가 판단 전에 웹에서 모은 정보예요. 웹에서 가져온 내용이라 틀리거나 오래된 내용이 섞여 있을 수 있어요._",
    "",
  );
  for (const m of x.memos) {
    push(
      "<details>",
      `<summary>${escapeHtml(title(m.subject))} — 검색 ${m.searches}회 · 페이지 ${m.fetches}개 읽음</summary>`,
      "",
      // 메모 안의 소제목이 리포트 제목과 섞이지 않게 한 단계씩 내린다.
      m.memo.replace(/^(#{1,3})(?=\s)/gm, "###$1"),
      "",
    );
    if (m.sources.length > 0) {
      push("AI 가 인용한 주소:", "");
      for (const src of m.sources) push(`- ${src.title ? `${oneLine(src.title)} — ` : ""}<${src.url}>`);
      push("");
    }
    push("</details>", "");
  }
  for (const i of x.issues) push(`- ${title(i.subject)}: 조사하지 못했어요 — ${oneLine(i.error)}`);
  if (x.issues.length > 0) push("");
}
