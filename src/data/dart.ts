// 금융감독원 전자공시(OpenDART)에서 공시 목록과 주요 재무 계정을 받는다. 국내 상장사만 해당된다.
// https://opendart.fss.or.kr/guide/main.do

import { unzipSync } from "fflate";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "../util";

const BASE = "https://opendart.fss.or.kr/api";
const CORP_CODE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface Disclosure {
  date: string; // YYYY-MM-DD
  title: string;
  filer: string;
  note: string;
}

export interface FinancialLine {
  account: string;
  /** 억원 단위 */
  current: number | null;
  currentCumulative: number | null;
  previous: number | null;
  previousCumulative: number | null;
}

export interface FinancialReport {
  report: string; // 예: "2026 3분기보고서"
  basis: "연결" | "별도";
  currentLabel: string;
  previousLabel: string;
  lines: FinancialLine[];
}

interface DartListResponse {
  status: string;
  message: string;
  list?: { rcept_dt: string; report_nm: string; flr_nm: string; rm: string }[];
}

interface DartFinancialResponse {
  status: string;
  message: string;
  list?: {
    fs_div: string;
    sj_div: string;
    account_nm: string;
    thstrm_nm: string;
    thstrm_amount?: string;
    thstrm_add_amount?: string;
    frmtrm_nm?: string;
    frmtrm_amount?: string;
    frmtrm_add_amount?: string;
  }[];
}

const REPORT_NAMES: Record<string, string> = {
  "11011": "사업보고서",
  "11012": "반기보고서",
  "11013": "1분기보고서",
  "11014": "3분기보고서",
};

const KEY_ACCOUNTS = ["매출액", "영업이익", "당기순이익", "자산총계", "부채총계", "자본총계"];

export class DartClient {
  private corpCodes: Record<string, string> | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly cacheDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** 6자리 종목코드 → DART 고유번호(8자리) */
  async corpCodeFor(stockCode: string, now: Date): Promise<string | null> {
    if (!this.corpCodes) this.corpCodes = await this.loadCorpCodes(now);
    return this.corpCodes[stockCode] ?? null;
  }

