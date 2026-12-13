import { describe, expect, it } from "vitest";
import { makeNotifier } from "../src/notify";

function fakeTelegram(reply: (body: Record<string, unknown>) => Response) {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sent.push(body);
    return reply(body);
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const ok = () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
const env = { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "42" } as never;

describe("텔레그램 알림", () => {
  it("꾸민 메시지가 있으면 그것을 HTML 로 보낸다", async () => {
    const { fetchImpl, sent } = fakeTelegram(ok);
    await makeNotifier(env, () => {}, fetchImpl, false)({ level: "info", title: "완료", body: "본문", html: "<b>꾸민</b>" });
    expect(sent).toEqual([expect.objectContaining({ text: "<b>꾸민</b>", parse_mode: "HTML" })]);
  });

  it("꾸민 메시지가 없으면 제목을 굵게 하고 본문의 <, & 는 이스케이프한다. 아이콘은 경고·오류에만 붙인다", async () => {
    const { fetchImpl, sent } = fakeTelegram(ok);
    const notify = makeNotifier(env, () => {}, fetchImpl, false);
    await notify({ level: "error", title: "오류", body: "a < b & c" });
    await notify({ level: "info", title: "알림", body: "본문" });
    expect(sent[0]).toMatchObject({ text: "<b>🛑 오류</b>\n\na &lt; b &amp; c", parse_mode: "HTML" });
    expect(sent[1]).toMatchObject({ text: "<b>알림</b>\n\n본문" });
  });

  it("텔레그램이 HTML 을 받지 않으면(HTTP 400) 꾸미지 않은 글로 다시 보낸다", async () => {
    const { fetchImpl, sent } = fakeTelegram((body) =>
      body.parse_mode ? new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 }) : ok(),
    );
    const logs: string[] = [];
    await makeNotifier(env, (m) => void logs.push(m), fetchImpl, false)({ level: "info", title: "완료", body: "본문", html: "<b>깨진" });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ text: "📈 완료\n\n본문" });
    expect(sent[1]!.parse_mode).toBeUndefined();
    expect(logs.join("\n")).not.toContain("텔레그램 알림 실패");
  });
});
