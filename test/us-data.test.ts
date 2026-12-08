import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FinnhubClient,
  parseEarnings,
  parseFinnhubNews,
  parseInsider,
  parseMetrics,
  parseNextEarnings,
  parseProfile,
  parseRecommendations,
} from "../src/data/finnhub";
import {
  extractFinancials,
  htmlToText,
  parseSubmissions,
  parseTickers,
  pickPressRelease,
  pressReleaseFromHeaders,
  prospectusFinancialSummary,
  releaseExcerpt,
  SecClient,
} from "../src/data/sec";
import { tempPaths } from "./fakes";
import { companyFacts, fakeUsFetch, finnhub, juneFacts, pressReleaseHtml, submissions } from "./us-fixtures";

const NOW = new Date("2026-12-08T00:35:00+09:00"); // 미국 월요일 오전
const noSleep = async () => {};

describe("SEC 종목 목록", () => {
  it("티커를 대문자로, CIK 를 10자리로 맞춰요", () => {
    expect(
      parseTickers({
        "0": { cik_str: 320193, ticker: "aapl" },
        "1": { cik_str: 1067983, ticker: "BRK-B" },
        "2": { cik_str: 999, ticker: "AAPL" },
      }),
    ).toEqual({ AAPL: "0000320193", "BRK-B": "0001067983" });
  });

  it("토스식 티커(BRK.B)도 찾고, 연락처를 User-Agent 로 보내고, 목록을 캐시해요", async () => {
    const paths = await tempPaths();
    const { fetchImpl, requests } = fakeUsFetch();
    const sec = new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep);
    expect(await sec.cikFor("BRK.B", NOW)).toBe("0001067983");
    expect(await sec.cikFor("aapl", NOW)).toBe("0000320193");
    expect(await sec.cikFor("VOO", NOW)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers["User-Agent"]).toBe("TestBot test@example.com");
    expect(existsSync(`${paths.cacheDir}/sec-tickers.json`)).toBe(true);

    const again = new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep);
    expect(await again.cikFor("AAPL", NOW)).toBe("0000320193");
    expect(requests).toHaveLength(1); // 캐시에서 읽어요
  });

  it("SEC 가 막으면 SEC_USER_AGENT 를 확인하라고 알려줘요", async () => {
    const paths = await tempPaths();
    const { fetchImpl } = fakeUsFetch({ "www.sec.gov/files/company_tickers.json": () => new Response("", { status: 403 }) });
    const sec = new SecClient("x@y", paths.cacheDir, fetchImpl, noSleep);
    await expect(sec.cikFor("AAPL", NOW)).rejects.toThrow(/SEC_USER_AGENT/);
    // SEC 는 네이버 메일을 막아서, 그 경우엔 바로 알려줘요
    const naver = new SecClient("MyBot someone@naver.com", paths.cacheDir, fetchImpl, noSleep);
    await expect(naver.cikFor("AAPL", NOW)).rejects.toThrow(/네이버 메일/);
  });
});

describe("SEC 공시 목록", () => {
  it("기간 안의 주요 공시만 한국어 설명과 함께 남기고, 최근 실적 발표 공시를 찾아요", () => {
    const c = parseSubmissions(submissions, "0000320193", NOW, 120, 10);
    expect(c.name).toBe("Apple Inc.");
    expect(c.industry).toBe("Electronic Computers");
    expect(c.filings).toEqual([
      { date: "2026-11-09", form: "8-K", what: "수시 공시: 기타 중요 사항" },
      { date: "2026-11-03", form: "10-K", what: "연간 보고서" },
      { date: "2026-11-02", form: "8-K", what: "수시 공시: 실적 발표" },
    ]);
    expect(c.earningsRelease).toEqual({ date: "2026-11-02", accession: "0000320193-26-000024" });
  });

  it("개수 제한을 지켜요", () => {
    expect(parseSubmissions(submissions, "0000320193", NOW, 120, 1).filings).toHaveLength(1);
  });

  it("SIC 업종 코드를 4자리 문자열로 줘요 (없거나 이상하면 null)", () => {
    const sicOf = (body: Parameters<typeof parseSubmissions>[0]) => parseSubmissions(body, "0000320193", NOW, 120, 10).sic;
    expect(sicOf(submissions)).toBe("3571");
    expect(sicOf({ ...submissions, sic: 100 })).toBe("0100"); // 숫자로 오거나 앞자리 0 이 빠져도 맞춰요
    expect(sicOf({ ...submissions, sic: "" })).toBeNull();
    expect(sicOf({ ...submissions, sic: "N/A" })).toBeNull();
    expect(sicOf({ ...submissions, sic: null })).toBeNull();
    const { sic: _dropped, ...withoutSic } = submissions;
    expect(sicOf(withoutSic)).toBeNull();
  });
});

