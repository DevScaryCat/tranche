import { describe, expect, it } from "vitest";
import { MAX_LESSONS, updateLessons, type ModeState } from "../src/state";

const now = new Date("2026-12-16T00:35:00+09:00");

describe("반성 메모", () => {
  it("매니저가 돌려준 교훈을 다듬어서(공백·중복 정리, 최대 5개, 너무 긴 건 자름) 남겨요", () => {
    const mode: ModeState = {};
    updateLessons(mode, ["  실적만 기다리면 늦어요 \n (12/9 인텔)  ", "실적만 기다리면 늦어요 (12/9 인텔)", "", "가".repeat(400), "다", "라", "마", "바"], now);
    expect(mode.lessons?.updatedAt).toBe(now.toISOString());
    expect(mode.lessons?.items).toHaveLength(MAX_LESSONS);
    expect(mode.lessons?.items[0]).toBe("실적만 기다리면 늦어요 (12/9 인텔)");
    expect(mode.lessons?.items[1]).toHaveLength(300);
    expect(mode.lessons?.items[1]!.endsWith("…")).toBe(true);
    expect(mode.lessons?.items.slice(2)).toEqual(["다", "라", "마"]);
  });

  it("빈 목록이면 새로 정리한 게 없다고 보고 지난 교훈을 그대로 둬요", () => {
    const mode: ModeState = { lessons: { updatedAt: "2026-12-09T00:00:00.000Z", items: ["지난 교훈"] } };
    updateLessons(mode, [], now);
    updateLessons(mode, undefined, now);
    updateLessons(mode, ["   "], now);
    expect(mode.lessons).toEqual({ updatedAt: "2026-12-09T00:00:00.000Z", items: ["지난 교훈"] });
  });
});
