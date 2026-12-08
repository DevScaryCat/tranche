import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Strategy } from "./config";

/** 자동 실행 작업 이름 (Mac launchd 라벨, 리눅스 crontab 구역 표시) */
export const LABEL = "local.ai-trading-bot";

export interface ScheduleTime {
  /** launchd 기준 요일: 0=일, 1=월 … 6=토 */
  weekday: number;
  hour: number;
  minute: number;
}

/**
 * 매일(평일) 정해진 시각에 `run` 을 실행해요. 리밸런싱 주기가 됐는지는 봇이 스스로 판단해요.
 * - 국내: 월~금 10:05 (장 시작 직후의 큰 변동을 피해요)
 * - 미국: 화~토 00:35 (한국 시간 기준, 미국 정규장 중간)
 */
export function scheduleTimes(strategy: Strategy): ScheduleTime[] {
  if (strategy.market === "KR") {
    const { hour, minute } = strategy.schedule ?? { hour: 10, minute: 5 };
    return [1, 2, 3, 4, 5].map((weekday) => ({ weekday, hour, minute }));
  }
  const { hour, minute } = strategy.schedule ?? { hour: 0, minute: 35 };
  return [2, 3, 4, 5, 6].map((weekday) => ({ weekday, hour, minute }));
}

export function plistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

