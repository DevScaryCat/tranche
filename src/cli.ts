import Anthropic from "@anthropic-ai/sdk";
import { existsSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { AnalystError, ClaudeAnalyst, type Analyst } from "./ai/analyst";
import { parseBacktestArgs, runBacktestCommand } from "./backtest";
import { ClaudeResearcher, type Researcher } from "./ai/research";
import { PATHS, isLiveTrading, loadEnv, loadStrategy, writeEnvValue, type Env, type Strategy } from "./config";
import { AlphaVantageClient } from "./data/alphavantage";
import { DartClient } from "./data/dart";
import { FinnhubClient } from "./data/finnhub";
import { FredClient, withFresherVix, type MacroSnapshot } from "./data/macro";
import { NaverNews } from "./data/news";
import { CboeClient, FinraClient } from "./data/positioning";
import { SecClient } from "./data/sec";
import { buildBenchmarks } from "./data/dossier";
import { checkTradingWindow } from "./engine/market-hours";
import { classifyRegime, regimeBuyStep } from "./engine/regime";
import { makeNotifier } from "./notify";
import { runCycle } from "./run";
import { installSchedule, removeSchedule, scheduleInstalled, scheduleTimes } from "./schedule";
import { Ledger, loadState, saveState, spendMonth } from "./state";
import { TELEGRAM_HOWTO, TelegramBot } from "./telegram";
import { FileTokenStore, TossClient } from "./toss/client";
import type { StockInfo } from "./toss/types";
import { currencyOf, errorMessage, formatMoney, isoDate, kstDateTime, num, sleep } from "./util";

// 서버(오사카)에서 텔레그램(유럽)까지는 연결에 0.26초쯤 걸린다. Node 기본값은 주소(IPv6·IPv4)마다 0.25초만 기다리고
// 다음 주소로 넘어가서, 끝내 시간 초과로 실패했다 (2026-12-09 첫 실전 알림). 주소마다 2초까지 기다린다.
setDefaultAutoSelectFamilyAttemptTimeout(2_000);

const log = (msg: string) => console.log(`[${kstDateTime(new Date())}] ${msg}`);

const HELP = `사용법: npm run bot -- <명령> [옵션]

  check                         설정·키·연결을 점검해요 (주문 안 냄, AI 호출 비용 없음)
  run [--dry-run] [--force] [--anytime]
                                한 번 실행해요. 장 시간이 아니거나 리밸런싱 주기가 안 됐으면 쉬어요
                                  --dry-run  실전 스위치가 켜져 있어도 이번엔 주문하지 않아요
                                  --force    주기를 무시하고 지금 판단해요 (AI 비용이 들어요)
                                  --anytime  장 시간이 아니어도 돌려요 (주문을 내지 않을 때만)
  status                        지금 상태와 봇이 산 종목을 보여줘요 (인터넷 안 씀)
  resume [--confirm-not-placed] 멈춘 봇을 다시 켜요
  schedule install | remove     이 컴퓨터(Mac·리눅스 서버)에서 장 열리는 날마다 자동 실행되게 예약하거나 지워요
  telegram                      텔레그램 알림을 연결하고 시험 알림을 보내요 (npm run telegram)
  backtest [종목...] [옵션]      봇의 코드 규칙을 과거 폭락 구간에 돌려 봐요 (npm run backtest, 주문·AI 없음)
                                  --from YYYY-MM-DD --to YYYY-MM-DD  기본 구간 대신 이 기간만
                                  --weight 0.4     AI 대신 쓸 목표 비중 (기본: 종목당 최대 비중)
                                  --dca-weeks 8    비교용 '매주 같은 금액'을 몇 주에 나눠 살지
                                  --refresh        저장해 둔 일봉 대신 토스증권에서 다시 받기
`;

const RUN_FLAGS = new Set(["--dry-run", "--force", "--anytime"]);

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  switch (cmd) {
    case "check":
      return check();
    case "run": {
      const unknown = [...flags].filter((f) => !RUN_FLAGS.has(f));
      if (unknown.length > 0) throw new Error(`모르는 옵션이에요: ${unknown.join(", ")}`);
      return run(flags);
    }
    case "status":
      return status();
    case "resume":
      return resume(flags.has("--confirm-not-placed"));
    case "schedule":
      return schedule(rest[0]);
    case "telegram":
      return telegram();
    case "backtest":
      return backtest(rest);
    default:
      console.log(HELP);
      return cmd && cmd !== "help" ? 1 : 0;
  }
}

// ── 백테스트 ─────────────────────────────────────

async function backtest(args: string[]): Promise<number> {
  const strategy = loadStrategy(PATHS.strategy);
  const now = new Date();
  const opts = parseBacktestArgs(args, isoDate(now));
  let broker: TossClient | null = null;
  const run = await runBacktestCommand(strategy, opts, {
    paths: PATHS,
    broker: () => (broker ??= makeBroker(loadEnv(PATHS.env))),
    now,
    print: (line) => console.log(line),
  });
  return run.results.length > 0 ? 0 : 1;
}

// ── 구성 요소 만들기 ─────────────────────────────────────

function makeBroker(env: Env): TossClient {
  return new TossClient({
    clientId: env.TOSS_CLIENT_ID,
    clientSecret: env.TOSS_CLIENT_SECRET,
    accountSeq: env.TOSS_ACCOUNT_SEQ,
    tokenStore: new FileTokenStore(PATHS.token),
  });
}

