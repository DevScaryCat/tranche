// 미국 증권거래위원회(SEC) EDGAR 에서 공시 목록, 최근 실적 발표문, 재무제표 숫자(XBRL)를 받는다.
// 무료이고 키가 필요 없다. 다만 SEC 는 요청마다 User-Agent 에 연락처(이름 + 이메일)를 밝히라고 하고,
// 초당 10회까지만 허용한다.
// https://www.sec.gov/search-filings/edgar-application-programming-interfaces
// https://www.sec.gov/os/accessing-edgar-data

import { join } from "node:path";
import { isoDate, readJson, roundTo, sleep as realSleep, writeJsonAtomic } from "../util";
import { stripHtml } from "./news";

const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const DATA_BASE = "https://data.sec.gov";
const ARCHIVES_BASE = "https://www.sec.gov/Archives/edgar/data";
const TICKERS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 초당 10회 제한보다 넉넉하게 요청 사이에 두는 간격 */
const MIN_GAP_MS = 150;
const DAY_MS = 86_400_000;
/** 실적 발표문에서 넘기는 앞부분 글자 수 (핵심 숫자·경영진 코멘트·전망). 뒤쪽은 대개 재무제표 표라서 XBRL 숫자와 겹친다. */
const RELEASE_MAX_CHARS = 18_000;
/** 전망(outlook·guidance) 대목이 앞부분 뒤에 따로 있을 때 덧붙이는 글자 수 */
const RELEASE_OUTLOOK_CHARS = 6_000;
/** 투자설명서의 요약 재무 자료 대목에서 넘기는 글자 수 */
const PROSPECTUS_MAX_CHARS = 16_000;
/** 요약 재무 자료 대목을 찾는 방식이 바뀌면 올린다 (받아 둔 결과를 다시 만들게 된다). */
const PROSPECTUS_PARSER_VERSION = 1;

export interface SecFiling {
  date: string; // 제출일 YYYY-MM-DD
  form: string; // 10-K, 10-Q, 8-K …
  /** 한국어 설명 (예: "수시 공시: 실적 발표, 임원·이사 변경") */
  what: string;
}

export interface SecCompany {
  cik: string;
  name: string;
  /** SEC 업종 분류 (영문) */
  industry: string | null;
  /** SEC 표준 산업 분류(SIC) 코드 (예: "3674"). 6000~6799 는 금융·보험·부동산이다 */
  sic: string | null;
  filings: SecFiling[];
  /** 기간 안에서 가장 최근 실적 발표(8-K 항목 2.02) 공시 */
  earningsRelease: { date: string; accession: string } | null;
  /** 가장 최근 확정 투자설명서(424B4 등). 조회 기간과 상관없이 찾는다. 없으면 null */
  prospectus: ProspectusRef | null;
}

export interface ProspectusRef {
  date: string;
  form: string;
  accession: string;
  /** 공시의 주 문서 파일 이름 */
  document: string;
}

/** 투자설명서에서 뽑은 요약 재무 자료 대목 (회사가 상장하면서 낸 문서의 원문) */
export interface ProspectusSummary {
  date: string;
  form: string;
  excerpt: string;
  truncated: boolean;
}

export interface EarningsRelease {
  date: string;
  /** 보도자료(첨부 99.1)를 글자로 바꿔 앞부분만 자른 것 */
  excerpt: string;
  truncated: boolean;
}

/** 재무제표 한 기간. 금액은 백만 단위, eps 는 주당 금액, diluted_shares 는 백만 주. */
export type FinRow = { period: string; end: string; note?: string } & { [field: string]: number | string | undefined };

/**
 * 장기 재무. 달력 연도가 아니라 회사의 회계연도 기준이다 (period 는 "FY2025" 처럼 적고, 정확한 기간은 end 로 본다).
 * 짧은 표(quarterly·annual·balance)에 없는 항목도 들어 있다:
 * - annual: cost_of_revenue, interest_expense, rnd, pretax_income, income_tax, depreciation_amortization,
 *   stock_comp, buybacks, dividends_paid
 * - balanceAnnual: current_assets, current_liabilities, retained_earnings, total_equity(비지배 지분 포함),
 *   shares_outstanding(백만 주)
 * 주식 분할이 있었으면 옛 회계연도의 주식 수와 주당순이익을 지금 기준으로 맞추고 split_factor 에 곱한 배수를 남긴다.
 */
export interface SecLongHistory {
  /** 회계연도별 손익·현금흐름 (최신이 먼저, 최대 12년) */
  annual: FinRow[];
  /** 각 회계연도 말 재무상태표 (annual 과 같은 end 날짜에 맞춘 것, 최신이 먼저) */
  balanceAnnual: FinRow[];
  /** 최근 4개 분기 합계 (분기 4개가 다 있을 때만): revenue, gross_profit, operating_income, net_income, eps_diluted */
  ttm: FinRow | null;
  /** 가장 최근 재무상태표 (balance[0] 과 같은 날짜, 유동자산 같은 추가 항목 포함). 없으면 null */
  balanceLatest?: FinRow | null;
}

export interface SecFinancials {
  taxonomy: string; // us-gaap 또는 ifrs-full
  currency: string; // 보통 USD
  /** 최근 분기 (최신이 먼저) */
  quarterly: FinRow[];
  /** 최근 회계연도 (최신이 먼저) */
  annual: FinRow[];
  /** 재무상태표: 가장 최근 시점과 1년 전 같은 시점 */
  balance: FinRow[];
  /** 최대 12개 회계연도의 장기 재무 (같은 companyfacts 응답에서 뽑는다) */
  long?: SecLongHistory;
}

export class SecClient {
  private tickers: Record<string, string> | null = null;
  private lastAt = 0;

  constructor(
    private readonly userAgent: string,
    private readonly cacheDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleepImpl: (ms: number) => Promise<void> = realSleep,
  ) {}

  /** 티커 → 10자리 CIK(SEC 회사 번호). 없으면 null (ETF·일부 외국 종목 등). */
  async cikFor(symbol: string, now: Date): Promise<string | null> {
    if (!this.tickers) this.tickers = await this.loadTickers(now);
    const s = symbol.trim().toUpperCase();
    // 토스는 BRK.B, SEC 는 BRK-B 처럼 적는다.
    return this.tickers[s.replace(/\./g, "-")] ?? this.tickers[s] ?? null;
  }

  async company(cik: string, now: Date, lookbackDays: number, limit: number): Promise<SecCompany | null> {
    const res = await this.request(`${DATA_BASE}/submissions/CIK${cik}.json`);
    if (!res) return null;
    return parseSubmissions((await res.json()) as SubmissionsJson, cik, now, lookbackDays, limit);
  }

  async financials(cik: string): Promise<SecFinancials | null> {
    const res = await this.request(`${DATA_BASE}/api/xbrl/companyfacts/CIK${cik}.json`, 60_000);
    if (!res) return null;
    return extractFinancials((await res.json()) as CompanyFactsJson);
  }

  /** 실적 발표 공시(8-K)에 붙은 보도자료를 글자로 받는다. 보도자료를 못 찾으면 null. */
  async earningsRelease(cik: string, ref: { date: string; accession: string }): Promise<EarningsRelease | null> {
    const base = `${ARCHIVES_BASE}/${Number(cik)}/${ref.accession.replace(/-/g, "")}`;
    const indexRes = await this.request(`${base}/index.json`);
    if (!indexRes) return null;
    const index = (await indexRes.json()) as { directory?: { item?: { name?: string }[] } };
    const names = (index.directory?.item ?? []).map((i) => i.name ?? "");
    // 이름에 99.1 이 또렷하면 바로 쓰고, 아니면 문서 종류로 찾고, 그래도 없으면 이름이 비슷한 첨부를 쓴다.
    const doc = pickPressRelease(names, true) ?? (await this.pressReleaseByType(base, names)) ?? pickPressRelease(names);
    if (!doc) return null;
    const docRes = await this.request(`${base}/${doc}`);
    if (!docRes) return null;
    const text = htmlToText(await docRes.text());
    if (!text) return null;
    return { date: ref.date, ...releaseExcerpt(text) };
  }

