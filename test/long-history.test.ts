import { describe, expect, it } from "vitest";
import { computeLongTermStats } from "../src/data/long-history";
import type { Candle } from "../src/toss/types";

/** 2001-01-01 은 월요일이에요. i 번째 평일 = 시작일 + 7 × ⌊i/5⌋ + (i % 5) 일 */
const START = "2001-01-01";

/** START 부터 평일(월~금)만 이어지는 날짜 n개 */
function weekdays(n: number): string[] {
  const out: string[] = [];
  const d = new Date(`${START}T00:00:00Z`);
  while (out.length < n) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** 옛날 → 최신 종가 목록을, 최신 봉이 먼저 오는 일봉으로 바꿔요 (날짜는 평일만 이어져요). */
function candles(closesOldestFirst: number[]): Candle[] {
  const dates = weekdays(closesOldestFirst.length);
  return closesOldestFirst
    .map((c, i) => ({
      timestamp: `${dates[i]!}T00:00:00Z`,
      openPrice: String(c),
      highPrice: String(c),
      lowPrice: String(c),
      closePrice: String(c),
      volume: "1000",
      currency: "USD",
    }))
    .reverse();
}

const fill = (n: number, value: number) => Array.from({ length: n }, () => value);
const range = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
/** 100 과 105 를 하루씩 오가요 (100 에서 시작) */
const zigzag = (n: number) => range(n, (i) => (i % 2 === 0 ? 100 : 105));

const NO_HORIZONS = { y3: null, y5: null, y10: null, y20: null };
const NO_WINDOWS = { y5: null, y10: null, y20: null };

describe("장기 흐름: 자료가 부족할 때", () => {
  it("쓸 수 있는 봉이 250개보다 적으면 null 이에요", () => {
    expect(computeLongTermStats([])).toBeNull();
    expect(computeLongTermStats(candles(fill(249, 100)))).toBeNull();
    expect(computeLongTermStats(candles(fill(250, 100)))).not.toBeNull();
  });

  it("종가나 날짜가 깨진 봉은 세지 않아요", () => {
    const zeroClose = candles(fill(250, 100));
    zeroClose[10] = { ...zeroClose[10]!, closePrice: "0" };
    expect(computeLongTermStats(zeroClose)).toBeNull();

    const emptyClose = candles(fill(250, 100));
    emptyClose[0] = { ...emptyClose[0]!, closePrice: "" };
    expect(computeLongTermStats(emptyClose)).toBeNull();

    const badDate = candles(fill(250, 100));
    badDate[249] = { ...badDate[249]!, timestamp: "날짜 없음" };
    expect(computeLongTermStats(badDate)).toBeNull();

    // 깨진 봉을 빼고도 250개가 남으면 계산해요
    const enough = candles(fill(251, 100));
    enough[5] = { ...enough[5]!, closePrice: "0" };
    expect(computeLongTermStats(enough)?.bars).toBe(250);
  });

  it("기간이 모자란 지표만 null 로 비워 둬요", () => {
    // 100 → 349 로 매일 1씩 오르는 250개 봉
    const s = computeLongTermStats(candles(range(250, (i) => 100 + i)))!;
    expect(s).toMatchObject({ since: "2001-01-01", bars: 250, lastClose: 349 });
    // 249번째 평일 = 시작 + 7 × 49 + 4 = 347일 → 347 / 365.25 = 0.950년 → 소수 1자리로 1.0
    expect(s.years).toBe(1);
    expect(s.allTimeHigh).toEqual({ close: 349, date: "2001-12-14" });
    expect(s.returns).toEqual(NO_HORIZONS);
    expect(s.cagr).toEqual(NO_HORIZONS);
    expect(s.rangePosition).toEqual(NO_WINDOWS);
    expect(s.pricePercentile).toEqual(NO_WINDOWS);
    expect(s.volatility1y).toBeGreaterThan(0);
    expect(s.volatility3y).toBeNull();
  });

  it("수익률은 그 거래일 수보다 봉이 하나 더 있어야 계산해요", () => {
    // 756개: 3년 전 종가가 아직 없어요
    expect(computeLongTermStats(candles(range(756, (i) => 100 + i)))!.returns.y3).toBeNull();
    // 757개: 100 → 856, +756%. 연율은 8.56^(1/3) - 1 = 104.56%
    const s = computeLongTermStats(candles(range(757, (i) => 100 + i)))!;
    expect(s.returns).toEqual({ ...NO_HORIZONS, y3: 7.56 });
    expect(s.cagr).toEqual({ ...NO_HORIZONS, y3: 1.0456 });
  });
});

describe("장기 흐름: 꾸준히 오르기만 한 종목", () => {
  // 5년(1260거래일)마다 정확히 2배가 되는 5041개 봉: 100 → 1600
  const s = computeLongTermStats(candles(range(5041, (i) => 100 * 2 ** (i / 1260))))!;

  it("기간·최고가를 알려주고, 지금이 최고가라 '처음 닿은 날'과 하락은 없어요", () => {
    expect(s.since).toBe("2001-01-01");
    expect(s.bars).toBe(5041);
    // 5040번째 평일 = 시작 + 7 × 1008 = 7056일 → 7056 / 365.25 = 19.3년
    expect(s.years).toBe(19.3);
    expect(s.lastClose).toBe(1600);
    expect(s.allTimeHigh).toEqual({ close: 1600, date: "2020-04-27" });
    expect(s.fromAllTimeHigh).toBe(0);
    expect(s.priceFirstReached).toBeNull();
    expect(s.drawdowns).toEqual([]);
    expect(s.currentDrawdown).toBeNull();
  });

  it("총수익률은 기간마다 다르지만 연율(CAGR)은 모두 2^(1/5) - 1 = 14.87% 예요", () => {
    // 3년: 2^(756/1260) - 1 = 2^0.6 - 1 = 51.57%, 5년 2배, 10년 4배, 20년 16배
    expect(s.returns).toEqual({ y3: 0.5157, y5: 1, y10: 3, y20: 15 });
    expect(s.cagr).toEqual({ y3: 0.1487, y5: 0.1487, y10: 0.1487, y20: 0.1487 });
  });

  it("구간 안에서 가장 비싸요 (백분위는 지금보다 낮았던 날만 세서, 마지막 봉 몫만큼 1 보다 작아요)", () => {
    expect(s.rangePosition).toEqual({ y5: 1, y10: 1, y20: 1 });
    // 1259/1260, 2519/2520, 5039/5040
    expect(s.pricePercentile).toEqual({ y5: 0.9992, y10: 0.9996, y20: 0.9998 });
  });

  it("매일 같은 비율로 오르면 변동성은 0 이에요", () => {
    expect(s.volatility1y).toBe(0);
    expect(s.volatility3y).toBe(0);
  });
});

describe("장기 흐름: 큰 하락", () => {
  // -50% 빠졌다가 회복하고, 그 뒤 -35% 빠진 다음 아직 회복하지 못한 351개 봉
  const crash = [
    ...range(101, (i) => 100 + i), //          0~100번: 100 → 200 (고점)
    ...range(50, (i) => 198 - 2 * i), //     101~150번: 198 → 100 (저점, -50%)
    ...range(100, (i) => 101 + i), //        151~250번: 101 → 200 (250번에서 고점 회복)
    ...range(50, (i) => 202 + 2 * i), //     251~300번: 202 → 300 (새 고점)
    ...range(30, (i) => 296.5 - 3.5 * i), // 301~330번: 296.5 → 195 (저점, -35%)
    ...range(20, (i) => 196.5 + 1.5 * i), // 331~350번: 196.5 → 225 (고점보다 아직 -25%)
  ];
  const s = computeLongTermStats(candles(crash))!;

  it("회복한 하락과 아직 진행 중인 하락을 깊은 순서로 알려줘요", () => {
    expect(s.drawdowns).toEqual([
      {
        peakDate: "2001-05-21", // 100번
        troughDate: "2001-07-30", // 150번
        depth: -0.5,
        recoveredDate: "2001-12-17", // 250번
        tradingDaysToTrough: 50,
        tradingDaysToRecover: 150, // 고점부터 세요
      },
      {
        peakDate: "2002-02-25", // 300번
        troughDate: "2002-04-08", // 330번
        depth: -0.35,
        recoveredDate: null,
        tradingDaysToTrough: 30,
        tradingDaysToRecover: null,
      },
    ]);
  });

  it("지금 진행 중인 하락은 현재 낙폭과 가장 깊었던 낙폭을 따로 알려줘요", () => {
    expect(s.currentDrawdown).toEqual({
      peakDate: "2002-02-25",
      depth: -0.25,
      maxDepth: -0.35,
      troughDate: "2002-04-08",
      tradingDaysSincePeak: 50,
    });
    expect(s.allTimeHigh).toEqual({ close: 300, date: "2002-02-25" });
    expect(s.fromAllTimeHigh).toBe(-0.25);
    expect(s.lastClose).toBe(225);
    // 350번째 평일 = 시작 + 490일 → 1.34년
    expect(s.years).toBe(1.3);
  });

  it("지금 가격(225)에 처음 닿은 날은 두 번째 상승 구간의 263번(226)이에요", () => {
    // 263번 = 시작 + 367일, 350번 = 시작 + 490일 → 123일 전 = 0.34년
    expect(s.priceFirstReached).toEqual({ date: "2002-01-03", yearsAgo: 0.3, beforeDataStart: false });
  });

  it("-30% 이상 빠진 하락만, 깊은 순서로 5개까지 남겨요", () => {
    const dips = [60, 80, 30, 70, 50, 65, 45, 70.01]; // -40%, -20%, -70%, -30%, -50%, -35%, -55%, -29.99%
    const many = computeLongTermStats(candles([...fill(250, 100), ...dips.flatMap((low) => [low, 100])]))!;
    expect(many.drawdowns.map((d) => d.depth)).toEqual([-0.7, -0.55, -0.5, -0.4, -0.35]);
    // 가장 깊은 하락: 253번(100) → 254번(30) → 255번(100)
    expect(many.drawdowns[0]).toEqual({
      peakDate: "2001-12-20",
      troughDate: "2001-12-21",
      depth: -0.7,
      recoveredDate: "2001-12-24",
      tradingDaysToTrough: 1,
      tradingDaysToRecover: 2,
    });
    expect(many.currentDrawdown).toBeNull();
  });

  it("딱 -30% 는 남기고 -29.99% 는 빼요", () => {
    const edge = computeLongTermStats(candles([...fill(250, 100), 70, 100, 70.01, 100]))!;
    expect(edge.drawdowns.map((d) => d.depth)).toEqual([-0.3]);
  });

  it("고점이 여러 날 이어지면 떨어지기 직전 날을 고점으로 봐요", () => {
    // 0~249번이 모두 100, 250번에 60 으로 떨어진 뒤 회복하지 못해요
    const plateau = computeLongTermStats(candles([...fill(250, 100), 60, 70]))!;
    expect(plateau.currentDrawdown).toEqual({
      peakDate: "2001-12-14", // 249번
      depth: -0.3,
      maxDepth: -0.4,
      troughDate: "2001-12-17", // 250번
      tradingDaysSincePeak: 2,
    });
    expect(plateau.allTimeHigh).toEqual({ close: 100, date: "2001-12-14" });
  });
});

describe("장기 흐름: 지금 가격에 처음 닿은 날", () => {
  it("몇 년 전에 이미 지금 가격을 넘었으면 그날과 지난 햇수를 알려줘요", () => {
    // 10번에 150 을 찍고 80 으로 내려앉았다가 1310번에 140 까지 올라왔어요
    const s = computeLongTermStats(candles([...fill(10, 100), 150, ...fill(1299, 80), 140]))!;
    // 10번 = 시작 + 14일, 1310번 = 시작 + 1834일 → 1820일 = 4.98년 전
    expect(s.priceFirstReached).toEqual({ date: "2001-01-15", yearsAgo: 5, beforeDataStart: false });
    expect(s.currentDrawdown).toEqual({
      peakDate: "2001-01-15",
      depth: -0.0667, // 140 / 150 - 1
      maxDepth: -0.4667, // 80 / 150 - 1
      troughDate: "2001-01-16",
      tradingDaysSincePeak: 1300,
    });
    expect(s.drawdowns).toEqual([
      {
        peakDate: "2001-01-15",
        troughDate: "2001-01-16",
        depth: -0.4667,
        recoveredDate: null,
        tradingDaysToTrough: 1,
        tradingDaysToRecover: null,
      },
    ]);
  });

  it("자료의 첫 봉부터 지금보다 비쌌으면 beforeDataStart 로 알려줘요", () => {
    const s = computeLongTermStats(candles([200, ...fill(259, 100), 150]))!;
    // 260번째 평일 = 시작 + 364일 → 1.0년
    expect(s.priceFirstReached).toEqual({ date: "2001-01-01", yearsAgo: 1, beforeDataStart: true });
    expect(s.years).toBe(1);
  });

  it("예전 최고가와 같은 값으로 돌아오면 예전 그날이 '처음 닿은 날'이에요", () => {
    // 100번에 150, 그 뒤 100 으로 내려갔다가 251번에 다시 150
    const s = computeLongTermStats(candles([...fill(100, 100), 150, ...fill(150, 100), 150]))!;
    // 100번 = 시작 + 140일, 251번 = 시작 + 351일 → 211일 = 0.58년 전
    expect(s.priceFirstReached).toEqual({ date: "2001-05-21", yearsAgo: 0.6, beforeDataStart: false });
    // 최고가 날짜는 가장 최근 날이고, 고점을 되찾았으니 진행 중인 하락은 없어요
    expect(s.allTimeHigh).toEqual({ close: 150, date: "2001-12-18" });
    expect(s.fromAllTimeHigh).toBe(0);
    expect(s.currentDrawdown).toBeNull();
    expect(s.drawdowns).toEqual([
      {
        peakDate: "2001-05-21",
        troughDate: "2001-05-22",
        depth: -0.3333,
        recoveredDate: "2001-12-18",
        tradingDaysToTrough: 1,
        tradingDaysToRecover: 151,
      },
    ]);
  });
});

describe("장기 흐름: 구간 안에서의 위치", () => {
  // 최근 5년(1260개): 150 × 252, 50 × 252, 100 × 504, 125 × 252 → 최저 50, 최고 150, 지금 125
  const fiveYears = [...fill(252, 150), ...fill(252, 50), ...fill(504, 100), ...fill(252, 125)];

  it("최저~최고 사이의 위치와, 지금보다 쌌던 날의 비율을 계산해요", () => {
    const s = computeLongTermStats(candles(fiveYears))!;
    // (125 - 50) / (150 - 50) = 0.75
    expect(s.rangePosition).toEqual({ ...NO_WINDOWS, y5: 0.75 });
    // 125 보다 낮은 날 = 252 + 504 = 756개 → 756 / 1260 = 0.6 (125 인 날은 세지 않아요)
    expect(s.pricePercentile).toEqual({ ...NO_WINDOWS, y5: 0.6 });
    // 봉이 딱 1260개면 구간은 채워졌지만 1260거래일 전 종가는 없어요
    expect(s.returns.y5).toBeNull();
  });

  it("구간 밖의 옛날 가격은 그 구간 계산에 넣지 않아요", () => {
    // 앞에 1000 × 630, 10 × 630 을 붙인 2520개 봉
    const s = computeLongTermStats(candles([...fill(630, 1000), ...fill(630, 10), ...fiveYears]))!;
    // 5년 구간은 그대로, 10년 구간은 최저 10 · 최고 1000 → (125 - 10) / 990 = 0.1162
    expect(s.rangePosition).toEqual({ y5: 0.75, y10: 0.1162, y20: null });
    // 10년 구간에서 125 보다 낮은 날 = 630 + 756 = 1386개 → 1386 / 2520 = 0.55
    expect(s.pricePercentile).toEqual({ y5: 0.6, y10: 0.55, y20: null });
    // 756거래일 전은 50 구간의 마지막 날 → 125 / 50 - 1 = 1.5
    // 1260거래일 전은 10 구간의 마지막 날 → 125 / 10 - 1 = 11.5
    expect(s.returns).toEqual({ y3: 1.5, y5: 11.5, y10: null, y20: null });
  });

  it("구간 내내 가격이 같으면 위치는 null, 백분위는 0 이에요", () => {
    const s = computeLongTermStats(candles(fill(1260, 100)))!;
    expect(s.rangePosition.y5).toBeNull();
    expect(s.pricePercentile.y5).toBe(0);
  });
});

describe("장기 흐름: 연율 수익률(CAGR)", () => {
  it("총수익률을 연수로 나눠 복리로 풀어요", () => {
    // 5041개 봉: 20년 전 100, 10년 전 200, 5년 전 250, 3년 전 320, 지금 400
    const closes = range(5041, (i) => (i < 2520 ? 100 : i < 3780 ? 200 : i < 4284 ? 250 : i < 5040 ? 320 : 400));
    const s = computeLongTermStats(candles(closes))!;
    expect(s.returns).toEqual({ y3: 0.25, y5: 0.6, y10: 1, y20: 3 });
    expect(s.cagr).toEqual({
      y3: 0.0772, // 1.25^(1/3) - 1
      y5: 0.0986, // 1.6^(1/5) - 1
      y10: 0.0718, // 2^(1/10) - 1
      y20: 0.0718, // 4^(1/20) - 1
    });
  });
});

describe("장기 흐름: 변동성", () => {
  const a = Math.log(1.05); // 하루 ±5% 의 로그수익률

  it("1년 변동성은 최근 252개, 3년 변동성은 최근 756개 일간 수익률로 계산해요", () => {
    // 600일 동안 꼼짝 않다가(수익률 0), 마지막 252일은 100 ↔ 105 를 오가요
    const s = computeLongTermStats(candles([...fill(600, 100), ...range(252, (i) => (i % 2 === 0 ? 105 : 100))]))!;
    // 최근 252개: +a, -a 가 126번씩 → 표본분산 252a²/251
    expect(s.volatility1y).toBeCloseTo(a * Math.sqrt(252 / 251) * Math.sqrt(252), 4);
    expect(s.volatility1y).toBe(0.7761);
    // 최근 756개: 0 이 504개 + 위 252개 → 표본분산 252a²/755
    expect(s.volatility3y).toBeCloseTo(a * Math.sqrt(252 / 755) * Math.sqrt(252), 4);
    expect(s.volatility3y).toBe(0.4475);
  });

  it("3년 변동성은 일간 수익률이 400개 이상일 때만, 있는 만큼으로 계산해요", () => {
    // 봉 400개 = 수익률 399개
    const short = computeLongTermStats(candles(zigzag(400)))!;
    expect(short.volatility3y).toBeNull();
    expect(short.volatility1y).toBe(0.7761);
    // 봉 401개 = 수익률 400개 (+a, -a 가 200번씩 → 표본분산 400a²/399)
    const enough = computeLongTermStats(candles(zigzag(401)))!;
    expect(enough.volatility3y).toBeCloseTo(a * Math.sqrt(400 / 399) * Math.sqrt(252), 4);
    expect(enough.volatility3y).toBe(0.7755);
  });
});

describe("장기 흐름: 입력 순서", () => {
  it("봉이 옛날 순서로 들어와도 날짜순으로 맞춰서 같은 결과를 내요", () => {
    const closes = [...range(200, (i) => 100 + i), ...range(150, (i) => 299 - i), ...range(100, (i) => 150 + 2 * i)];
    const newestFirst = candles(closes);
    const expected = computeLongTermStats(newestFirst);
    expect(expected).not.toBeNull();
    expect(computeLongTermStats([...newestFirst].reverse())).toEqual(expected);
  });
});