/** Claude 클라이언트는 판단이 필요할 때 만든다. (쉬는 날엔 인증 정보가 없어도 문제없게) */
function makeAnalyst(strategy: Strategy): Analyst {
  return {
    decide: async (input) => {
      let analyst: ClaudeAnalyst;
      try {
        analyst = new ClaudeAnalyst(strategy.ai);
      } catch (err) {
        throw new AnalystError(`Claude 클라이언트를 만들지 못했어요: ${errorMessage(err)}`);
      }
      return analyst.decide(input);
    },
  };
}

/** 네이버(한국어 뉴스)는 국내 주식 설정에서만 쓴다. 미국 주식은 Finnhub 영문 뉴스를 본다. */
function makeNews(env: Env, strategy: Strategy): NaverNews | null {
  return env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET && strategy.market === "KR"
    ? new NaverNews(env.NAVER_CLIENT_ID, env.NAVER_CLIENT_SECRET)
    : null;
}

/** 후보 종목이 비어 있을 때 미국 자료 연결만 확인해 보는 종목 (추천 아님) */
const PROBE_SYMBOL = "AAPL";

function makeDart(env: Env, strategy: Strategy): DartClient | null {
  return env.DART_API_KEY && strategy.market === "KR" ? new DartClient(env.DART_API_KEY, PATHS.cacheDir) : null;
}

function makeFinnhub(env: Env, strategy: Strategy): FinnhubClient | null {
  return env.FINNHUB_API_KEY && strategy.market === "US" ? new FinnhubClient(env.FINNHUB_API_KEY) : null;
}

function makeSec(env: Env, strategy: Strategy): SecClient | null {
  return env.SEC_USER_AGENT && strategy.market === "US" ? new SecClient(env.SEC_USER_AGENT, PATHS.cacheDir) : null;
}

/** 거시 지표(FRED)는 키가 없어도 받는다. 키가 있으면 공식 API 를 쓴다. */
function makeFred(env: Env, strategy: Strategy): FredClient | null {
  return strategy.market === "US" ? new FredClient({ apiKey: env.FRED_API_KEY, cacheDir: PATHS.cacheDir }) : null;
}

/** 변동성 지수 구조·풋/콜 비율 (CBOE, 키 없음) */
function makeCboe(strategy: Strategy): CboeClient | null {
  return strategy.market === "US" ? new CboeClient({ cacheDir: PATHS.cacheDir }) : null;
}

/** 공매도 잔고 (FINRA, 키 없음) */
function makeFinra(strategy: Strategy): FinraClient | null {
  return strategy.market === "US" ? new FinraClient({ cacheDir: PATHS.cacheDir }) : null;
}

/** 애널리스트 추정치·실적 설명회 원문·기관 보유 (Alpha Vantage, 무료 키) */
function makeAlphaVantage(env: Env, strategy: Strategy): AlphaVantageClient | null {
  return env.ALPHAVANTAGE_API_KEY && strategy.market === "US"
    ? new AlphaVantageClient(env.ALPHAVANTAGE_API_KEY, PATHS.cacheDir)
    : null;
}

/** 웹 조사 담당 AI. Claude 클라이언트는 조사가 필요할 때 만든다. */
function makeResearcher(strategy: Strategy): Researcher | null {
  const r = strategy.ai.research;
  if (!r.enabled || strategy.market !== "US") return null;
  return {
    research: (subjects, now) =>
      new ClaudeResearcher({
        model: r.model ?? strategy.ai.model,
        effort: r.effort,
        maxTokens: r.maxTokens,
        maxSearches: r.maxSearches,
        maxFetches: r.maxFetches,
        log,
      }).research(subjects, now),
  };
}

const isFund = (info: StockInfo | undefined) => /ETF|ETN/.test(info?.securityType ?? "");

