import { execFile } from "node:child_process";
import type { Env } from "./config";
import { TelegramBot } from "./telegram";
import { errorMessage } from "./util";

export interface Notice {
  title: string;
  body: string;
  level: "info" | "warn" | "error";
}

export type Notifier = (notice: Notice) => Promise<void>;

const ICON: Record<Notice["level"], string> = { info: "📈", warn: "⚠️", error: "🛑" };

/**
 * 알림을 보내요. 텔레그램이 설정돼 있으면 텔레그램으로, macOS 면 알림 센터에도 띄워요.
 * 알림이 실패해도 매매 흐름은 멈추지 않아요.
 */
export function makeNotifier(env: Env, log: (msg: string) => void, fetchImpl: typeof fetch = fetch): Notifier {
  return async (n) => {
    log(`${ICON[n.level]} ${n.title}\n${n.body}`);

    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
      try {
        await new TelegramBot(env.TELEGRAM_BOT_TOKEN, fetchImpl).send(env.TELEGRAM_CHAT_ID, `${ICON[n.level]} ${n.title}\n\n${n.body}`);
      } catch (err) {
        log(`  (텔레그램 알림 실패: ${errorMessage(err)})`);
      }
    }

    if (process.platform === "darwin") await macNotification(n.title, n.body);
  };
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
