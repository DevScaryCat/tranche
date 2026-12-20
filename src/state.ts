import type { PreviousDecision } from "./ai/analyst";
import type { GateMode } from "./engine/crash-gate";
import type { ShadowState } from "./engine/shadow";
import { TossApiError } from "./toss/client";
import type { Broker, OrderDetail } from "./toss/types";
import { errorMessage, kstDate, num, readJson, roundQty, writeJsonAtomic, type Market, type Side } from "./util";

/** 봇이 낸 주문 한 건. 체결 결과를 여기에 모아서 '봇이 산 수량'과 '봇이 쓴 돈'을 계산한다. */
export interface LedgerEntry {
  clientOrderId: string;
  orderId: string | null;
  runId: string;
  market: Market;
  symbol: string;
  side: Side;
  orderType: "LIMIT" | "MARKET";
  price: number | null;
  quantity: number | null;
  orderAmount: number | null;
  createdAt: string;
  /** SENDING → PENDING/PARTIAL_FILLED → FILLED/CANCELED/REJECTED, 또는 API_REJECTED(접수 자체 거절) / UNKNOWN */
  status: string;
  final: boolean;
  filledQuantity: number;
  filledAmount: number;
  commission: number;
  tax: number;
  error?: string;
}

/** 더 바뀌지 않는 주문 상태 (증권사 주문 목록의 CLOSED 그룹 + 접수 자체가 안 된 API_REJECTED) */
const FINAL_STATUSES = new Set([
  "FILLED",
  "CANCELED",
  "REJECTED",
  "REPLACED",
  "CANCEL_REJECTED",
  "REPLACE_REJECTED",
  "API_REJECTED",
]);
const MIN = 60_000;
/** 주문 번호를 못 받은 주문을 증권사 주문 목록에서 찾을 때, 이 시간이 지나도 없으면 '접수 안 됨'으로 본다. */
const NOT_PLACED_AFTER_MS = 15 * MIN;

export class Ledger {
  private constructor(
    private readonly path: string,
    readonly entries: LedgerEntry[],
  ) {}

  static async load(path: string): Promise<Ledger> {
    const data = await readJson<{ orders: LedgerEntry[] }>(path, { orders: [] });
    return new Ledger(path, data.orders);
  }

  async save(): Promise<void> {
    await writeJsonAtomic(this.path, { orders: this.entries });
  }

  async add(entry: LedgerEntry): Promise<void> {
    this.entries.push(entry);
    await this.save();
  }

  async update(clientOrderId: string, patch: Partial<LedgerEntry>): Promise<void> {
    const entry = this.entries.find((e) => e.clientOrderId === clientOrderId);
    if (!entry) throw new Error(`장부에 없는 주문: ${clientOrderId}`);
    Object.assign(entry, patch);
    await this.save();
  }

  async applyDetail(clientOrderId: string, d: OrderDetail): Promise<void> {
    await this.update(clientOrderId, {
      status: d.status,
      final: FINAL_STATUSES.has(d.status),
      filledQuantity: num(d.execution.filledQuantity),
      filledAmount: num(d.execution.filledAmount),
      commission: num(d.execution.commission),
      tax: num(d.execution.tax),
    });
  }

