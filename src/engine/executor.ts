import type { Ledger } from "../state";
import { TossApiError } from "../toss/client";
import type { Broker, CreateOrderRequest, OrderDetail } from "../toss/types";
import { currencyOf, errorMessage, floorTo, num, roundQty, type Market } from "../util";
import type { PlannedOrder } from "./rebalance";

/** 호가가 계획할 때의 현재가보다 이만큼 넘게 불리하면 (얇은 호가·급변) 그 주문은 건너뛰어요. */
export const MAX_SLIPPAGE = 0.03;

export type ExecStatus = "DRY_RUN" | "FILLED" | "PARTIAL" | "PENDING" | "SKIPPED" | "FAILED";

export interface ExecResult {
  order: PlannedOrder;
  status: ExecStatus;
  detail: string;
  clientOrderId?: string;
  orderId?: string;
  filledQuantity?: number;
  filledAmount?: number;
}

export interface ExecuteOptions {
  live: boolean;
  market: Market;
  runId: string;
  budget: number;
  maxOrderAmount: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  pollTimes?: number;
  log?: (msg: string) => void;
}

export interface ExecuteOutcome {
  results: ExecResult[];
  /** 주문 결과를 알 수 없는 일이 생겨 멈춰야 할 때 그 이유 */
  haltReason?: string;
}

/**
 * 주문 계획을 실행해요. 매도를 먼저 하고, 매수 직전에 매수 가능 금액과 예산 잔여분을 다시 확인해요.
 * live 가 false 면 증권사에 아무 요청도 보내지 않아요.
 */
export async function executePlan(
  broker: Broker,
  ledger: Ledger,
  orders: PlannedOrder[],
  opts: ExecuteOptions,
): Promise<ExecuteOutcome> {
  if (!opts.live) {
    return {
      results: orders.map((order) => ({
        order,
        status: "DRY_RUN" as const,
        detail: "실전 스위치(LIVE_TRADING)가 꺼져 있어 주문하지 않았어요",
      })),
    };
  }

  const { market } = opts;
  const results: ExecResult[] = [];
  let seq = 0;
  const nextId = () => `ab-${opts.runId}-${++seq}`;

  for (const order of orders.filter((o) => o.side === "SELL")) {
    const r = await guarded(order, () => placeSell(broker, ledger, order, nextId(), opts));
    results.push(r.result);
    if (r.halt) return { results, haltReason: r.result.detail };
  }

  const buys = orders.filter((o) => o.side === "BUY");
  if (buys.length === 0) return { results };

  let buyingPower: number;
  try {
    buyingPower = await broker.getBuyingPower(currencyOf(market));
  } catch (err) {
    const detail = `매수 가능 금액을 확인하지 못해 사지 않았어요: ${errorMessage(err)}`;
    return { results: [...results, ...buys.map((order) => ({ order, status: "SKIPPED" as const, detail }))] };
  }
  const allowance = Math.max(0, opts.budget - ledger.netInvested(market));
  let available = Math.min(buyingPower, allowance);
  opts.log?.(`  매수 재원: 매수 가능 금액 ${buyingPower}, 예산 잔여 ${allowance} → ${available}`);

  for (const order of buys) {
    if (available <= 0) {
      results.push({ order, status: "SKIPPED", detail: "쓸 수 있는 현금(예산 잔여분)이 없어요" });
      continue;
    }
    const r = await guarded(order, () => placeBuy(broker, ledger, order, nextId(), available, opts));
    results.push(r.result);
    available -= r.committed;
    if (r.halt) return { results, haltReason: r.result.detail };
  }
  return { results };
}

/** 주문을 내기 전 준비(호가·수량 조회)에서 난 오류는 그 주문만 건너뛰고 계속해요. */
async function guarded(order: PlannedOrder, place: () => Promise<PlaceOutcome>): Promise<PlaceOutcome> {
  try {
    return await place();
  } catch (err) {
    return { result: { order, status: "SKIPPED", detail: `주문 준비 중 오류로 건너뛰었어요: ${errorMessage(err)}` }, committed: 0 };
  }
}

interface PlaceOutcome {
  result: ExecResult;
  committed: number;
  halt?: boolean;
}