export function buildPlist(opts: { root: string; nodePath: string; logsDir: string; home: string; times: ScheduleTime[] }): string {
  const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const args = [opts.nodePath, join(opts.root, "node_modules", "tsx", "dist", "cli.mjs"), join(opts.root, "src", "cli.ts"), "run"];
  const path = [dirname(opts.nodePath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const times = opts.times
    .map(
      (t) =>
        `    <dict><key>Weekday</key><integer>${t.weekday}</integer><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${x(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${x(opts.root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${x(opts.home)}</string>
    <key>PATH</key>
    <string>${x(path)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <array>
${times}
  </array>
  <key>StandardOutPath</key>
  <string>${x(join(opts.logsDir, "bot.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${x(join(opts.logsDir, "bot.err.log"))}</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

// ── 리눅스 서버: crontab ─────────────────────────────────

const CRON_BEGIN = `# >>> ${LABEL} (npm run schedule:install 이 관리해요) >>>`;
const CRON_END = `# <<< ${LABEL} <<<`;

/** crontab 명령줄에 넣을 값을 작은따옴표로 감싸요. crontab 에서 % 는 줄바꿈이라 이스케이프해요. */
function cronQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`.replace(/%/g, "\\%");
}

/** 리눅스 서버의 crontab 에 넣을 예약 구역이에요. 시각은 서버 시간대(Asia/Seoul) 기준이에요. */
export function buildCronBlock(opts: { root: string; nodePath: string; logsDir: string; times: ScheduleTime[] }): string {
  const q = cronQuote;
  const command = [
    `cd ${q(opts.root)} &&`,
    q(opts.nodePath),
    q(join(opts.root, "node_modules", "tsx", "dist", "cli.mjs")),
    q(join(opts.root, "src", "cli.ts")),
    "run",
    `>> ${q(join(opts.logsDir, "bot.log"))}`,
    `2>> ${q(join(opts.logsDir, "bot.err.log"))}`,
  ].join(" ");
  // 시각이 같으면 요일을 한 줄로 묶어요 (예: 35 0 * * 2,3,4,5,6)
  const byTime = new Map<string, number[]>();
  for (const t of opts.times) {
    const key = `${t.minute} ${t.hour}`;
    byTime.set(key, [...(byTime.get(key) ?? []), t.weekday]);
  }
  const lines = [...byTime].map(([minuteHour, weekdays]) => `${minuteHour} * * ${weekdays.join(",")} ${command}`);
  return [CRON_BEGIN, ...lines, CRON_END].join("\n");
}

/** 기존 crontab 에서 봇 구역을 빼고, block 이 있으면 끝에 붙여요. 다른 줄은 건드리지 않아요. */
export function mergeCrontab(existing: string, block: string | null): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of existing.split("\n")) {
    if (line.trim() === CRON_BEGIN) inside = true;
    else if (line.trim() === CRON_END) inside = false;
    else if (!inside) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  if (block) {
    if (kept.length > 0) kept.push("");
    kept.push(block);
  }
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

function runCommand(cmd: string, args: string[], input = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "ENOENT" ? new Error(`${cmd} 명령이 없어요. 서버에 cron 을 설치해 주세요: sudo apt install -y cron`) : err),
    );
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    // crontab -l 처럼 입력을 안 읽고 바로 끝나는 명령에 쓰면 EPIPE 가 나서 봇이 죽어요.
    // 성공 여부는 종료 코드로 보니까 이 오류는 무시하고, 보낼 내용이 없으면 쓰지 않고 닫기만 해요.
    child.stdin.on("error", () => {});
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function readCrontab(): Promise<string> {
  const r = await runCommand("crontab", ["-l"]);
  if (r.code === 0) return r.stdout;
  if (/no crontab/i.test(r.stderr)) return "";
  throw new Error(`crontab -l 실패: ${r.stderr.trim()}`);
}

async function writeCrontab(text: string): Promise<void> {
  const r = await runCommand("crontab", ["-"], text);
  if (r.code !== 0) throw new Error(`crontab 저장 실패: ${r.stderr.trim()}`);
}

function launchctl(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("launchctl", args, { timeout: 15_000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`launchctl ${args[0]} 실패: ${stderr.trim() || err.message}`));
      else resolve();
    });
  });
}

function ensureMac(): number {
  if (process.platform !== "darwin" || typeof process.getuid !== "function") {
    throw new Error("자동 실행 예약은 macOS(launchd)와 리눅스(crontab)에서만 지원해요");
  }
  return process.getuid();
}

/** 이 컴퓨터에 자동 실행이 예약돼 있는지 (Mac: launchd, 리눅스: crontab) */
export async function scheduleInstalled(): Promise<boolean> {
  if (process.platform === "linux") return (await readCrontab().catch(() => "")).includes(CRON_BEGIN);
  return existsSync(plistPath());
}

/** Mac 은 launchd, 리눅스 서버는 crontab 에 예약해요. 돌려주는 값은 예약이 저장된 곳이에요. */
export async function installSchedule(strategy: Strategy, root: string, logsDir: string, log: (m: string) => void): Promise<string> {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (process.platform === "linux") {
    // crontab 은 서버 시간대로 돌아서, 한국 시간이 아니면 엉뚱한 시각에 돌아요.
    if (tz !== "Asia/Seoul") {
      throw new Error(
        `이 서버의 시간대가 ${tz} 예요. 먼저 한국 시간으로 바꿔 주세요: sudo timedatectl set-timezone Asia/Seoul && sudo systemctl restart cron`,
      );
    }
    await mkdir(logsDir, { recursive: true });
    const block = buildCronBlock({ root, nodePath: process.execPath, logsDir, times: scheduleTimes(strategy) });
    await writeCrontab(mergeCrontab(await readCrontab(), block));
    return "crontab (crontab -l 로 볼 수 있어요)";
  }
  const uid = ensureMac();
  if (tz !== "Asia/Seoul") {
    log(`주의: 이 Mac 의 시간대가 ${tz} 예요. 예약 시각은 Mac 시간 기준이라 한국 시간과 다르게 돌 수 있어요.`);
  }
  const target = plistPath();
  await mkdir(dirname(target), { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await writeFile(target, buildPlist({ root, nodePath: process.execPath, logsDir, home: homedir(), times: scheduleTimes(strategy) }));
  await launchctl(["bootout", `gui/${uid}/${LABEL}`]).catch(() => undefined);
  await launchctl(["bootstrap", `gui/${uid}`, target]);
  return target;
}

export async function removeSchedule(): Promise<void> {
  if (process.platform === "linux") {
    await writeCrontab(mergeCrontab(await readCrontab(), null));
    return;
  }
  const uid = ensureMac();
  await launchctl(["bootout", `gui/${uid}/${LABEL}`]).catch(() => undefined);
  await rm(plistPath(), { force: true });
}