  /** 체결 기준으로 봇이 가진 수량과 매입 원가(평균단가법) */
  holdings(market: Market): Map<string, { quantity: number; cost: number }> {
    const out = new Map<string, { quantity: number; cost: number }>();
    const filled = this.entries
      .filter((e) => e.market === market && e.filledQuantity > 0)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const e of filled) {
      const h = out.get(e.symbol) ?? { quantity: 0, cost: 0 };
      if (e.side === "BUY") {
        h.quantity += e.filledQuantity;
        h.cost += e.filledAmount + e.commission + e.tax;
      } else {
        const sold = Math.min(e.filledQuantity, h.quantity);
        h.cost = h.quantity > 0 ? h.cost * (1 - sold / h.quantity) : 0;
        h.quantity -= sold;
      }
      h.quantity = roundQty(market, h.quantity);
      out.set(e.symbol, h);
    }
    for (const [s, h] of out) if (h.quantity <= 0) out.delete(s);
    return out;
  }

  /** 봇이 지금까지 순수하게 넣은 돈 = 산 금액(+비용) - 판 금액(-비용) */
  netInvested(market: Market): number {
    let total = 0;
    for (const e of this.entries) {
      if (e.market !== market || e.filledQuantity <= 0) continue;
      total += e.side === "BUY" ? e.filledAmount + e.commission + e.tax : -(e.filledAmount - e.commission - e.tax);
    }
    return total;
  }

  open(): LedgerEntry[] {
    return this.entries.filter((e) => !e.final);
  }

  /** 주문 번호를 받기 전에 끊겨서, 실제로 들어갔는지 아직 모르는 주문 */
  unresolved(): LedgerEntry[] {
    return this.entries.filter((e) => !e.final && !e.orderId);
  }

  /**
   * 아직 끝나지 않은 주문의 최신 상태를 증권사에서 받아온다.
   * 주문 번호를 받기 전에 끊긴 주문은 증권사 주문 목록에서 같은 주문을 찾아 이어 붙이고,
   * 15분이 지나도 목록에 없으면 '접수 안 됨'으로 정리한다. 그래도 모르면 unresolved 로 돌려줘서 매매를 멈추게 한다.
   */
  async reconcile(broker: Broker, now: Date): Promise<{ updated: number; unresolved: LedgerEntry[] }> {
    let updated = 0;
    const unresolved: LedgerEntry[] = [];
    for (const e of this.open()) {
      if (!e.orderId) {
        const outcome = await this.resolveMissingOrderId(broker, e, now);
        if (outcome === "unresolved") unresolved.push(e);
        else updated += 1;
        continue;
      }
      try {
        await this.applyDetail(e.clientOrderId, await broker.getOrder(e.orderId));
        updated += 1;
      } catch (err) {
        if (err instanceof TossApiError && err.code === "order-not-found") {
          await this.update(e.clientOrderId, { status: "API_REJECTED", final: true, error: "증권사에 주문이 없어요" });
        } else {
          await this.update(e.clientOrderId, { error: `상태 확인 실패: ${errorMessage(err)}` });
        }
      }
    }
    return { updated, unresolved };
  }

  private async resolveMissingOrderId(broker: Broker, e: LedgerEntry, now: Date): Promise<"matched" | "not-placed" | "unresolved"> {
    const t0 = Date.parse(e.createdAt);
    const known = new Set(this.entries.map((x) => x.orderId).filter((x): x is string => Boolean(x)));
    let candidates: OrderDetail[];
    try {
      const range = { symbol: e.symbol, from: kstDate(new Date(t0 - 15 * MIN)), to: kstDate(new Date(t0 + 15 * MIN)) };
      const all = [
        ...(await broker.listOrders({ status: "OPEN", ...range })),
        ...(await broker.listOrders({ status: "CLOSED", ...range })),
      ];
      candidates = all.filter((o) => !known.has(o.orderId) && matchesEntry(o, e, t0));
    } catch (err) {
      await this.update(e.clientOrderId, { error: `주문 목록 확인 실패: ${errorMessage(err)}` });
      return "unresolved";
    }

    if (candidates.length === 1) {
      const found = candidates[0]!;
      await this.update(e.clientOrderId, { orderId: found.orderId, error: "주문 목록에서 찾아 이어 붙였어요" });
      await this.applyDetail(e.clientOrderId, found);
      return "matched";
    }
    if (candidates.length === 0 && now.getTime() - t0 > NOT_PLACED_AFTER_MS) {
      await this.update(e.clientOrderId, {
        status: "API_REJECTED",
        final: true,
        error: "증권사 주문 목록에 없어서 접수되지 않은 것으로 정리했어요",
      });
      return "not-placed";
    }
    if (candidates.length > 1) {
      await this.update(e.clientOrderId, { error: `비슷한 주문이 ${candidates.length}건 있어 자동으로 고를 수 없어요` });
    }
    return "unresolved";
  }

  /** 사람이 '접수 안 됨'을 확인한 주문을 정리한다 (resume --confirm-not-placed). */
  async markNotPlaced(clientOrderId: string): Promise<void> {
    await this.update(clientOrderId, { status: "API_REJECTED", final: true, error: "사용자가 '접수 안 됨'으로 확인했어요" });
  }
}