/** 자동 실행과 수동 실행이 겹쳐 주문이 두 번 나가지 않게 막는다. */
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const path = PATHS.lock;
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await open(path, "wx");
      await fh.writeFile(String(process.pid));
      await fh.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw err;
      const pid = Number((await readFile(path, "utf8").catch(() => "")).trim());
      if (pid > 0 && isAlive(pid)) throw new Error(`다른 실행(pid ${pid})이 아직 진행 중이에요. 끝난 뒤 다시 해 주세요.`);
      await rm(path, { force: true });
    }
  }
  try {
    return await fn();
  } finally {
    await rm(path, { force: true });
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ── run ─────────────────────────────────────────────────

async function run(flags: Set<string>): Promise<number> {
  const strategy = loadStrategy(PATHS.strategy);
  const env = loadEnv(PATHS.env);
  const live = isLiveTrading(env) && !flags.has("--dry-run");
  const anytime = flags.has("--anytime");
  if (anytime && live) {
    throw new Error("--anytime 은 주문을 내지 않을 때만 쓸 수 있어요. --dry-run 과 같이 쓰세요.");
  }
  const notify = makeNotifier(env, log);

  return withLock(async () => {
    try {
      const outcome = await runCycle(
        strategy,
        {
          broker: makeBroker(env),
          analyst: makeAnalyst(strategy),
          news: makeNews(env, strategy),
          dart: makeDart(env, strategy),
          finnhub: makeFinnhub(env, strategy),
          sec: makeSec(env, strategy),
          fred: makeFred(env, strategy),
          cboe: makeCboe(strategy),
          finra: makeFinra(strategy),
          alphaVantage: makeAlphaVantage(env, strategy),
          researcher: makeResearcher(strategy),
          paths: PATHS,
          notify,
          now: () => new Date(),
          sleep,
          log,
        },
        { live, force: flags.has("--force"), anytime },
      );
      log(`결과: ${outcome.status} — ${outcome.reason}`);
      if (outcome.reportPath) log(`리포트: ${relative(PATHS.root, outcome.reportPath)}`);
      return outcome.status === "AI_FAILED" ? 1 : 0;
    } catch (err) {
      await notify({ level: "error", title: "자동매매 실행 중 오류", body: errorMessage(err) });
      throw err;
    }
  });
}

// ── check ───────────────────────────────────────────────

async function check(): Promise<number> {
  let problems = 0;
  const ok = (m: string) => console.log(`  ✅ ${m}`);
  const bad = (m: string) => {
    problems += 1;
    console.log(`  ❌ ${m}`);
  };
  const info = (m: string) => console.log(`     ${m}`);
  const now = new Date();

  console.log("\n[1] 설정 파일 (config/strategy.json)");
  let strategy: Strategy;
  try {
    strategy = loadStrategy(PATHS.strategy);
  } catch (err) {
    bad(errorMessage(err));
    return 1;
  }
  const money = (v: number) => formatMoney(v, strategy.market);
  ok(`시장 ${strategy.market} · 예산 ${money(strategy.budget)} · 후보 ${strategy.universe.length}개 · ${strategy.rebalanceEveryDays}일마다 판단 · AI ${strategy.ai.model}`);
  ok(
    `판단 방식: ${strategy.ai.debate ? "강세·약세 토론 → 매니저 결정 (API 3번)" : "매니저 혼자 결정 (API 1번)"} · 월 AI 비용 한도 ${strategy.ai.monthlyBudgetUsd > 0 ? `$${strategy.ai.monthlyBudgetUsd}` : "없음"}`,
  );
  ok(
    `안전장치: 종목당 최대 ${Math.round(strategy.maxWeightPerStock * 100)}%${strategy.maxRiskPerStock > 0 ? ` (변동성 클수록 낮춤: 비중×변동성 ≤ ${strategy.maxRiskPerStock})` : ""} · 크게 움직이면 앞당겨 판단 ${strategy.reviewOnMove > 0 ? `±${Math.round(strategy.reviewOnMove * 100)}%` : "꺼짐"}`,
  );
  ok(
    `사고파는 방식: ${strategy.maxBuyStepPerDecision < 1 ? `나눠 사기 (한 번 판단에 종목당 최대 +${Math.round(strategy.maxBuyStepPerDecision * 100)}%p${strategy.bearMarketBuyStepFactor < 1 ? `, 하락장이면 +${Math.round(strategy.maxBuyStepPerDecision * strategy.bearMarketBuyStepFactor * 1000) / 10}%p` : ""})` : "한 번에 목표 비중까지"} · 변동성 상한을 넘으면 ${strategy.sellOnVolatilityCap ? "넘는 만큼 팔아요" : "더 사지만 않아요 (팔지는 않음)"}${strategy.holdWinners ? " · 오른 종목은 AI 가 비중을 낮추지 않으면 팔지 않아요" : ""}${strategy.challengeMaxWeightPerStock > 0 && strategy.challengeMaxTotalWeight > 0 ? ` · 도전 몫: 종목당 최대 ${Math.round(strategy.challengeMaxWeightPerStock * 1000) / 10}%, 합 최대 ${Math.round(strategy.challengeMaxTotalWeight * 1000) / 10}%` : ""} · 변동성 기준 ${strategy.volatilityWindow === "1y" ? "최근 1년" : "최근 60거래일"}`,
  );
  if (strategy.market === "US") {
    const r = strategy.ai.research;
    ok(
      r.enabled
        ? `AI 웹 조사: 켜짐 · 종목마다${r.market ? "(+ 시장 전체)" : ""} 검색 최대 ${r.maxSearches}번 · 페이지 읽기 최대 ${r.maxFetches}번 · 모델 ${r.model ?? strategy.ai.model}`
        : "AI 웹 조사: 꺼짐 (가진 자료만으로 판단해요)",
    );
  }
  if (strategy.investorProfile) ok(`투자 원칙: ${strategy.investorProfile.replace(/\s+/g, " ").slice(0, 80)}${strategy.investorProfile.length > 80 ? "…" : ""}`);
  if (strategy.priceAlerts.length > 0) {
    ok(`가격 감시: ${strategy.priceAlerts.map((a) => `${a.symbol} ${money(a.below)} 이하`).join(" · ")}`);
  }
  if (strategy.universe.length === 0) bad("universe(후보 종목)가 비어 있어요. 살 만하다고 생각하는 종목 코드를 직접 넣어 주세요.");

  console.log("\n[2] 비밀 키 (.env)");
  let env: Env;
  try {
    env = loadEnv(PATHS.env);
  } catch (err) {
    bad(errorMessage(err));
    return 1;
  }
  ok("토스증권 키 있음");
  if (strategy.market === "US") {
    info(`해외 뉴스·투자 지표 (Finnhub): ${env.FINNHUB_API_KEY ? "있음" : "없음 — 강력 추천 (finnhub.io 무료 키)"}`);
    info(`SEC 공시·재무제표 (SEC_USER_AGENT): ${env.SEC_USER_AGENT ? "있음" : "없음 — 강력 추천 (영문 이름과 이메일만 적으면 돼요)"}`);
    info(`추정치·실적 설명회 원문·기관 보유 (Alpha Vantage): ${env.ALPHAVANTAGE_API_KEY ? "있음" : "없음 — 추천 (alphavantage.co 무료 키)"}`);
    info(`거시 지표 (FRED): ${env.FRED_API_KEY ? "키 있음" : "키 없음 — 키 없이도 받아요"}`);
  } else {
    info(`네이버 뉴스: ${env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET ? "있음" : "없음 (뉴스 없이 판단해요)"}`);
    info(`DART 공시: ${env.DART_API_KEY ? "있음" : "없음 (공시·재무 없이 판단해요)"}`);
  }
  const telegramState =
    env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
      ? "있음 (시험 알림: npm run telegram)"
      : env.TELEGRAM_BOT_TOKEN
        ? "봇 토큰은 있는데 대화방 번호가 없어요 → npm run telegram"
        : "없음 (Mac 알림만 써요. 연결하려면 npm run telegram)";
  info(`텔레그램 알림: ${telegramState}`);
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    // 메시지는 보내지 않고 봇 정보만 물어봐서, 이 컴퓨터에서 텔레그램에 닿는지 확인한다.
    try {
      const me = await new TelegramBot(env.TELEGRAM_BOT_TOKEN).me();
      info(`  텔레그램 연결 확인${me.username ? ` (@${me.username})` : ""} — 메시지는 보내지 않았어요`);
    } catch (err) {
      bad(`텔레그램에 닿지 않아요 — 알림이 안 와요: ${errorMessage(err)}`);
    }
  }
  info(`실전 스위치(LIVE_TRADING): ${isLiveTrading(env) ? "켜짐 — 자동으로 실제 주문을 내요" : "꺼짐 — 계획만 세우고 주문은 안 내요"}`);

  console.log("\n[3] 토스증권 Open API");
  const broker = makeBroker(env);
  let stockInfos = new Map<string, StockInfo>();
  try {
    const accounts = await broker.getAccounts();
    ok(`연결 성공 · 계좌 ${accounts.map((a) => `${a.accountNo.replace(/\d(?=\d{4})/g, "*")} (seq ${a.accountSeq})`).join(", ")}`);
    const buyingPower = await broker.getBuyingPower(currencyOf(strategy.market));
    const holdings = await broker.getHoldings();
    info(`매수 가능 금액 ${money(buyingPower)} · 계좌 보유 종목 ${holdings.items.length}개`);
    if (buyingPower < strategy.budget) {
      info(
        strategy.market === "US"
          ? "※ 달러 매수 가능 금액이 예산보다 적어요. 토스증권은 자동으로 환전하지 않으니 앱에서 원화를 달러로 바꿔 두세요. 봇은 있는 만큼만 써요."
          : "※ 매수 가능 금액이 예산보다 적어요. 봇은 있는 만큼만 써요.",
      );
    }
    if (strategy.universe.length > 0) {
      const stocks = new Map((await broker.getStocks(strategy.universe)).map((s) => [s.symbol, s]));
      stockInfos = stocks;
      const prices = new Map((await broker.getPrices(strategy.universe)).map((p) => [p.symbol, num(p.lastPrice)]));
      for (const symbol of strategy.universe) {
        const s = stocks.get(symbol);
        if (!s) {
          bad(`${symbol}: 종목을 찾지 못했어요. 코드가 맞는지 확인해 주세요.`);
          continue;
        }
        const price = prices.get(symbol) ?? 0;
        const sameMarket = (strategy.market === "KR") === (s.currency === "KRW");
        const line = `${symbol} ${s.name} · ${s.securityType} · ${s.status} · 현재가 ${price > 0 ? formatMoney(price, strategy.market) : "없음"}`;
        // 국내는 1주 단위라, 1주 가격이 '종목당 최대 금액'이나 '1회 주문 한도'보다 비싸면 살 수 없다.
        const perStockMax = Math.min(strategy.maxOrderAmount, strategy.budget * strategy.maxWeightPerStock * 1.005);
        if (!sameMarket) bad(`${line} → 설정한 시장(${strategy.market})의 종목이 아니에요`);
        else if (strategy.market === "KR" && price > perStockMax) {
          info(`${line}\n       ⚠️ 1주 가격이 종목당 살 수 있는 최대 금액(약 ${money(perStockMax)})보다 커서 지금 설정으론 못 사요`);
        } else info(line);
      }
    }
    const window = await checkTradingWindow(broker, strategy.market, now);
    info(`장 시간: ${window.reason}`);
  } catch (err) {
    bad(errorMessage(err));
  }

  const firstStock = strategy.universe[0];
  // 회사 자료(공시·재무·애널리스트)는 ETF 엔 없어서, 점검은 ETF 가 아닌 첫 종목으로 한다.
  // 후보가 비어 있으면 연결만 확인하려고 잘 알려진 종목 하나로 받아 본다.
  const firstCompany = strategy.universe.find((s) => stockInfos.has(s) && !isFund(stockInfos.get(s))) ?? firstStock ?? PROBE_SYMBOL;
  const probeNote = firstStock ? "" : " — 후보가 비어 있어서 연결 확인용으로만 받아 봤어요 (추천 아니에요)";

  if (strategy.market === "US") {
    console.log("\n[4] 해외 뉴스·투자 지표 (Finnhub)");
    const fh = makeFinnhub(env, strategy);
    if (!fh) info("설정 안 함 (건너뜀)");
    else {
      const lines: string[] = [];
      let worked = 0;
      let firstError = "";
      const probe = async (label: string, fn: () => Promise<string>) => {
        try {
          lines.push(`${label}: ${await fn()}`);
          worked += 1;
        } catch (err) {
          firstError ||= errorMessage(err);
          lines.push(`${label}: ✗ ${errorMessage(err)}`);
        }
      };
      await probe("뉴스", async () => `최근 ${strategy.news.lookbackDays}일 ${(await fh.companyNews(firstCompany, { lookbackDays: strategy.news.lookbackDays, limit: 50, now })).length}건`);
      await probe("회사 정보", async () => (await fh.profile(firstCompany))?.industry ?? "없음");
      await probe("투자 지표", async () => `${Object.keys((await fh.metrics(firstCompany)) ?? {}).length}개`);
      await probe("애널리스트 의견", async () => `${(await fh.recommendations(firstCompany)).length}개월치`);
      await probe("실적 서프라이즈", async () => `${(await fh.earnings(firstCompany)).length}분기치`);
      await probe("다음 실적 발표", async () => (await fh.nextEarnings(firstCompany, now))?.date ?? "100일 안에 없음");
      await probe("내부자 매매", async () => `${(await fh.insiderSentiment(firstCompany, now)).length}개월치`);
      if (worked === 0) bad(`Finnhub (${firstCompany}): ${firstError}`);
      else {
        ok(`Finnhub 연결 성공 (${firstCompany})${probeNote}`);
        for (const l of lines) info(l);
        if (worked < lines.length) info("※ ✗ 표시된 자료는 빼고 판단해요. 무료 요금제에선 안 되는 자료일 수 있어요.");
      }
    }
  }

  if (strategy.market === "KR") {
    console.log("\n[4] 네이버 뉴스 검색");
    const news = makeNews(env, strategy);
    if (!news) info("설정 안 함 (건너뜀)");
    else if (!firstStock) info("후보 종목이 없어 건너뜀");
    else {
      try {
        const name = stockInfos.get(firstStock)?.name ?? firstStock;
        const items = await news.search(name, { lookbackDays: strategy.news.lookbackDays, limit: 3, now });
        ok(`'${name}' 최근 기사 ${items.length}건 받음`);
      } catch (err) {
        bad(errorMessage(err));
      }
    }
  }

  if (strategy.market === "US") {
    console.log("\n[5] SEC 공시·실적 발표문·재무제표");
    const sec = makeSec(env, strategy);
    if (!sec) info("설정 안 함 (건너뜀)");
    else {
      try {
        const cik = await sec.cikFor(firstCompany, now);
        if (!cik) info(`${firstCompany}: SEC 회사 번호(CIK)가 없어요 (ETF·일부 외국 종목은 정상이에요)`);
        else {
          const company = await sec.company(cik, now, strategy.disclosures.lookbackDays, strategy.disclosures.maxItemsPerStock);
          const release = company?.earningsRelease ? await sec.earningsRelease(cik, company.earningsRelease) : null;
          const fin = await sec.financials(cik);
          ok(`${firstCompany} → ${company?.name || "?"} (CIK ${cik})${probeNote}`);
          info(`최근 ${strategy.disclosures.lookbackDays}일 주요 공시 ${company?.filings.length ?? 0}건 · 실적 발표문 ${release ? `${release.date} (${release.excerpt.length.toLocaleString()}자)` : "없음"}`);
          const q = fin?.quarterly[0];
          info(`재무제표: 분기 ${fin?.quarterly.length ?? 0}개 · 연간 ${fin?.annual.length ?? 0}개${q ? ` · 가장 최근 분기 ${q.period} (${q.end} 까지)` : ""}`);
        }
      } catch (err) {
        bad(errorMessage(err));
      }
      // 상장한 지 1년쯤 안 된 후보는 연간 재무 숫자가 없어서 투자설명서의 요약 재무 자료를 대신 읽는다. 읽히는지 본다.
      const yearAgo = isoDate(new Date(now.getTime() - 400 * 86_400_000));
      for (const symbol of strategy.universe) {
        if (!stockInfos.has(symbol) || isFund(stockInfos.get(symbol))) continue;
        try {
          const cik = await sec.cikFor(symbol, now);
          const ref = cik ? (await sec.company(cik, now, strategy.disclosures.lookbackDays, 1))?.prospectus : null;
          if (!cik || !ref || ref.date < yearAgo) continue;
          const summary = await sec.prospectusSummary(cik, ref);
          if (summary) ok(`${symbol} 투자설명서(${ref.form}, ${ref.date}): 요약 재무 자료 ${summary.excerpt.length.toLocaleString()}자`);
          else info(`${symbol} 투자설명서(${ref.form}, ${ref.date}): 요약 재무 자료 대목을 찾지 못했어요`);
        } catch (err) {
          bad(`${symbol} 투자설명서: ${errorMessage(err)}`);
        }
      }
    }
  } else {
    console.log("\n[5] DART 공시");
    const dart = makeDart(env, strategy);
    if (!dart) info("설정 안 함 (건너뜀)");
    else if (!firstStock) info("후보 종목이 없어 건너뜀");
    else {
      try {
        const corp = await dart.corpCodeFor(firstStock, now);
        if (corp) ok(`${firstStock} 고유번호 ${corp} 확인`);
        else info(`${firstStock} 은(는) DART 고유번호가 없어요 (ETF 등은 정상이에요)`);
      } catch (err) {
        bad(errorMessage(err));
      }
    }
  }

  if (strategy.market === "US") {
    console.log("\n[6] 거시 지표·수급 자료 (FRED · CBOE · FINRA · Alpha Vantage)");
    const fred = makeFred(env, strategy);
    let macroSnap: MacroSnapshot | null = null;
    if (fred) {
      // snapshot 은 던지지 않고, 못 받은 지표를 issues 에 적는다.
      const snap = await fred.snapshot(now);
      macroSnap = snap;
      if (snap.series.length === 0) bad(`FRED 거시 지표를 하나도 받지 못했어요: ${snap.issues[0] ?? "이유를 알 수 없어요"}`);
      else {
        ok(
          `FRED 거시 지표 ${snap.series.length}개 (가장 최근 ${snap.asOf})${snap.stress ? ` · 시장 긴장도 ${snap.stress.score}/100` : ""}${env.FRED_API_KEY ? "" : " · 키 없이 받았어요"}`,
        );
        for (const issue of snap.issues) info(`※ ${issue}`);
      }
    }
    let vixNow: number | null = macroSnap?.stress?.components.vix ?? null;
    let stressNow: number | null = macroSnap?.stress?.score ?? null;
    const cboe = makeCboe(strategy);
    if (cboe) {
      try {
        const v = await cboe.volatility(now);
        if (v.vix !== null) vixNow = v.vix;
        if (v.vix === null) bad(`CBOE 변동성 지수를 받지 못했어요: ${v.issues[0] ?? "이유를 알 수 없어요"}`);
        else {
          ok(
            `CBOE 변동성 지수 (${v.asOf}): VIX ${v.vix}${v.vix3m !== null ? ` · 3개월 VIX ${v.vix3m}` : ""}${v.putCall?.total != null ? ` · 풋/콜 ${v.putCall.total} (${v.putCall.date})` : ""}`,
          );
          for (const issue of v.issues) info(`※ ${issue}`);
          // 실제 판단 때는 FRED 보다 최근 날짜의 VIX 가 있으면 그 값으로 시장 긴장도를 매긴다.
          const stress = macroSnap ? withFresherVix(macroSnap, { value: v.vix, asOf: v.asOf }).stress : null;
          if (stress) stressNow = stress.score;
          if (stress && stress.score !== macroSnap?.stress?.score) {
            info(`시장 긴장도는 더 최근 날짜(${v.asOf})의 VIX 로 매겨서 ${stress.score}/100 이에요`);
          }
        }
      } catch (err) {
        bad(`CBOE: ${errorMessage(err)}`);
      }
    }
    // 시장 국면: 실제 판단 때와 같은 규칙으로 매긴다 (기준 종목 일봉은 토스증권에서 받는다)
    const benchSymbol = (strategy.benchmarks ?? ["SPY"])[0];
    if (benchSymbol) {
      try {
        const [bench] = await buildBenchmarks(broker, [benchSymbol], []);
        const regime = classifyRegime(bench ?? null, { vix: vixNow, stress: stressNow });
        if (!regime) info(`시장 국면: ${benchSymbol} 일봉이 부족해서 매기지 못했어요`);
        else {
          const step = regimeBuyStep(strategy.maxBuyStepPerDecision, regime, strategy.bearMarketBuyStepFactor);
          ok(
            `시장 국면: ${regime.label} (${regime.reasons.join(", ")})${step < strategy.maxBuyStepPerDecision ? ` → 지금 판단하면 나눠 사기 폭을 ${Math.round(step * 1000) / 10}%p 로 줄여요` : ""}`,
          );
        }
      } catch (err) {
        info(`시장 국면: 매기지 못했어요 (${errorMessage(err)})`);
      }
    }
    const finra = makeFinra(strategy);
    if (finra) {
      try {
        const si = await finra.shortInterest(firstCompany, now);
        if (si) ok(`FINRA 공매도 잔고 (${firstCompany}): ${si.asOf} 기준 ${si.shortShares.toLocaleString()}주${si.daysToCover !== null ? ` · 평소 거래량의 ${si.daysToCover}일치` : ""}${probeNote}`);
        else info(`FINRA 공매도 잔고 (${firstCompany}): 자료가 없어요 (상장 직후이거나 FINRA 가 다루지 않는 종목이면 정상이에요)`);
      } catch (err) {
        bad(`FINRA: ${errorMessage(err)}`);
      }
    }
    const av = makeAlphaVantage(env, strategy);
    if (!av) info("Alpha Vantage: 설정 안 함 (건너뜀) — 애널리스트 추정치·실적 설명회 원문·기관 보유 없이 판단해요");
    else {
      try {
        // 하루 25번뿐인 무료 한도에서 1번을 쓴다 (받은 자료는 저장해 두고 다시 쓴다).
        const est = await av.earningsEstimates(firstCompany, now);
        ok(
          `Alpha Vantage 추정치 (${firstCompany}): ${est ? `${est.periods.length}개 기간` : "자료 없음"} · 오늘 남은 요청 약 ${await av.remainingToday(now)}번${probeNote}`,
        );
      } catch (err) {
        bad(`Alpha Vantage: ${errorMessage(err)}`);
      }
    }
  }

  console.log(`\n[${strategy.market === "US" ? 7 : 6}] Claude API (모델 정보만 조회해서 비용이 들지 않아요)`);
  try {
    const model = await new Anthropic().models.retrieve(strategy.ai.model);
    ok(`${model.id} 사용 가능`);
  } catch (err) {
    if (err instanceof Anthropic.CredentialsError || err instanceof Anthropic.AuthenticationError) {
      bad("Claude 인증 정보가 없거나 틀려요. 터미널에서 `ant auth login` 을 하거나 .env 에 ANTHROPIC_API_KEY 를 넣어주세요.");
    } else {
      bad(errorMessage(err));
    }
  }

  console.log(problems === 0 ? "\n점검 끝: 문제 없어요.\n" : `\n점검 끝: 고칠 것이 ${problems}개 있어요.\n`);
  return problems === 0 ? 0 : 1;
}