describe("SEC 투자설명서 (갓 상장한 회사)", () => {
  // 2026-12 에 본 실제 공시 목록 모양이에요. S-1 은 주 문서가 수수료 표로 적혀 있기도 해요.
  const ipo = {
    name: "Newco, Inc.",
    filings: {
      recent: {
        accessionNumber: ["0001628280-26-075973", "0001628280-26-074944", "0001628280-26-074338", "0001628280-26-067168"],
        filingDate: ["2026-11-25", "2026-11-19", "2026-11-17", "2026-10-26"],
        form: ["8-K", "424B4", "S-1/A", "S-1"],
        items: ["1.01,9.01", "", "", ""],
        primaryDocument: ["newco-20261119.htm", "newco-424b4.htm", "newco-sx1ax3.htm", "exfilingfees.htm"],
      },
    },
  };
  const CIK = "0002130357";
  const ref = { date: "2026-11-19", form: "424B4", accession: "0001628280-26-074944", document: "newco-424b4.htm" };
  const filler = (n: number) => "lorem ipsum ".repeat(Math.ceil(n / 12)).slice(0, n);
  const section =
    "Summary Consolidated Financial and Other Data The following tables summarize our consolidated financial and other data." +
    " Consolidated Statements of Operations Data | Year Ended December 31, | (in millions) | 2024 | 2025 | Revenue | $386 | $4,585 |" +
    " Operating loss | (2,980) | (8,060) | 28 Table of Contents Consolidated Balance Sheet Data | Cash and cash equivalents | $12,345 |" +
    ` Please see the section titled “Risk Factors” for more. ${filler(2_500)} Non-GAAP Financial Measures: free cash flow | $(9,950) |`;
  const prospectus = [
    "Table of Contents Prospectus Summary 1 Summary Consolidated Financial and Other Data 27 Risk Factors 31 Use of Proceeds 80",
    filler(3_000),
    "You should read this together with the section titled “Summary Consolidated Financial and Other Data” and our financial statements.",
    filler(3_000),
    `${section} 31 Table of Contents Risk Factors Investing in our Class A common stock involves a high degree of risk.`,
    filler(30_000),
  ].join(" ");

  it("공시 목록에서 확정 투자설명서를 찾아요 (조회 기간 밖이어도, 가장 최근 것으로)", () => {
    expect(parseSubmissions(ipo, CIK, NOW, 120, 10).prospectus).toEqual(ref);
    // 조회 기간(5일) 밖이라 공시 목록에서는 빠져도 투자설명서는 찾아 둬요
    const short = parseSubmissions(ipo, CIK, NOW, 5, 10);
    expect(short.filings).toEqual([]);
    expect(short.prospectus).toEqual(ref);
    // 상장한 뒤 추가 공모로 설명서를 또 냈으면 더 새로운 숫자가 실린 나중 것을 써요
    const r = ipo.filings.recent;
    const followOn = {
      ...ipo,
      filings: {
        recent: {
          accessionNumber: ["0001628280-27-001111", ...r.accessionNumber],
          filingDate: ["2027-03-02", ...r.filingDate],
          form: ["424B4", ...r.form],
          items: ["", ...r.items],
          primaryDocument: ["newco-followon.htm", ...r.primaryDocument],
        },
      },
    };
    expect(parseSubmissions(followOn, CIK, new Date("2027-03-10T00:00:00Z"), 120, 10).prospectus).toMatchObject({
      date: "2027-03-02",
      document: "newco-followon.htm",
    });
    // 주 문서 이름이 없거나 HTML 이 아니면 쓰지 않아요
    const noDoc = { ...ipo, filings: { recent: { ...r, primaryDocument: ["a.htm", "", "b.htm", "c.htm"] } } };
    expect(parseSubmissions(noDoc, CIK, NOW, 120, 10).prospectus).toBeNull();
    const pdf = { ...ipo, filings: { recent: { ...r, primaryDocument: ["a.htm", "newco-424b4.pdf", "b.htm", "c.htm"] } } };
    expect(parseSubmissions(pdf, CIK, NOW, 120, 10).prospectus).toBeNull();
    // 상장한 지 오래된 회사는 최근 공시 목록에 투자설명서가 없어요
    expect(parseSubmissions(submissions, "0000320193", NOW, 120, 10).prospectus).toBeNull();
  });

  it("요약 재무 자료 대목을 찾아, 목차와 인용은 건너뛰고 다음 큰 제목 앞에서 끊어요", () => {
    const r = prospectusFinancialSummary(prospectus)!;
    expect(r.truncated).toBe(false);
    expect(r.excerpt.startsWith("Summary Consolidated Financial and Other Data The following tables")).toBe(true);
    expect(r.excerpt).toContain("Revenue | $386 | $4,585 |");
    expect(r.excerpt).toContain("Cash and cash equivalents | $12,345 |");
    // 대목 안에서 따옴표로 인용된 "Risk Factors" 에서는 끊지 않고, 진짜 제목 앞에서 끊어요
    expect(r.excerpt.endsWith("free cash flow | $(9,950) |")).toBe(true);
    expect(r.excerpt).not.toContain("Investing in our Class A common stock");
    // 쪽이 넘어가는 자리의 "28 Table of Contents" 는 지워요
    expect(r.excerpt).not.toContain("Table of Contents");
    expect(r.excerpt).toContain("(8,060) | Consolidated Balance Sheet Data");
  });

  it("제목 표기가 달라도(Historical·Operating, 대문자 RISK FACTORS, Selected …) 찾아요", () => {
    const spacex = `${filler(500)} Summary Historical Consolidated Financial and Operating Data The following table sets forth the summary data. Statements of Operations Data: | Revenue | $14,575 | $5,590 | ${filler(2_500)} 27 Table of Contents RISK FACTORS Investing in our Class A common stock involves a high degree of risk. ${filler(5_000)}`;
    const a = prospectusFinancialSummary(spacex)!;
    expect(a.excerpt.startsWith("Summary Historical Consolidated Financial and Operating Data The following")).toBe(true);
    expect(a.excerpt).toContain("Revenue | $14,575 | $5,590 |");
    expect(a.excerpt).not.toContain("RISK FACTORS");
    expect(a.truncated).toBe(false);
    const selected = `${filler(500)} Selected Consolidated Financial Data The following selected data | Revenue | $1,200 | $2,400 | ${filler(300)}`;
    expect(prospectusFinancialSummary(selected)?.excerpt.startsWith("Selected Consolidated Financial Data The following")).toBe(true);
  });

  it("다음 제목이 안 보이면 16,000자에서 끊고 잘렸다고 표시해요", () => {
    const long = `Summary Consolidated Financial Data The following table | Revenue | $1,200 | ${filler(40_000)}`;
    const r = prospectusFinancialSummary(long)!;
    expect(r.excerpt.length).toBeLessThanOrEqual(16_000);
    expect(r.excerpt.length).toBeGreaterThan(15_900);
    expect(r.truncated).toBe(true);
    // 문서가 그 안에서 끝나면 잘린 게 아니에요
    expect(prospectusFinancialSummary("Summary Consolidated Financial Data The following table | Revenue | $1,200 |")?.truncated).toBe(false);
  });

  it("대목이 없거나 숫자 없이 안내만 있으면 null 이에요", () => {
    expect(prospectusFinancialSummary(filler(5_000))).toBeNull();
    // 목차와 인용만 있는 문서
    expect(
      prospectusFinancialSummary(
        `Summary Consolidated Financial Data 27 Risk Factors 31 ${filler(2_000)} see “Summary Consolidated Financial Data” above. ${filler(2_000)}`,
      ),
    ).toBeNull();
    expect(prospectusFinancialSummary(`Summary Consolidated Financial Data Please refer to our annual report for financial data. ${filler(900)}`)).toBeNull();
  });

  it("문서를 받아 대목을 뽑고, 결과(못 찾은 것도)를 캐시에 남겨 다시 받지 않아요", async () => {
    const paths = await tempPaths();
    const asked: string[] = [];
    let body = `<html><body><p>${prospectus}</p></body></html>`;
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return body === "" ? new Response("", { status: 404 }) : new Response(body, { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    const sec = new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep);

    const first = await sec.prospectusSummary(CIK, ref);
    expect(first).toMatchObject({ date: "2026-11-19", form: "424B4", truncated: false });
    expect(first?.excerpt).toContain("Revenue | $386 | $4,585 |");
    expect(asked).toEqual(["https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/newco-424b4.htm"]);
    // 같은 설명서는 다시 받지 않아요 (10MB 가 넘는 문서라서요)
    expect(await sec.prospectusSummary(CIK, ref)).toEqual(first);
    expect(asked).toHaveLength(1);

    // 새 설명서가 나오면 다시 받아요. 대목이 없으면 null 이고, 그것도 기억해서 또 받지 않아요
    const newer = { ...ref, date: "2027-03-02", accession: "0001628280-27-001111", document: "newco-followon.htm" };
    body = "<html><body><p>No summary here.</p></body></html>";
    expect(await sec.prospectusSummary(CIK, newer)).toBeNull();
    expect(await sec.prospectusSummary(CIK, newer)).toBeNull();
    expect(asked).toHaveLength(2);

    // 문서가 없으면(404) null 이에요
    body = "";
    expect(await sec.prospectusSummary("0000000042", ref)).toBeNull();
  });
});

describe("SEC 실적 발표문", () => {
  it("첨부 99.1 을 골라요", () => {
    expect(pickPressRelease(["0000320193-26-000024-index.html", "a8-kex991q4202609262026.htm", "aapl-20261102.htm"])).toBe(
      "a8-kex991q4202609262026.htm",
    );
    expect(pickPressRelease(["d123.htm", "exhibit99-2.htm", "ex99-1.htm"])).toBe("ex99-1.htm");
    expect(pickPressRelease(["form8k.htm"])).toBeNull();
  });

  it("HTML 을 읽을 수 있는 글자로 바꿔요", () => {
    const text = htmlToText(pressReleaseHtml);
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("Document");
    expect(text).toContain("Quarterly revenue of $114.5 billion, up 12 percent.");
    expect(text).toContain("Total net sales | $114,477 | $102,466 |");
  });

  it("공시 목록 → 첨부 파일 → 글자까지 받아요", async () => {
    const paths = await tempPaths();
    const { fetchImpl } = fakeUsFetch();
    const sec = new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep);
    const r = await sec.earningsRelease("0000320193", { date: "2026-11-02", accession: "0000320193-26-000024" });
    expect(r).toMatchObject({ date: "2026-11-02", truncated: false });
    expect(r?.excerpt).toContain("Apple reports fourth quarter results");
  });

  // 실제 공시의 문서 목록 모양이에요 (꺾쇠가 &lt; &gt; 로 적혀 있어요).
  const indexHeaders = [
    "<html><body><pre>",
    "&lt;SEC-HEADER&gt;0000050863-26-000188.hdr.sgml : 20261029",
    "&lt;DOCUMENT&gt;",
    "&lt;TYPE&gt;8-K",
    "&lt;SEQUENCE&gt;1",
    "&lt;FILENAME&gt;intc-20261029.htm",
    "&lt;DESCRIPTION&gt;8-K",
    "&lt;TEXT&gt;",
    '<a href="intc-20261029.htm">Document 1 - file: intc-20261029.htm</a><br>',
    "&lt;/DOCUMENT&gt;",
    "&lt;DOCUMENT&gt;",
    "&lt;TYPE&gt;EX-99.1",
    "&lt;SEQUENCE&gt;2",
    "&lt;FILENAME&gt;q326earningsrelease.htm",
    "&lt;DESCRIPTION&gt;EX-99.1",
    "&lt;TEXT&gt;",
    '<a href="q326earningsrelease.htm">Document 2 - file: q326earningsrelease.htm</a><br>',
    "&lt;/DOCUMENT&gt;",
    "&lt;DOCUMENT&gt;",
    "&lt;TYPE&gt;GRAPHIC",
    "&lt;SEQUENCE&gt;6",
    "&lt;FILENAME&gt;intc-20261029_g1.jpg",
    "&lt;TEXT&gt;",
    "&lt;/DOCUMENT&gt;",
    "</pre></body></html>",
  ].join("\n");

  it("이름에 99.1 이 또렷한 파일만 받을 수도 있어요", () => {
    expect(pickPressRelease(["q3release.htm", "ex992cfo.htm"], true)).toBeNull();
    expect(pickPressRelease(["q3release.htm", "ex992cfo.htm"])).toBe("ex992cfo.htm");
    expect(pickPressRelease(["q3release.htm", "ex992cfo.htm", "brka-ex99_1.htm"], true)).toBe("brka-ex99_1.htm");
  });

  it("문서 목록에서 문서 종류(EX-99.1)로 보도자료를 찾아요", () => {
    expect(pressReleaseFromHeaders(indexHeaders)).toBe("q326earningsrelease.htm");
    // 꺾쇠가 그대로 적혀 있어도, 99.2 가 먼저 나와도 99.1 을 골라요.
    expect(
      pressReleaseFromHeaders(
        "<DOCUMENT>\n<TYPE>8-K\n<FILENAME>a.htm\n</DOCUMENT>\n<DOCUMENT>\n<TYPE>EX-99.2\n<FILENAME>cfo.htm\n</DOCUMENT>\n<DOCUMENT>\n<TYPE>EX-99.1\n<FILENAME>release.htm\n</DOCUMENT>",
      ),
    ).toBe("release.htm");
    // 99.1 이 글자 파일이 아니면 건너뛰고 다음 99 번대를 써요.
    expect(pressReleaseFromHeaders("<DOCUMENT>\n<TYPE>EX-99.1\n<FILENAME>deck.pdf\n</DOCUMENT>\n<DOCUMENT>\n<TYPE>EX-99.2\n<FILENAME>letter.htm\n")).toBe(
      "letter.htm",
    );
    expect(pressReleaseFromHeaders("<DOCUMENT>\n<TYPE>8-K\n<FILENAME>a.htm\n")).toBeNull();
    expect(pressReleaseFromHeaders("")).toBeNull();
  });

  it("파일 이름으로 못 찾으면 문서 목록의 문서 종류로 찾아 받아요", async () => {
    const paths = await tempPaths();
    const base = "https://www.sec.gov/Archives/edgar/data/50863/000005086326000188";
    const headersName = "0000050863-26-000188-index-headers.html";
    const serve = (names: string[]) => {
      const asked: string[] = [];
      const fetchImpl = (async (input: string | URL | Request) => {
        const file = String(input).slice(base.length + 1);
        asked.push(file);
        if (file === "index.json") return Response.json({ directory: { item: names.map((name) => ({ name })) } });
        if (file === headersName) return new Response(indexHeaders);
        if (file === "q326earningsrelease.htm") return new Response("<html><body><p>Intel Reports Third-Quarter 2026 Financial Results</p></body></html>");
        return new Response("", { status: 404 });
      }) as typeof fetch;
      return { asked, sec: new SecClient("TestBot test@example.com", paths.cacheDir, fetchImpl, noSleep) };
    };
    const ref = { date: "2026-10-29", accession: "0000050863-26-000188" };

    const found = serve([headersName, "intc-20261029.htm", "q326earningsrelease.htm"]);
    const r = await found.sec.earningsRelease("0000050863", ref);
    expect(r).toMatchObject({ date: "2026-10-29", truncated: false });
    expect(r?.excerpt).toContain("Intel Reports Third-Quarter 2026 Financial Results");
    expect(found.asked).toEqual(["index.json", headersName, "q326earningsrelease.htm"]);

    // 문서 목록이 가리키는 파일이 공시에 없으면 받지 않아요.
    const missing = serve([headersName, "intc-20261029.htm"]);
    expect(await missing.sec.earningsRelease("0000050863", ref)).toBeNull();
    expect(missing.asked).toEqual(["index.json", headersName]);
  });

  describe("넘길 대목 고르기", () => {
    const filler = (n: number) => "x".repeat(n);
    const GAP = " …(중략)… ";

    it("짧으면 통째로, 길고 전망 대목이 없으면 앞에서 18,000자를 넘겨요", () => {
      expect(releaseExcerpt("Revenue grew 12 percent.")).toEqual({ excerpt: "Revenue grew 12 percent.", truncated: false });
      const long = releaseExcerpt(filler(40_000));
      expect(long.excerpt).toHaveLength(18_000);
      expect(long.truncated).toBe(true);
    });

    it("전망 대목이 앞부분 안에 있으면 앞에서부터 한 번에 잘라요", () => {
      const text = `${filler(6_000)} Business Outlook: revenue guidance of $15.5 billion ${filler(40_000)}`;
      expect(releaseExcerpt(text)).toEqual({ excerpt: text.slice(0, 18_000), truncated: true });
    });

    it("전망 대목이 뒤쪽에 따로 있으면 앞부분은 그대로 두고 그 대목을 덧붙여요", () => {
      const text = `${filler(30_000)} Guidance: we expect bookings of $2.0 billion. Our guidance assumes steady growth. ${filler(20_000)}`;
      const r = releaseExcerpt(text);
      expect(r.truncated).toBe(true);
      expect(r.excerpt.startsWith(filler(18_000) + GAP)).toBe(true);
      expect(r.excerpt).toContain("we expect bookings of $2.0 billion");
      expect(r.excerpt).toHaveLength(18_000 + GAP.length + 6_000);
    });

    it("앞쪽에서 한 번 스친 말보다 뒤쪽에 몰려 있는 대목을 골라요", () => {
      const text = `${filler(5_000)} bookings surpassed the high end of our guidance range ${filler(25_000)} Guidance: for Q4 we expect revenue growth of 4% to 12%. Our bookings guidance assumes a seasonal decline. ${filler(20_000)}`;
      const r = releaseExcerpt(text);
      expect(r.excerpt).toContain("high end of our guidance range");
      expect(r.excerpt).toContain("for Q4 we expect revenue growth of 4% to 12%");
      expect(r.excerpt).toHaveLength(18_000 + GAP.length + 6_000);
    });

    it("한 번만 나온 말과 면책 문구 옆의 말은 전망 대목으로 치지 않아요", () => {
      const once = `${filler(30_000)} will discuss its results and business outlook in a live webcast ${filler(20_000)}`;
      expect(releaseExcerpt(once)).toEqual({ excerpt: once.slice(0, 18_000), truncated: true });
      const disclaimer = `${filler(30_000)} Forward-Looking Statements: statements about our outlook and guidance are forward-looking. ${filler(20_000)}`;
      expect(releaseExcerpt(disclaimer)).toEqual({ excerpt: disclaimer.slice(0, 18_000), truncated: true });
    });

    it("전망 대목이 앞부분 끝에 걸치면 끊지 않고 그 대목 끝까지 넘겨요", () => {
      const text = `${filler(15_000)} Outlook for the fourth quarter: revenue guidance of $15.5 billion ${filler(30_000)}`;
      // "Outlook" 이 15,001 번째 → 200자 앞(14,801)부터 6,000자 → 20,801 까지
      expect(releaseExcerpt(text)).toEqual({ excerpt: text.slice(0, 20_801), truncated: true });
    });

    it("전망 대목이 자료 끝에 있으면 끝까지만 넘겨요", () => {
      const text = `${filler(30_000)} Outlook: Q1 revenue guidance of $1.2 billion.`;
      const r = releaseExcerpt(text);
      expect(r.excerpt.endsWith("Outlook: Q1 revenue guidance of $1.2 billion.")).toBe(true);
      expect(r.excerpt).toHaveLength(18_000 + GAP.length + (text.length - 29_801));
      expect(r.truncated).toBe(true);
    });
  });
});