  /**
   * 투자설명서에서 "요약 재무 자료" 대목을 글자로 받는다. 갓 상장한 회사는 첫 분기·연간 보고서를 내기 전까지
   * 재무제표 숫자(XBRL)가 없거나 연간 숫자가 없어서, 그동안은 이 문서가 유일한 1차 자료다.
   * 문서가 10MB 를 넘기도 하고 한 번 내면 바뀌지 않아서, 뽑은 결과(못 찾은 것도)를 캐시에 남겨 다시 받지 않는다.
   */
  async prospectusSummary(cik: string, ref: ProspectusRef): Promise<ProspectusSummary | null> {
    const path = join(this.cacheDir, `sec-prospectus-${cik}.json`);
    type Cached = { v: number; accession: string; summary: ProspectusSummary | null };
    const cached = await readJson<Partial<Cached> | null>(path, null).catch(() => null);
    if (cached && cached.v === PROSPECTUS_PARSER_VERSION && cached.accession === ref.accession && cached.summary !== undefined) {
      return cached.summary;
    }
    const res = await this.request(`${ARCHIVES_BASE}/${Number(cik)}/${ref.accession.replace(/-/g, "")}/${ref.document}`, 120_000);
    const part = res ? prospectusFinancialSummary(htmlToText(await res.text())) : null;
    const summary: ProspectusSummary | null = part ? { date: ref.date, form: ref.form, ...part } : null;
    // 캐시에 못 써도 결과는 돌려준다 (다음 실행 때 다시 받을 뿐이다).
    await writeJsonAtomic(path, { v: PROSPECTUS_PARSER_VERSION, accession: ref.accession, summary } satisfies Cached).catch(() => {});
    return summary;
  }

  /** 공시의 문서 목록(…-index-headers.html)에 적힌 문서 종류(EX-99.1)로 보도자료 파일을 찾는다. */
  private async pressReleaseByType(base: string, names: string[]): Promise<string | null> {
    const headers = names.find((n) => /-index-headers\.html?$/i.test(n));
    if (!headers) return null;
    const res = await this.request(`${base}/${headers}`);
    if (!res) return null;
    const doc = pressReleaseFromHeaders(await res.text());
    return doc && names.includes(doc) ? doc : null;
  }

  private async loadTickers(now: Date): Promise<Record<string, string>> {
    const path = join(this.cacheDir, "sec-tickers.json");
    const cached = await readJson<{ fetchedAt: number; map: Record<string, string> } | null>(path, null);
    if (cached && now.getTime() - cached.fetchedAt < TICKERS_TTL_MS) return cached.map;
    try {
      const res = await this.request(TICKERS_URL);
      if (!res) throw new Error("SEC 종목 목록을 찾지 못했어요 (HTTP 404)");
      const map = parseTickers((await res.json()) as TickersJson);
      await writeJsonAtomic(path, { fetchedAt: now.getTime(), map });
      return map;
    } catch (err) {
      if (cached) return cached.map; // 새로 받지 못하면 예전 목록이라도 쓴다.
      throw err;
    }
  }

