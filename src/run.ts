import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { AnalystError, type Analyst, type AnalystResult, type PortfolioView } from "./ai/analyst";
import { buildResearchSubjects, type Researcher, type ResearchResult } from "./ai/research";
import type { Paths, Strategy } from "./config";
import type { AlphaVantageClient } from "./data/alphavantage";
import type { DartClient } from "./data/dart";
import { buildBenchmarks, buildDossiers } from "./data/dossier";
import type { FinnhubClient } from "./data/finnhub";
import { withFresherVix, type FredClient, type MacroSnapshot } from "./data/macro";
import type { NewsItem, NewsProvider } from "./data/news";
import type { CboeClient, FinraClient, VolatilityStructure } from "./data/positioning";
import type { SecClient } from "./data/sec";
import { estimateBeta, portfolioBeta, type BetaEstimate } from "./engine/beta";
import { crashGate, gateShadow, type GateResult } from "./engine/crash-gate";
import { executePlan } from "./engine/executor";
import { buyStepWithOrderFloor, firstBySymbol, normalizeDecision, NOT_LOWERED_TOLERANCE } from "./engine/guardrails";
import { checkTradingWindow } from "./engine/market-hours";
import { computeQuantSignals } from "./engine/quant";
import { planOrders } from "./engine/rebalance";
import { classifyRegime, regimeBuyStep } from "./engine/regime";
import { scenarioValue } from "./engine/scenarios";
import { shadowHeldSymbols, updateShadow, type ShadowView } from "./engine/shadow";
import { buildTrackRecord } from "./engine/track-record";
import { findReviewTriggers, markAlertsFired } from "./engine/triggers";
import type { Notifier } from "./notify";
import { renderReport, summarizeForNotice, telegramSummary, writeReport, type ReportInput } from "./report";
import {
  addAiSpend,
  cutUnfinished,
  Ledger,
  loadState,
  MAX_DECISION_HISTORY,
  saveState,
  spendMonth,
  updateLessons,
  type ModeState,
  type PendingCut,
} from "./state";
import type { Broker } from "./toss/types";
import { currencyOf, errorMessage, formatMoney, kstDate, kstDateTime, kstStamp, num, pct, roundQty, roundTo } from "./util";

export interface RunDeps {
  broker: Broker;
  analyst: Analyst;
  news: NewsProvider | null;
  dart: DartClient | null;
  /** 미국 종목 영문 뉴스·지표·애널리스트 (없으면 null) */
  finnhub?: FinnhubClient | null;
  /** 미국 SEC 공시·재무제표 (없으면 null) */
  sec?: SecClient | null;
  /** 미국 거시 지표 (FRED) */
  fred?: FredClient | null;
  /** 변동성 지수 기간 구조·풋/콜 비율 (CBOE) */
  cboe?: CboeClient | null;
  /** 공매도 잔고 (FINRA) */
  finra?: FinraClient | null;
  /** 추정치·실적 설명회 원문·기관 보유 (Alpha Vantage) */
  alphaVantage?: AlphaVantageClient | null;
  /** 판단 전에 웹에서 최신 정보를 모으는 조사 담당 AI (없으면 조사 없이 판단한다) */
  researcher?: Researcher | null;
  paths: Paths;
  notify: Notifier;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
  /** 주문 체결 확인 간격 (테스트에서 줄인다) */
  pollIntervalMs?: number;
}

export interface RunOptions {
  /** LIVE_TRADING=true 이고 --dry-run 이 아닐 때만 true */
  live: boolean;
  /** 리밸런싱 주기를 무시하고 지금 판단 */
  force?: boolean;
  /** 장 시간 확인을 건너뜀 (실전 스위치가 꺼져 있을 때만 허용) */
  anytime?: boolean;
}

export interface RunOutcome {
  status: "SKIPPED" | "HALTED" | "AI_FAILED" | "DONE";
  reason: string;
  reportPath?: string;
}

const HOUR = 3_600_000;
/** 정해진 시각에 조금 늦거나 일찍 돌아도 주기가 밀리지 않게 둔 여유 */
const CADENCE_TOLERANCE = 6 * HOUR;
/** 이보다 오래된 미완료 주문은 새 매매를 막지 않는다 (당일 주문은 장 마감 때 정리된다) */
const STALE_OPEN_ORDER = 3 * 24 * HOUR;
const UNRESOLVED_GRACE = 15 * 60_000;

/**
 * 한 번 돌 때의 전체 흐름.
 * 멈춤 조건 확인 → 장 시간 → 지난 주문 정리 → 계좌·시세 → 손실 한도(매번) → 주기·가격 조건 확인 → AI 비용 한도
 * → 자료·퀀트 지표·거시 지표 수집 → AI 웹 조사 → AI 판단(강세·약세 토론 → 매니저) → 안전장치(변동성 상한·나눠 사기 등)로 보정 → 주문 계획
 * → (실전 스위치가 켜져 있으면) 주문 → 리포트·알림
 */