describe("SEC 재무제표 (XBRL)", () => {
  const fin = extractFinancials(companyFacts)!;

  it("최근 분기를 최신순으로, 빠진 4분기는 연간에서 빼서 채워요", () => {
    expect(fin.currency).toBe("USD");
    expect(fin.quarterly.map((r) => r.period)).toEqual(["2026Q3", "2026Q2", "2026Q1", "2025Q4", "2025Q3"]);
    expect(fin.quarterly[0]).toMatchObject({ end: "2026-09-26", revenue: 114_477, net_income: 30_711 });
    expect(fin.quarterly[0]!.note).toContain("4분기");
    expect(fin.quarterly[0]!.eps_diluted).toBeUndefined();
    expect(fin.quarterly[1]).toEqual({ period: "2026Q2", end: "2026-06-27", revenue: 109_417, net_income: 29_789, eps_diluted: 2.02 });
    expect(fin.quarterly[2]!.eps_diluted).toBe(2.01);
    expect(fin.quarterly[4]).toMatchObject({ period: "2025Q3", revenue: 102_466 });
    // 현금흐름은 분기 표에 넣지 않아요 (분기 보고서엔 누적으로만 나와서)
    expect(fin.quarterly.some((r) => "operating_cash_flow" in r)).toBe(false);
  });

  it("연간 표에는 현금흐름까지 넣어요", () => {
    expect(fin.annual).toEqual([
      { period: "2026", end: "2026-09-26", revenue: 478_834, net_income: 132_175, operating_cash_flow: 145_097 },
      { period: "2025", end: "2025-09-27", revenue: 416_161, operating_cash_flow: 111_482 },
    ]);
  });

  it("재무상태표는 최근 시점과 1년 전 같은 시점을 줘요", () => {
    expect(fin.balance).toEqual([
      { period: "2026Q3", end: "2026-09-26", total_assets: 404_548, cash: 36_305 },
      { period: "2025Q3", end: "2025-09-27", total_assets: 359_241 },
    ]);
  });

  it("단기투자는 회사가 계정 이름을 바꿔도 이어서 읽어요 (최근엔 DebtSecuritiesCurrent, 예전엔 MarketableSecuritiesCurrent)", () => {
    // 실제 NVDA: FY2026 부터 단기투자를 DebtSecuritiesCurrent 로 공시해요.
    const copy = structuredClone(companyFacts);
    const gaap = copy.facts["us-gaap"] as Record<string, unknown>;
    gaap.DebtSecuritiesCurrent = { units: { USD: [{ end: "2026-09-26", val: 20_417_000_000, frame: "CY2026Q3I" }] } };
    gaap.MarketableSecuritiesCurrent = { units: { USD: [{ end: "2025-09-27", val: 18_763_000_000, frame: "CY2025Q3I" }] } };
    const changed = extractFinancials(copy)!;
    expect(changed.balance.map((r) => r.short_term_investments)).toEqual([20_417, 18_763]);
    expect(changed.long?.balanceLatest?.short_term_investments).toBe(20_417);
    // 다른 이름들도 읽어요 (NKE, 2018년 이전의 AAPL·MSFT·GOOGL)
    for (const name of ["DebtSecuritiesAvailableForSaleExcludingAccruedInterestCurrent", "AvailableForSaleSecuritiesCurrent"]) {
      const other = structuredClone(companyFacts);
      (other.facts["us-gaap"] as Record<string, unknown>)[name] = {
        units: { USD: [{ end: "2026-09-26", val: 1_464_000_000, frame: "CY2026Q3I" }] },
      };
      expect(extractFinancials(other)!.balance[0]?.short_term_investments).toBe(1_464);
    }
  });

  it("숫자가 없으면 null 이에요", () => {
    expect(extractFinancials({ facts: {} })).toBeNull();
    expect(extractFinancials({})).toBeNull();
  });
});

