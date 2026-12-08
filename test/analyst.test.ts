import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  AnalystError,
  ClaudeAnalyst,
  estimateCostUsd,
  SYSTEM_PROMPT,
  type AnalystInput,
  type Decision,
} from "../src/ai/analyst";
import { decision } from "./fakes";

type Reply = Decision | "refusal" | Error;
interface SentRequest {
  system: string;
  output_config: { effort: string };
  messages: { role: string; content: { type: string; text: string; cache_control?: { type: string } }[] }[];
}

/** 순서대로 답하는 가짜 Claude. 받은 요청을 모아 둔다. */
function fakeClient(replies: Reply[]) {
  const requests: SentRequest[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: SentRequest) {
          requests.push(params);
          const reply = replies[requests.length - 1];
          return {
            finalMessage: async () => {
              if (reply instanceof Error) throw reply;
              const first = requests.length === 1;
              return {
                model: "claude-fable-5-2",
                stop_reason: reply === "refusal" ? "refusal" : "end_turn",
                parsed_output: reply === "refusal" ? null : reply,
                usage: {
                  input_tokens: 1_000,
                  output_tokens: 2_000,
                  // 첫 호출은 자료를 캐시에 쓰고, 다음 호출부터는 캐시에서 읽는다
                  cache_creation_input_tokens: first ? 40_000 : 0,
                  cache_read_input_tokens: first ? 0 : 40_000,
                  iterations: [],
                },
              };
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, requests };
}

function input(): AnalystInput {
  return {
    now: new Date("2026-12-08T00:35:00+09:00"),
    market: "US",
    portfolio: { currency: "USD", sleeveEquity: 70, cash: 70, budget: 70, netInvested: 0, positions: [] },
    constraints: { maxWeightPerStock: 0.4, minCashWeight: 0.05, rebalanceEveryDays: 7, minTradeAmount: 5, maxWeightBySymbol: { INTC: 0.3 } },
    dossiers: [],
    previous: null,
    reviewReason: "정기 판단",
  };
}

const opts = { model: "claude-fable-5-2", effort: "high" as const, maxTokens: 64_000 };
const bull = decision([["INTC", 0.4]]);
const bear = decision([["INTC", 0.05]]);
const final = decision([["INTC", 0.25]]);

describe("ClaudeAnalyst 토론 (강세 → 약세 → 매니저)", () => {
  it("세 역할을 차례로 부르고, 자료 블록과 설정을 똑같이 둬서 캐시를 같이 쓴다", async () => {
    const { client, requests } = fakeClient([bull, bear, final]);
    const out = await new ClaudeAnalyst({ ...opts, client }).decide(input());

    expect(requests).toHaveLength(3);
    expect(out.decision).toEqual(final);
    expect(out.debate?.bull).toEqual(bull);
    expect(out.debate?.bear).toEqual(bear);
    expect(out.debate?.notes).toEqual([]);
    expect(out.calls).toBe(3);

    const [r1, r2, r3] = requests as [SentRequest, SentRequest, SentRequest];
    for (const r of requests) {
      expect(r.system).toBe(SYSTEM_PROMPT);
      expect(r.output_config.effort).toBe("high");
      expect(r.messages[0]!.content[0]!.cache_control).toEqual({ type: "ephemeral" });
      expect(r.messages[0]!.content[0]!.text).toBe(r1.messages[0]!.content[0]!.text);
    }
    const data = r1.messages[0]!.content[0]!.text;
    expect(data).toContain("review_reason: 정기 판단");
    expect(data).toContain('"max_weight_by_stock":{"INTC":0.3}');
    expect(data).not.toContain("<task>");

    const task = (r: SentRequest) => r.messages[0]!.content[1]!.text;
    expect(task(r1)).toContain("강세 측 연구원");
    expect(task(r1)).not.toContain("<bull_case>");
    expect(task(r2)).toContain("약세 측 연구원");
    expect(task(r2)).toContain(`<bull_case>\n${JSON.stringify(bull)}\n</bull_case>`);
    expect(task(r3)).toContain("포트폴리오 매니저");
    expect(task(r3)).toContain(JSON.stringify(bull));
    expect(task(r3)).toContain(`<bear_case>\n${JSON.stringify(bear)}\n</bear_case>`);
  });

  it("토큰과 비용을 세 번 호출 모두 합친다 (캐시 읽기는 싸게, 쓰기는 조금 비싸게)", async () => {
    const { client } = fakeClient([bull, bear, final]);
    const out = await new ClaudeAnalyst({ ...opts, client }).decide(input());
    expect(out.usage).toEqual({ inputTokens: 3_000, outputTokens: 6_000, cacheReadTokens: 80_000, cacheWriteTokens: 40_000 });
    // 입력 3천×$8 + 캐시 쓰기 4만×$10 + 캐시 읽기 8만×$0.2 + 출력 6천×$40 (100만 토큰당)
    expect(out.estimatedCostUsd).toBeCloseTo((3_000 * 8 + 40_000 * 10 + 80_000 * 0.2 + 6_000 * 40) / 1e6, 6);
    expect(estimateCostUsd("unknown-model", out.usage)).toBeNull();
  });

  it("연구원 한쪽이 답하지 않아도 매니저가 나머지로 결정한다", async () => {
    const { client, requests } = fakeClient(["refusal", new Anthropic.APIError(500, undefined, "서버 오류", undefined), final]);
    const out = await new ClaudeAnalyst({ ...opts, client }).decide(input());
    expect(out.decision).toEqual(final);
    expect(out.debate?.bull).toBeNull();
    expect(out.debate?.bear).toBeNull();
    expect(out.debate?.notes.join(" ")).toMatch(/강세 측 연구원 의견을 받지 못했어요.*refusal/);
    expect(out.debate?.notes.join(" ")).toMatch(/약세 측 연구원 의견을 받지 못했어요.*500/);
    expect(requests[1]!.messages[0]!.content[1]!.text).toContain("강세 측 의견은 이번에 받지 못했어요");
    expect(out.calls).toBe(2);
  });

  it("매니저가 답하지 않으면 실패로 보고, 그때까지 쓴 비용을 알려 준다", async () => {
    const { client } = fakeClient([bull, bear, "refusal"]);
    const err = await new ClaudeAnalyst({ ...opts, client }).decide(input()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnalystError);
    expect((err as AnalystError).message).toMatch(/refusal.*매매하지 않아요/);
    expect((err as AnalystError).spentUsd).toBeGreaterThan(0);
  });

  it("인증 정보가 없으면 연구원 단계에서 바로 멈춘다", async () => {
    const { client, requests } = fakeClient([new Anthropic.CredentialsError("없음")]);
    await expect(new ClaudeAnalyst({ ...opts, client }).decide(input())).rejects.toThrow(/ant auth login/);
    expect(requests).toHaveLength(1);
  });

  it("debate 를 끄면 매니저 혼자 한 번에 결정한다", async () => {
    const { client, requests } = fakeClient([final]);
    const out = await new ClaudeAnalyst({ ...opts, debate: false, client }).decide(input());
    expect(requests).toHaveLength(1);
    expect(out.debate).toBeUndefined();
    expect(requests[0]!.messages[0]!.content[1]!.text).toContain("포트폴리오 매니저");
    expect(requests[0]!.messages[0]!.content[1]!.text).not.toContain("bull_case");
  });
});
