// 텔레그램 알림: 봇에게 말을 건 내 대화방 번호를 찾고, 알림을 보낸다.
// https://core.telegram.org/bots/api
import { errorMessage } from "./util";

export interface TelegramChat {
  id: number;
  name: string;
  /** 마지막으로 말을 건 시각 (초) */
  at: number;
}

interface TgChat {
  id?: number;
  type?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgUpdate {
  message?: { chat?: TgChat; date?: number };
  edited_message?: { chat?: TgChat; date?: number };
  my_chat_member?: { chat?: TgChat; date?: number };
}

/** getUpdates 결과에서 봇에게 말을 건 1:1 대화방만 골라 최근 순으로 준다. 단체방·채널은 뺀다. */
export function privateChats(updates: unknown): TelegramChat[] {
  const list = Array.isArray(updates) ? (updates as TgUpdate[]) : [];
  const byId = new Map<number, TelegramChat>();
  for (const u of list) {
    const m = u?.message ?? u?.edited_message ?? u?.my_chat_member;
    const chat = m?.chat;
    if (chat?.type !== "private" || typeof chat.id !== "number") continue;
    const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ") || (chat.username ? `@${chat.username}` : String(chat.id));
    const at = typeof m?.date === "number" ? m.date : 0;
    const prev = byId.get(chat.id);
    if (!prev || at >= prev.at) byId.set(chat.id, { id: chat.id, name, at });
  }
  return [...byId.values()].sort((a, b) => b.at - a.at);
}

/** 인터넷 연결 단계에서 실패했다 (텔레그램이 거절한 게 아니라 닿지 못했다). 다시 보내 볼 만하다. */
export class TelegramConnectError extends Error {}

/** 알림이 연결 문제로 실패하면 이만큼 기다렸다가 다시 보낸다 (처음 + 두 번 더). */
const SEND_RETRY_DELAYS_MS = [3_000, 10_000];

/** 텔레그램 봇 API. 오류 메시지에 토큰이 섞여 나가지 않게 가린다. */
export class TelegramBot {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private scrub(text: string): string {
    return this.token ? text.split(this.token).join("***") : text;
  }

  private async call<T>(method: string, body: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TelegramConnectError(`텔레그램에 연결하지 못했어요: ${this.scrub(connectReason(err))}`);
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (res.status === 401 || res.status === 404) {
      throw new Error("봇 토큰이 맞지 않아요. @BotFather 가 준 토큰 전체(숫자:영문)를 앞뒤 공백 없이 붙여 넣었는지 확인해 주세요.");
    }
    if (res.status === 403) {
      throw new Error("봇이 이 대화방에 메시지를 보낼 수 없어요. 텔레그램에서 봇을 차단했다면 풀고 '시작'을 다시 눌러 주세요.");
    }
    if (!res.ok || !json?.ok) {
      const why = json?.description ? `: ${this.scrub(json.description)}` : "";
      throw new Error(`텔레그램 요청 실패 (HTTP ${res.status}${why})`);
    }
    return json.result as T;
  }

  me(): Promise<{ username?: string; first_name?: string }> {
    return this.call("getMe");
  }

  /** 봇에게 말을 건 1:1 대화방. waitSeconds 동안은 새 메시지가 올 때까지 기다린다 (최대 50초). */
  async chats(waitSeconds = 0): Promise<TelegramChat[]> {
    const wait = Math.max(0, Math.min(50, Math.floor(waitSeconds)));
    return privateChats(await this.call<unknown>("getUpdates", { timeout: wait }, (wait + 15) * 1000));
  }

  /** 연결 문제로 실패하면 잠깐 기다렸다가 두 번 더 보내 본다. 텔레그램이 거절한 경우(토큰·대화방 오류)는 바로 실패한다. */
  async send(chatId: string | number, text: string, opts: { html?: boolean } = {}): Promise<void> {
    // HTML 은 자르면 태그가 깨지므로 보내는 쪽에서 길이를 맞춘다.
    const body = opts.html
      ? { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }
      : { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.call("sendMessage", body);
        return;
      } catch (err) {
        const wait = SEND_RETRY_DELAYS_MS[attempt];
        if (!(err instanceof TelegramConnectError) || wait === undefined) throw err;
        await this.sleep(wait);
      }
    }
  }
}

/** fetch 의 'fetch failed' 뒤에 숨은 실제 이유(ETIMEDOUT 등)까지 보여준다. */
function connectReason(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown; message?: unknown } })?.cause;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
  const base = errorMessage(err);
  return detail && !base.includes(detail) ? `${base} (${detail})` : base;
}

export const TELEGRAM_HOWTO = `텔레그램 알림 연결하기 (5분)
  1. 텔레그램 앱에서 @BotFather 를 검색해 대화를 열고 /newbot 을 보내요.
  2. 봇 이름(아무거나)을 보내고, 이어서 봇 아이디를 보내요. 영문이고 끝이 bot 이어야 해요 (예: my_stock_123_bot).
  3. BotFather 가 준 토큰(123456789:AA... 모양)을 .env 의 TELEGRAM_BOT_TOKEN= 뒤에 붙여 넣고 저장해요.
  4. BotFather 메시지의 t.me/... 링크로 내 봇 대화방을 열고 '시작'(Start)을 눌러요. 봇은 먼저 말을 걸 수 없어서 꼭 해야 해요.
  5. 다시 npm run telegram 을 하면 대화방 번호를 .env 에 적고 시험 알림을 보내요.
  ※ 대화방엔 본인만 있어야 해요. 토스증권 시세 자료는 본인 투자용으로만 쓸 수 있어요.`;