describe("SEC 장기 재무 (회사 회계연도 기준)", () => {
  const fin = extractFinancials(juneFacts)!;
  const long = fin.long!;
  /** 고정 자료를 복사해 숫자를 더하거나 빼요 */
  const variant = (change: (gaap: (typeof juneFacts)["facts"]["us-gaap"]) => void) => {
    const copy = structuredClone(juneFacts);
    change(copy.facts["us-gaap"]);
    return extractFinancials(copy)!.long!;
  };
  const M = 1_000_000;

  it("달력 연도와 어긋난 회계연도를 최신순으로 찾아요 (frame 이 없는 해도 찾고, 공시가 없는 해는 건너뛰어요)", () => {
    expect(long.annual.map((r) => r.period)).toEqual(["FY2026", "FY2025", "FY2023", "FY2022", "FY2021"]);
    expect(long.annual.map((r) => r.end)).toEqual(["2026-06-30", "2025-06-30", "2023-06-30", "2022-06-30", "2021-06-30"]);
    expect(long.annual.map((r) => r.revenue)).toEqual([1_800, 1_500, 1_200, 1_100, 1_000]);
  });

  it("짧은 표에 없는 항목(이자비용·세금·감가상각·주식 보상·자사주 매입·배당)은 장기 표에만 넣어요", () => {
    expect(long.annual[0]).toEqual({
      period: "FY2026",
      end: "2026-06-30",
      revenue: 1_800,
      net_income: 200,
      eps_diluted: 2,
      diluted_shares: 100,
      operating_cash_flow: 300,
      capex: 30, // 장기 표에서만 보는 계정(PaymentsToAcquireOtherProductiveAssets)
      cost_of_revenue: 700,
      interest_expense: 20,
      rnd: 90,
      pretax_income: 250,
      income_tax: 50,
      depreciation_amortization: 50, // 감가상각 40 + 무형자산 상각 10
      stock_comp: 25,
      buybacks: 60,
      dividends_paid: 15,
    });
    // AI 가 읽는 짧은 표는 예전과 같은 계정·같은 항목만 써요
    expect(fin.annual[0]).toEqual({
      period: "2026",
      end: "2026-06-30",
      revenue: 1_800,
      net_income: 200,
      eps_diluted: 2,
      diluted_shares: 100,
      operating_cash_flow: 300,
    });
  });

  it("같은 회계연도가 다시 공시됐으면 나중에 제출된(정정된) 숫자를 써요", () => {
    expect(long.annual[1]).toEqual({
      period: "FY2025",
      end: "2025-06-30",
      revenue: 1_500,
      net_income: 140,
      diluted_shares: 100,
      operating_cash_flow: 250,
    });
  });

  it("주주총회 소집 공고(DEF 14A)에 실린 숫자는 재무 보고서 숫자가 없을 때만 써요", () => {
    const proxy = { start: "2025-07-01", end: "2026-06-30", val: 207 * M, filed: "2026-10-20", form: "DEF 14A" };
    // 10-K 의 순이익 200 뒤에, 임원 보수 표에 실린 순이익 207(비지배 지분 포함)이 더 늦게 제출됐어요
    const both = variant((gaap) => {
      for (const f of gaap.NetIncomeLoss.units.USD) if (f.end === "2026-06-30") Object.assign(f, { filed: "2026-08-01", form: "10-K" });
      gaap.NetIncomeLoss.units.USD.push(proxy);
    });
    expect(both.annual[0]!.net_income).toBe(200);
    expect(both.ttm!.net_income).toBe(220);
    const proxyOnly = variant((gaap) => {
      gaap.NetIncomeLoss.units.USD = [...gaap.NetIncomeLoss.units.USD.filter((f) => f.end !== "2026-06-30"), proxy];
    });
    expect(proxyOnly.annual[0]!.net_income).toBe(207);
  });

  it("주식 분할 전에 제출된 주식 수와 주당순이익을 지금 기준으로 맞춰요", () => {
    // 2023 회계연도는 분할 뒤에 다시 적힌 숫자가 있어서 그대로 써요
    expect(long.annual[2]).toEqual({ period: "FY2023", end: "2023-06-30", revenue: 1_200, net_income: 120, diluted_shares: 100 });
    expect(long.annual[3]).toMatchObject({ period: "FY2022", diluted_shares: 100, split_factor: 2 });
    expect(long.annual[4]).toMatchObject({ period: "FY2021", diluted_shares: 100, eps_diluted: 1, split_factor: 2 });
    expect(long.annual[4]!.note).toContain("주식 분할");
    expect(long.annual[0]!.split_factor).toBeUndefined();
    expect(long.balanceAnnual[4]!.shares_outstanding).toBe(96); // 4,800만 주 × 2
  });

  it("주식 수가 조금 달라진 정정은 분할로 보지 않아요", () => {
    const restated = variant((gaap) => {
      const shares = gaap.WeightedAverageNumberOfDilutedSharesOutstanding.units.shares;
      for (const f of shares) if (f.val === 100 * M && f.end === "2023-06-30") f.val = 55 * M; // 5,000만 → 5,500만 (1.1배)
    });
    expect(restated.annual.map((r) => r.diluted_shares)).toEqual([100, 100, 55, 50, 50]);
    expect(restated.annual.every((r) => r.split_factor === undefined)).toBe(true);
    expect(restated.annual[4]!.eps_diluted).toBe(2);
  });

  it("재무상태표를 회계연도 말일에 맞추고, 주식 수가 없으면 보고서 표지의 숫자로 채워요", () => {
    expect(long.balanceAnnual.map((r) => r.end)).toEqual(long.annual.map((r) => r.end));
    expect(long.balanceAnnual.map((r) => r.period)).toEqual(long.annual.map((r) => r.period));
    expect(long.balanceAnnual[0]).toEqual({
      period: "FY2026",
      end: "2026-06-30",
      total_assets: 4_800,
      equity: 3_000,
      current_assets: 1_900,
      current_liabilities: 950,
      retained_earnings: 1_200,
      shares_outstanding: 99,
    });
    expect(long.balanceAnnual[1]).toEqual({ period: "FY2025", end: "2025-06-30", total_assets: 4_200, shares_outstanding: 98 });
    expect(long.balanceAnnual[2]).toEqual({ period: "FY2023", end: "2023-06-30", total_assets: 3_000 });
  });

  it("가장 최근 재무상태표에는 유동자산·유동부채를 더해 따로 줘요 (짧은 표는 그대로)", () => {
    expect(fin.balance[0]).toEqual({ period: "2026Q3", end: "2026-09-30", total_assets: 5_000, equity: 3_100 });
    expect(long.balanceLatest).toEqual({
      period: "2026Q3",
      end: "2026-09-30",
      total_assets: 5_000,
      equity: 3_100,
      current_assets: 2_000,
      current_liabilities: 1_000,
    });
  });

  it("최근 12개월 = 최근 회계연도 + 새 회계연도 누적 − 한 해 전 같은 기간", () => {
    // 매출 1,800 + 500 − 400, 순이익 200 + 60 − 40, 주당순이익 2 + 0.6 − 0.4
    expect(long.ttm).toMatchObject({ period: "TTM", end: "2026-09-30", revenue: 1_900, net_income: 220, eps_diluted: 2.2 });
    expect(long.ttm!.note).toContain("근사");
  });

  it("누적 숫자가 없으면 분기를 이어 붙여요", () => {
    const twoQuarters = variant((gaap) => {
      gaap.RevenueFromContractWithCustomerExcludingAssessedTax.units.USD.push(
        { start: "2025-10-01", end: "2025-12-31", val: 450 * M },
        { start: "2026-10-01", end: "2026-12-31", val: 550 * M },
      );
      gaap.NetIncomeLoss.units.USD.push(
        { start: "2025-10-01", end: "2025-12-31", val: 50 * M },
        { start: "2026-10-01", end: "2026-12-31", val: 70 * M },
      );
    });
    // 매출 1,800 + (500 + 550) − (400 + 450), 순이익 200 + (60 + 70) − (40 + 50). 주당순이익은 2분기 숫자가 없어 뺐어요
    expect(twoQuarters.ttm).toEqual({ period: "TTM", end: "2026-12-31", revenue: 2_000, net_income: 240 });
  });

  it("중간 분기가 빠지면 최근 12개월은 null 이에요", () => {
    const gap = variant((gaap) => {
      for (const concept of [gaap.RevenueFromContractWithCustomerExcludingAssessedTax, gaap.NetIncomeLoss]) {
        // 새 회계연도 1분기(7~9월)가 없고 2분기(10~12월)만 있어요
        concept.units.USD = concept.units.USD.filter((f) => f.end !== "2026-09-30");
        concept.units.USD.push({ start: "2026-10-01", end: "2026-12-31", val: 70 * M });
      }
    });
    expect(gap.ttm).toBeNull();
    expect(gap.annual).toHaveLength(5); // 연간 표는 그대로예요
  });

  it("새 회계연도 보고가 아직 없으면 최근 회계연도가 곧 최근 12개월이에요", () => {
    const apple = extractFinancials(companyFacts)!.long!;
    expect(apple.annual).toEqual([
      { period: "FY2026", end: "2026-09-26", revenue: 478_834, net_income: 132_175, operating_cash_flow: 145_097 },
      { period: "FY2025", end: "2025-09-27", revenue: 416_161, operating_cash_flow: 111_482 },
    ]);
    expect(apple.balanceAnnual).toEqual([
      { period: "FY2026", end: "2026-09-26", total_assets: 404_548, cash: 36_305 },
      { period: "FY2025", end: "2025-09-27", total_assets: 359_241 },
    ]);
    expect(apple.ttm).toEqual({ period: "TTM", end: "2026-09-26", revenue: 478_834, net_income: 132_175 });
  });

  it("연간 숫자가 아직 없는 회사(갓 상장한 회사)는 빈 장기 표를 줘요", () => {
    const fresh = extractFinancials({
      facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2026-07-01", end: "2026-09-30", val: 10 * M, frame: "CY2026Q3" }] } } } },
    })!;
    expect(fresh.quarterly).toHaveLength(1);
    expect(fresh.long).toEqual({ annual: [], balanceAnnual: [], ttm: null, balanceLatest: null });
  });
});

