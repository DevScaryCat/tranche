import { describe, expect, it } from "vitest";
import { setEnvLine } from "../src/config";
import { privateChats, TelegramBot } from "../src/telegram";

const TOKEN = "123456:SECRET-token";

function fakeTelegram(reply: (method: string, body: Record<string, unknown>) => Response) {
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, method, body });
    return reply(method, body);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

describe("텔레그램 대화방 찾기", () => {
  it("1:1 대화방만 골라 최근 순으로 준다 (단체방·중복 제외)", () => {
    const chats = privateChats([
      { update_id: 1, message: { date: 100, chat: { id: 11, type: "private", first_name: "길동", last_name: "홍" } } },
      { update_id: 2, message: { date: 200, chat: { id: -500, type: "group", title: "단체방" } } },
      { update_id: 3, my_chat_member: { date: 300, chat: { id: 22, type: "private", username: "someone" } } },
      { update_id: 4, message: { date: 400, chat: { id: 11, type: "private", first_name: "길동", last_name: "홍" } } },
    ]);
    expect(chats).toEqual([
      { id: 11, name: "길동 홍", at: 400 },
      { id: 22, name: "@someone", at: 300 },
    ]);
    expect(privateChats(null)).toEqual([]);
  });

  it("토큰은 주소에만 쓰고 오류 메시지에는 남기지 않는다", async () => {
    const { fetchImpl, calls } = fakeTelegram((method) =>
      method === "getMe"
        ? ok({ username: "my_stock_bot" })
        : new Response(JSON.stringify({ ok: false, description: `Bad Request: bot${TOKEN} chat not found` }), { status: 400 }),
    );
    const bot = new TelegramBot(TOKEN, fetchImpl);
    expect(await bot.me()).toEqual({ username: "my_stock_bot" });
    await expect(bot.send(42, "안녕")).rejects.toThrow(/HTTP 400/);
    await bot.send(42, "안녕").catch((err: Error) => expect(err.message).not.toContain(TOKEN));
    expect(calls[1]).toMatchObject({ method: "sendMessage", body: { chat_id: 42, text: "안녕" } });
  });

  it("'시작'을 기다릴 땐 텔레그램 롱 폴링으로 기다린다 (최대 50초씩)", async () => {
    const { fetchImpl, calls } = fakeTelegram(() =>
      ok([{ update_id: 1, message: { date: 1, chat: { id: 7, type: "private", first_name: "나" } } }]),
    );
    const bot = new TelegramBot(TOKEN, fetchImpl);
    expect(await bot.chats(120)).toEqual([{ id: 7, name: "나", at: 1 }]);
    expect(await bot.chats()).toHaveLength(1);
    expect(calls.map((c) => c.body.timeout)).toEqual([50, 0]);
  });

  it("연결 문제로 실패하면 기다렸다가 두 번 더 보내 본다", async () => {
    let tries = 0;
    const fetchImpl = (async () => {
      tries += 1;
      if (tries < 3) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } });
      return ok({ message_id: 1 });
    }) as typeof fetch;
    const waits: number[] = [];
    await new TelegramBot(TOKEN, fetchImpl, async (ms) => void waits.push(ms)).send(42, "안녕");
    expect(tries).toBe(3);
    expect(waits).toEqual([3_000, 10_000]);
  });

  it("세 번 다 연결이 안 되면 실제 이유(ETIMEDOUT)까지 알려 준다", async () => {
    let tries = 0;
    const fetchImpl = (async () => {
      tries += 1;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } });
    }) as typeof fetch;
    const bot = new TelegramBot(TOKEN, fetchImpl, async () => {});
    await expect(bot.send(42, "안녕")).rejects.toThrow("텔레그램에 연결하지 못했어요: fetch failed (ETIMEDOUT)");
    expect(tries).toBe(3);
  });

  it("텔레그램이 거절한 건(대화방 오류 등) 다시 보내지 않는다", async () => {
    const { fetchImpl, calls } = fakeTelegram(
      () => new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 }),
    );
    const waits: number[] = [];
    await expect(new TelegramBot(TOKEN, fetchImpl, async (ms) => void waits.push(ms)).send(42, "안녕")).rejects.toThrow(/HTTP 400/);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("토큰이 틀리면 알아듣기 쉽게 알려 준다", async () => {
    const { fetchImpl } = fakeTelegram(() => new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 }));
    await expect(new TelegramBot(TOKEN, fetchImpl).me()).rejects.toThrow(/봇 토큰이 맞지 않아요/);
  });
});

describe(".env 한 줄 바꾸기", () => {
  const env = ["# 텔레그램", "TELEGRAM_BOT_TOKEN=abc", "TELEGRAM_CHAT_ID=", "LIVE_TRADING=false", ""].join("\n");

  it("그 줄의 값만 바꾸고 나머지는 그대로 둔다", () => {
    expect(setEnvLine(env, "TELEGRAM_CHAT_ID", "12345")).toBe(
      ["# 텔레그램", "TELEGRAM_BOT_TOKEN=abc", "TELEGRAM_CHAT_ID=12345", "LIVE_TRADING=false", ""].join("\n"),
    );
  });

  it("줄이 없으면 끝에 붙인다", () => {
    expect(setEnvLine("A=1", "TELEGRAM_CHAT_ID", "7")).toBe("A=1\nTELEGRAM_CHAT_ID=7\n");
    expect(setEnvLine("A=1\n", "TELEGRAM_CHAT_ID", "7")).toBe("A=1\nTELEGRAM_CHAT_ID=7\n");
  });

  it("이름이 비슷한 다른 키는 건드리지 않는다", () => {
    expect(setEnvLine("MY_TELEGRAM_CHAT_ID=1\nTELEGRAM_CHAT_ID_OLD=2\n", "TELEGRAM_CHAT_ID", "9")).toBe(
      "MY_TELEGRAM_CHAT_ID=1\nTELEGRAM_CHAT_ID_OLD=2\nTELEGRAM_CHAT_ID=9\n",
    );
  });
});

describe("꾸민 알림 (HTML)", () => {
  it("html 이면 parse_mode 를 붙이고 자르지 않는다", async () => {
    const { fetchImpl, calls } = fakeTelegram(() => ok({}));
    const bot = new TelegramBot(TOKEN, fetchImpl);
    await bot.send(42, "<b>제목</b>", { html: true });
    await bot.send(42, "x".repeat(5000));
    expect(calls[0]!.body).toMatchObject({ chat_id: 42, text: "<b>제목</b>", parse_mode: "HTML" });
    expect(calls[1]!.body.parse_mode).toBeUndefined();
    expect(String(calls[1]!.body.text)).toHaveLength(4000);
  });
});