  private async loadCorpCodes(now: Date): Promise<Record<string, string>> {
    const path = join(this.cacheDir, "dart-corp-codes.json");
    const cached = await readJson<{ fetchedAt: number; map: Record<string, string> } | null>(path, null);
    if (cached && now.getTime() - cached.fetchedAt < CORP_CODE_TTL_MS) return cached.map;

    const url = new URL(`${BASE}/corpCode.xml`);
    url.searchParams.set("crtfc_key", this.apiKey);
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`DART 기업코드 다운로드 실패 (HTTP ${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      // ZIP 이 아니면 오류 메시지(XML/JSON)가 온 것이다. 예: 키 미등록(010)
      throw new Error(`DART 기업코드 다운로드 실패: ${new TextDecoder().decode(bytes).slice(0, 200)}`);
    }
    const files = unzipSync(bytes);
    const xmlName = Object.keys(files).find((n) => n.toLowerCase().endsWith(".xml"));
    if (!xmlName) throw new Error("DART 기업코드 ZIP 안에 XML 이 없어요");
    const map = parseCorpCodeXml(new TextDecoder("utf-8").decode(files[xmlName]));
    await writeJsonAtomic(path, { fetchedAt: now.getTime(), map });
    return map;
  }

  async recentDisclosures(corpCode: string, now: Date, lookbackDays: number, limit: number): Promise<Disclosure[]> {
    if (limit <= 0) return [];
    const body = await this.get<DartListResponse>("list.json", {
      corp_code: corpCode,
      bgn_de: yyyymmdd(new Date(now.getTime() - lookbackDays * 86_400_000)),
      end_de: yyyymmdd(now),
      page_count: "100",
    });
    if (body.status === "013") return [];
    if (body.status !== "000") throw new Error(`DART 공시 조회 실패 (${body.status} ${body.message})`);
    return (body.list ?? [])
      .map((d) => ({
        date: `${d.rcept_dt.slice(0, 4)}-${d.rcept_dt.slice(4, 6)}-${d.rcept_dt.slice(6, 8)}`,
        title: d.report_nm.replace(/\s+/g, " ").trim(),
        filer: d.flr_nm,
        note: describeRemark(d.rm),
      }))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit);
  }

  /** 가장 최근 분기/반기 보고서 + 직전 사업보고서의 주요 계정 */
  async keyFinancials(corpCode: string, now: Date): Promise<FinancialReport[]> {
    const year = Number(yyyymmdd(now).slice(0, 4));
    const out: FinancialReport[] = [];
    for (const [y, code] of [
      [year, "11014"],
      [year, "11012"],
      [year, "11013"],
    ] as const) {
      const r = await this.financial(corpCode, y, code);
      if (r) {
        out.push(r);
        break;
      }
    }
    for (const y of [year - 1, year - 2]) {
      const r = await this.financial(corpCode, y, "11011");
      if (r) {
        out.push(r);
        break;
      }
    }
    return out;
  }

  private async financial(corpCode: string, year: number, reportCode: string): Promise<FinancialReport | null> {
    const body = await this.get<DartFinancialResponse>("fnlttSinglAcnt.json", {
      corp_code: corpCode,
      bsns_year: String(year),
      reprt_code: reportCode,
    });
    if (body.status === "013") return null;
    if (body.status !== "000") throw new Error(`DART 재무 조회 실패 (${body.status} ${body.message})`);
    const rows = body.list ?? [];
    const consolidated = rows.filter((r) => r.fs_div === "CFS");
    const chosen = consolidated.length > 0 ? consolidated : rows.filter((r) => r.fs_div === "OFS");
    if (chosen.length === 0) return null;

    const lines: FinancialLine[] = [];
    for (const key of KEY_ACCOUNTS) {
      const row = chosen.find((r) => r.account_nm.replace(/\s/g, "").startsWith(key));
      if (!row) continue;
      lines.push({
        account: key,
        current: toEok(row.thstrm_amount),
        currentCumulative: toEok(row.thstrm_add_amount),
        previous: toEok(row.frmtrm_amount),
        previousCumulative: toEok(row.frmtrm_add_amount),
      });
    }
    const first = chosen[0]!;
    return {
      report: `${year} ${REPORT_NAMES[reportCode] ?? reportCode}`,
      basis: consolidated.length > 0 ? "연결" : "별도",
      currentLabel: first.thstrm_nm,
      previousLabel: first.frmtrm_nm ?? "",
      lines,
    };
  }

  private async get<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${BASE}/${endpoint}`);
    url.searchParams.set("crtfc_key", this.apiKey);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`DART ${endpoint} 실패 (HTTP ${res.status})`);
    return (await res.json()) as T;
  }
}

/** CORPCODE.xml 에서 상장사만 골라 종목코드 → 고유번호 맵을 만든다. */
export function parseCorpCodeXml(xml: string): Record<string, string> {
  const map: Record<string, string> = {};
  const blockRe = /<list>([\s\S]*?)<\/list>/g;
  const tag = (block: string, name: string) => block.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim() ?? "";
  for (const m of xml.matchAll(blockRe)) {
    const block = m[1] ?? "";
    const stock = tag(block, "stock_code");
    const corp = tag(block, "corp_code");
    if (/^[0-9A-Z]{6}$/.test(stock) && corp) map[stock] = corp;
  }
  return map;
}

function toEok(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number(value.replace(/,/g, "").trim());
  if (!Number.isFinite(n)) return null;
  return Math.round(n / 1e7) / 10; // 원 → 억원 (소수 1자리)
}

function yyyymmdd(d: Date): string {
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10).replace(/-/g, "");
}

/** 비고(rm) 중 판단에 의미 있는 것만 남긴다: 정=정정신고 있음, 철=철회 */
function describeRemark(rm: string): string {
  const notes: string[] = [];
  if (rm.includes("정")) notes.push("정정신고 있음");
  if (rm.includes("철")) notes.push("철회");
  return notes.join(", ");
}
