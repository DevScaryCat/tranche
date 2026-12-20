// 칼날 거르기 (지금은 기록만 하고 매매에는 쓰지 않는다).
// 계좌 주인의 원칙은 '이름값 있는 회사가 폭락하면 나눠서 더 산다'이다. 연구를 보면 그 원칙이 통하는 낙폭과 통하지 않는 낙폭이 갈린다.
// - 정보 없이(수급·시장 분위기로) 빠진 주가는 되돌아오는 경향이 있고, 이익 전망이 함께 깎이며 빠진 주가는 더 빠지는 경향이 있다
//   (Savor 2012 "Stock returns after major price shocks", Da·Liu·Schaumburg 2014 "A closer look at the short-term return reversal",
//    Chan·Jegadeesh·Lakonishok 1996 "Momentum strategies").
// - 시장 전체가 빠질 때는 종목도 베타만큼 함께 빠진다. 그래서 시장 몫(베타 × 기준 지수 수익률)을 빼고 남은 낙폭으로 '혼자 빠졌는지'를 본다.
// 혼자 크게 빠졌고 이익 추정치가 뚜렷하게 내려가는 중이면 '멈춤'(더 사지 않음), 재무 체력이 약하면 '절반'(나눠 사기 폭 절반)으로 매긴다.
// 파는 규칙은 아니다. 몇 번 기록해 보고 맞는지 확인한 뒤에야 실제 매매에 쓸지 정한다.
import type { EstimatePeriod, EstimateSummary } from "../data/alphavantage";
import type { PriceStats } from "../data/indicators";
import { pct, roundTo } from "../util";
import type { BetaEstimate } from "./beta";
import type { FundamentalSignals } from "./fundamentals";

export type GateMode = "normal" | "half" | "hold";

export interface GateResult {
  symbol: string;
  /** normal: 평소대로 / half: 나눠 사기 폭 절반 / hold: 더 사지 않음 */
  mode: GateMode;
  /** 시장 몫(베타 × 기준 지수 수익률)을 뺀 1개월·3개월 수익률 */
  residual: { m1: number | null; m3: number | null };
  /** 사람이 읽을 이유 (한국어) */
  reasons: string[];
}

/** 시장 몫을 뺀 수익률이 이만큼 이하이면 '혼자 크게 빠졌다'로 본다 (1개월 또는 3개월) */
export const GATE_RESIDUAL_DROP = -0.15;
/** 가까운 회계연도 EPS 추정치가 90일 사이 주가의 이 비율보다 많이 깎였으면 '뚜렷한 하향'으로 본다 */
export const GATE_EPS_CUT_OF_PRICE = 0.005;
/** 이익 추정치를 볼 회계연도는 자료 날짜보다 이만큼 넘게 뒤에 끝나는 해다 */
const PICK_FY_MIN_DAYS = 180;
/** 피오트로스키 점수를 볼 때 필요한 최소 계산 항목 수 */
const PIOTROSKI_MIN_AVAILABLE = 5;
/** 피오트로스키 점수가 이 값 이하이면 재무 체력이 약하다고 본다 */
const PIOTROSKI_WEAK = 3;

export interface GateInput {
  symbol: string;
  price: PriceStats | null | undefined;
  benchmark: PriceStats | null | undefined;
  beta: BetaEstimate | null | undefined;
  estimates: EstimateSummary | null | undefined;
  fundamentals: FundamentalSignals | null | undefined;
  /** 지금 주가 (없으면 마지막 종가) */
  lastPrice: number | null | undefined;
}

/**
 * 한 종목의 칼날 거르기 결과. 혼자 크게 빠지지 않았거나 판단할 자료(가격·기준 지수·베타)가 없으면 null.
 * 순수 함수라 매매에 영향을 주지 않는다.
 */
export function crashGate(input: GateInput): GateResult | null {
  const { price, benchmark, beta } = input;
  if (!price || !benchmark || !beta) return null;
  const residual = (r: number | null, b: number | null) => (r === null || b === null ? null : roundTo(r - beta.value * b, 4));
  const m1 = residual(price.returns.m1, benchmark.returns.m1);
  const m3 = residual(price.returns.m3, benchmark.returns.m3);
  const dropped = [m1, m3].some((v) => v !== null && v <= GATE_RESIDUAL_DROP);
  if (!dropped) return null;

  const parts = [m1 !== null ? `1개월 ${signed(m1)}` : null, m3 !== null ? `3개월 ${signed(m3)}` : null].filter(Boolean);
  const reasons = [`시장 몫(베타 ${beta.value})을 빼고도 ${parts.join(", ")} 빠졌어요`];

  // 1) 이익 추정치가 뚜렷하게 내려가는 중인지 (가까운 회계연도)
  const cut = estimateCut(input.estimates, input.lastPrice ?? price.lastClose);
  if (cut.status === "cut") return { symbol: input.symbol, mode: "hold", residual: { m1, m3 }, reasons: [...reasons, cut.text] };
  reasons.push(cut.text);

  // 2) 재무 체력이 약한지
  const weak = weakQuality(input.fundamentals);
  if (weak.length > 0) return { symbol: input.symbol, mode: "half", residual: { m1, m3 }, reasons: [...reasons, ...weak] };
  if (input.fundamentals) reasons.push("재무 체력에 큰 약점은 없어요");
  else reasons.push("재무제표 자료가 없어 재무 체력은 보지 못했어요");
  return { symbol: input.symbol, mode: "normal", residual: { m1, m3 }, reasons };
}

