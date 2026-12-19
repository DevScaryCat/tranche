import { existsSync, readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function makePaths(root: string) {
  return {
    root,
    env: join(root, ".env"),
    strategy: join(root, "config", "strategy.json"),
    token: join(root, "data", "toss-token.json"),
    ledger: join(root, "data", "ledger.json"),
    state: join(root, "data", "state.json"),
    lock: join(root, "data", "run.lock"),
    cacheDir: join(root, "data", "cache"),
    reportsDir: join(root, "reports"),
    logsDir: join(root, "logs"),
    stopFile: join(root, "STOP"),
  };
}
export type Paths = ReturnType<typeof makePaths>;
export const PATHS = makePaths(ROOT);

const SymbolSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9.\-]{1,12}$/, "종목 심볼은 국내 6자리 코드(예: 123456) 또는 미국 티커여야 해요")
  .transform((s) => s.toUpperCase());

export const StrategySchema = z
  .object({
    market: z.enum(["KR", "US"]),
    budget: z.number().positive(),
    universe: z.array(SymbolSchema).max(30, "후보 종목은 30개까지만 넣을 수 있어요"),

    rebalanceEveryDays: z.number().int().min(1).max(90).default(7),
    maxWeightPerStock: z.number().gt(0).max(1).default(0.4),
    minCashWeight: z.number().min(0).max(0.9).default(0.05),
    rebalanceThreshold: z.number().min(0).max(0.5).default(0.05),

    maxOrderAmount: z.number().positive(),
    minTradeAmount: z.number().min(0).default(0),
    maxOrdersPerRun: z.number().int().min(1).max(20).default(6),
    stopIfEquityBelow: z.number().min(0).max(1).default(0.7),
    blockBuyOnWarnings: z.boolean().default(true),
    /** 시장 흐름을 보여줄 기준 종목 (예: 미국은 SPY·QQQ). 사지는 않고 AI 에게 참고로만 보여준다. 첫 종목은 초과 수익률 계산 기준이다. */
    benchmarks: z.array(SymbolSchema).max(5).optional(),
    /**
     * 변동성으로 정하는 종목별 최대 비중: 비중 × 연 변동성 ≤ 이 값.
     * 0.15 면 변동성 37.5% 이하 종목은 maxWeightPerStock 까지, 50% 면 30%, 75% 면 20% 까지만 담는다. 0 이면 끈다.
     */
    maxRiskPerStock: z.number().min(0).max(1).default(0.15),
    /** 마지막 판단 때 가격보다 이만큼(0.15 = 15%) 오르거나 내린 후보가 있으면 주기 전이라도 다시 판단한다. 0 이면 끈다. */
    reviewOnMove: z.number().min(0).max(1).default(0.15),
    /**
     * 변동성 상한을 계산할 때 보는 기간. "60d" 는 최근 60거래일, "1y" 는 최근 1년이다.
     * "1y" 는 급락 직후에도 상한이 덜 출렁인다 (1년치 일봉이 없으면 60거래일로 계산한다).
     */
    volatilityWindow: z.enum(["60d", "1y"]).default("60d"),
    /**
     * 변동성 상한을 넘은 보유 종목을 팔아서 맞출지 정한다.
     * false 면 변동성 상한은 '더 사는 것'만 막고, 이미 가진 주식을 변동성 때문에 팔지는 않는다.
     * (종목당 최대 비중 maxWeightPerStock 은 어느 쪽이든 지킨다. 계좌 현금이 남은 예산보다 적을 때는 예산만큼 현금이 있었다고 치고 따진다.)
     */
    sellOnVolatilityCap: z.boolean().default(true),
    /**
     * 오른 종목 덜 팔기: AI 가 목표 비중을 지난 판단보다 낮추지 않았으면, 주가가 올라 목표를 넘은 만큼은 팔지 않는다.
     * 종목당 최대 비중과 최소 현금은 그래도 지킨다. AI 가 비중을 낮추면 그만큼은 팔고, 다 팔지 못했으면 다음 판단에서 다시 판다.
     * (2026-12-10 백테스트: 목표 30% 에서 5개 구간 중 4개가 나아졌고 닷컴 붕괴에서만 조금 나빴다)
     */
    holdWinners: z.boolean().default(false),
    /**
     * 나눠 사기: 한 번 판단에서 한 종목의 비중을 이만큼(0.15 = 15%p)까지만 올린다.
     * 큰 금액을 한 번에 사지 않고 여러 번에 나눠 사게 한다. 1 이면 제한이 없다.
     */
    maxBuyStepPerDecision: z.number().gt(0).max(1).default(1),
    /**
     * 하락장(코드가 매긴 시장 국면)일 때 나눠 사기 폭에 곱하는 값. 0.5 면 한 번에 올리는 폭이 절반이 돼서,
     * 더 내려갔을 때 살 현금이 남는다. 1 이면 국면과 상관없이 같다.
     */
    bearMarketBuyStepFactor: z.number().gt(0).max(1).default(0.5),
    /**
     * 도전 몫: 성장 여지가 크지만 근거가 엇갈리는 종목에도 AI 가 작은 첫 비중을 넣을 수 있게 한다 (계좌 주인이 원한 약간의 과감함).
     * AI 가 도전 몫으로 표시한 종목은 종목당 challengeMaxWeightPerStock, 모두 합쳐 challengeMaxTotalWeight 까지만 산다.
     * 이미 그보다 많이 가진 것을 팔지는 않는다. 둘 다 0 이면 끈다.
     */
    challengeMaxWeightPerStock: z.number().min(0).max(1).default(0),
    challengeMaxTotalWeight: z.number().min(0).max(1).default(0),
    /** 종목별 투자자 메모. AI 에게 '계좌 주인의 생각'으로 전한다. */
    investorNotes: z.record(SymbolSchema, z.string().trim().min(1).max(500)).default({}),
    /** 계좌 주인의 투자 원칙 (종목과 상관없는 생각). AI 에게 '계좌 주인의 원칙'으로 전한다. */
    investorProfile: z.string().trim().min(1).max(2000).optional(),
    /** 가격 감시: 현재가가 below 이하로 내려오면 텔레그램으로 알리고 주기와 상관없이 바로 판단한다. */
    priceAlerts: z
      .array(z.object({ symbol: SymbolSchema, below: z.number().positive() }))
      .max(30)
      .default([]),

    schedule: z
      .object({ hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59) })
      .optional(),

    ai: z
      .object({
        model: z.string().min(1).default("claude-opus-5-5"),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
        maxTokens: z.number().int().min(4000).max(128000).default(32000),
        /** 강세·약세 연구원 토론 뒤 포트폴리오 매니저가 결정 (API 3번 호출). false 면 매니저 혼자 1번에 결정 */
        debate: z.boolean().default(true),
        /** 한 달 AI 비용 한도 (USD, 추정치). 넘으면 그달엔 AI 판단을 쉰다. 0 이면 한도 없음 */
        monthlyBudgetUsd: z.number().min(0).default(90),
        /**
         * 판단 전에 AI 가 웹을 검색해 최신 정보를 모으는 조사 단계 (미국 주식만).
         * 종목마다 한 번, 시장 전체에 한 번 조사 메모를 쓰고, 그 메모를 강세·약세 토론과 최종 결정에 함께 넘긴다.
         */
        research: z
          .object({
            enabled: z.boolean().default(true),
            /** 조사에 쓸 모델. 비우면 ai.model 과 같다 */
            model: z.string().min(1).optional(),
            effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
            maxTokens: z.number().int().min(4000).max(64000).default(20000),
            /** 조사 한 건당 웹 검색 횟수 상한 (검색 1회 약 $0.01 + 읽은 글의 토큰 값). 시장 전체 조사는 주제가 넓어서 이 값의 2배까지 쓴다 */
            maxSearches: z.number().int().min(1).max(20).default(6),
            /** 조사 한 건당 웹 페이지 읽기 횟수 상한 (0 이면 읽지 않는다). 시장 전체 조사는 2번 더 읽는다 */
            maxFetches: z.number().int().min(0).max(20).default(4),
            /** 시장 전체(거시 환경) 조사도 할지 */
            market: z.boolean().default(true),
          })
          .prefault({}),
      })
      .prefault({}),
    news: z
      .object({
        lookbackDays: z.number().int().min(1).max(60).default(14),
        maxItemsPerStock: z.number().int().min(0).max(50).default(15),
      })
      .prefault({}),
    disclosures: z
      .object({
        lookbackDays: z.number().int().min(1).max(365).default(90),
        maxItemsPerStock: z.number().int().min(0).max(50).default(15),
      })
      .prefault({}),
  })
  .superRefine((s, ctx) => {
    if (new Set(s.universe).size !== s.universe.length) {
      ctx.addIssue({ code: "custom", path: ["universe"], message: "후보 종목에 중복이 있어요" });
    }
    if ((s.challengeMaxWeightPerStock > 0) !== (s.challengeMaxTotalWeight > 0)) {
      ctx.addIssue({ code: "custom", path: ["challengeMaxTotalWeight"], message: "도전 몫은 종목당 한도와 합계 한도를 둘 다 정하거나 둘 다 0 으로 두세요" });
    } else if (s.challengeMaxTotalWeight < s.challengeMaxWeightPerStock) {
      ctx.addIssue({ code: "custom", path: ["challengeMaxTotalWeight"], message: "도전 몫 합계 한도가 종목당 한도보다 작을 수 없어요" });
    }
    if (s.maxOrderAmount > s.budget) {
      ctx.addIssue({ code: "custom", path: ["maxOrderAmount"], message: "1회 주문 한도가 전체 예산보다 클 수 없어요" });
    }
    const inUniverse = new Set(s.universe);
    for (const symbol of Object.keys(s.investorNotes)) {
      if (!inUniverse.has(symbol)) {
        ctx.addIssue({ code: "custom", path: ["investorNotes", symbol], message: `${symbol} 은(는) universe(후보 종목)에도 넣어야 해요` });
      }
    }
    const alerted = new Set<string>();
    s.priceAlerts.forEach((a, i) => {
      if (!inUniverse.has(a.symbol)) {
        ctx.addIssue({ code: "custom", path: ["priceAlerts", i, "symbol"], message: `${a.symbol} 은(는) universe(후보 종목)에도 넣어야 해요` });
      }
      if (alerted.has(a.symbol)) {
        ctx.addIssue({ code: "custom", path: ["priceAlerts", i, "symbol"], message: `${a.symbol} 가격 감시가 두 번 있어요` });
      }
      alerted.add(a.symbol);
    });
  });
