// 베타: 기준 지수(SPY)가 1 움직일 때 이 종목이 평균적으로 얼마나 움직였는지.
// 종목마다 변동성 상한은 있지만, 같은 방향으로 크게 움직이는 종목을 여럿 담으면 봇 몫 전체가 시장보다 훨씬 크게 출렁인다.
// 그래서 종목별 베타와 봇 몫 전체의 베타(비중 × 베타의 합, 현금은 0)를 리포트와 AI 에게 보여 준다. 매매 규칙은 아니다.
import { roundTo } from "../util";

/** 날짜(YYYY-MM-DD)와 종가. 오래된 것이 먼저 */
export interface DailyClose {
  date: string;
  close: number;
}

export interface BetaEstimate {
  /** 기준 지수가 1 움직일 때 이 종목이 평균적으로 움직인 정도 */
  value: number;
  /** daily: 최근 1년 일간 수익률로 계산 / finnhub: 일봉이 짧아 Finnhub 가 준 값 */
  source: "daily" | "finnhub";
  /** daily 일 때 계산에 쓴 일간 수익률 수 */
  days?: number;
}

/** 베타를 일봉으로 계산하는 데 필요한 최소 일간 수익률 수 (반년쯤). 이보다 짧으면 너무 흔들려서 쓰지 않는다 */
export const MIN_BETA_RETURNS = 120;
/** 베타 계산에 쓰는 최근 일간 수익률 수 (1년) */
const MAX_BETA_RETURNS = 252;

/**
 * 두 종가 목록에서 같은 날짜만 골라 일간 로그 수익률을 만들고, 최근 1년치로 베타(공분산 ÷ 기준 지수 분산)를 계산한다.
 * 같은 날짜가 MIN_BETA_RETURNS 번 넘게 이어지지 않으면 null.
 */
export function computeBeta(stock: DailyClose[], benchmark: DailyClose[]): { beta: number; days: number } | null {
  const bench = new Map(benchmark.filter((b) => b.close > 0).map((b) => [b.date, b.close]));
  const common = stock
    .filter((s) => s.close > 0 && bench.has(s.date))
    .sort((a, b) => a.date.localeCompare(b.date));
  const rs: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < common.length; i++) {
    const a = common[i - 1]!;
    const b = common[i]!;
    if (a.date === b.date) continue;
    rs.push(Math.log(b.close / a.close));
    rb.push(Math.log(bench.get(b.date)! / bench.get(a.date)!));
  }
  const n = Math.min(rs.length, MAX_BETA_RETURNS);
  if (n < MIN_BETA_RETURNS) return null;
  const xs = rb.slice(-n);
  const ys = rs.slice(-n);
  const mx = xs.reduce((a, v) => a + v, 0) / n;
  const my = ys.reduce((a, v) => a + v, 0) / n;
  let cov = 0;
  let varX = 0;
  for (let i = 0; i < n; i++) {
    cov += (xs[i]! - mx) * (ys[i]! - my);
    varX += (xs[i]! - mx) ** 2;
  }
  if (!(varX > 0)) return null;
  return { beta: roundTo(cov / varX, 3), days: n };
}

/** 일봉으로 계산하고, 일봉이 짧으면(상장 직후 등) Finnhub 가 준 베타를 쓴다. 둘 다 없으면 null */
export function estimateBeta(
  stock: DailyClose[] | null | undefined,
  benchmark: DailyClose[] | null | undefined,
  finnhubBeta: number | null | undefined,
): BetaEstimate | null {
  const daily = stock && benchmark ? computeBeta(stock, benchmark) : null;
  if (daily) return { value: daily.beta, source: "daily", days: daily.days };
  if (typeof finnhubBeta === "number" && Number.isFinite(finnhubBeta)) return { value: roundTo(finnhubBeta, 3), source: "finnhub" };
  return null;
}

export interface PortfolioBeta {
  /** 봇 몫 전체의 베타 = Σ 비중 × 베타 (현금은 0). 베타를 모르는 종목은 뺀 값이다 (0 으로 친 것과 같아서 그만큼 작게 나온다) */
  value: number;
  /** 베타를 모르는 종목 (비중이 있는 것만) */
  unknown: string[];
  /** 베타를 모르는 종목의 비중 합 */
  unknownWeight: number;
}

/** 비중(운용 금액 대비)과 종목별 베타로 봇 몫 전체의 베타를 계산한다. */
export function portfolioBeta(weights: Iterable<[string, number]>, betas: Map<string, BetaEstimate | null | undefined>): PortfolioBeta {
  let value = 0;
  let unknownWeight = 0;
  const unknown: string[] = [];
  for (const [symbol, w] of weights) {
    if (!(w > 0)) continue;
    const b = betas.get(symbol);
    if (b) value += w * b.value;
    else {
      unknown.push(symbol);
      unknownWeight += w;
    }
  }
  return { value: roundTo(value, 2), unknown: unknown.sort(), unknownWeight: roundTo(unknownWeight, 4) };
}