async function placeSell(
  broker: Broker,
  ledger: Ledger,
  order: PlannedOrder,
  clientOrderId: string,
  opts: ExecuteOptions,
): Promise<PlaceOutcome> {
  const { market } = opts;
  const sellable = await broker.getSellableQuantity(order.symbol);
  const qty = roundQty(market, Math.min(order.quantity ?? 0, sellable));
  if (qty <= 0) {
    return { result: { order, status: "SKIPPED", detail: `팔 수 있는 수량이 없어요 (매도 가능 ${sellable})` }, committed: 0 };
  }

  let req: CreateOrderRequest;
  if (market === "KR") {
    const bid = num((await broker.getOrderbook(order.symbol)).bids[0]?.price);
    if (!(bid > 0)) return { result: { order, status: "SKIPPED", detail: "매수 호가가 없어 팔지 않았어요" }, committed: 0 };
    if (bid < order.estPrice * (1 - MAX_SLIPPAGE)) {
      return {
        result: { order, status: "SKIPPED", detail: `매수 호가(${bid})가 현재가(${order.estPrice})보다 ${MAX_SLIPPAGE * 100}% 넘게 낮아 팔지 않았어요` },
        committed: 0,
      };
    }
    // 최우선 매수호가에 지정가로 내면 바로 체결되고, 가격이 호가 단위에 맞아요.
    req = { clientOrderId, symbol: order.symbol, side: "SELL", orderType: "LIMIT", price: String(bid), quantity: String(qty), timeInForce: "DAY" };
  } else {
    req = { clientOrderId, symbol: order.symbol, side: "SELL", orderType: "MARKET", quantity: formatQty(market, qty) };
  }
  return submit(broker, ledger, order, req, opts, 0);
}

async function placeBuy(
  broker: Broker,
  ledger: Ledger,
  order: PlannedOrder,
  clientOrderId: string,
  available: number,
  opts: ExecuteOptions,
): Promise<PlaceOutcome> {
  const { market } = opts;
  let req: CreateOrderRequest;
  let reserve: number;

  if (market === "KR") {
    const ask = num((await broker.getOrderbook(order.symbol)).asks[0]?.price);
    if (!(ask > 0)) return { result: { order, status: "SKIPPED", detail: "매도 호가가 없어 사지 않았어요" }, committed: 0 };
    if (ask > order.estPrice * (1 + MAX_SLIPPAGE)) {
      return {
        result: { order, status: "SKIPPED", detail: `매도 호가(${ask})가 현재가(${order.estPrice})보다 ${MAX_SLIPPAGE * 100}% 넘게 높아 사지 않았어요` },
        committed: 0,
      };
    }
    const qty = Math.min(order.quantity ?? 0, Math.floor(available / ask), Math.floor(opts.maxOrderAmount / ask));
    if (qty <= 0) {
      return { result: { order, status: "SKIPPED", detail: `호가(${ask}) 기준으로 1주도 살 수 없어요` }, committed: 0 };
    }
    req = { clientOrderId, symbol: order.symbol, side: "BUY", orderType: "LIMIT", price: String(ask), quantity: String(qty), timeInForce: "DAY" };
    reserve = qty * ask;
  } else {
    const amount = floorTo(Math.min(order.amount ?? 0, available, opts.maxOrderAmount), 2);
    if (amount < 1) return { result: { order, status: "SKIPPED", detail: "살 수 있는 금액이 1달러보다 작아요" }, committed: 0 };
    req = { clientOrderId, symbol: order.symbol, side: "BUY", orderType: "MARKET", orderAmount: amount.toFixed(2) };
    reserve = amount;
  }
  return submit(broker, ledger, order, req, opts, reserve);
}