// ── status ──────────────────────────────────────────────

async function status(): Promise<number> {
  const strategy = loadStrategy(PATHS.strategy);
  if (existsSync(PATHS.env)) process.loadEnvFile(PATHS.env);
  const live = process.env.LIVE_TRADING?.toLowerCase() === "true";
  const money = (v: number) => formatMoney(v, strategy.market);
  const state = await loadState(PATHS.state);
  const ledger = await Ledger.load(PATHS.ledger);
  const at = (iso?: string) => (iso ? kstDateTime(new Date(iso)) : "없음");

  console.log(`\n실전 스위치: ${live ? "켜짐 (실제 주문)" : "꺼짐 (주문 안 냄)"}`);
  console.log(`상태: ${state.halted ? `🛑 멈춤 — ${state.halted.reason} (${at(state.halted.at)})` : "정상"}`);
  if (existsSync(PATHS.stopFile)) console.log("STOP 파일이 있어서 쉬는 중이에요.");
  console.log(`예약 실행: ${(await scheduleInstalled()) ? "설치됨" : "설치 안 됨"}`);
  console.log(`마지막 실행: ${at(state.lastRunAt)}`);
  const spent = state.aiSpend?.[spendMonth(new Date())] ?? 0;
  const aiBudget = strategy.ai.monthlyBudgetUsd;
  console.log(`이번 달 AI 비용(추정): 약 $${spent.toFixed(2)}${aiBudget > 0 ? ` / 한도 $${aiBudget}` : ""}`);
  if (strategy.priceAlerts.length > 0) {
    const fired = state[live ? "live" : "dry"]?.alertsFired ?? {};
    console.log(
      `가격 감시: ${strategy.priceAlerts.map((a) => `${a.symbol} ${money(a.below)} 이하${fired[a.symbol] ? ` (${at(fired[a.symbol]!.at)}에 알림·판단함)` : ""}`).join(" · ")}`,
    );
  }
  for (const [key, label] of [["live", "실전"], ["dry", "스위치 꺼짐"]] as const) {
    const m = state[key];
    if (!m?.lastDecisionAt && !m?.lastReport) continue;
    const next = m.lastDecisionAt
      ? kstDateTime(new Date(Date.parse(m.lastDecisionAt) + strategy.rebalanceEveryDays * 86_400_000 - 6 * 3_600_000))
      : "다음 실행 때";
    console.log(`[${label}] 마지막 판단 ${at(m.lastDecisionAt)} · 다음 판단 ${next} 이후${m.lastReport ? ` · 리포트 ${relative(PATHS.root, m.lastReport)}` : ""}`);
  }

  const holdings = ledger.holdings(strategy.market);
  const netInvested = ledger.netInvested(strategy.market);
  console.log(`\n예산 ${money(strategy.budget)} · 봇이 넣은 돈 ${money(netInvested)} · 남은 예산 ${money(Math.max(0, strategy.budget - netInvested))}`);
  if (holdings.size === 0) console.log("봇이 산 종목: 없음");
  else {
    console.log("봇이 산 종목 (장부 기준):");
    for (const [symbol, h] of holdings) console.log(`  ${symbol}  ${h.quantity}주  원가 ${money(h.cost)}`);
  }
  const open = ledger.open();
  if (open.length > 0) {
    console.log(`끝나지 않은 주문 ${open.length}건:`);
    for (const e of open) {
      console.log(`  ${at(e.createdAt)} ${e.symbol} ${e.side === "BUY" ? "매수" : "매도"} ${e.status}${e.orderId ? "" : " (주문번호 없음)"}${e.error ? ` — ${e.error}` : ""}`);
    }
  }
  console.log("");
  return 0;
}