export type Strategy = z.infer<typeof StrategySchema>;

export function loadStrategy(path: string): Strategy {
  if (!existsSync(path)) throw new Error(`설정 파일이 없어요: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`설정 파일(JSON) 형식이 잘못됐어요: ${(err as Error).message}`);
  }
  const parsed = StrategySchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(전체)"}: ${i.message}`);
    throw new Error(`설정 파일에 고칠 부분이 있어요 (${path})\n${lines.join("\n")}`);
  }
  return parsed.data;
}

const optionalString = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().optional());

export const EnvSchema = z.object({
  TOSS_CLIENT_ID: z.string({ error: "TOSS_CLIENT_ID 가 없어요" }).trim().min(1, "TOSS_CLIENT_ID 가 비어 있어요"),
  TOSS_CLIENT_SECRET: z.string({ error: "TOSS_CLIENT_SECRET 이 없어요" }).trim().min(1, "TOSS_CLIENT_SECRET 이 비어 있어요"),
  TOSS_ACCOUNT_SEQ: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().positive().optional(),
  ),
  NAVER_CLIENT_ID: optionalString,
  NAVER_CLIENT_SECRET: optionalString,
  DART_API_KEY: optionalString,
  FINNHUB_API_KEY: optionalString,
  /** 미국 거시 지표(FRED). 없어도 키 없이 받는 방식으로 돈다 */
  FRED_API_KEY: optionalString,
  ALPHAVANTAGE_API_KEY: optionalString,
  SEC_USER_AGENT: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .string()
      .trim()
      .regex(/^[\x20-\x7e]+$/, "SEC_USER_AGENT 는 영문으로 적어야 해요 (예: MyStockBot me@example.com)")
      .regex(/@/, "SEC_USER_AGENT 에 연락받을 이메일을 넣어야 해요 (예: MyStockBot me@example.com)")
      .optional(),
  ),
  TELEGRAM_BOT_TOKEN: optionalString,
  TELEGRAM_CHAT_ID: optionalString,
  LIVE_TRADING: optionalString,
});
export type Env = z.infer<typeof EnvSchema>;