  /** 404 면 null, 그 밖의 실패는 이유를 담아 던진다. */
  private async request(url: string, timeoutMs = 30_000): Promise<Response | null> {
    const wait = this.lastAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await this.sleepImpl(wait);
    this.lastAt = Date.now();
    const res = await this.fetchImpl(url, {
      headers: { "User-Agent": this.userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return null;
    if (res.status === 403) {
      // 2026-12 확인: SEC 는 naver.com 메일이 들어간 연락처를 막고, gmail 은 받는다.
      throw new Error(
        /@naver\.com\b/i.test(this.userAgent)
          ? "SEC 가 요청을 거절했어요 (HTTP 403). SEC 는 네이버 메일 주소를 받아 주지 않아요. .env 의 SEC_USER_AGENT 이메일을 gmail 같은 다른 주소로 바꿔 주세요"
          : "SEC 가 요청을 거절했어요 (HTTP 403). .env 의 SEC_USER_AGENT 에 영문 이름과 이메일을 적었는지 확인하고, 그래도 안 되면 이메일을 gmail 같은 다른 주소로 바꿔 보세요",
      );
    }
    if (res.status === 429) throw new Error("SEC 요청 한도를 넘었어요 (HTTP 429). 다음 실행 때 다시 받아요");
    if (!res.ok) throw new Error(`SEC 요청 실패 (HTTP ${res.status})`);
    return res;
  }
}

// ── 종목 목록 ───────────────────────────────────────────

type TickersJson = Record<string, { cik_str?: number | string; ticker?: string }>;

export function parseTickers(body: TickersJson): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of Object.values(body)) {
    if (!row?.ticker || row.cik_str === undefined) continue;
    const ticker = row.ticker.toUpperCase();
    map[ticker] ??= String(row.cik_str).padStart(10, "0");
  }
  return map;
}

// ── 공시 목록 ───────────────────────────────────────────

interface SubmissionsJson {
  name?: string;
  sic?: string | number | null;
  sicDescription?: string | null;
  filings?: {
    recent?: {
      accessionNumber?: string[];
      filingDate?: string[];
      form?: string[];
      items?: string[];
      primaryDocument?: string[];
    };
  };
}

/** 판단에 의미 있는 공시만 남긴다. 내부자 거래 보고(Form 4)·채권 발행 같은 잦은 공시는 뺀다. */
const FORM_LABELS: Record<string, string> = {
  "10-K": "연간 보고서",
  "10-K/A": "연간 보고서 정정",
  "10-Q": "분기 보고서",
  "10-Q/A": "분기 보고서 정정",
  "8-K": "수시 공시",
  "8-K/A": "수시 공시 정정",
  "20-F": "외국 기업 연간 보고서",
  "20-F/A": "외국 기업 연간 보고서 정정",
  "40-F": "캐나다 기업 연간 보고서",
  "6-K": "외국 기업 수시 공시",
  "NT 10-K": "연간 보고서 제출 지연 통지",
  "NT 10-Q": "분기 보고서 제출 지연 통지",
  "NT 20-F": "연간 보고서 제출 지연 통지",
  "S-1": "증권 신고서 (신규 발행)",
  "S-3": "증권 일괄 신고서 (추가 발행 가능)",
  "F-1": "외국 기업 증권 신고서",
  "F-3": "외국 기업 증권 일괄 신고서",
  "424B4": "증권 발행 확정 설명서",
  "424B5": "증권 발행 설명서 (주식 또는 채권)",
  "DEF 14A": "주주총회 안건 안내",
  "SC 13D": "5% 이상 지분 취득 (경영 참여 목적)",
  "SC 13D/A": "5% 이상 지분 변동 (경영 참여 목적)",
  "SCHEDULE 13D": "5% 이상 지분 취득 (경영 참여 목적)",
  "SCHEDULE 13D/A": "5% 이상 지분 변동 (경영 참여 목적)",
  "25-NSE": "증권 상장 폐지 통지 (채권 등 일부 증권일 수 있어요)",
  "25": "증권 상장 폐지 신청 (채권 등 일부 증권일 수 있어요)",
};

/** 8-K 항목 번호. 9.01(첨부 서류)은 거의 모든 8-K 에 붙어서 뺐다. */
const ITEM_LABELS: Record<string, string> = {
  "1.01": "중요 계약 체결",
  "1.02": "중요 계약 해지",
  "1.03": "파산·법정관리",
  "1.05": "중대한 사이버 보안 사고",
  "2.01": "자산 인수·처분 완료",
  "2.02": "실적 발표",
  "2.03": "채무 발생 (차입·사채 등)",
  "2.04": "채무 조기 상환 사유 발생",
  "2.05": "구조조정 비용 발생",
  "2.06": "중대한 자산 손상",
  "3.01": "상장 유지 요건 미달·상장 폐지 통지",
  "3.02": "미등록 주식 발행 (사모)",
  "3.03": "주주 권리 변경",
  "4.01": "외부 감사인 교체",
  "4.02": "과거 재무제표 신뢰 불가 (정정 예정)",
  "5.01": "경영권 변경",
  "5.02": "임원·이사 변경 또는 보상 계약",
  "5.03": "정관 또는 회계연도 변경",
  "5.07": "주주총회 결과",
  "7.01": "투자자 대상 자료 공개",
  "8.01": "기타 중요 사항",
};

export function parseSubmissions(
  body: SubmissionsJson,
  cik: string,
  now: Date,
  lookbackDays: number,
  limit: number,
): SecCompany {
  const r = body.filings?.recent ?? {};
  const forms = r.form ?? [];
  const cutoff = isoDate(new Date(now.getTime() - lookbackDays * DAY_MS));
  const filings: SecFiling[] = [];
  let earningsRelease: SecCompany["earningsRelease"] = null;
  let prospectus: ProspectusRef | null = null;
  for (let i = 0; i < forms.length; i++) {
    const form = forms[i] ?? "";
    const date = r.filingDate?.[i] ?? "";
    if (!date) continue;
    // 투자설명서는 조회 기간보다 오래됐어도 찾아 둔다 (상장한 뒤 첫 연간 보고서가 나올 때까지 쓴다).
    const document = r.primaryDocument?.[i];
    const acc = r.accessionNumber?.[i];
    if (PROSPECTUS_FORMS.includes(form) && acc && document && /\.html?$/i.test(document) && betterProspectus(prospectus, form, date)) {
      prospectus = { date, form, accession: acc, document };
    }
    if (date < cutoff) continue;
    const items = (r.items?.[i] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const accession = r.accessionNumber?.[i];
    if (form === "8-K" && items.includes("2.02") && accession && (!earningsRelease || date > earningsRelease.date)) {
      earningsRelease = { date, accession };
    }
    const label = FORM_LABELS[form];
    if (!label) continue;
    const details = items.map((it) => ITEM_LABELS[it]).filter((x): x is string => Boolean(x));
    filings.push({ date, form, what: details.length > 0 ? `${label}: ${details.join(", ")}` : label });
  }
  filings.sort((a, b) => b.date.localeCompare(a.date));
  return {
    cik,
    name: body.name ?? "",
    industry: body.sicDescription || null,
    sic: parseSic(body.sic),
    filings: filings.slice(0, Math.max(0, limit)),
    earningsRelease,
    prospectus,
  };
}

/** 확정 투자설명서 양식 (앞에 있을수록 먼저 고른다). 424B4·424B1 은 공모가가 정해진 최종본이다. */
const PROSPECTUS_FORMS = ["424B4", "424B1"];

function betterProspectus(current: ProspectusRef | null, form: string, date: string): boolean {
  if (!current) return true;
  const rank = (f: string) => PROSPECTUS_FORMS.indexOf(f);
  // 가장 최근 것을 쓴다. 상장한 지 1년이 안 된 회사가 추가 공모를 하면 더 새로운 숫자가 실린 설명서를 다시 낸다.
  return date > current.date || (date === current.date && rank(form) < rank(current.form));
}

/** SIC 코드는 4자리 숫자다. 비었거나 숫자가 아니면 null. */
function parseSic(raw: string | number | null | undefined): string | null {
  const s = raw === null || raw === undefined ? "" : String(raw).trim();
  return /^\d{1,4}$/.test(s) ? s.padStart(4, "0") : null;
}

// ── 실적 발표문 ─────────────────────────────────────────

/**
 * 공시에 들어 있는 파일 중 보도자료(첨부 99.1)를 이름으로 고른다.
 * exactOnly 면 이름에 99.1 이 또렷한 파일만 받고, 아니면 99 번대 첨부 아무거나도 받는다.
 */
export function pickPressRelease(names: string[], exactOnly = false): string | null {
  const docs = names.filter((n) => /\.(htm|html|txt)$/i.test(n) && !/index/i.test(n));
  const exact = docs.find((n) => /(ex|exhibit)[-_]?99[-_.]?0?1(?!\d)/i.test(n)) ?? null;
  if (exact || exactOnly) return exact;
  return docs.find((n) => /(ex|exhibit)[-_]?99/i.test(n)) ?? null;
}

/**
 * 공시의 문서 목록(…-index-headers.html)에서 보도자료 파일 이름을 찾는다.
 * 회사가 파일 이름을 "q326earningsrelease.htm" 처럼 지으면 이름만으로는 알 수 없어서, 문서 종류(EX-99.1)를 본다.
 * 목록은 <DOCUMENT> 묶음마다 <TYPE>·<FILENAME> 줄이 있고, 꺾쇠가 &lt; &gt; 로 적혀 있기도 하다.
 */
export function pressReleaseFromHeaders(text: string): string | null {
  const docs: { type: string; file: string }[] = [];
  for (const block of text.split(/(?:&lt;|<)DOCUMENT(?:&gt;|>)/i).slice(1)) {
    const type = /(?:&lt;|<)TYPE(?:&gt;|>)[ \t]*([^\s<&]+)/i.exec(block)?.[1];
    const file = /(?:&lt;|<)FILENAME(?:&gt;|>)[ \t]*([^\s<&]+)/i.exec(block)?.[1];
    if (type && file && /\.(htm|html|txt)$/i.test(file)) docs.push({ type: type.toUpperCase(), file });
  }
  return (docs.find((d) => /^EX-99\.0?1$/.test(d.type)) ?? docs.find((d) => d.type.startsWith("EX-99")))?.file ?? null;
}

/**
 * 투자설명서 글에서 "요약 재무 자료" 대목을 찾아 자른다. 못 찾으면 null.
 * 제목은 "Summary Consolidated Financial and Other Data", "Summary Historical Consolidated Financial and Operating Data",
 * "Selected Consolidated Financial Data" 처럼 회사마다 조금씩 다르다 (2026-12 에 실제 424B4 두 건으로 확인).
 * 같은 글귀가 목차(뒤에 쪽 번호)나 다른 대목의 인용(따옴표 안)에도 나와서, 그런 자리는 건너뛴다.
 * 대목은 다음 큰 제목인 "Risk Factors" 앞에서 끊고, 그 제목이 안 보이면 정해 둔 길이에서 끊는다.
 */
export function prospectusFinancialSummary(text: string): { excerpt: string; truncated: boolean } | null {
  const headings = [
    /Summary (?:Historical )?(?:Consolidated |Combined )?(?:and Combined )?(?:Financial|Operating)(?: and (?:Other|Operating))? (?:Data|Information)/g,
    /Selected (?:Historical )?(?:Consolidated |Combined )?Financial (?:and (?:Other|Operating) )?(?:Data|Information)/g,
  ];
  const quote = /["“”‘’']/;
  for (const heading of headings) {
    for (const m of text.matchAll(heading)) {
      const at = m.index ?? 0;
      const end = at + m[0].length;
      const before = text.slice(Math.max(0, at - 2), at);
      const after = text.slice(end, end + 24);
      if (quote.test(before) || /^\s*[,.;:)"“”‘’']/.test(after)) continue; // 인용
      if (/^[\s.·…]*\d/.test(after)) continue; // 목차 (제목 뒤에 쪽 번호)
      const rest = text.slice(at, at + PROSPECTUS_MAX_CHARS);
      // 대목 안에 표가 있어야 한다 (제목만 있고 "뒤에서 보라"는 안내뿐인 문서는 쓸모가 없다).
      if (!/\d{1,3}(?:,\d{3})+|\$\s?\d/.test(rest)) continue;
      const next = [...rest.matchAll(/\b(?:Risk Factors|RISK FACTORS) (?=[A-Z])/g)].find(
        (r) => (r.index ?? 0) >= 2_000 && !quote.test(rest[(r.index ?? 0) - 1] ?? ""),
      );
      const cut = next?.index ?? rest.length;
      // 쪽이 넘어가는 자리마다 끼어 있는 "27 Table of Contents" 는 지운다.
      const excerpt = rest
        .slice(0, cut)
        .replace(/\s\d{1,3} Table of Contents(?=\s|$)/g, "")
        .trim();
      return { excerpt, truncated: next === undefined && at + PROSPECTUS_MAX_CHARS < text.length };
    }
  }
  return null;
}

/**
 * 보도자료에서 넘길 대목을 고른다.
 * 기본은 앞부분(핵심 숫자·경영진 코멘트)이다. 전망(outlook·guidance)을 다룬 대목이 그 뒤에 따로 있으면
 * (주주 서한처럼 긴 자료) 그 대목을 덧붙인다. 건너뛴 자리는 "…(중략)…" 으로 표시한다.
 */
export function releaseExcerpt(text: string): { excerpt: string; truncated: boolean } {
  if (text.length <= RELEASE_MAX_CHARS) return { excerpt: text, truncated: false };
  const at = outlookStart(text);
  const from = at === null ? 0 : Math.max(0, at - 200);
  const to = Math.min(text.length, from + RELEASE_OUTLOOK_CHARS);
  // 전망 대목이 없거나 앞부분 안에 다 들어오면 앞에서부터 한 번에 자른다.
  if (at === null || to <= RELEASE_MAX_CHARS) return { excerpt: text.slice(0, RELEASE_MAX_CHARS), truncated: true };
  // 앞부분과 겹치면 끊지 않고 전망 대목 끝까지 넘기고, 떨어져 있으면 사이를 건너뛰고 덧붙인다.
  if (from <= RELEASE_MAX_CHARS) return { excerpt: text.slice(0, to), truncated: to < text.length };
  return { excerpt: text.slice(0, RELEASE_MAX_CHARS) + " …(중략)… " + text.slice(from, to), truncated: true };
}

/**
 * 전망을 다룬 대목이 시작되는 자리: outlook·guidance 라는 말이 6,000자 안에 두 번 이상 나오는 첫 곳.
 * 한 번 스치듯 나온 말("…business outlook, in a live webcast")과
 * 면책 문구("forward-looking statements …") 바로 옆에 나온 말은 세지 않는다.
 */
function outlookStart(text: string): number | null {
  const disclaimers = [...text.matchAll(/forward[-\s]looking/gi)].map((m) => m.index ?? 0);
  const marks = [...text.matchAll(/\b(?:outlook|guidance)\b/gi)]
    .map((m) => m.index ?? 0)
    .filter((i) => !disclaimers.some((d) => Math.abs(d - i) < 300));
  for (let n = 0; n + 1 < marks.length; n++) {
    if (marks[n + 1]! < marks[n]! + RELEASE_OUTLOOK_CHARS) return marks[n]!;
  }
  return null;
}

/** HTML 보도자료를 글자만 남긴다. 표는 "|" 로 칸을 나눈다. */
export function htmlToText(html: string): string {
  const text = stripHtml(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/t[dh]\s*>/gi, " | ")
      .replace(/<\/(p|div|tr|li|h[1-6]|table)\s*>|<br\s*\/?>/gi, " "),
  );
  return text
    .replace(/\|(\s*\|)+/g, "|")
    .replace(/\$\s*\|\s*/g, "$")
    .replace(/\(\s*\|\s*/g, "(")
    .replace(/\s+/g, " ")
    .trim();
}

// ── 재무제표 숫자 (XBRL companyfacts) ───────────────────

interface XbrlFact {
  start?: string;
  end: string;
  val: number;
  frame?: string;
  /** 이 숫자가 담긴 공시의 제출일. 같은 기간이 여러 번 공시되면 나중 것이 정정된 값이다 */
  filed?: string;
  /** 공시 양식 (10-K, 10-Q, 20-F, DEF 14A 등) */
  form?: string;
}
type TaxonomyFacts = Record<string, { units?: Record<string, XbrlFact[]> }>;
interface CompanyFactsJson {
  facts?: Record<string, TaxonomyFacts>;
}

type Taxonomy = "us-gaap" | "ifrs-full";
type Kind = "money" | "perShare" | "shares";

interface FieldSpec {
  key: string;
  kind: Kind;
  /** 재무상태표처럼 한 시점의 값 */
  instant?: boolean;
  /** 현금흐름표 항목은 분기 보고서에 누적(6개월·9개월)으로만 나와서 연간만 쓴다. */
  annualOnly?: boolean;
  /** 4분기는 보통 따로 보고되지 않아서 연간 − 1~3분기로 계산한다 (더해지는 금액 항목만). */
  deriveQ4?: boolean;
  concepts: Record<Taxonomy, string[]>;
  /**
   * 장기 재무(long)에서만 concepts 뒤에 이어 보는 계정. 짧은 표는 예전과 똑같이 concepts 만 쓴다.
   * "A+B" 는 A 에 B 를 더한 값이다 (B 가 없는 해는 A 만).
   */
  longExtra?: Partial<Record<Taxonomy, string[]>>;
}

const FIELDS: FieldSpec[] = [
  {
    key: "revenue",
    kind: "money",
    deriveQ4: true,
    concepts: {
      "us-gaap": [
        "Revenues",
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
        "SalesRevenueNet",
        "RevenuesNetOfInterestExpense",
      ],
      "ifrs-full": ["Revenue", "RevenueFromContractsWithCustomers"],
    },
  },
  { key: "gross_profit", kind: "money", deriveQ4: true, concepts: { "us-gaap": ["GrossProfit"], "ifrs-full": ["GrossProfit"] } },
  {
    key: "operating_income",
    kind: "money",
    deriveQ4: true,
    concepts: { "us-gaap": ["OperatingIncomeLoss"], "ifrs-full": ["ProfitLossFromOperatingActivities"] },
  },
  {
    key: "net_income",
    kind: "money",
    deriveQ4: true,
    concepts: {
      "us-gaap": ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
      "ifrs-full": ["ProfitLossAttributableToOwnersOfParent", "ProfitLoss"],
    },
  },
  {
    key: "eps_diluted",
    kind: "perShare",
    concepts: {
      "us-gaap": ["EarningsPerShareDiluted", "EarningsPerShareBasicAndDiluted"],
      "ifrs-full": ["DilutedEarningsLossPerShare", "BasicAndDilutedEarningsLossPerShare"],
    },
  },
  {
    key: "diluted_shares",
    kind: "shares",
    concepts: { "us-gaap": ["WeightedAverageNumberOfDilutedSharesOutstanding"], "ifrs-full": ["AdjustedWeightedAverageShares"] },
    // 적자인 해에 기본·희석을 한 줄로 적거나(예: TSLA 2012~2016) 기본 주식 수만 적는 회사가 있다 (us-gaap 계정 이름의 Share 는 원래 단수다).
    longExtra: {
      "us-gaap": ["WeightedAverageNumberOfShareOutstandingBasicAndDiluted", "WeightedAverageNumberOfSharesOutstandingBasic"],
      "ifrs-full": ["WeightedAverageShares"],
    },
  },
  {
    key: "operating_cash_flow",
    kind: "money",
    annualOnly: true,
    concepts: {
      "us-gaap": ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
      "ifrs-full": ["CashFlowsFromUsedInOperatingActivities"],
    },
  },
  {
    key: "capex",
    kind: "money",
    annualOnly: true,
    concepts: {
      "us-gaap": ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"],
      "ifrs-full": ["PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"],
    },
    // 2026-12 확인: HOOD 는 설비 투자를 PaymentsToAcquireOtherProductiveAssets 로 적는다.
    longExtra: { "us-gaap": ["PaymentsToAcquireOtherProductiveAssets"] },
  },
  {
    key: "cash",
    kind: "money",
    instant: true,
    concepts: {
      "us-gaap": ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"],
      "ifrs-full": ["CashAndCashEquivalents"],
    },
  },
  {
    key: "short_term_investments",
    kind: "money",
    instant: true,
    concepts: {
      // 뒤의 셋은 회사마다 다른 이름이다 (2026-12 확인: NVDA 는 FY2026 부터 DebtSecuritiesCurrent,
      // NKE 는 DebtSecuritiesAvailableForSale…Current, 2018년 이전 AAPL·MSFT·GOOGL 은 AvailableForSaleSecuritiesCurrent).
      "us-gaap": [
        "MarketableSecuritiesCurrent",
        "ShortTermInvestments",
        "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
        "DebtSecuritiesCurrent",
        "DebtSecuritiesAvailableForSaleExcludingAccruedInterestCurrent",
        "AvailableForSaleSecuritiesCurrent",
      ],
      "ifrs-full": ["CurrentInvestments"],
    },
  },
  { key: "total_assets", kind: "money", instant: true, concepts: { "us-gaap": ["Assets"], "ifrs-full": ["Assets"] } },
  { key: "total_liabilities", kind: "money", instant: true, concepts: { "us-gaap": ["Liabilities"], "ifrs-full": ["Liabilities"] } },
  {
    key: "equity",
    kind: "money",
    instant: true,
    concepts: {
      "us-gaap": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
      "ifrs-full": ["EquityAttributableToOwnersOfParent", "Equity"],
    },
  },
  {
    key: "long_term_debt",
    kind: "money",
    instant: true,
    concepts: {
      "us-gaap": ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations"],
      "ifrs-full": ["NoncurrentPortionOfNoncurrentBorrowings", "LongtermBorrowings"],
    },
    // 2026-12 확인: JPM(…IncludingCurrentMaturities), O(NotesPayable), BABA(SeniorLongTermNotes), HOOD(ConvertibleDebtNoncurrent),
    // NU(Borrowings), TSM(NoncurrentPortionOfNoncurrentBondsIssued) 는 위 계정을 쓰지 않는다.
    longExtra: {
      "us-gaap": [
        "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
        "DebtLongtermAndShorttermCombinedAmount",
        "LongTermNotesPayable",
        "SeniorLongTermNotes",
        "NotesPayable",
        "ConvertibleDebtNoncurrent",
      ],
      "ifrs-full": ["Borrowings", "NoncurrentPortionOfNoncurrentBondsIssued"],
    },
  },
];

/**
 * 장기 재무(long)에만 넣는 항목. 짧은 표와 회계 기준·통화 고르기에는 쓰지 않는다.
 * 계정 이름은 2026-12 에 실제 공시(INTC·HOOD·RBLX·BRK.B 와 MSFT·AAPL·NVDA·TSM·SPOT·NVO·NU 등)로 확인했다.
 */
const LONG_FIELDS: FieldSpec[] = [
  {
    // 매출총이익을 따로 적지 않는 회사(GOOGL·AMZN·RBLX 등)에서 매출 − 매출원가로 계산할 때 쓴다.
    key: "cost_of_revenue",
    kind: "money",
    concepts: { "us-gaap": ["CostOfRevenue", "CostOfGoodsAndServicesSold"], "ifrs-full": ["CostOfSales"] },
  },
  {
    key: "interest_expense",
    kind: "money",
    concepts: {
      "us-gaap": ["InterestExpense", "InterestExpenseNonoperating", "InterestExpenseDebt", "InterestAndDebtExpense", "InterestExpenseBorrowings"],
      "ifrs-full": ["InterestExpense", "FinanceCosts"],
    },
  },
  {
    key: "rnd",
    kind: "money",
    concepts: {
      "us-gaap": ["ResearchAndDevelopmentExpense", "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost"],
      "ifrs-full": ["ResearchAndDevelopmentExpense"],
    },
  },
  {
    key: "pretax_income",
    kind: "money",
    concepts: {
      "us-gaap": [
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
      ],
      "ifrs-full": ["ProfitLossBeforeTax"],
    },
  },
  {
    key: "income_tax",
    kind: "money",
    concepts: { "us-gaap": ["IncomeTaxExpenseBenefit"], "ifrs-full": ["IncomeTaxExpenseContinuingOperations"] },
  },
  {
    // 감가상각과 무형자산 상각을 따로 적는 회사(INTC, TSM 등)는 둘을 더한다.
    key: "depreciation_amortization",
    kind: "money",
    concepts: {
      "us-gaap": [
        "DepreciationDepletionAndAmortization",
        "DepreciationAndAmortization",
        "DepreciationAmortizationAndAccretionNet",
        "Depreciation+AmortizationOfIntangibleAssets",
      ],
      "ifrs-full": [
        "DepreciationAndAmortisationExpense",
        "AdjustmentsForDepreciationAndAmortisationExpense",
        "DepreciationAmortisationAndImpairmentLossReversalOfImpairmentLossRecognisedInProfitOrLoss",
        "DepreciationExpense+AmortisationExpense",
        "AdjustmentsForDepreciationExpense+AdjustmentsForAmortisationExpense",
      ],
    },
  },
  {
    key: "stock_comp",
    kind: "money",
    concepts: {
      "us-gaap": ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
      "ifrs-full": ["AdjustmentsForSharebasedPayments", "ExpenseFromSharebasedPaymentTransactionsWithEmployees"],
    },
  },
  {
    key: "buybacks",
    kind: "money",
    concepts: {
      "us-gaap": ["PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity"],
      "ifrs-full": ["PaymentsToAcquireOrRedeemEntitysShares"],
    },
  },
  {
    key: "dividends_paid",
    kind: "money",
    concepts: {
      "us-gaap": ["PaymentsOfDividends", "PaymentsOfDividendsCommonStock", "PaymentsOfOrdinaryDividends"],
      "ifrs-full": [
        "DividendsPaidClassifiedAsFinancingActivities",
        "DividendsPaid",
        "DividendsPaidToEquityHoldersOfParentClassifiedAsFinancingActivities",
        "DividendsPaidOrdinaryShares",
      ],
    },
  },
  { key: "current_assets", kind: "money", instant: true, concepts: { "us-gaap": ["AssetsCurrent"], "ifrs-full": ["CurrentAssets"] } },
  {
    key: "current_liabilities",
    kind: "money",
    instant: true,
    concepts: { "us-gaap": ["LiabilitiesCurrent"], "ifrs-full": ["CurrentLiabilities"] },
  },
  {
    key: "retained_earnings",
    kind: "money",
    instant: true,
    concepts: { "us-gaap": ["RetainedEarningsAccumulatedDeficit"], "ifrs-full": ["RetainedEarnings"] },
  },
  {
    // 비지배 지분까지 포함한 자본. 부채 총계를 적지 않는 회사(INTC·AMZN·DIS·WMT)에서 자산 − 자본으로 부채를 구할 때 쓴다.
    key: "total_equity",
    kind: "money",
    instant: true,
    concepts: {
      "us-gaap": ["StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
      "ifrs-full": ["Equity"],
    },
  },
  {
    // 재무상태표 날짜의 발행 주식 수. 없으면 표지에 적힌 주식 수(dei)로 채운다.
    key: "shares_outstanding",
    kind: "shares",
    instant: true,
    concepts: { "us-gaap": ["CommonStockSharesOutstanding"], "ifrs-full": ["NumberOfSharesOutstanding"] },
  },
];

// SEC 는 각 숫자에 달력 기준 기간(frame)을 붙여준다: CY2025Q3(분기), CY2025(연간), CY2025Q3I(분기 말 시점).
const QUARTER = /^CY\d{4}Q[1-4]$/;
const YEAR = /^CY\d{4}$/;
const INSTANT = /^CY\d{4}Q[1-4]I$/;
const DERIVED_NOTE = "4분기는 따로 보고되지 않아 연간에서 1~3분기를 빼서 계산했어요";

interface Point {
  frame: string;
  start?: string;
  end: string;
  val: number;
  derived?: boolean;
}

export function extractFinancials(
  body: CompanyFactsJson,
  opts: { quarters?: number; years?: number } = {},
): SecFinancials | null {
  const facts = body.facts ?? {};
  const taxonomy = pickTaxonomy(facts);
  if (!taxonomy) return null;
  const tf = facts[taxonomy]!;
  const currency = pickCurrency(tf, taxonomy);
  if (!currency) return null;

  const seriesOf = (field: FieldSpec, pattern: RegExp) => series(tf, field, taxonomy, currency, pattern);
  const duration = FIELDS.filter((f) => !f.instant);

  const quarterly = toRows(
    duration
      .filter((f) => !f.annualOnly)
      .map((field) => {
        const quarters = seriesOf(field, QUARTER);
        if (field.deriveQ4) deriveLastQuarters(quarters, seriesOf(field, YEAR));
        return { field, points: quarters };
      }),
  ).slice(0, opts.quarters ?? 5);

  const annual = toRows(duration.map((field) => ({ field, points: seriesOf(field, YEAR) }))).slice(0, opts.years ?? 3);

  const instants = toRowsWithFrame(FIELDS.filter((f) => f.instant).map((field) => ({ field, points: seriesOf(field, INSTANT) })));
  const balance: FinRow[] = [];
  const latest = instants[0];
  if (latest) {
    balance.push(latest.row);
    const yearAgo = `CY${Number(latest.frame.slice(2, 6)) - 1}${latest.frame.slice(6)}`;
    const prev = instants.find((x) => x.frame === yearAgo);
    if (prev) balance.push(prev.row);
  }

  if (quarterly.length === 0 && annual.length === 0 && balance.length === 0) return null;
  const long = extractLong(facts, taxonomy, currency, balance[0] ?? null);
  return { taxonomy, currency, quarterly, annual, balance, long };
}

/** 최근 자료가 있는 회계 기준을 고른다 (미국 기업은 us-gaap, 일부 외국 기업은 ifrs-full). */
function pickTaxonomy(facts: Record<string, TaxonomyFacts>): Taxonomy | null {
  let best: Taxonomy | null = null;
  let bestEnd = "";
  for (const taxonomy of ["us-gaap", "ifrs-full"] as const) {
    const tf = facts[taxonomy];
    if (!tf) continue;
    for (const field of FIELDS) {
      for (const name of field.concepts[taxonomy]) {
        for (const list of Object.values(tf[name]?.units ?? {})) {
          for (const f of list) {
            if (f.frame && f.end > bestEnd) {
              bestEnd = f.end;
              best = taxonomy;
            }
          }
        }
      }
    }
  }
  return best;
}

/** 금액 단위 통화: USD 가 있으면 USD, 없으면 가장 많이 쓰인 통화 */
function pickCurrency(tf: TaxonomyFacts, taxonomy: Taxonomy): string | null {
  const counts = new Map<string, number>();
  for (const field of FIELDS.filter((f) => f.kind === "money")) {
    for (const name of field.concepts[taxonomy]) {
      for (const [unit, list] of Object.entries(tf[name]?.units ?? {})) {
        if (/^[A-Z]{3}$/.test(unit)) counts.set(unit, (counts.get(unit) ?? 0) + list.length);
      }
    }
  }
  if (counts.has("USD")) return "USD";
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * 한 항목의 기간별 값. 회사가 쓰는 계정 이름이 해마다 바뀔 수 있어서(예: Revenues → RevenueFromContract…),
 * 최근까지 쓰인 계정을 먼저 보고 빈 기간을 다른 계정으로 채운다.
 */
function series(tf: TaxonomyFacts, field: FieldSpec, taxonomy: Taxonomy, currency: string, pattern: RegExp): Map<string, Point> {
  const unit = field.kind === "money" ? currency : field.kind === "perShare" ? `${currency}/shares` : "shares";
  const candidates = field.concepts[taxonomy]
    .map((name, priority) => {
      const pts = (tf[name]?.units?.[unit] ?? []).filter(
        (f) => typeof f.frame === "string" && pattern.test(f.frame) && typeof f.val === "number" && Number.isFinite(f.val),
      );
      const latest = pts.reduce((m, f) => (f.end > m ? f.end : m), "");
      return { priority, pts, latest };
    })
    .filter((c) => c.pts.length > 0)
    .sort((a, b) => b.latest.localeCompare(a.latest) || a.priority - b.priority);
  const out = new Map<string, Point>();
  for (const c of candidates) {
    for (const f of c.pts) {
      if (!out.has(f.frame!)) out.set(f.frame!, { frame: f.frame!, start: f.start, end: f.end, val: f.val });
    }
  }
  return out;
}

/** 연간 값에서 같은 회계연도의 1~3분기를 빼서 빠진 4분기를 채운다. */
function deriveLastQuarters(quarters: Map<string, Point>, years: Map<string, Point>): void {
  for (const y of years.values()) {
    if (!y.start) continue;
    const inside = [...quarters.values()]
      .filter((q) => !q.derived && q.start && q.start >= y.start! && q.end <= y.end)
      .sort((a, b) => a.end.localeCompare(b.end));
    if (inside.length !== 3) continue;
    const [q1, , q3] = inside as [Point, Point, Point];
    if (daysBetween(y.start, q1.start!) > 7) continue; // 1분기가 회계연도 첫날에 시작해야 한다
    const gap = daysBetween(q3.end, y.end);
    if (gap < 75 || gap > 105) continue; // 빠진 기간이 마지막 한 분기여야 한다
    const start = addDays(q3.end, 1);
    const frame = calendarQuarter(start, y.end);
    if (quarters.has(frame)) continue;
    const val = y.val - inside.reduce((a, q) => a + q.val, 0);
    quarters.set(frame, { frame, start, end: y.end, val, derived: true });
  }
}

function toRowsWithFrame(cols: { field: FieldSpec; points: Map<string, Point> }[]): { frame: string; row: FinRow }[] {
  const rows = new Map<string, FinRow>();
  for (const { field, points } of cols) {
    for (const p of points.values()) {
      let row = rows.get(p.frame);
      if (!row) {
        row = { period: p.frame.replace(/^CY/, "").replace(/I$/, ""), end: p.end };
        rows.set(p.frame, row);
      }
      row[field.key] = scale(field.kind, p.val);
      if (p.derived) row.note = DERIVED_NOTE;
    }
  }
  return [...rows.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([frame, row]) => ({ frame, row }));
}

function toRows(cols: { field: FieldSpec; points: Map<string, Point> }[]): FinRow[] {
  return toRowsWithFrame(cols).map((x) => x.row);
}

function scale(kind: Kind, val: number): number {
  if (kind === "perShare") return roundTo(val, 2);
  return roundTo(val / 1e6, 1); // 금액·주식 수 → 백만 단위
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS;
}

function addDays(day: string, n: number): string {
  return isoDate(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
}

/** 기간의 한가운데가 속한 달력 분기 (SEC 가 frame 을 붙이는 방식과 같다) */
function calendarQuarter(start: string, end: string): string {
  const mid = new Date((Date.parse(`${start}T00:00:00Z`) + Date.parse(`${end}T00:00:00Z`)) / 2);
  return `CY${mid.getUTCFullYear()}Q${Math.floor(mid.getUTCMonth() / 3) + 1}`;
}

// ── 장기 재무 (회사 회계연도 기준, 최대 12년) ───────────
//
// 짧은 표는 SEC 가 붙여 준 달력 기준 기간(frame)만 쓰지만, 여기서는 회계연도 날짜로 직접 맞춘다.
// frame 은 한 계정·한 달력 기간에 숫자 하나에만 붙어서, 52·53주 결산 회사는 두 회계연도가 같은 달력 연도로
// 분류되면 앞선 해의 frame 이 통째로 빠진다 (2026-12 확인: LRCX 2019·2024 회계연도, STX 2017·2023 회계연도).

const LONG_YEARS = 12;
/** 회계연도 한 해의 길이 (52·53주 결산 포함) */
const YEAR_MIN_DAYS = 335;
const YEAR_MAX_DAYS = 395;
/** 같은 날짜로 보는 오차. 52·53주 결산은 기간 말일이 해마다 며칠씩 달라진다 */
const NEAR_DAYS = 7;
/** 최근 12개월(TTM)에 넣는 항목 */
const TTM_KEYS = ["revenue", "gross_profit", "operating_income", "net_income", "eps_diluted"];
/** 같은 기간의 주식 수가 이만큼 넘게 달라져 다시 공시되면 주식 분할로 본다 (그보다 작으면 정정·회계 변경) */
const SPLIT_MIN_RATIO = 1.2;
/** 이보다 큰 배수는 분할이 아니라 공시 오류(단위 착오 등)로 보고 무시한다 (2026-12 확인: NU 는 같은 해 주식 수가 4,790배·25,368배로 다시 적혔다) */
const SPLIT_MAX_RATIO = 100;
const SPLIT_NOTE = "주식 분할을 반영해 주식 수와 주당순이익을 지금 기준으로 맞췄어요";
const TTM_EPS_NOTE = "eps_diluted 는 연간 + 올해 누적 − 작년 같은 기간으로 구한 근사값이에요";

interface FiscalYear {
  start: string;
  end: string;
}

/** 한 항목을 읽어 올 계정 하나. "A+B" 면 lists 가 둘이다. */
interface Source {
  lists: XbrlFact[][];
  /** 이 계정으로 보고된 가장 최근 기간 말일 */
  latest: string;
  priority: number;
}

/** 주식 분할 한 번. cutoff 전에 제출된 숫자는 분할 전 기준이라 주식 수에 factor 를 곱한다. */
interface SplitEvent {
  cutoff: string;
  factor: number;
}

function extractLong(
  facts: Record<string, TaxonomyFacts>,
  taxonomy: Taxonomy,
  currency: string,
  latestBalance: FinRow | null,
): SecLongHistory {
  const tf = facts[taxonomy] ?? {};
  const all = [...FIELDS, ...LONG_FIELDS];
  const sourcesOf = (field: FieldSpec, pick: (f: XbrlFact) => boolean) => sources(tf, field, taxonomy, currency, pick);
  // 주식 분할은 가중평균 주식 수(기간)와 발행 주식 수(시점)가 나중 공시에서 다시 적힌 흔적으로 찾는다.
  const shareLists = all
    .filter((f) => f.kind === "shares")
    .flatMap((field) => sourcesOf(field, field.instant ? isInstant : isDuration).map((s) => s.lists[0] ?? []));
  const splits = detectSplits(shareLists);
  const years = fiscalYears(tf, taxonomy, currency).slice(0, LONG_YEARS);

  // 손익·현금흐름: 회계연도마다 가장 나중에 제출된(정정이 반영된) 숫자를 쓴다.
  const annualSources = all.filter((f) => !f.instant).map((field) => ({ field, list: sourcesOf(field, isAnnual) }));
  const annual = years.map((fy) => {
    const row: FinRow = { period: fiscalLabel(fy.end), end: fy.end };
    let adjusted = 1;
    for (const { field, list } of annualSources) {
      for (const src of list) {
        const hit = annualValue(src, fy);
        if (!hit || (field.kind === "shares" && !(hit.val > 0))) continue;
        const k = field.kind === "money" ? 1 : splitFactor(hit.filed, splits);
        row[field.key] = field.kind === "perShare" ? roundTo(hit.val / k, k === 1 ? 2 : 4) : scale(field.kind, hit.val * k);
        if (k !== 1) adjusted = k;
        break;
      }
    }
    if (adjusted !== 1) {
      row.split_factor = roundTo(adjusted, 4);
      row.note = SPLIT_NOTE;
    }
    return row;
  });

  // 재무상태표: 회계연도 말일(또는 가장 최근 분기 말일)의 숫자
  const instantSources = all.filter((f) => f.instant).map((field) => ({ field, list: sourcesOf(field, isInstant) }));
  const coverShares = factList(facts.dei, "EntityCommonStockSharesOutstanding", "shares").filter((f) => isInstant(f) && f.val > 0);
  const balanceAt = (period: string, end: string): FinRow => {
    const row: FinRow = { period, end };
    for (const { field, list } of instantSources) {
      for (const src of list) {
        const f = instantFact(src.lists[0] ?? [], end);
        if (!f || (field.kind === "shares" && !(f.val > 0))) continue;
        row[field.key] = scale(field.kind, field.kind === "shares" ? f.val * splitFactor(f.filed, splits) : f.val);
        break;
      }
    }
    if (row.shares_outstanding === undefined) {
      // 재무상태표에 주식 수가 없으면 보고서 표지의 주식 수(결산 몇 주 뒤 날짜)를 쓴다.
      const cover = coverShareFact(coverShares, end);
      if (cover) row.shares_outstanding = scale("shares", cover.val * splitFactor(cover.filed, splits));
    }
    return row;
  };

  return {
    annual,
    balanceAnnual: annual.map((row) => balanceAt(row.period, row.end)),
    ttm: ttmRow(tf, taxonomy, currency, years[0], splits),
    balanceLatest: latestBalance ? balanceAt(latestBalance.period, latestBalance.end) : null,
  };
}

/** 회계연도 이름: 1월 중순 이후에 끝나면 그 해, 1월 초에 끝나면(12월 말 결산의 53주차) 앞 해로 적는다. */
function fiscalLabel(end: string): string {
  return `FY${addDays(end, -14).slice(0, 4)}`;
}

function unitOf(kind: Kind, currency: string): string {
  return kind === "money" ? currency : kind === "perShare" ? `${currency}/shares` : "shares";
}

function factList(tf: TaxonomyFacts | undefined, name: string, unit: string): XbrlFact[] {
  const list = tf?.[name]?.units?.[unit];
  if (!Array.isArray(list)) return [];
  return list.filter((f) => f && typeof f.end === "string" && typeof f.val === "number" && Number.isFinite(f.val));
}

const isInstant = (f: XbrlFact): boolean => f.start === undefined || f.start === null;
const isDuration = (f: XbrlFact): boolean => typeof f.start === "string" && f.start < f.end;

function isAnnual(f: XbrlFact): boolean {
  if (!isDuration(f)) return false;
  const days = signedDays(f.start!, f.end);
  return days >= YEAR_MIN_DAYS && days <= YEAR_MAX_DAYS;
}

/** b − a (일). 날짜가 잘못됐으면 NaN 이라 어떤 비교에도 걸리지 않는다. */
function signedDays(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

function near(a: string, b: string, tolerance = NEAR_DAYS): boolean {
  return Math.abs(signedDays(a, b)) <= tolerance;
}

/** 한 항목의 계정 후보를 최근까지 쓰인 순서로 (같으면 적힌 순서로) 돌려준다. series() 와 같은 원칙이다. */
function sources(
  tf: TaxonomyFacts,
  field: FieldSpec,
  taxonomy: Taxonomy,
  currency: string,
  pick: (f: XbrlFact) => boolean,
): Source[] {
  const unit = unitOf(field.kind, currency);
  return [...field.concepts[taxonomy], ...(field.longExtra?.[taxonomy] ?? [])]
    .map((name, priority) => {
      const lists = name.split("+").map((part) => factList(tf, part, unit).filter(pick));
      const latest = (lists[0] ?? []).reduce((m, f) => (f.end > m ? f.end : m), "");
      return { lists, latest, priority };
    })
    .filter((s) => s.latest !== "")
    .sort((a, b) => b.latest.localeCompare(a.latest) || a.priority - b.priority);
}

/**
 * 주주총회 소집 공고(DEF 14A 등)에 실린 숫자. 임원 보수와 성과를 견주는 표의 순이익이라 재무제표 숫자와 기준이 다르다
 * (2026-12 확인: RBLX·TSLA 는 여기에 비지배 지분을 포함한 순이익을 백만 단위로 반올림해 적어서 10-K 와 0.3~2.3% 다르다).
 */
const isProxyFact = (f: XbrlFact): boolean => typeof f.form === "string" && /14[AC]/i.test(f.form);

/**
 * 같은 기간의 숫자가 여러 번 공시됐으면 가장 나중에 제출된 것(정정 반영)을, 제출일을 모르면 frame 이 붙은 것을 고른다.
 * 주주총회 소집 공고의 숫자는 재무 보고서(10-K·10-Q·20-F 등) 숫자가 없을 때만 쓴다.
 */
function preferred(a: XbrlFact | null, b: XbrlFact): XbrlFact {
  if (!a) return b;
  if (isProxyFact(a) !== isProxyFact(b)) return isProxyFact(a) ? b : a;
  const fa = a.filed ?? "";
  const fb = b.filed ?? "";
  if (fa !== fb) return fb > fa ? b : a;
  if (Boolean(a.frame) !== Boolean(b.frame)) return b.frame ? b : a;
  return b;
}

function annualFact(list: XbrlFact[], fy: FiscalYear): XbrlFact | null {
  let best: XbrlFact | null = null;
  for (const f of list) {
    if (f.start && near(f.end, fy.end) && near(f.start, fy.start)) best = preferred(best, f);
  }
  return best;
}

function annualValue(src: Source, fy: FiscalYear): { val: number; filed?: string } | null {
  const base = annualFact(src.lists[0] ?? [], fy);
  if (!base) return null;
  let val = base.val;
  for (const extra of src.lists.slice(1)) val += annualFact(extra, fy)?.val ?? 0;
  return { val, filed: base.filed };
}

function instantFact(list: XbrlFact[], end: string): XbrlFact | null {
  let exact: XbrlFact | null = null;
  let close: XbrlFact | null = null;
  for (const f of list) {
    if (f.end === end) exact = preferred(exact, f);
    else if (near(f.end, end, 3)) close = preferred(close, f);
  }
  return exact ?? close;
}

/** 표지의 발행 주식 수: 결산일 뒤 100일 안에서 가장 이른 날짜의 숫자 (연간 보고서 표지) */
function coverShareFact(list: XbrlFact[], end: string): XbrlFact | null {
  let best: XbrlFact | null = null;
  for (const f of list) {
    const after = signedDays(end, f.end);
    if (!(after > 0 && after <= 100)) continue;
    if (!best || f.end < best.end) best = f;
    else if (f.end === best.end) best = preferred(best, f);
  }
  return best;
}

/**
 * 회사의 회계연도 목록 (최신이 먼저).
 * frame 이 붙은 연간 숫자를 기준으로 삼고, frame 을 못 받은 회계연도는 앞뒤 회계연도와 날짜가 이어지는 연간 숫자로 채운다.
 */
function fiscalYears(tf: TaxonomyFacts, taxonomy: Taxonomy, currency: string): FiscalYear[] {
  const periods = new Map<string, { fy: FiscalYear; votes: number }>();
  const framed = new Map<string, Map<string, number>>();
  for (const field of FIELDS) {
    if (field.instant) continue;
    const unit = unitOf(field.kind, currency);
    for (const name of field.concepts[taxonomy]) {
      const seen = new Set<string>();
      for (const f of factList(tf, name, unit)) {
        if (!isAnnual(f)) continue;
        const key = `${f.start}|${f.end}`;
        if (!seen.has(key)) {
          seen.add(key);
          const p = periods.get(key);
          if (p) p.votes += 1;
          else periods.set(key, { fy: { start: f.start!, end: f.end }, votes: 1 });
        }
        if (typeof f.frame === "string" && YEAR.test(f.frame)) {
          const m = framed.get(f.frame) ?? new Map<string, number>();
          m.set(key, (m.get(key) ?? 0) + 1);
          framed.set(f.frame, m);
        }
      }
    }
  }

  // 달력 연도마다 가장 많은 계정이 가리키는 기간이 그 해의 회계연도다.
  const anchors: FiscalYear[] = [];
  for (const m of framed.values()) {
    const best = [...m].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0];
    const fy = best ? periods.get(best[0])?.fy : undefined;
    if (fy) anchors.push(fy);
  }
  anchors.sort((a, b) => a.end.localeCompare(b.end) || a.start.localeCompare(b.start));

  // 앞 회계연도와 20일 넘게 겹치면 회계연도가 아니다 (분기 보고서에 실린 "직전 12개월" 합계 등).
  const kept: FiscalYear[] = [];
  for (const a of anchors) {
    const prev = kept.at(-1);
    if (prev && signedDays(a.start, prev.end) > 20) continue;
    kept.push(a);
  }

  const spare = [...periods.values()].filter((p) => !kept.some((k) => k.start === p.fy.start && k.end === p.fy.end));
  /** prev 바로 다음 날 시작하는 연간 기간 (limit 이 있으면 그 날까지 끝나는 것만) */
  const following = (prev: FiscalYear, limit: string | null): FiscalYear | null => {
    let best: { fy: FiscalYear; votes: number } | null = null;
    for (const p of spare) {
      if (!near(addDays(prev.end, 1), p.fy.start, 10)) continue;
      if (limit && signedDays(p.fy.end, limit) < -10) continue;
      if (!best || p.votes > best.votes) best = p;
    }
    return best?.fy ?? null;
  };

  const out: FiscalYear[] = [];
  for (let i = 0; i < kept.length; i++) {
    let cur = kept[i]!;
    out.push(cur);
    const next = kept[i + 1];
    for (let step = 0; step < 3; step++) {
      if (next && signedDays(cur.end, next.start) <= 300) break; // 다음 회계연도와 이어져 있다
      const filler = following(cur, next ? addDays(next.start, -1) : null);
      if (!filler) break;
      out.push(filler);
      cur = filler;
    }
  }
  return out.reverse();
}

/**
 * 주식 분할 찾기. 분할 뒤에 나온 보고서는 비교용으로 싣는 예전 기간의 주식 수를 분할 뒤 기준으로 다시 적는다.
 * 같은 기간의 주식 수가 연이은 공시에서 크게 달라졌으면 그 사이에 분할이 있었던 것이다
 * (2026-12 확인: AAPL 7배·4배, NVDA 4배·10배, TSLA 5배·3배, AMZN 20배, NFLX 7배·10배).
 */
function detectSplits(lists: XbrlFact[][]): SplitEvent[] {
  const evidence: { prev: string; by: string; ratio: number }[] = [];
  for (const list of lists) {
    const byPeriod = new Map<string, XbrlFact[]>();
    for (const f of list) {
      if (!f.filed || !(f.val > 0)) continue;
      const key = `${f.start ?? ""}|${f.end}`;
      const group = byPeriod.get(key);
      if (group) group.push(f);
      else byPeriod.set(key, [f]);
    }
    for (const group of byPeriod.values()) {
      group.sort((a, b) => a.filed!.localeCompare(b.filed!));
      for (let i = 1; i < group.length; i++) {
        const a = group[i - 1]!;
        const b = group[i]!;
        if (a.filed === b.filed) continue;
        const ratio = b.val / a.val;
        const size = Math.abs(Math.log(ratio));
        if (size < Math.log(SPLIT_MIN_RATIO) || size > Math.log(SPLIT_MAX_RATIO)) continue;
        evidence.push({ prev: a.filed!, by: b.filed!, ratio });
      }
    }
  }
  // 한 번의 분할은 여러 기간에서 같은 배수로 드러난다. (앞 제출일, 뒤 제출일] 구간이 겹치는 것끼리 묶는다.
  evidence.sort((a, b) => a.prev.localeCompare(b.prev) || a.by.localeCompare(b.by));
  const clusters: { lo: string; hi: string; ratios: number[] }[] = [];
  for (const e of evidence) {
    const c = clusters.find((x) => e.prev < x.hi && e.by > x.lo && Math.abs(Math.log(e.ratio / median(x.ratios))) < Math.log(1.05));
    if (c) {
      if (e.prev > c.lo) c.lo = e.prev;
      if (e.by < c.hi) c.hi = e.by;
      c.ratios.push(e.ratio);
    } else clusters.push({ lo: e.prev, hi: e.by, ratios: [e.ratio] });
  }
  const found = clusters
    .map((c) => ({ ...c, ...snapRatio(median(c.ratios)) }))
    // 흔한 분할 비율이 아니면 두 기간 이상에서 같은 배수가 확인돼야 믿는다.
    .filter((c) => c.common || c.ratios.length >= 2);
  // 같은 시기에 서로 다른 배수가 나오면: 흔한 분할 비율 쪽만 믿고, 둘 다 그렇거나 둘 다 아니면 어느 쪽도 쓰지 않는다.
  const overlaps = (a: { lo: string; hi: string }, b: { lo: string; hi: string }) => a.lo < b.hi && b.lo < a.hi;
  return found
    .filter((c) => found.every((o) => o === c || !overlaps(c, o) || (c.common && !o.common)))
    .map((c) => ({ cutoff: c.hi, factor: c.factor }));
}

/** 이 제출일의 숫자를 지금 기준 주식 수로 바꾸려면 곱해야 하는 배수 (주당 금액은 나눈다). */
function splitFactor(filed: string | undefined, splits: SplitEvent[]): number {
  if (!filed) return 1;
  let k = 1;
  for (const s of splits) if (filed < s.cutoff) k *= s.factor;
  return k;
}

/** 흔한 분할 비율(2·3·4…대 1, 3대 2, 5대 4, 5대 2와 그 역분할)에 1.5% 안으로 가까우면 그 값으로 맞춘다. */
function snapRatio(ratio: number): { factor: number; common: boolean } {
  const up = ratio >= 1 ? ratio : 1 / ratio;
  const whole = Math.round(up);
  let snapped: number | null = null;
  if (whole >= 2 && Math.abs(up / whole - 1) <= 0.015) snapped = whole;
  else for (const n of [1.25, 1.5, 2.5]) if (Math.abs(up / n - 1) <= 0.015) snapped = n;
  const factor = snapped ?? up;
  return { factor: ratio >= 1 ? factor : 1 / factor, common: snapped !== null };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * 최근 12개월(TTM) = 최근 회계연도 + 새 회계연도의 누적 − 한 해 전 같은 기간의 누적.
 * 새 회계연도 보고가 아직 없으면 최근 회계연도 그대로다. 중간 분기가 빠져 누적을 못 만들면 그 항목은 넣지 않고,
 * 매출과 순이익을 둘 다 못 구하면 null 이다.
 */
function ttmRow(
  tf: TaxonomyFacts,
  taxonomy: Taxonomy,
  currency: string,
  fy: FiscalYear | undefined,
  splits: SplitEvent[],
): FinRow | null {
  if (!fy) return null;
  const fieldOf = (key: string) => FIELDS.find((f) => f.key === key);
  const durations = (key: string): { field: FieldSpec; list: Source[] } | null => {
    const field = fieldOf(key);
    return field ? { field, list: sources(tf, field, taxonomy, currency, isDuration) } : null;
  };

  // 새 회계연도에 들어와 보고된 가장 늦은 기간 말일
  let latestEnd = fy.end;
  for (const key of ["revenue", "net_income"]) {
    for (const src of durations(key)?.list ?? []) {
      for (const f of src.lists[0] ?? []) {
        if (signedDays(fy.end, f.start!) > -NEAR_DAYS && f.end > latestEnd) latestEnd = f.end;
      }
    }
  }
  const elapsed = signedDays(fy.end, latestEnd);
  const yearAgoEnd = addDays(fy.start, elapsed - 1);

  const row: FinRow = { period: "TTM", end: latestEnd };
  for (const key of TTM_KEYS) {
    const d = durations(key);
    if (!d) continue;
    const perShare = d.field.kind === "perShare";
    const value = (f: XbrlFact) => (perShare ? f.val / splitFactor(f.filed, splits) : f.val);
    for (const src of d.list) {
      const list = src.lists[0] ?? [];
      const year = annualFact(list, fy);
      if (!year) continue;
      let total = value(year);
      if (elapsed > 0) {
        const current = cumulative(list, addDays(fy.end, 1), latestEnd, NEAR_DAYS, value);
        const yearAgo = cumulative(list, fy.start, yearAgoEnd, 10, value);
        if (current === null || yearAgo === null) continue;
        total += current - yearAgo;
      }
      row[key] = scale(d.field.kind, total);
      break;
    }
  }
  if (row.revenue === undefined && row.net_income === undefined) return null;

  if (row.eps_diluted !== undefined && elapsed > 0) {
    // 기간마다 주식 수 기준이 다르면(찾아내지 못한 분할 등) 더하고 뺀 주당순이익은 믿을 수 없다.
    const shares = durations("diluted_shares")?.list ?? [];
    const pick = (match: (f: XbrlFact) => boolean): number | null => {
      for (const src of shares) {
        let best: XbrlFact | null = null;
        for (const f of src.lists[0] ?? []) if (f.val > 0 && match(f)) best = preferred(best, f);
        if (best) return best.val * splitFactor(best.filed, splits);
      }
      return null;
    };
    const then = pick((f) => near(f.end, fy.end) && near(f.start!, fy.start));
    const now = pick((f) => near(f.end, latestEnd) && signedDays(fy.end, f.start!) > -NEAR_DAYS);
    if (then !== null && now !== null && (now / then > 1.4 || then / now > 1.4)) delete row.eps_diluted;
    else row.note = TTM_EPS_NOTE;
  }
  return row;
}

/**
 * start 부터 end 까지의 누적 값. 그 기간 그대로 보고된 숫자(분기 보고서의 6·9개월 누적)가 있으면 그걸 쓰고,
 * 없으면 이어지는 더 짧은 기간(분기)을 차례로 더한다. 중간이 비면 null.
 */
function cumulative(
  list: XbrlFact[],
  start: string,
  end: string,
  tolerance: number,
  value: (f: XbrlFact) => number,
  depth = 0,
): number | null {
  let direct: XbrlFact | null = null;
  const shorter = new Map<string, XbrlFact>();
  for (const f of list) {
    if (!f.start || !near(start, f.start)) continue;
    const left = signedDays(f.end, end);
    if (Math.abs(left) <= tolerance) direct = preferred(direct, f);
    else if (left > 0) shorter.set(f.end, preferred(shorter.get(f.end) ?? null, f));
  }
  if (direct) return value(direct);
  if (depth >= 3) return null;
  for (const f of [...shorter.values()].sort((a, b) => b.end.localeCompare(a.end))) {
    const rest = cumulative(list, addDays(f.end, 1), end, tolerance, value, depth + 1);
    if (rest !== null) return value(f) + rest;
  }
  return null;
}