// ── resume ──────────────────────────────────────────────

async function resume(confirmNotPlaced: boolean): Promise<number> {
  return withLock(async () => {
    const state = await loadState(PATHS.state);
    const ledger = await Ledger.load(PATHS.ledger);
    let unresolved = ledger.unresolved();
    if (unresolved.length > 0) {
      log("접수됐는지 모르는 주문을 증권사 주문 목록에서 찾아볼게요");
      unresolved = (await ledger.reconcile(makeBroker(loadEnv(PATHS.env)), new Date())).unresolved;
    }
    if (unresolved.length > 0) {
      if (!confirmNotPlaced) {
        console.log("\n아직 확인되지 않은 주문이 있어요:");
        for (const e of unresolved) {
          const size = e.quantity !== null ? `${e.quantity}주` : e.orderAmount !== null ? `$${e.orderAmount}` : "";
          console.log(`  ${kstDateTime(new Date(e.createdAt))} ${e.symbol} ${e.side === "BUY" ? "매수" : "매도"} ${size}${e.error ? ` — ${e.error}` : ""}`);
        }
        console.log(
          [
            "",
            "토스증권 앱 > 주문 내역에서 위 주문이 실제로 들어갔는지 확인해 주세요.",
            "  - 들어가지 않았다면:  npm run bot -- resume --confirm-not-placed",
            "  - 들어갔다면: 주문하고 15분쯤 지난 뒤 다시 resume 하면 주문 목록에서 찾아 자동으로 이어 붙여요.",
            "",
          ].join("\n"),
        );
        return 1;
      }
      for (const e of unresolved) await ledger.markNotPlaced(e.clientOrderId);
      log(`${unresolved.length}건을 '접수 안 됨'으로 정리했어요`);
    }
    const was = state.halted;
    delete state.halted;
    delete state.haltNotifiedOn;
    await saveState(PATHS.state, state);
    if (!was) console.log("멈춰 있지 않았어요. 그대로 돌아가요.");
    else {
      console.log(`다시 켰어요. (멈췄던 이유: ${was.reason})`);
      if (was.reason.includes("평가 금액")) {
        console.log("손실 한도 때문에 멈췄었다면, config 의 stopIfEquityBelow 를 낮추지 않는 한 다음 실행 때 다시 멈춰요.");
      }
    }
    return 0;
  });
}

