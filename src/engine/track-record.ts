import type { DecisionRecord } from "../state";
import { roundTo } from "../util";

/** 지난 판단 하나가 그 뒤 어떻게 됐는지 */
export interface TrackDecision {
  at: string;
  daysAgo: number;
  reason: string;
  summary: string;
  /** 그때 목표 비중 그대로 들고 있었다면 지금까지의 수익률 (현금 몫은 0% 로 계산) */
  portfolioReturn: number | null;
  /** 같은 기간 기준 지수 수익률 */
  benchmarkReturn: number | null;
  stocks: {
    symbol: string;
    /** 그때 정한 목표 비중 */
    weight: number;
    /** 바로 앞 판단 대비 비중 변화 (첫 판단이면 null) */
    change: number | null;
    priceThen: number | null;
    /** 그때부터 지금까지 주가 수익률 */
    returnSince: number | null;
    /** 기준 지수 대비 초과 수익률 */
    excessReturn: number | null;
    /** 그때 AI 가 적은 3년 기대 수익률 (확률 가중) */
    expected3yThen: number | null;
  }[];
  /**
   * 그때 사지 않고(비중 0) 그대로 둔 후보가 그 뒤 어떻게 됐는지. '기다리다 놓친 것'을 돌아보는 자료예요.
   * 그때 가격이 기록된 후보만 넣어요.
   */
  passed: { symbol: string; returnSince: number | null; excessReturn: number | null }[];
}

export interface TrackRecord {
  /** 기록된 판단 수 */
  totalDecisions: number;
  firstAt: string;
  benchmark: string | null;
  /** 최근 판단들 (최신이 먼저) */
  decisions: TrackDecision[];
  /**
   * 비중을 바꾼 판단의 성적. minDays 일이 지난 판단만 세요 (며칠 사이 등락은 운이라서요).
   * adds = 비중을 올린 판단 수, addsBeat = 그 뒤 기준 지수를 이긴 수
   * cuts = 비중을 내린 판단 수, cutsLagged = 그 뒤 기준 지수에 뒤진 수 (잘 줄였다는 뜻)
   * passes = 사지 않고(비중 0) 둔 판단 수, passesBeat = 그 뒤 기준 지수를 이긴 수 (기다리다 놓쳤다는 뜻)
   */
  scorecard: {
    minDays: number;
    adds: number;
    addsBeat: number;
    cuts: number;
    cutsLagged: number;
    passes: number;
    passesBeat: number;
  };
}

const DAY = 86_400_000;
/** 비중 변화가 이보다 작으면 '바꿨다'고 보지 않아요 */
const MIN_CHANGE = 0.02;

/**
 * 지난 판단 기록과 지금 가격으로 복기 자료를 만들어요. 기록이 없으면 null.
 * 가격이 없는 종목(후보에서 빠졌거나 시세를 못 받은 종목)은 수익률을 null 로 둬요.
 */
export function buildTrackRecord(
  history: DecisionRecord[] | undefined,
  prices: Map<string, number>,
  benchmarkNow: { symbol: string; price: number } | null,
  now: Date,
  opts: { maxDecisions?: number; minDays?: number } = {},
): TrackRecord | null {
  if (!history || history.length === 0) return null;
  const maxDecisions = opts.maxDecisions ?? 8;
  const minDays = opts.minDays ?? 30;
  const score = { minDays, adds: 0, addsBeat: 0, cuts: 0, cutsLagged: 0, passes: 0, passesBeat: 0 };

  const all: TrackDecision[] = history.map((rec, i) => {
    const prev = i > 0 ? history[i - 1]! : null;
    const daysAgo = Math.max(0, Math.round((now.getTime() - Date.parse(rec.at)) / DAY));
    const benchmarkReturn =
      benchmarkNow && rec.benchmark && rec.benchmark.symbol === benchmarkNow.symbol && rec.benchmark.price > 0
        ? roundTo(benchmarkNow.price / rec.benchmark.price - 1, 4)
        : null;

    let portfolio: number | null = 0;
    const stocks: TrackDecision["stocks"] = [];
    const passed: TrackDecision["passed"] = [];
    const symbols = new Set([...Object.keys(rec.weights), ...(prev ? Object.keys(prev.weights) : [])]);
    for (const symbol of symbols) {
      const weight = rec.weights[symbol] ?? 0;
      const change = prev ? weight - (prev.weights[symbol] ?? 0) : null;
      const then = rec.prices[symbol];
      const priceNow = prices.get(symbol);
      const returnSince = then && then > 0 && priceNow && priceNow > 0 ? roundTo(priceNow / then - 1, 4) : null;
      const excessReturn = returnSince !== null && benchmarkReturn !== null ? roundTo(returnSince - benchmarkReturn, 4) : null;
      if (weight > 0) {
        if (returnSince === null) portfolio = null;
        else if (portfolio !== null) portfolio += weight * returnSince;
      }

      // 성적표: 비중을 올린(첫 판단에서 새로 담은 것 포함)·내린 판단이 그 뒤 지수보다 나았는지
      const moved = change === null ? weight : change;
      if (daysAgo >= minDays && excessReturn !== null) {
        if (moved >= MIN_CHANGE) {
          score.adds += 1;
          if (excessReturn > 0) score.addsBeat += 1;
        } else if (moved <= -MIN_CHANGE) {
          score.cuts += 1;
          if (excessReturn < 0) score.cutsLagged += 1;
        } else if (weight === 0) {
          score.passes += 1;
          if (excessReturn > 0) score.passesBeat += 1;
        }
      }

      if (weight > 0 || (change !== null && Math.abs(change) >= MIN_CHANGE)) {
        stocks.push({
          symbol,
          weight: roundTo(weight, 4),
          change: change === null ? null : roundTo(change, 4),
          priceThen: then ?? null,
          returnSince,
          excessReturn,
          expected3yThen: rec.expected3y?.[symbol] ?? null,
        });
      } else if (weight === 0 && then !== undefined) {
        passed.push({ symbol, returnSince, excessReturn });
      }
    }
    return {
      at: rec.at,
      daysAgo,
      reason: rec.reason,
      summary: rec.summary,
      portfolioReturn: portfolio === null ? null : roundTo(portfolio, 4),
      benchmarkReturn,
      stocks,
      passed,
    };
  });

  return {
    totalDecisions: history.length,
    firstAt: history[0]!.at,
    benchmark: benchmarkNow?.symbol ?? null,
    decisions: all.slice(-maxDecisions).reverse(),
    scorecard: score,
  };
}
