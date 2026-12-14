import { describe, expect, it } from "vitest";
import { cutUnfinished } from "../src/state";

describe("팔기로 한 매도가 끝났는지 (cutUnfinished)", () => {
  const cut = { from: 0.16, to: 0.04, baseline: 0.4 };

  it("수량이 그대로거나 일부만 팔렸으면 아직 끝나지 않았다", () => {
    expect(cutUnfinished(cut, 0.16)).toBe(true);
    expect(cutUnfinished(cut, 0.1)).toBe(true);
  });

  it("남기려던 수량까지 팔렸으면 끝났다 (팔기로 한 수량의 5% 까지는 반올림 여유로 본다)", () => {
    expect(cutUnfinished(cut, 0.04)).toBe(false);
    expect(cutUnfinished(cut, 0.045)).toBe(false);
    expect(cutUnfinished(cut, 0.047)).toBe(true);
    // 직접 더 팔아서 남기려던 수량보다 적어도 끝난 것으로 본다
    expect(cutUnfinished(cut, 0)).toBe(false);
  });

  it("전부 팔기로 했을 때도 같은 여유를 둔다 (남은 자투리는 AI 가 0 을 다시 적으면 안전장치가 판다)", () => {
    const exit = { from: 0.5, to: 0, baseline: null };
    expect(cutUnfinished(exit, 0.5)).toBe(true);
    expect(cutUnfinished(exit, 0.03)).toBe(true);
    expect(cutUnfinished(exit, 0.02)).toBe(false);
    expect(cutUnfinished(exit, 0)).toBe(false);
  });

  it("팔 수량이 없는 기록은 끝난 것으로 본다", () => {
    expect(cutUnfinished({ from: 0.1, to: 0.1, baseline: 0.2 }, 0.1)).toBe(false);
    expect(cutUnfinished({ from: 0, to: 0, baseline: null }, 0)).toBe(false);
  });
});