function matchesEntry(o: OrderDetail, e: LedgerEntry, t0: number): boolean {
  if (o.symbol !== e.symbol || o.side !== e.side || o.orderType !== e.orderType) return false;
  if (e.quantity !== null && num(o.quantity) !== e.quantity) return false;
  if (e.orderAmount !== null && num(o.orderAmount) !== e.orderAmount) return false;
  if (e.price !== null && num(o.price) !== e.price) return false;
  const t = Date.parse(o.orderedAt);
  return Number.isFinite(t) && Math.abs(t - t0) <= 10 * MIN;
}

/** 판단 한 번의 기록. 나중에 '그 판단이 그 뒤 어떻게 됐는지' 복기하는 데 쓴다. */
export interface DecisionRecord {
  at: string;
  /** 판단한 이유 (정기 판단, 앞당긴 판단 등) */
  reason: string;
  /** 그때 운용 금액 */
  equity: number;
  /** 안전장치를 거친 최종 목표 비중 */
  weights: Record<string, number>;
  /** 그때 후보 종목 현재가 */
  prices: Record<string, number>;
  /** 그때 기준 지수 가격 (초과 수익률 계산용) */
  benchmark?: { symbol: string; price: number };
  summary: string;
  /** AI 가 그때 적은 시나리오의 확률 가중 3년 기대 수익률 (종목별, 0.5 = +50%) */
  expected3y?: Record<string, number>;
  /** AI 가 적은 비중 그대로 (안전장치를 거치기 전) */
  aiWeights?: Record<string, number>;
  /** 이번 판단에서 도전 몫으로 담은 종목 (도전 몫이 보탬이 되는지 나중에 따져 보려고 남긴다) */
  challenge?: string[];
  /** 봇 몫 전체의 기준 지수 대비 베타: 판단 전 비중 기준과 최종 목표 비중 기준 */
  beta?: { now: number; target: number };
  /**
   * 칼날 거르기 기록 (아직 매매에는 쓰지 않는다). 시장 몫을 빼고도 크게 빠진 종목만 남긴다.
   * raised 는 이번에 실제로 올린 비중, wouldBlock 은 칼날 거르기를 썼다면 막았을 비중이다.
   */
  gate?: Record<string, { mode: GateMode; m1: number | null; m3: number | null; raised: number; wouldBlock: number }>;
}

/** 복기용으로 남겨 두는 판단 기록 수 */
export const MAX_DECISION_HISTORY = 60;

/** 시험 실행 기록 때문에 실전 첫 매매가 미뤄지지 않게 실전/시험 실행의 기록을 따로 둔다. */
export interface ModeState {
  lastDecisionAt?: string;
  lastDecision?: PreviousDecision;
  lastReport?: string;
  /** 지난 판단 기록 (오래된 것이 먼저, 최대 MAX_DECISION_HISTORY 개) */
  history?: DecisionRecord[];
  /** 이미 알리고 판단한 가격 감시 (가격이 다시 올라가면 지워서 다음에 또 알린다) */
  alertsFired?: Record<string, { at: string; price: number }>;
  /** 매니저가 판단과 결과를 돌아보며 정리해 둔 교훈 (반성 메모). 다음 판단 때 다시 건넨다 */
  lessons?: Lessons;
  /** 지난 판단에서 AI 가 비중을 낮춰 팔기로 한 매도 (종목별). 다음 판단 때 다 팔렸는지 수량으로 확인한다 */
  pendingCuts?: Record<string, PendingCut>;
  /** 정직한 성적표: 봇과 같은 돈으로 굴리는 가상 계좌들 (매매에는 쓰지 않는다) */
  shadow?: ShadowState;
}