async function submit(
  broker: Broker,
  ledger: Ledger,
  order: PlannedOrder,
  req: CreateOrderRequest,
  opts: ExecuteOptions,
  reserve: number,
): Promise<PlaceOutcome> {
  const { clientOrderId } = req;
  // 보내기 전에 먼저 장부에 적어요. 중간에 끊겨도 '보냈을 수 있는 주문'을 놓치지 않게요.
  await ledger.add({
    clientOrderId,
    orderId: null,
    runId: opts.runId,
    market: opts.market,
    symbol: req.symbol,
    side: req.side,
    orderType: req.orderType,
    price: "price" in req ? num(req.price) : null,
    quantity: "quantity" in req ? num(req.quantity) : null,
    orderAmount: "orderAmount" in req ? num(req.orderAmount) : null,
    createdAt: opts.now().toISOString(),
    status: "SENDING",
    final: false,
    filledQuantity: 0,
    filledAmount: 0,
    commission: 0,
    tax: 0,
  });
  opts.log?.(`  주문: ${describe(req)}`);

  let orderId: string;
  try {
    orderId = (await broker.createOrder(req)).orderId;
    await ledger.update(clientOrderId, { orderId, status: "PENDING" });
  } catch (err) {
    // 4xx(429 포함)는 증권사가 주문을 받지 않았다는 뜻이에요. 처리 중(request-in-progress)·5xx·네트워크 오류는 결과를 알 수 없어요.
    const definitelyRejected =
      err instanceof TossApiError && err.status >= 400 && err.status < 500 && err.code !== "request-in-progress";
    if (definitelyRejected) {
      await ledger.update(clientOrderId, { status: "API_REJECTED", final: true, error: err.message });
      return { result: { order, status: "FAILED", detail: err.message, clientOrderId }, committed: 0 };
    }
    await ledger.update(clientOrderId, { status: "UNKNOWN", error: errorMessage(err) });
    return {
      result: {
        order,
        status: "FAILED",
        detail: `주문이 들어갔는지 확인하지 못했어요. 토스증권 앱에서 확인해 주세요: ${errorMessage(err)}`,
        clientOrderId,
      },
      committed: reserve,
      halt: true,
    };
  }

  let detail: OrderDetail | null = null;
  const times = opts.pollTimes ?? 10;
  for (let i = 0; i < times; i++) {
    await opts.sleep(opts.pollIntervalMs ?? 2000);
    try {
      detail = await broker.getOrder(orderId);
      await ledger.applyDetail(clientOrderId, detail);
    } catch (err) {
      opts.log?.(`  주문 상태 확인 실패(다음 회차에 다시 확인해요): ${errorMessage(err)}`);
      break;
    }
    if (["FILLED", "CANCELED", "REJECTED"].includes(detail.status)) break;
  }

  const filledQuantity = detail ? num(detail.execution.filledQuantity) : 0;
  const filledAmount = detail ? num(detail.execution.filledAmount) : 0;
  const cost = detail ? num(detail.execution.commission) + num(detail.execution.tax) : 0;
  const base = { order, clientOrderId, orderId, filledQuantity, filledAmount };
  const status = detail?.status ?? "PENDING";

  if (status === "FILLED") {
    return { result: { ...base, status: "FILLED", detail: "체결됐어요" }, committed: order.side === "BUY" ? filledAmount + cost : 0 };
  }
  if (status === "REJECTED") {
    return { result: { ...base, status: "FAILED", detail: "증권사가 주문을 거부했어요" }, committed: 0 };
  }
  if (filledQuantity > 0) {
    return {
      result: { ...base, status: "PARTIAL", detail: `일부만 체결됐어요 (${status})` },
      committed: order.side === "BUY" ? Math.max(reserve, filledAmount + cost) : 0,
    };
  }
  return {
    result: { ...base, status: "PENDING", detail: "아직 체결 대기 중이에요. 장 마감 때 자동으로 취소돼요" },
    committed: reserve,
  };
}

function formatQty(market: Market, qty: number): string {
  if (market === "KR") return String(Math.floor(qty));
  return qty.toFixed(6).replace(/\.?0+$/, "");
}

function describe(req: CreateOrderRequest): string {
  const side = req.side === "BUY" ? "매수" : "매도";
  if ("orderAmount" in req) return `${req.symbol} ${side} 시장가 $${req.orderAmount}`;
  if (req.orderType === "LIMIT") return `${req.symbol} ${side} ${req.quantity}주 @ ${req.price} (지정가)`;
  return `${req.symbol} ${side} ${req.quantity}주 (시장가)`;
}