describe("Finnhub 응답 정리", () => {
  it("뉴스: 기간 밖·중복을 빼고 하루치가 목록을 다 차지하지 않게 골라요", () => {
    const items = parseFinnhubNews(finnhub.news, { lookbackDays: 14, limit: 3, now: NOW });
    expect(items.map((n) => n.title)).toEqual(["Apple unveils new chip", "Analysts weigh Apple outlook", "Apple supplier update"]);
    expect(items[0]).toMatchObject({ source: "Reuters", publishedAt: "2026-12-07 23:00", url: "https://example.com/a" });
    expect(items[1]!.summary.length).toBe(300);
    expect(items[1]!.summary.endsWith("…")).toBe(true);
  });

  it("뉴스: 자리가 남으면 같은 날 기사로 채워요", () => {
    const items = parseFinnhubNews(finnhub.news, { lookbackDays: 14, limit: 10, now: NOW });
    expect(items).toHaveLength(4);
  });

  it("회사 정보·지표·의견·실적·내부자 매매를 정리해요", () => {
    expect(parseProfile(finnhub.profile)).toEqual({
      name: "Apple Inc",
      industry: "Technology",
      country: "US",
      exchange: "NASDAQ NMS - GLOBAL MARKET",
      ipo: "1980-12-12",
      marketCapMillions: 3_400_123,
    });
    expect(parseProfile({})).toBeNull();
    expect(parseMetrics(finnhub.metric)).toEqual({ peTTM: 33.123, grossMarginTTM: 46.91, beta: 1.0912 });
    expect(parseMetrics({ metric: {} })).toBeNull();
    expect(parseRecommendations(finnhub.recommendation).map((r) => r.period)).toEqual(["2026-12", "2026-11", "2026-10"]);
    expect(parseEarnings(finnhub.earnings)[0]).toEqual({ period: "2026-09-30", actual: 2.1, estimate: 1.98, surprisePct: 6.06 });
    expect(parseNextEarnings(finnhub.calendar, "2026-12-07")).toEqual({
      date: "2027-01-28",
      when: "장 마감 후",
      epsEstimate: 2.65,
      revenueEstimateMillions: 138_000,
    });
    expect(parseNextEarnings({ earningsCalendar: [] }, "2026-12-07")).toBeNull();
    expect(parseInsider(finnhub.insider)).toEqual([
      { month: "2026-11", netShares: 5000, mspr: 40 },
      { month: "2026-06", netShares: -100, mspr: -12.3 },
    ]);
  });
});

