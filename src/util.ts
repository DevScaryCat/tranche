import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type Market = "KR" | "US";
export type Side = "BUY" | "SELL";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** API가 주는 "12345.67" 같은 소수 문자열을 숫자로 바꿔요. 비었거나 숫자가 아니면 fallback. */
export function num(value: string | number | null | undefined, fallback = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : fallback;
}

/** 소수 decimals 자리 아래를 버려요. (부동소수 오차 보정 포함) */
export function floorTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.floor(value * f + 1e-9) / f;
}

export function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** 시장별 수량 단위: 국내는 1주, 미국은 소수 6자리 */
export function roundQty(market: Market, qty: number): number {
  return market === "KR" ? Math.floor(qty + 1e-9) : floorTo(qty, 6);
}

export function currencyOf(market: Market): "KRW" | "USD" {
  return market === "KR" ? "KRW" : "USD";
}

export function formatMoney(value: number, market: Market): string {
  if (market === "KR") return `${Math.round(value).toLocaleString("ko-KR")}원`;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function pct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  return `${(value * 100).toFixed(digits)}%`;
}

const KST = "Asia/Seoul";

function kstParts(d: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: KST,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const out: Record<string, string> = {};
  for (const p of parts) out[p.type] = p.value;
  return out;
}

/** 2026-12-07 */
export function kstDate(d: Date): string {
  const p = kstParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 2026-12-07 10:05 */
export function kstDateTime(d: Date): string {
  const p = kstParts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** 202612071005 (주문 ID·파일 이름용) */
export function kstStamp(d: Date): string {
  const p = kstParts(d);
  return `${p.year}${p.month}${p.day}${p.hour}${p.minute}`;
}

/** UTC 기준 YYYY-MM-DD (미국 자료 API 의 날짜 인자용) */
export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
}

/** 중간에 끊겨도 파일이 깨지지 않게 임시 파일에 쓴 뒤 바꿔치기해요. */
export async function writeJsonAtomic(path: string, data: unknown, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode });
  await rename(tmp, path);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