// ── schedule ────────────────────────────────────────────

async function schedule(action: string | undefined): Promise<number> {
  if (action === "install") {
    const strategy = loadStrategy(PATHS.strategy);
    const path = await installSchedule(strategy, PATHS.root, PATHS.logsDir, log);
    const days = ["일", "월", "화", "수", "목", "금", "토"];
    const times = scheduleTimes(strategy)
      .map((t) => `${days[t.weekday]} ${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`)
      .join(", ");
    console.log(`예약했어요 (한국 시간): ${times}\n예약 위치: ${path}\n로그: ${relative(PATHS.root, PATHS.logsDir)}/bot.log`);
    console.log(
      process.platform === "linux"
        ? "서버가 켜져 있는 동안 정해진 시각마다 돌아요. 판단할 날이 아니면 손실 한도만 확인하고 쉬어요."
        : "Mac 이 잠자기 중이면 깨어난 뒤에 한 번 돌아요. 장 시간이 지났으면 그날은 쉬어요.",
    );
    return 0;
  }
  if (action === "remove") {
    await removeSchedule();
    console.log("자동 실행 예약을 지웠어요.");
    return 0;
  }
  console.log("사용법: npm run bot -- schedule install | remove");
  return 1;
}

// ── telegram ────────────────────────────────────────────

