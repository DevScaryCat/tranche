// 시장 국면: 기준 지수(SPY)의 추세와 시장의 공포 정도로 지금이 상승장·조정장·하락장 중 어디인지 코드가 매겨요.
// 장기 검증 연구(FINSABER, KDD 2026)에서 AI 투자 전략은 상승장에선 지나치게 보수적이고 하락장에선 위험 관리가 약했어요.
// 그래서 국면을 AI 에게 알려 주고, 하락장에선 코드가 나눠 사기 폭을 줄여 더 내려갈 때 살 현금을 남겨요.
import type { PriceStats } from "../data/indicators";
import { roundTo } from "../util";

export type RegimeKind = "bull" | "correction" | "bear";

export const REGIME_LABEL: Record<RegimeKind, string> = { bull: "상승장", correction: "조정장", bear: "하락장" };

export interface MarketRegime {
  kind: RegimeKind;
  label: string;
  /** 국면을 매긴 기준 지수 (SPY 등) */
  benchmark: string;
  asOf: string;
  /** 기준 지수의 200일 이동평균 대비 위치 (0.03 = 3% 위) */
  vsMa200: number | null;
  /** 52주 고점 대비 (음수면 고점보다 아래) */
  fromHigh52w: number | null;
  return3m: number | null;
  vix: number | null;
  /** 시장 긴장도 0~100 (FRED 지표로 매긴 값) */
  stress: number | null;
  /** 왜 이 국면인지 (한국어) */
  reasons: string[];
}

/** 200일선보다 이만큼 아래면, 공포 지표가 높지 않아도 하락장으로 봐요 */
const DEEP_BELOW_MA200 = -0.08;
/** 52주 고점에서 이만큼 빠지면 하락장 (흔히 쓰는 약세장 기준 -20%) */
const BEAR_DRAWDOWN = -0.2;
/** VIX 가 이 이상이면 공포가 큰 상태 */
const HIGH_VIX = 30;
/** 시장 긴장도가 이 이상이면 공포가 큰 상태 */
const HIGH_STRESS = 60;

/**
 * 기준 지수의 가격 통계와 VIX·시장 긴장도로 국면을 매겨요. 200일선을 계산할 수 없으면 null.
 * - 하락장: 200일선 아래이면서 (8% 넘게 아래거나, 52주 고점에서 20% 넘게 빠졌거나, 공포가 큰 상태)
 * - 상승장: 200일선 위이면서 공포가 크지 않은 상태
 * - 조정장: 그 밖 (200일선을 살짝 밑돌거나, 200일선 위인데 공포가 큰 상태)
 */
export function classifyRegime(
  benchmark: { symbol: string; price: PriceStats } | null | undefined,
  fear: { vix?: number | null; stress?: number | null } = {},
): MarketRegime | null {
  const p = benchmark?.price;
  if (!benchmark || !p || !(p.ma200 && p.ma200 > 0) || !(p.lastClose > 0)) return null;
  const vsMa200 = roundTo(p.lastClose / p.ma200 - 1, 4);
  const fromHigh52w = Number.isFinite(p.fromHigh52w) ? roundTo(p.fromHigh52w, 4) : null;
  const vix = finite(fear.vix);
  const stress = finite(fear.stress);

  const fearful: string[] = [];
  if (vix !== null && vix >= HIGH_VIX) fearful.push(`VIX ${vix} (${HIGH_VIX} 이상)`);
  if (stress !== null && stress >= HIGH_STRESS) fearful.push(`시장 긴장도 ${stress}/100 (${HIGH_STRESS} 이상)`);
  const deep = vsMa200 <= DEEP_BELOW_MA200;
  const crashed = fromHigh52w !== null && fromHigh52w <= BEAR_DRAWDOWN;

  const trend = `${benchmark.symbol} 가 200일선보다 ${pct(Math.abs(vsMa200))} ${vsMa200 >= 0 ? "위" : "아래"}`;
  const reasons = [trend];
  if (fromHigh52w !== null) reasons.push(`52주 고점 대비 ${signedPct(fromHigh52w)}`);
  if (vix !== null || stress !== null) {
    reasons.push(
      fearful.length > 0
        ? `공포 지표가 높아요: ${fearful.join(", ")}`
        : `공포 지표는 높지 않아요 (${[vix !== null ? `VIX ${vix}` : null, stress !== null ? `시장 긴장도 ${stress}/100` : null].filter(Boolean).join(", ")})`,
    );
  }

  let kind: RegimeKind;
  if (vsMa200 < 0 && (deep || crashed || fearful.length > 0)) kind = "bear";
  else if (vsMa200 >= 0 && fearful.length === 0) kind = "bull";
  else kind = "correction";

  return {
    kind,
    label: REGIME_LABEL[kind],
    benchmark: benchmark.symbol,
    asOf: p.asOf,
    vsMa200,
    fromHigh52w,
    return3m: p.returns.m3,
    vix,
    stress,
    reasons,
  };
}

/** 하락장이면 나눠 사기 폭에 factor 를 곱해요. 나눠 사기를 끈 설정(1 이상)은 그대로 둬요. */
export function regimeBuyStep(step: number, regime: MarketRegime | null, bearFactor: number): number {
  if (step >= 1 || regime?.kind !== "bear") return step;
  return step * Math.min(1, Math.max(0, bearFactor));
}

function finite(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? roundTo(v, 2) : null;
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function signedPct(v: number): string {
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
}