/** .env 를 읽고 검증한다. 이미 셸에 있는 환경변수가 우선이다. */
export function loadEnv(envPath: string): Env {
  const hasFile = existsSync(envPath);
  if (hasFile) process.loadEnvFile(envPath);
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    if (!hasFile) throw new Error(".env 파일이 없어요. `cp .env.example .env` 로 만든 뒤 토스증권 키를 적어 주세요.");
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`.env 에 고칠 부분이 있어요 (.env.example 을 참고하세요)\n${lines.join("\n")}`);
  }
  return parsed.data;
}

export function isLiveTrading(env: Env): boolean {
  return env.LIVE_TRADING?.toLowerCase() === "true";
}

/** .env 글에서 KEY= 줄의 값만 바꾼다. 없으면 끝에 붙인다. 다른 줄은 그대로 둔다. */
export function setEnvLine(text: string, key: string, value: string): string {
  const re = new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);
  let found = false;
  const lines = text.split("\n").map((line) => {
    if (!re.test(line)) return line;
    found = true;
    return `${key}=${value}${line.endsWith("\r") ? "\r" : ""}`;
  });
  if (found) return lines.join("\n");
  const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  return `${base}${key}=${value}\n`;
}

/** .env 의 한 항목만 바꿔 저장한다. 중간에 끊겨도 키가 날아가지 않게 임시 파일에 쓴 뒤 바꿔치기한다. */
export async function writeEnvValue(envPath: string, key: string, value: string): Promise<void> {
  const text = existsSync(envPath) ? await readFile(envPath, "utf8") : "";
  const tmp = `${envPath}.${process.pid}.tmp`;
  await writeFile(tmp, setEnvLine(text, key, value), { mode: 0o600 });
  await rename(tmp, envPath);
}