/**
 * AI 가 비중을 낮춰서 팔기로 한 매도 한 건. 주문이 실패하거나 미뤄져서 다 팔리지 않았으면,
 * 다음 판단 때 '오른 종목 덜 팔기'가 그 주식을 오른 것으로 보고 붙잡지 않게 한다.
 */
export interface PendingCut {
  /** 그때 봇이 가진 수량 */
  from: number;
  /** 팔고 나서 남기려던 수량 */
  to: number;
  /** 그때 '오른 종목 덜 팔기'가 비교한 비중 (AI 가 낮추기 전에 원한 비중). 없었으면 null */
  baseline: number | null;
}

/** 팔기로 한 수량의 이 비율까지는 덜 팔려도 다 팔린 것으로 본다 (소수점 수량 반올림 여유) */
const CUT_DONE_TOLERANCE = 0.05;

/** 팔기로 한 매도가 아직 다 끝나지 않았는지 (지금 봇이 가진 수량으로 판단한다) */
export function cutUnfinished(cut: PendingCut, quantityNow: number): boolean {
  const planned = cut.from - cut.to;
  if (!(planned > 0)) return false;
  return quantityNow > cut.to + planned * CUT_DONE_TOLERANCE;
}

/** 반성 메모: 지난 판단과 그 결과에서 얻은 교훈 (FinCon 식 '말로 하는 강화'). */
export interface Lessons {
  updatedAt: string;
  items: string[];
}

/** 매니저가 한 번에 들고 다니는 교훈 수 */
export const MAX_LESSONS = 5;
const MAX_LESSON_CHARS = 300;

/**
 * 매니저가 돌려준 교훈 목록으로 반성 메모를 바꾼다. 매니저는 지난 교훈을 이어받아 고친 '전체 목록'을 돌려준다.
 * 빈 목록이면 새로 정리한 게 없다고 보고 지난 교훈을 그대로 둔다.
 */
export function updateLessons(mode: ModeState, items: string[] | undefined, now: Date): void {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of items ?? []) {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    clean.push(text.length > MAX_LESSON_CHARS ? `${text.slice(0, MAX_LESSON_CHARS - 1)}…` : text);
    if (clean.length >= MAX_LESSONS) break;
  }
  if (clean.length > 0) mode.lessons = { updatedAt: now.toISOString(), items: clean };
}

export interface BotState {
  lastRunAt?: string;
  live?: ModeState;
  dry?: ModeState;
  halted?: { reason: string; at: string };
  haltNotifiedOn?: string;
  /** 달(한국 시간 YYYY-MM)별 AI 비용 추정 합계 (USD). 실전·시험 실행 모두 실제 비용이라 함께 센다 */
  aiSpend?: Record<string, number>;
  /** AI 비용 한도에 닿았다고 알린 달 */
  aiBudgetNotified?: string;
  /** 쓸 돈이 없다고 알린 날 (하루 한 번만 알린다) */
  noCashNotifiedOn?: string;
}

/** 한국 시간 기준 달 (YYYY-MM) */
export function spendMonth(now: Date): string {
  return kstDate(now).slice(0, 7);
}

export function addAiSpend(state: BotState, now: Date, usd: number | null | undefined): void {
  if (!usd || !Number.isFinite(usd) || usd <= 0) return;
  const month = spendMonth(now);
  state.aiSpend ??= {};
  state.aiSpend[month] = Math.round(((state.aiSpend[month] ?? 0) + usd) * 10_000) / 10_000;
  // 오래된 달은 12개월만 남긴다
  const months = Object.keys(state.aiSpend).sort();
  for (const m of months.slice(0, Math.max(0, months.length - 12))) delete state.aiSpend[m];
}

export function loadState(path: string): Promise<BotState> {
  return readJson<BotState>(path, {});
}

export function saveState(path: string, state: BotState): Promise<void> {
  return writeJsonAtomic(path, state);
}
