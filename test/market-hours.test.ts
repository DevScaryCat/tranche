import { describe, expect, it } from "vitest";
import { krWindow, usWindow } from "../src/engine/market-hours";
import { krCalendar, usCalendar } from "./fakes";

const at = (s: string) => new Date(s);

describe("국내 주문 가능 시간 (09:05 ~ 15:15)", () => {
  const cal = krCalendar("2026-12-07");
  it("장중이면 열려 있어요", () => {
    expect(krWindow(cal, at("2026-12-07T10:05:00+09:00")).open).toBe(true);
    expect(krWindow(cal, at("2026-12-07T15:15:00+09:00")).open).toBe(true);
  });
  it("장 시작 직후·종가 단일가 무렵·장 전에는 닫혀 있어요", () => {
    expect(krWindow(cal, at("2026-12-07T09:02:00+09:00")).open).toBe(false);
    expect(krWindow(cal, at("2026-12-07T15:16:00+09:00")).open).toBe(false);
    const before = krWindow(cal, at("2026-12-07T08:00:00+09:00"));
    expect(before.open).toBe(false);
    expect(before.reason).toContain("2026-12-07 09:05");
  });
  it("휴장일을 알려줘요", () => {
    const r = krWindow(krCalendar("2026-12-07", { holiday: true }), at("2026-12-07T10:05:00+09:00"));
    expect(r).toEqual({ open: false, reason: "오늘은 국내 증시 휴장일이에요" });
  });
});

describe("미국 주문 가능 시간 (개장 5분 뒤 ~ 마감 65분 전)", () => {
  const cal = usCalendar("2026-12-07");
  it("한국 시간 자정 넘어서도 정규장이면 열려 있어요", () => {
    expect(usWindow(cal, at("2026-12-08T00:35:00+09:00")).open).toBe(true);
  });
  it("마감 1시간 전부터는 닫혀요", () => {
    expect(usWindow(cal, at("2026-12-08T04:56:00+09:00")).open).toBe(false);
    expect(usWindow(cal, at("2026-12-07T23:33:00+09:00")).open).toBe(false);
  });
});