/** 봇 토큰으로 내 대화방 번호를 찾아 .env 에 적고, 시험 알림을 보낸다. 토스 키가 없어도 된다. */
async function telegram(): Promise<number> {
  if (existsSync(PATHS.env)) process.loadEnvFile(PATHS.env);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    console.log(`\n.env 에 TELEGRAM_BOT_TOKEN 이 아직 없어요.\n\n${TELEGRAM_HOWTO}\n`);
    return 1;
  }
  const bot = new TelegramBot(token);
  const me = await bot.me();
  const botName = me.username ? `@${me.username}` : (me.first_name ?? "내 봇");
  console.log(`\n✅ 봇 토큰 확인: ${botName}`);

  const saved = process.env.TELEGRAM_CHAT_ID?.trim() || undefined;
  let chats = await bot.chats();
  if (chats.length === 0 && !saved) {
    // 아직 '시작'을 안 눌렀으면, 누를 때까지 2분 동안 기다렸다가 바로 이어서 연결한다.
    const where = me.username ? `https://t.me/${me.username}` : "내 봇 대화방";
    console.log(`\n텔레그램에서 ${where} 을 열어 '시작'(Start)을 눌러 주세요.`);
    console.log("누르면 바로 이어서 연결해요. 2분까지 기다려요 (그만두려면 Ctrl+C).");
    const until = Date.now() + 120_000;
    while (chats.length === 0 && Date.now() < until) {
      chats = await bot.chats(Math.ceil((until - Date.now()) / 1000));
    }
  }
  const ids = chats.map((c) => String(c.id));
  let chatId: string;
  if (saved && (ids.length === 0 || ids.includes(saved))) chatId = saved;
  else if (!saved && chats.length === 1) chatId = ids[0]!;
  else if (chats.length > 0) {
    // 모르는 사람이 봇에게 말을 걸었을 수도 있어서, 여럿이거나 적어 둔 번호와 다르면 직접 고르게 한다.
    console.log("\n이 봇에게 말을 건 대화방이에요. 본인 것의 번호를 .env 의 TELEGRAM_CHAT_ID= 뒤에 직접 적어 주세요:");
    for (const c of chats) console.log(`  ${c.id}  ${c.name}`);
    console.log("");
    return 1;
  } else {
    console.log(`\n2분 동안 ${botName} 에게 온 메시지가 없었어요. '시작'을 누른 뒤 다시 npm run telegram 을 해 주세요.\n`);
    return 1;
  }

  if (chatId !== saved) {
    await writeEnvValue(PATHS.env, "TELEGRAM_CHAT_ID", chatId);
    const who = chats.find((c) => String(c.id) === chatId)?.name;
    console.log(`✅ 대화방 번호 ${chatId}${who ? ` (${who})` : ""} 를 .env 의 TELEGRAM_CHAT_ID 에 적었어요`);
  }
  await bot.send(chatId, "📈 자동매매 봇 알림이 연결됐어요.\n앞으로 판단·주문·멈춤 소식이 여기로 와요.");
  console.log("✅ 시험 알림을 보냈어요. 텔레그램을 확인해 보세요.\n");
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`\n오류: ${errorMessage(err)}`);
    process.exitCode = 1;
  },
);
