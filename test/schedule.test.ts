import { describe, expect, it } from "vitest";
import { buildCronBlock, buildPlist, LABEL, mergeCrontab, scheduleTimes } from "../src/schedule";
import { testStrategy } from "./fakes";

const usTimes = () => scheduleTimes(testStrategy({ market: "US", budget: 100, maxOrderAmount: 50, universe: ["AAA"] }));
const serverBlock = () =>
  buildCronBlock({ root: "/home/ubuntu/bot", nodePath: "/usr/bin/node", logsDir: "/home/ubuntu/bot/logs", times: usTimes() });

describe("리눅스 서버 자동 실행 (crontab)", () => {
  it("화~토 00:35(한국 시간)에 한 줄로 돌아요", () => {
    const lines = serverBlock().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(LABEL);
    expect(lines[1]).toBe(
      "35 0 * * 2,3,4,5,6 cd '/home/ubuntu/bot' && '/usr/bin/node' '/home/ubuntu/bot/node_modules/tsx/dist/cli.mjs' " +
        "'/home/ubuntu/bot/src/cli.ts' run >> '/home/ubuntu/bot/logs/bot.log' 2>> '/home/ubuntu/bot/logs/bot.err.log'",
    );
  });

  it("경로의 작은따옴표와 % 는 crontab 에서 안전하게 바꿔요", () => {
    const block = buildCronBlock({ root: "/srv/a'b%c", nodePath: "/usr/bin/node", logsDir: "/srv/logs", times: [{ weekday: 2, hour: 0, minute: 35 }] });
    expect(block).toContain(`cd '/srv/a'\\''b\\%c' &&`);
  });

  it("crontab 의 다른 줄은 그대로 두고 봇 구역만 넣거나 지워요", () => {
    const block = serverBlock();
    const existing = 'MAILTO=""\n0 3 * * * /usr/bin/backup\n';
    const installed = mergeCrontab(existing, block);
    expect(installed).toBe(`${existing}\n${block}\n`);
    expect(mergeCrontab(installed, block)).toBe(installed); // 다시 설치해도 하나만
    expect(mergeCrontab(installed, null)).toBe(existing);
    expect(mergeCrontab("", block)).toBe(`${block}\n`);
    expect(mergeCrontab(`${block}\n`, null)).toBe("");
  });
});

describe("자동 실행 예약", () => {
  it("국내는 월~금 10:05, 미국은 화~토 00:35 에 돌아요", () => {
    expect(scheduleTimes(testStrategy())).toEqual([1, 2, 3, 4, 5].map((weekday) => ({ weekday, hour: 10, minute: 5 })));
    const us = scheduleTimes(testStrategy({ market: "US", budget: 100, maxOrderAmount: 50, universe: ["AAA"] }));
    expect(us.map((t) => t.weekday)).toEqual([2, 3, 4, 5, 6]);
    expect(us[0]).toMatchObject({ hour: 0, minute: 35 });
    expect(scheduleTimes(testStrategy({ schedule: { hour: 11, minute: 0 } }))[0]).toMatchObject({ hour: 11, minute: 0 });
  });

  it("launchd 설정 파일을 만들어요 (경로의 특수문자는 이스케이프)", () => {
    const xml = buildPlist({
      root: "/Users/me/a&b",
      nodePath: "/usr/local/bin/node",
      logsDir: "/Users/me/a&b/logs",
      home: "/Users/me",
      times: scheduleTimes(testStrategy()),
    });
    expect(xml).toContain(`<string>${LABEL}</string>`);
    expect(xml).toContain("<string>/Users/me/a&amp;b/src/cli.ts</string>");
    expect(xml).toContain("<string>run</string>");
    expect(xml).not.toContain("a&b");
    expect(xml.match(/<key>Weekday<\/key>/g)).toHaveLength(5);
  });
});