export async function runCycle(strategy: Strategy, deps: RunDeps, opts: RunOptions): Promise<RunOutcome> {
  if (opts.live && opts.anytime) throw new Error("실전 모드에서는 --anytime 을 쓸 수 없어요. 주문은 장 시간에만 내요.");

  const { broker, paths, log } = deps;
  const now = deps.now();
  const market = strategy.market;
  const money = (v: number) => formatMoney(v, market);
  const state = await loadState(paths.state);
  state.lastRunAt = now.toISOString();
  const mode: ModeState = opts.live ? (state.live ??= {}) : (state.dry ??= {});

  const skip = async (reason: string): Promise<RunOutcome> => {
    await saveState(paths.state, state);
    log(`이번엔 쉬어요: ${reason}`);
    return { status: "SKIPPED", reason };
  };
  const halt = async (reason: string): Promise<RunOutcome> => {
    // 시험 실행(실전 스위치 꺼짐)은 알림만 하고 봇 상태를 바꾸지 않는다.
    if (opts.live) {
      state.halted = { reason, at: now.toISOString() };
      state.haltNotifiedOn = kstDate(now);
    }
    await saveState(paths.state, state);
    await deps.notify({
      level: "error",
      title: opts.live ? "자동매매를 멈췄어요" : "[실전 스위치 꺼짐] 실전이었다면 여기서 멈췄어요",
      body: opts.live ? `${reason}\n\n확인한 뒤 'npm run bot -- resume' 으로 다시 켤 수 있어요.` : reason,
    });
    return { status: "HALTED", reason };
  };

  // 1. 멈춤 조건
  if (existsSync(paths.stopFile)) return skip("STOP 파일이 있어요 (지우면 다시 돌아요)");
  if (strategy.universe.length === 0) return skip("config/strategy.json 의 universe(후보 종목)가 비어 있어요");
  if (state.halted) {
    if (state.haltNotifiedOn !== kstDate(now)) {
      state.haltNotifiedOn = kstDate(now);
      await deps.notify({
        level: "warn",
        title: "자동매매가 멈춰 있어요",
        body: `${state.halted.reason}\n(멈춘 시각 ${kstDateTime(new Date(state.halted.at))})\n확인한 뒤 'npm run bot -- resume' 으로 다시 켜세요.`,
      });
    }
    await saveState(paths.state, state);
    log(`멈춰 있어요: ${state.halted.reason}`);
    return { status: "HALTED", reason: state.halted.reason };
  }

  // 2. 장 시간
  if (!opts.anytime) {
    const w = await checkTradingWindow(broker, market, now);
    if (!w.open) return skip(w.reason);
  }

  // 3. 지난 주문 정리
  const ledger = await Ledger.load(paths.ledger);
  if (ledger.open().length > 0) {
    const rec = await ledger.reconcile(broker, now);
    if (rec.updated > 0) log(`지난 주문 ${rec.updated}건의 상태를 갱신했어요`);
    if (rec.unresolved.length > 0) {
      const list = rec.unresolved
        .map((e) => `${e.symbol} ${e.side === "BUY" ? "매수" : "매도"} (${kstDateTime(new Date(e.createdAt))}${e.error ? `, ${e.error}` : ""})`)
        .join(", ");
      const stale = rec.unresolved.some((e) => now.getTime() - Date.parse(e.createdAt) > UNRESOLVED_GRACE);
      if (stale) {
        return halt(`접수됐는지 확인할 수 없는 주문이 있어요: ${list}. 토스증권 앱의 주문 내역을 확인해 주세요.`);
      }
      return skip(`방금 낸 주문의 접수 여부를 확인하는 중이에요: ${list}`);
    }
    const waiting = ledger.open().filter((e) => now.getTime() - Date.parse(e.createdAt) < STALE_OPEN_ORDER);
    if (waiting.length > 0) return skip(`체결을 기다리는 지난 주문이 ${waiting.length}건 있어요. 정리된 뒤 판단해요`);
  }

  // 4. 계좌·시세
  const runId = `${kstStamp(now)}-${randomBytes(3).toString("hex")}`;
  log(`실행 ${runId} (${opts.live ? "실전" : "실전 스위치 꺼짐 — 주문 안 냄"})`);
  const ledgerHoldings = ledger.holdings(market);
  const netInvested = ledger.netInvested(market);
  const allowance = Math.max(0, strategy.budget - netInvested);
  const overview = await broker.getHoldings();
  const buyingPower = await broker.getBuyingPower(currencyOf(market));
  const brokerQty = new Map<string, number>();
  for (const h of overview.items) brokerQty.set(h.symbol, (brokerQty.get(h.symbol) ?? 0) + num(h.quantity));

  const symbols = [...new Set([...strategy.universe, ...ledgerHoldings.keys()])];
  const stocks = new Map((await broker.getStocks(symbols)).map((s) => [s.symbol, s]));
  const prices = new Map<string, number>();
  for (const p of await broker.getPrices(symbols)) {
    const v = num(p.lastPrice);
    if (v > 0) prices.set(p.symbol, v);
  }

  // 5. 봇 몫의 보유 (장부 기준, 실제 계좌보다 많으면 실제 수량까지만)
  const notes: string[] = [];
  const universe = new Set(strategy.universe);
  const positions: PortfolioView["positions"] = [];
  let ledgerValue = 0;
  let allPriced = true;
  for (const [symbol, h] of ledgerHoldings) {
    const price = prices.get(symbol) ?? 0;
    if (!(price > 0)) allPriced = false;
    // 성과(손실 한도) 계산은 장부 수량 기준: 봇이 산 주식을 직접 팔아도 손실로 잡히지 않게 한다.
    ledgerValue += h.quantity * price;
    const actual = brokerQty.get(symbol) ?? 0;
    const qty = Math.min(h.quantity, actual);
    if (actual < h.quantity) {
      notes.push(`${symbol}: 봇 장부엔 ${h.quantity}주인데 실제 계좌엔 ${actual}주예요. 직접 파셨다면 실제 수량 기준으로 운용하고, 판 돈은 봇 예산으로 돌아오지 않아요.`);
    }
    if (!universe.has(symbol)) {
      notes.push(`${symbol}: 후보 목록에서 빠진 종목이라 건드리지 않아요 (봇 보유 ${qty}주)`);
      continue;
    }
    if (qty <= 0) continue;
    const avgCost = h.quantity > 0 ? h.cost / h.quantity : null;
    positions.push({
      symbol,
      name: stocks.get(symbol)?.name ?? symbol,
      quantity: qty,
      avgCost: avgCost === null ? null : roundTo(avgCost, 4),
      price,
      value: qty * price,
      weight: 0,
      pnlPct: avgCost && price > 0 ? price / avgCost - 1 : null,
    });
  }
  const botCash = Math.max(0, Math.min(allowance, buyingPower));
  if (buyingPower < allowance) {
    notes.push(`계좌의 매수 가능 금액(${money(buyingPower)})이 남은 예산(${money(allowance)})보다 적어서 ${money(botCash)}까지만 써요`);
  }
  const positionsValue = positions.reduce((a, p) => a + p.value, 0);
  const sleeveEquity = positionsValue + botCash;
  for (const p of positions) p.weight = sleeveEquity > 0 ? p.value / sleeveEquity : 0;
  // 계좌 현금이 남은 예산보다 적으면 운용 금액이 그만큼 작게 잡혀서, 주가가 그대로여도 비중이 커 보인다.
  // '예산만큼 현금이 있었다면'의 운용 금액과 견줘 몇 배 크게 잡혔는지를 안전장치에 넘겨서, 그 이유만으로는 팔지 않게 한다.
  const weightInflation = sleeveEquity > 0 ? Math.max(1, (positionsValue + allowance) / sleeveEquity) : 1;
  const performanceEquity = ledgerValue + allowance;

  // 6. 손실 한도 (판단하는 날이 아니어도 돌 때마다 확인한다. AI 를 부르지 않아 비용이 없다)
  if (!allPriced) {
    notes.push("현재가를 받지 못한 보유 종목이 있어 이번엔 손실 한도 확인을 건너뛰었어요");
  } else if (performanceEquity < strategy.stopIfEquityBelow * strategy.budget) {
    return halt(
      `봇 평가 금액이 ${money(performanceEquity)}로 예산(${money(strategy.budget)})의 ${pct(strategy.stopIfEquityBelow, 0)} 아래로 내려갔어요. 더 잃지 않게 멈췄어요. 계속하려면 상황을 확인하고 config 의 stopIfEquityBelow 를 낮춘 뒤 resume 하세요.`,
    );
  }

  // 7. 판단 주기와 가격 조건 (판단할 날이 아니고 가격 조건도 없으면 여기서 쉰다. AI 를 부르지 않아 비용이 없다)
  const triggers = findReviewTriggers(strategy, prices, mode, market);
  const triggerText = triggers.map((t) => t.text).join(" / ");
  let reviewReason: string;
  if (opts.force) reviewReason = "직접 실행 (주기와 상관없이 판단)";
  else if (!mode.lastDecisionAt) reviewReason = "첫 판단";
  else {
    const nextAt = Date.parse(mode.lastDecisionAt) + strategy.rebalanceEveryDays * 24 * HOUR - CADENCE_TOLERANCE;
    if (now.getTime() >= nextAt) reviewReason = "정기 판단";
    else if (triggers.length > 0) reviewReason = "앞당긴 판단";
    else return skip(`리밸런싱 주기(${strategy.rebalanceEveryDays}일)가 아직이에요. 다음 판단은 ${kstDate(new Date(nextAt))} 이후`);
  }
  if (triggers.length > 0) {
    reviewReason += ` — ${triggerText}`;
    log(`가격 조건: ${triggerText}`);
  }

  // 8. 쓸 돈 확인: 봇 보유도 없고 현금도 없으면 판단해도 할 수 있는 게 없어서 AI 비용을 아낀다.
  //    (--force 로 직접 돌리면 판단만 해 본다.) 이때는 판단 주기를 갱신하지 않아서, 돈이 생기면 다음 실행 때 바로 판단한다.
  if (!opts.force && positions.length === 0 && botCash < Math.max(strategy.minTradeAmount, 0.01)) {
    const reason = `쓸 수 있는 돈이 없어서 판단을 쉬어요 (매수 가능 금액 ${money(buyingPower)}). ${
      market === "US" ? "토스증권 앱에서 원화를 달러로 바꿔 두면" : "계좌에 돈을 넣어 두면"
    } 다음 실행 때 판단해요.`;
    if (state.noCashNotifiedOn !== kstDate(now)) {
      state.noCashNotifiedOn = kstDate(now);
      const alerts = triggers.filter((t) => t.kind === "alert");
      await deps.notify({
        level: "warn",
        title: `${opts.live ? "" : "[실전 스위치 꺼짐] "}쓸 수 있는 돈이 없어요`,
        body: alerts.length > 0 ? `가격 조건: ${alerts.map((t) => t.text).join(" / ")}\n\n${reason}` : reason,
      });
    }
    return skip(reason);
  }

  // 9. AI 비용 한도 (한 달 추정 비용이 한도에 닿으면 그달엔 판단을 쉰다)
  const month = spendMonth(now);
  const spent = state.aiSpend?.[month] ?? 0;
  const aiBudget = strategy.ai.monthlyBudgetUsd;
  if (aiBudget > 0 && spent >= aiBudget) {
    const alerts = triggers.filter((t) => t.kind === "alert");
    if (alerts.length > 0) {
      markAlertsFired(mode, alerts, now);
      await deps.notify({
        level: "warn",
        title: `${opts.live ? "" : "[실전 스위치 꺼짐] "}감시 가격에 닿았어요 (AI 판단은 비용 한도로 쉬어요)`,
        body: alerts.map((t) => t.text).join("\n"),
      });
    }
    if (state.aiBudgetNotified !== month) {
      state.aiBudgetNotified = month;
      await deps.notify({
        level: "warn",
        title: "이번 달 AI 비용 한도에 닿았어요",
        body: `이번 달 AI 비용이 약 $${spent.toFixed(2)}로 한도($${aiBudget})에 닿아서, 다음 달까지 AI 판단과 매매를 쉬어요. 손실 한도 확인은 계속해요. 한도를 바꾸려면 config 의 ai.monthlyBudgetUsd 를 고치세요.`,
      });
    }
    return skip(`이번 달 AI 비용(약 $${spent.toFixed(2)})이 한도($${aiBudget})에 닿았어요`);
  }

  // 10. 자료·퀀트 지표 수집
  log(`후보 ${strategy.universe.length}개 종목의 자료를 모아요`);
  const dossiers = await buildDossiers(strategy.universe, stocks, prices, strategy, {
    broker,
    news: deps.news,
    dart: deps.dart,
    finnhub: deps.finnhub ?? null,
    sec: deps.sec ?? null,
    finra: deps.finra ?? null,
    alphaVantage: deps.alphaVantage ?? null,
    cacheDir: paths.cacheDir,
    now,
    log,
  });
  const benchmarks = await buildBenchmarks(
    broker,
    strategy.benchmarks ?? (market === "US" ? ["SPY", "QQQ"] : []),
    notes,
  );
  // 퀀트 지표와 변동성 상한 (첫 기준 종목 대비 초과 수익률). 투자자 메모도 함께 붙인다.
  const riskLimits = { maxWeightPerStock: strategy.maxWeightPerStock, maxRiskPerStock: strategy.maxRiskPerStock };
  const caps = new Map<string, { max: number; reason: string }>();
  for (const d of dossiers) {
    d.quant = computeQuantSignals(d.price, benchmarks[0] ?? null, riskLimits, {
      window: strategy.volatilityWindow,
      volatility1y: d.longTerm?.volatility1y ?? null,
    });
    d.investorNote = strategy.investorNotes[d.symbol] ?? null;
    caps.set(d.symbol, { max: d.quant.maxWeight, reason: d.quant.maxWeightReason });
  }
  // 베타 (첫 기준 종목 대비). 일봉이 짧으면 Finnhub 값을 쓴다. 리포트와 AI 에게 참고로만 보여 준다.
  const benchmark0 = benchmarks[0] ?? null;
  const betas = new Map<string, BetaEstimate | null>();
  for (const d of dossiers) {
    const b = benchmark0 ? estimateBeta(d.dailyCloses, benchmark0.closes, d.us?.metrics?.["beta"]) : null;
    if (d.quant) d.quant.beta = b;
    betas.set(d.symbol, b);
  }
  const betaNow = benchmark0 ? portfolioBeta(positions.map((p) => [p.symbol, p.weight]), betas) : null;
  // 칼날 거르기: 시장 몫을 빼고도 크게 빠진 종목에 매긴 결과. 아직 기록만 하고 AI 에게도 넘기지 않는다.
  const gates: GateResult[] = [];
  for (const d of dossiers) {
    const g = crashGate({
      symbol: d.symbol,
      price: d.price,
      benchmark: benchmark0?.price,
      beta: betas.get(d.symbol),
      estimates: d.us?.estimates,
      fundamentals: d.us?.fundamentals,
      lastPrice: d.lastPrice,
    });
    if (g) gates.push(g);
  }

  // 거시 지표·변동성 구조·시장 뉴스 (미국만). 하나가 실패해도 나머지로 계속한다.
  let macro: MacroSnapshot | null = null;
  let volatility: VolatilityStructure | null = null;
  let marketNews: NewsItem[] = [];
  if (market === "US") {
    const quietly = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (err) {
        notes.push(`${label}을(를) 받지 못했어요: ${errorMessage(err)}`);
        return null;
      }
    };
    const { fred, cboe, finnhub } = deps;
    if (fred || cboe) log("거시 지표와 시장 긴장도를 모아요");
    if (fred) macro = await quietly("거시 지표(FRED)", () => fred.snapshot(now));
    if (cboe) volatility = await quietly("변동성 지수 구조(CBOE)", () => cboe.volatility(now));
    // FRED 의 VIX 는 하루 이틀 늦다. CBOE 에서 더 최근 값을 받았으면 시장 긴장도를 그 값으로 매긴다.
    if (macro && volatility && volatility.vix !== null) {
      macro = withFresherVix(macro, { value: volatility.vix, asOf: volatility.asOf });
    }
    if (finnhub) marketNews = (await quietly("시장 뉴스(Finnhub)", () => finnhub.marketNews({ lookbackDays: 3, limit: 15, now }))) ?? [];
  }

  // 지난 판단 복기 자료 (첫 기준 종목 대비)
  const benchmarkNow = benchmarks[0] ? { symbol: benchmarks[0].symbol, price: benchmarks[0].price.lastClose } : null;
  const trackRecord = buildTrackRecord(mode.history, prices, benchmarkNow, now);

  // 시장 국면 (첫 기준 종목의 추세 + VIX·시장 긴장도). 하락장이면 나눠 사기 폭을 줄인다.
  const regime = classifyRegime(benchmarks[0] ?? null, {
    vix: volatility?.vix ?? macro?.stress?.components.vix ?? null,
    stress: macro?.stress?.score ?? null,
  });
  if (regime) log(`시장 국면: ${regime.label} (${regime.reasons.join(", ")})`);
  const buyStep = regimeBuyStep(strategy.maxBuyStepPerDecision, regime, strategy.bearMarketBuyStepFactor);
  const regimeNote =
    regime && buyStep < strategy.maxBuyStepPerDecision
      ? `${regime.label}이라 나눠 사기 폭을 ${Math.round(strategy.maxBuyStepPerDecision * 100)}%p 에서 ${Math.round(buyStep * 1000) / 10}%p 로 줄였어요`
      : null;

  // 나눠 사기: 한 번에 올릴 수 있는 비중 폭. 계좌가 작아서 그 폭이 최소 주문 금액에도 못 미치면
  // 아무것도 못 사게 되니까, 최소 주문 금액만큼은 올릴 수 있게 한다.
  const maxBuyStep = buyStepWithOrderFloor(buyStep, sleeveEquity, {
    market,
    minTradeAmount: strategy.minTradeAmount,
    rebalanceThreshold: strategy.rebalanceThreshold,
  });
  let usdKrw: number | null = null;
  try {
    usdKrw = await broker.getUsdKrwRate();
  } catch {
    usdKrw = null;
  }

  const portfolio: PortfolioView = {
    currency: currencyOf(market),
    sleeveEquity,
    cash: botCash,
    budget: strategy.budget,
    netInvested,
    positions,
    ...(betaNow && benchmark0
      ? { beta: { benchmark: benchmark0.symbol, value: betaNow.value, unknown: betaNow.unknown, unknownWeight: betaNow.unknownWeight } }
      : {}),
  };
  const baseReport: ReportInput = {
    now,
    live: opts.live,
    strategy,
    sleeveEquity,
    performanceEquity,
    botCash,
    positions,
    dossiers,
    analysis: null,
    targets: null,
    plan: null,
    execution: null,
    notes,
    usdKrw,
    benchmarks,
    reviewReason,
    triggers: triggers.map((t) => t.text),
    aiMonth: { spent, budget: aiBudget },
    macro,
    volatility,
    trackRecord,
    regime,
    regimeNote,
  };

  // 11. AI 웹 조사: 내부 자료에 없는 최신 정보(컨센서스, 경영진 발언, 선행 신호, 일정)를 모은다.
  //     실패해도 판단은 계속한다. 실패한 조사는 AI 에게 '조사 못 함'으로 알린다.
  let research: ResearchResult | null = null;
  if (deps.researcher && market === "US") {
    const subjects = buildResearchSubjects(dossiers, { macro, includeMarket: strategy.ai.research.market });
    log(`AI 가 웹에서 최신 정보를 조사해요 (${subjects.length}건). 5~10분쯤 걸려요`);
    try {
      research = await deps.researcher.research(subjects, now);
      addAiSpend(state, now, research.estimatedCostUsd);
      if (research.issues.length > 0) {
        notes.push(`웹 조사 ${research.issues.length}건이 실패했어요: ${research.issues.map((i) => `${i.subject} (${i.error})`).join(" / ")}`);
      }
    } catch (err) {
      notes.push(`웹 조사를 하지 못했어요: ${errorMessage(err)}`);
    }
    baseReport.research = research;
  }

  // 지난 판단에서 AI 가 비중을 낮춰 팔기로 했는데 아직 다 팔리지 않은 종목 (주문 실패·미룸). AI 에게 알리고 13단계에서 쓴다.
  const heldQuantity = new Map(positions.map((p) => [p.symbol, p.quantity]));
  const unfinishedCuts = new Map<string, PendingCut>();
  for (const [symbol, cut] of Object.entries(mode.pendingCuts ?? {})) {
    if (universe.has(symbol) && cut && cutUnfinished(cut, heldQuantity.get(symbol) ?? 0)) unfinishedCuts.set(symbol, cut);
  }

  // 도전 몫 (둘 다 0 보다 커야 켜진다)
  const challengeLimits =
    strategy.challengeMaxWeightPerStock > 0 && strategy.challengeMaxTotalWeight > 0
      ? { maxPerStock: strategy.challengeMaxWeightPerStock, maxTotal: strategy.challengeMaxTotalWeight }
      : undefined;

  // 12. AI 판단
  let analysis: AnalystResult;
  try {
    log(
      strategy.ai.debate
        ? `AI(${strategy.ai.model})가 강세·약세 토론 뒤 결정해요. 자료가 많으면 10분 넘게 걸려요`
        : `AI(${strategy.ai.model})에게 판단을 맡겨요. 1~3분쯤 걸려요`,
    );
    analysis = await deps.analyst.decide({
      now,
      market,
      portfolio,
      constraints: {
        maxWeightPerStock: strategy.maxWeightPerStock,
        minCashWeight: strategy.minCashWeight,
        rebalanceEveryDays: strategy.rebalanceEveryDays,
        minTradeAmount: strategy.minTradeAmount,
        maxWeightBySymbol: Object.fromEntries([...caps].map(([symbol, c]) => [symbol, c.max])),
        maxBuyStep,
        sellOnVolatilityCap: strategy.sellOnVolatilityCap,
        holdWinners: strategy.holdWinners,
        ...(challengeLimits ? { challenge: challengeLimits } : {}),
      },
      dossiers,
      previous: mode.lastDecision ?? null,
      unfinishedCuts: [...unfinishedCuts].map(([symbol, cut]) => ({ symbol, baseline: cut.baseline })),
      benchmarks,
      reviewReason,
      investorProfile: strategy.investorProfile ?? null,
      macro,
      volatility,
      marketNews,
      research: research ? { memos: research.memos, issues: research.issues } : null,
      trackRecord,
      regime,
      regimeNote,
      lessons: mode.lessons ?? null,
    });
  } catch (err) {
    const reason = errorMessage(err);
    if (err instanceof AnalystError) addAiSpend(state, now, err.spentUsd);
    const reportPath = await writeReport(
      paths.reportsDir,
      runId,
      // 웹 조사에 쓴 비용도 이번 달 합계에 보이게 한다.
      renderReport({ ...baseReport, analysisError: reason, aiMonth: { spent: state.aiSpend?.[month] ?? spent, budget: aiBudget } }),
    );
    mode.lastReport = reportPath;
    await saveState(paths.state, state);
    await deps.notify({
      level: "error",
      title: "AI 판단 실패 — 이번엔 매매하지 않아요",
      body: triggers.length > 0 ? `가격 조건: ${triggerText}\n\n${reason}` : reason,
    });
    return { status: "AI_FAILED", reason, reportPath };
  }

  addAiSpend(state, now, analysis.estimatedCostUsd);

  // 13. 안전장치(종목당·변동성 상한, 나눠 사기, 오른 종목 덜 팔기, 최소 현금)로 보정 → 주문 계획 → 주문
  // 오른 종목 덜 팔기는 지난번 AI 가 원한 비중(ai_weight, 없으면 target_weight)과 비교한다.
  // 다만 지난 판단에서 AI 가 비중을 낮춰 팔기로 한 주식이 아직 남아 있으면(주문 실패·미룸), 낮추기 전 비중과 비교한다.
  // 그래야 AI 가 같은 비중을 다시 적었을 때 '낮추지 않았다'로 읽혀서 그 주식을 계속 들고 있는 일이 없다.
  const previousTargets = new Map<string, number>();
  for (const p of mode.lastDecision?.positions ?? []) {
    const cut = unfinishedCuts.get(p.symbol);
    if (cut) {
      const now = `지금 ${roundTo(heldQuantity.get(p.symbol) ?? 0, 6)}주, 남기려던 수량 ${cut.to}주`;
      const left = opts.live
        ? `지난 판단에서 팔기로 한 만큼이 아직 다 팔리지 않았어요 (${now})`
        : `지난 시험 실행에서 팔기로 한 만큼이 그대로 있어요 (시험 실행이라 주문을 내지 않았어요. ${now})`;
      notes.push(
        `${p.symbol}: ${left}. AI 가 이번에도 낮춘 비중을 적으면 그 비중에 맞춰 다시 팔아요. 차이가 리밸런싱 문턱보다 작으면 이번엔 팔지 않아요.`,
      );
      if (cut.baseline !== null) previousTargets.set(p.symbol, cut.baseline);
      continue;
    }
    previousTargets.set(p.symbol, p.ai_weight ?? p.target_weight);
  }
  const targets = normalizeDecision(
    analysis.decision,
    strategy.universe,
    new Map(positions.map((p) => [p.symbol, p.weight])),
    {
      maxWeightPerStock: strategy.maxWeightPerStock,
      minCashWeight: strategy.minCashWeight,
      caps,
      sellOnVolatilityCap: strategy.sellOnVolatilityCap,
      maxBuyStep,
      weightInflation,
      ...(strategy.holdWinners && previousTargets.size > 0 ? { holdWinners: { previousTargets } } : {}),
      ...(challengeLimits ? { challenge: challengeLimits } : {}),
    },
  );
  const plan = planOrders({
    market,
    positions: positions.map((p) => ({ symbol: p.symbol, quantity: p.quantity })),
    prices,
    weights: targets.weights,
    botCash,
    buyBlocked: new Set(dossiers.filter((d) => d.buyBlocked).map((d) => d.symbol)),
    maxOrderAmount: strategy.maxOrderAmount,
    minTradeAmount: strategy.minTradeAmount,
    maxOrdersPerRun: strategy.maxOrdersPerRun,
    rebalanceThreshold: strategy.rebalanceThreshold,
    ...(targets.challenge?.size ? { smallEntry: targets.challenge } : {}),
  });
  log(`주문 계획 ${plan.orders.length}건${opts.live ? "" : " (실전 스위치가 꺼져 있어 내지 않아요)"}`);
  const execution = await executePlan(broker, ledger, plan.orders, {
    live: opts.live,
    market,
    runId,
    budget: strategy.budget,
    maxOrderAmount: strategy.maxOrderAmount,
    now: deps.now,
    sleep: deps.sleep,
    pollIntervalMs: deps.pollIntervalMs,
    log,
  });

  // 14. 기록·리포트·알림
  // 같은 종목이 두 번 나오면 안전장치처럼 처음 값을 쓴다
  const decided = firstBySymbol(analysis.decision.positions);
  // 칼날 거르기를 실제로 썼다면 이번 판단에서 무엇이 달라졌을지 (기록만)
  const weightNow = new Map(positions.map((p) => [p.symbol, p.weight]));
  const gateShadows = gates.map((g) =>
    gateShadow(g, weightNow.get(g.symbol) ?? 0, targets.weights.get(g.symbol) ?? weightNow.get(g.symbol) ?? 0, maxBuyStep),
  );
  const betaTarget = benchmark0 ? portfolioBeta(targets.weights, betas) : null;
  // 정직한 성적표: 같은 돈으로 굴리는 가상 계좌들 (매매에는 쓰지 않는다). 실패해도 판단 결과는 그대로 남긴다.
  let scorecard: ShadowView | null = null;
  // 주문을 내지 않는 실행에선 봇 쪽이 움직이지 않아 견줄 수 없으니 실전에서만 기록한다
  if (!opts.live) {
    // 비교하지 않음
  } else if (benchmark0 && !allPriced) {
    notes.push("현재가를 받지 못한 보유 종목이 있어 이번엔 성적표(가상 계좌 비교)를 갱신하지 않았어요");
  } else if (benchmark0) {
    try {
      // 기준 지수 계좌는 처음 정한 종목(보통 SPY)만 따른다. 가상 계좌가 들고 있는데 후보에서 빠진 종목의 현재가도 받는다.
      const benchSymbol = mode.shadow?.benchmarkSymbol ?? benchmark0.symbol;
      const extra = [benchSymbol, ...shadowHeldSymbols(mode.shadow)].filter((s) => !prices.has(s));
      const shadowPrices = new Map(prices);
      if (extra.length > 0) {
        try {
          for (const p of await broker.getPrices([...new Set(extra)])) {
            if (num(p.lastPrice) > 0) shadowPrices.set(p.symbol, num(p.lastPrice));
          }
        } catch {
          // 못 받은 종목은 가상 계좌가 지난번 가격으로 잰다
        }
      }
      const benchmarkPrice = shadowPrices.get(benchSymbol) ?? benchmarks.find((b) => b.symbol === benchSymbol)?.price.lastClose ?? null;
      const updated = updateShadow(mode.shadow, {
        now,
        botEquity: performanceEquity,
        budget: strategy.budget,
        netInvested,
        botHoldings: new Map([...ledgerHoldings].map(([s, h]) => [s, h.quantity])),
        // 계좌 달러가 남은 예산보다 적으면 봇은 일부만 굴린다. 가상 계좌도 같은 만큼만 굴리게 비율을 넘긴다
        // (안전장치의 weightInflation 은 운용 금액이 0 이면 1 로 두지만, 여기선 굴린 것이 없으면 0 이다)
        investable: performanceEquity > 0 ? Math.min(1, (ledgerValue + botCash) / performanceEquity) : 1,
        sleeveInvestable: positionsValue + allowance > 0 ? Math.min(1, sleeveEquity / (positionsValue + allowance)) : 1,
        universe: strategy.universe,
        prices: shadowPrices,
        benchmarkSymbol: benchSymbol,
        benchmarkPrice,
        botTargets: targets.weights,
        challenge: targets.challenge ?? new Set(),
        market,
        limits: {
          maxWeightPerStock: strategy.maxWeightPerStock,
          minCashWeight: strategy.minCashWeight,
          caps,
          sellOnVolatilityCap: strategy.sellOnVolatilityCap,
          maxBuyStep,
        },
        holdWinners: strategy.holdWinners,
        buyBlocked: new Set(dossiers.filter((d) => d.buyBlocked).map((d) => d.symbol)),
        maxOrderAmount: strategy.maxOrderAmount,
        minTradeAmount: strategy.minTradeAmount,
        maxOrdersPerRun: strategy.maxOrdersPerRun,
        rebalanceThreshold: strategy.rebalanceThreshold,
      });
      mode.shadow = updated.state;
      scorecard = updated.view;
    } catch (err) {
      notes.push(`성적표(가상 계좌 비교)를 갱신하지 못했어요: ${errorMessage(err)}`);
    }
  }
  // AI 가 비중을 낮춰서 팔기로 한 매도를 적어 둔다 (주문 결과와 상관없이). 다음 판단 때 수량으로 다 팔렸는지 확인한다.
  // AI 가 빠뜨렸거나 지난번보다 낮추지 않은 종목의 매도는 상한이나 최소 현금 때문이라 적지 않는다.
  // 그런 매도는 안 팔렸으면 다음 판단에서 같은 규칙이 다시 판다. 여기에 적으면 그 뒤에 AI 가 실제로 낮춘 비중을 놓치게 된다.
  const pendingCuts: Record<string, PendingCut> = {};
  for (const o of plan.wantedSells) {
    const p = decided.get(o.symbol);
    if (!p || targets.kept.has(o.symbol)) continue;
    const prev = previousTargets.get(o.symbol);
    const wanted = Number.isFinite(p.target_weight) ? Math.max(0, p.target_weight) : 0;
    if (prev !== undefined && wanted > 0 && wanted >= prev - NOT_LOWERED_TOLERANCE) continue;
    const from = heldQuantity.get(o.symbol) ?? 0;
    // AI 가 원한 비중만큼의 수량. 지금 가진 만큼 이상이면 이 매도는 AI 가 낮춰서가 아니라 최소 현금 등 때문이다.
    // 최소 현금 등으로 AI 뜻보다 더 팔기로 했어도, 다음 판단에서 다시 팔 것은 AI 가 원한 수량까지만이다.
    const aiQuantity = o.estPrice > 0 ? (wanted * sleeveEquity) / o.estPrice : 0;
    if (aiQuantity >= from - 1e-12) continue;
    pendingCuts[o.symbol] = {
      from,
      to: roundQty(market, Math.max(0, from - (o.quantity ?? 0), aiQuantity)),
      baseline: prev ?? null,
    };
  }
  // 현재가가 없어 이번에 계획을 세우지 못한 종목은, 덜 끝난 매도 기록을 그대로 넘긴다 (현재가가 돌아오면 다시 판다).
  for (const [symbol, cut] of unfinishedCuts) {
    if (!(symbol in pendingCuts) && !((prices.get(symbol) ?? 0) > 0)) pendingCuts[symbol] = cut;
  }
  if (Object.keys(pendingCuts).length > 0) mode.pendingCuts = pendingCuts;
  else delete mode.pendingCuts;
  mode.lastDecision = {
    at: now.toISOString(),
    summary: analysis.decision.summary,
    positions: [...targets.weights].map(([symbol, w]) => {
      const p = decided.get(symbol);
      return {
        symbol,
        target_weight: roundTo(w, 4),
        thesis: p?.thesis ?? "",
        ...(prices.get(symbol) ? { price_at_decision: prices.get(symbol) } : {}),
        // AI 가 원한 비중이 안전장치(나눠 사기 등)로 달라졌으면 다음 판단 때 알 수 있게 남긴다.
        // 다음 판단의 '오른 종목 덜 팔기'가 이 값과 비교하므로, 코드가 AI 뜻보다 많이 둔 종목(kept)은 차이가 작아도 남긴다.
        // 안 그러면 코드가 둔 비중이 기준이 되어, AI 가 같은 비중을 다시 적어도 '낮췄다'로 읽혀 팔게 된다.
        ...(p && (targets.kept.has(symbol) || Math.abs(p.target_weight - w) > 0.005) ? { ai_weight: roundTo(p.target_weight, 4) } : {}),
        // AI 가 빠뜨린 종목은 판단이 없었으니 비교 기준을 그대로 넘긴다.
        ...(!p && previousTargets.has(symbol) ? { ai_weight: previousTargets.get(symbol)! } : {}),
        ...(targets.challenge?.has(symbol) ? { challenge: true } : {}),
        ...(p?.sell_triggers?.length ? { sell_triggers: p.sell_triggers } : {}),
        ...(p?.watch?.length ? { watch: p.watch } : {}),
      };
    }),
  };
  // 복기용 기록: 그때의 목표 비중·가격·기준 지수·기대 수익률을 남긴다.
  const expected3y: Record<string, number> = {};
  for (const [symbol, p] of decided) {
    const v = scenarioValue(p.scenarios, prices.get(symbol));
    if (v) expected3y[symbol] = v.expectedReturn;
  }
  const history = (mode.history ??= []);
  history.push({
    at: now.toISOString(),
    reason: reviewReason,
    equity: roundTo(sleeveEquity, 2),
    weights: Object.fromEntries([...targets.weights].map(([symbol, w]) => [symbol, roundTo(w, 4)])),
    prices: Object.fromEntries(strategy.universe.filter((s) => prices.has(s)).map((s) => [s, prices.get(s)!])),
    ...(benchmarkNow ? { benchmark: benchmarkNow } : {}),
    summary: analysis.decision.summary,
    ...(Object.keys(expected3y).length > 0 ? { expected3y } : {}),
    aiWeights: Object.fromEntries(
      [...decided].map(([symbol, p]) => [symbol, roundTo(Number.isFinite(p.target_weight) ? p.target_weight : 0, 4)]),
    ),
    ...(targets.challenge && targets.challenge.size > 0 ? { challenge: [...targets.challenge].sort() } : {}),
    ...(betaNow && betaTarget ? { beta: { now: betaNow.value, target: betaTarget.value } } : {}),
    ...(gateShadows.length > 0
      ? {
          gate: Object.fromEntries(
            gateShadows.map((g) => [g.symbol, { mode: g.mode, m1: g.residual.m1, m3: g.residual.m3, raised: g.raised, wouldBlock: g.wouldBlock }]),
          ),
        }
      : {}),
  });
  if (history.length > MAX_DECISION_HISTORY) history.splice(0, history.length - MAX_DECISION_HISTORY);
  // 반성 메모: 매니저가 지난 교훈을 이어받아 다시 정리한 목록을 남겨서 다음 판단 때 건넨다.
  updateLessons(mode, analysis.decision.lessons, now);
  markAlertsFired(mode, triggers, now);
  // 주문 도중 결과를 모르는 일이 생겼으면 주기를 갱신하지 않아서, 다음 실행 때 다시 판단하게 한다.
  if (!execution.haltReason) mode.lastDecisionAt = now.toISOString();
  const report: ReportInput = {
    ...baseReport,
    analysis,
    targets,
    plan,
    execution,
    aiMonth: { spent: state.aiSpend?.[month] ?? spent, budget: aiBudget },
    scorecard,
    gates: gateShadows,
    ...(betaNow && betaTarget && benchmark0
      ? { portfolioBeta: { benchmark: benchmark0.symbol, now: betaNow.value, target: betaTarget.value, unknown: betaTarget.unknown } }
      : {}),
  };
  const reportPath = await writeReport(paths.reportsDir, runId, renderReport(report));
  mode.lastReport = reportPath;
  await saveState(paths.state, state);

  const title = `${opts.live ? "" : "[실전 스위치 꺼짐] "}${triggers.length > 0 && reviewReason.startsWith("앞당긴") ? "가격 조건으로 앞당긴 " : ""}AI 리밸런싱 ${execution.haltReason ? "중단" : "완료"}`;
  await deps.notify({
    level: execution.haltReason ? "warn" : "info",
    title,
    html: telegramSummary(report, { title, ...(execution.haltReason ? { haltReason: execution.haltReason } : {}) }),
    body:
      summarizeForNotice(report) +
      (execution.haltReason
        ? `\n\n${execution.haltReason}\n남은 주문은 멈췄어요. 다음 실행 때 증권사 주문 목록에서 자동으로 확인해요.`
        : ""),
  });
  return {
    status: "DONE",
    reason: execution.haltReason ?? `주문 ${plan.orders.length}건`,
    reportPath,
  };
}
