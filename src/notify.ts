import { execFile } from "node:child_process";
import type { Env } from "./config";
import { escapeHtml } from "./report";
import { TelegramBot } from "./telegram";
import { errorMessage } from "./util";

export interface Notice {
  title: string;
  body: string;
  level: "info" | "warn" | "error";
  /** 텔레그램에 보낼 꾸민 메시지 (HTML). 없으면 제목을 굵게 하고 본문을 그대로 보낸다. */
  html?: string;
}

export type Notifier = (notice: Notice) => Promise<void>;

const ICON: Record<Notice["level"], string> = { info: "📈", warn: "⚠️", error: "🛑" };

/**
 * 알림을 보낸다. 텔레그램이 설정돼 있으면 텔레그램으로, macOS 면 알림 센터에도 띄운다.
 * 알림이 실패해도 매매 흐름은 멈추지 않는다.
 */
export function makeNotifier(
  env: Env,
  log: (msg: string) => void,
  fetchImpl: typeof fetch = fetch,
  desktop: boolean = process.platform === "darwin",
): Notifier {
  return async (n) => {
    log(`${ICON[n.level]} ${n.title}\n${n.body}`);

    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
      try {
        await sendTelegram(new TelegramBot(env.TELEGRAM_BOT_TOKEN, fetchImpl), env.TELEGRAM_CHAT_ID, n);
      } catch (err) {
        log(`  (텔레그램 알림 실패: ${errorMessage(err)})`);
      }
    }

    if (desktop) await macNotification(n.title, n.body);
  };
}

/** 꾸민 메시지(HTML)를 보내고, 텔레그램이 형식을 받지 않으면(HTTP 400) 꾸미지 않은 글로 다시 보낸다. */
async function sendTelegram(bot: TelegramBot, chatId: string, n: Notice): Promise<void> {
  const plain = `${ICON[n.level]} ${n.title}\n\n${n.body}`;
  // 꾸민 알림은 아이콘을 줄인다: 주의가 필요한 알림(경고·오류)에만 붙인다.
  const html = n.html ?? `<b>${n.level === "info" ? "" : `${ICON[n.level]} `}${escapeHtml(n.title)}</b>\n\n${escapeHtml(n.body)}`;
  if (html.length > 4000) return bot.send(chatId, plain);
  try {
    await bot.send(chatId, html, { html: true });
  } catch (err) {
    if (!/HTTP 400/.test(errorMessage(err))) throw err;
    await bot.send(chatId, plain);
  }
}

function macNotification(title: string, body: string): Promise<void> {
  const clean = (s: string, max: number) =>
    s
      .replace(/[\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  const script = `display notification ${JSON.stringify(clean(body, 220))} with title ${JSON.stringify(clean(title, 80))}`;
  return new Promise((resolve) => {
    execFile("osascript", ["-e", script], { timeout: 5000 }, () => resolve());
  });
}