describe("Finnhub 클라이언트", () => {
  it("키는 주소가 아니라 헤더로 보내요", async () => {
    const { fetchImpl, requests } = fakeUsFetch();
    const fh = new FinnhubClient("secret-key", fetchImpl, noSleep, 0);
    await fh.profile("AAPL");
    expect(requests[0]!.url).not.toContain("secret-key");
    expect(requests[0]!.url).toContain("symbol=AAPL");
    expect(requests[0]!.headers["X-Finnhub-Token"]).toBe("secret-key");
  });

  it("키가 틀리면 한 번만 묻고 나머지는 바로 실패해요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({ "finnhub.io/api/v1/stock/profile2": () => new Response("{}", { status: 401 }) });
    const fh = new FinnhubClient("bad", fetchImpl, noSleep, 0);
    await expect(fh.profile("AAPL")).rejects.toThrow(/FINNHUB_API_KEY/);
    await expect(fh.metrics("AAPL")).rejects.toThrow(/FINNHUB_API_KEY/);
    expect(requests).toHaveLength(1);
  });

  it("요청 한도(429)에 걸리면 기다렸다가 다시 해요", async () => {
    let n = 0;
    const waits: number[] = [];
    const { fetchImpl } = fakeUsFetch({
      "finnhub.io/api/v1/stock/metric": () =>
        ++n === 1 ? new Response("", { status: 429 }) : new Response(JSON.stringify(finnhub.metric), { status: 200 }),
    });
    const fh = new FinnhubClient("k", fetchImpl, async (ms) => void waits.push(ms), 0);
    expect(await fh.metrics("AAPL")).toMatchObject({ peTTM: 33.123 });
    expect(waits).toContain(5_000);
  });

  it("요금제로 볼 수 없는 자료(403)는 그 자료만 실패하고, 이번 실행 동안 다시 묻지 않아요", async () => {
    const { fetchImpl, requests } = fakeUsFetch({
      "finnhub.io/api/v1/stock/insider-sentiment": () => new Response("{}", { status: 403 }),
    });
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    await expect(fh.insiderSentiment("AAPL", NOW)).rejects.toThrow(/요금제/);
    await expect(fh.insiderSentiment("MSFT", NOW)).rejects.toThrow(/요금제/);
    expect(await fh.profile("AAPL")).not.toBeNull();
    expect(requests.filter((r) => r.url.includes("insider-sentiment"))).toHaveLength(1);
  });

  it("클래스 주식은 BRK.B 처럼 점으로 물어봐요", async () => {
    const { fetchImpl, requests } = fakeUsFetch();
    const fh = new FinnhubClient("k", fetchImpl, noSleep, 0);
    await fh.profile("BRK-B");
    expect(requests[0]!.url).toContain("symbol=BRK.B");
  });
});