/**
 * 가까운 회계연도 EPS 추정치가 뚜렷하게 내려가는 중인지. 셋 다 맞아야 '하향'이다:
 * 90일 사이 깎인 폭이 주가의 GATE_EPS_CUT_OF_PRICE 이상, 최근 30일에도 내려감, 최근 30일 내린 사람이 올린 사람보다 많음.
 * (EPS 가 0 근처인 회사는 변화율이 터무니없이 커지므로 주가 대비 금액으로 잰다. 30일 방향 하나만 보면 평소의 완만한 하향에도 걸린다.)
 */
function estimateCut(estimates: EstimateSummary | null | undefined, price: number): { status: "cut" | "ok" | "unknown"; text: string } {
  const fy = pickFiscalYear(estimates);
  if (!fy) return { status: "unknown", text: "연간 이익 추정치 자료가 없어 하향 여부는 보지 못했어요" };
  const { epsAvg, eps30dAgo, eps90dAgo, revisionsUp30d, revisionsDown30d } = fy;
  if (epsAvg === null || eps30dAgo === null || eps90dAgo === null || revisionsUp30d === null || revisionsDown30d === null || !(price > 0)) {
    return { status: "unknown", text: `${fy.date} 회계연도 추정치 변화 자료가 모자라 하향 여부는 보지 못했어요` };
  }
  const cut90 = (epsAvg - eps90dAgo) / price;
  const falling = epsAvg < eps30dAgo && revisionsDown30d > revisionsUp30d;
  const detail = `${fy.date} 회계연도 EPS 추정 90일 사이 ${eps90dAgo} → ${epsAvg} (주가의 ${signed(cut90, 2)}), 최근 30일 내림 ${revisionsDown30d}명·올림 ${revisionsUp30d}명`;
  if (cut90 <= -GATE_EPS_CUT_OF_PRICE && falling) return { status: "cut", text: `이익 추정치가 뚜렷하게 내려가는 중이에요: ${detail}` };
  return { status: "ok", text: `이익 추정치의 뚜렷한 하향은 없어요: ${detail}` };
}

/** 연말·연초에는 가장 가까운 회계연도가 거의 끝났거나 이미 끝난 해라, 다음 해 이익 전망이 깎이는 것을 놓친다.
 * 그래서 자료 날짜보다 반년(PICK_FY_MIN_DAYS) 넘게 뒤에 끝나는 첫 회계연도를 보고, 그런 해가 없으면 가장 먼 회계연도를 본다. */
function pickFiscalYear(estimates: EstimateSummary | null | undefined): EstimatePeriod | undefined {
  const years = (estimates?.periods ?? []).filter((p) => /year|annual/i.test(p.horizon)).sort((a, b) => a.date.localeCompare(b.date));
  if (years.length === 0) return undefined;
  const asOf = Date.parse(estimates!.asOf);
  const later = Number.isFinite(asOf) ? years.find((p) => Date.parse(p.date) - asOf >= PICK_FY_MIN_DAYS * 86_400_000) : undefined;
  return later ?? years[years.length - 1];
}

function weakQuality(f: FundamentalSignals | null | undefined): string[] {
  if (!f) return [];
  const out: string[] = [];
  if (f.altmanZ?.zone === "distress") out.push(`알트만 Z ${f.altmanZ.z} (위험 구간)`);
  const p = f.piotroski;
  if (p.available >= PIOTROSKI_MIN_AVAILABLE && p.score <= PIOTROSKI_WEAK) out.push(`피오트로스키 ${p.score}/${p.available}점`);
  const fcf = f.shareholders.fcf3y;
  if (fcf !== null && fcf < 0) out.push(`최근 3년 FCF 합계가 적자 (${roundTo(fcf, 0)}백만)`);
  return out;
}

function signed(v: number, digits = 1): string {
  return `${v >= 0 ? "+" : ""}${pct(v, digits)}`;
}

/** 칼날 거르기를 실제로 썼다면 이번 판단에서 무엇이 달라졌을지 (기록·리포트용) */
export interface GateShadow extends GateResult {
  /** 이번 판단에서 올린 비중 (운용 금액 대비, 0 이면 올리지 않음) */
  raised: number;
  /** 실제로 썼다면 막았을 비중 (hold 면 올린 만큼 전부, half 면 나눠 사기 폭의 절반을 넘은 만큼, normal 이면 0) */
  wouldBlock: number;
}

/** maxBuyStep: 이번 판단의 나눠 사기 폭 (없으면 나눠 사기를 끈 것이라 올린 폭의 절반을 기준으로 본다) */
export function gateShadow(gate: GateResult, currentWeight: number, targetWeight: number, maxBuyStep?: number): GateShadow {
  const raised = Math.max(0, roundTo(targetWeight - currentWeight, 4));
  const halfStep = (maxBuyStep !== undefined && maxBuyStep < 1 ? maxBuyStep : raised) / 2;
  const wouldBlock = gate.mode === "hold" ? raised : gate.mode === "half" ? Math.max(0, roundTo(raised - halfStep, 4)) : 0;
  return { ...gate, raised, wouldBlock };
}
