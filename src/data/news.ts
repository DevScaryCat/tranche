// 한국어 뉴스는 네이버 검색 API(공식, 무료, 하루 25,000회)로 받는다. 국내 주식(KR) 설정에서만 쓴다.
// https://developers.naver.com/docs/serviceapi/search/news/news.md
// 미국 종목의 영문 뉴스는 finnhub.ts 에서 받는다.

export interface NewsItem {
  title: string;
  summary: string;
  publishedAt: string; // YYYY-MM-DD HH:mm (KST)
  url: string;
  /** 언론사 (Finnhub 뉴스에만 있다) */
  source?: string;
}

export interface NewsProvider {
  search(query: string, opts: { lookbackDays: number; limit: number; now: Date }): Promise<NewsItem[]>;
}

interface NaverNewsResponse {
  items?: { title: string; originallink: string; link: string; description: string; pubDate: string }[];
}

export class NaverNews implements NewsProvider {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, opts: { lookbackDays: number; limit: number; now: Date }): Promise<NewsItem[]> {
    if (opts.limit <= 0) return [];
    const url = new URL("https://openapi.naver.com/v1/search/news.json");
    url.searchParams.set("query", query);
    url.searchParams.set("display", String(Math.min(100, opts.limit * 3)));
    url.searchParams.set("sort", "date");
    const res = await this.fetchImpl(url, {
      headers: { "X-Naver-Client-Id": this.clientId, "X-Naver-Client-Secret": this.clientSecret },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`네이버 뉴스 검색 실패 (HTTP ${res.status})`);
    return parseNaverNews((await res.json()) as NaverNewsResponse, opts);
  }
}

export function parseNaverNews(
  body: NaverNewsResponse,
  opts: { lookbackDays: number; limit: number; now: Date },
): NewsItem[] {
  const cutoff = opts.now.getTime() - opts.lookbackDays * 24 * 60 * 60 * 1000;
  const seen = new Set<string>();
  const out: NewsItem[] = [];
  for (const item of body.items ?? []) {
    const published = new Date(item.pubDate);
    if (Number.isNaN(published.getTime()) || published.getTime() < cutoff) continue;
    const title = stripHtml(item.title);
    const key = title.replace(/\s+/g, "").slice(0, 40);
    if (!title || seen.has(key)) continue;
    seen.add(key);
    out.push({
      title,
      summary: stripHtml(item.description).slice(0, 200),
      publishedAt: toKstMinute(published),
      url: item.originallink || item.link,
    });
    if (out.length >= opts.limit) break;
  }
  return out;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  middot: "·",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

export function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (m, code: string) => {
      if (code.startsWith("#x") || code.startsWith("#X")) return String.fromCodePoint(parseInt(code.slice(2), 16));
      if (code.startsWith("#")) return String.fromCodePoint(parseInt(code.slice(1), 10));
      return ENTITIES[code] ?? m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export function toKstMinute(d: Date): string {
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 16).replace("T", " ");
}
