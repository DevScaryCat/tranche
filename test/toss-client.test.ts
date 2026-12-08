import { describe, expect, it } from "vitest";
import { TossApiError, TossClient, type TokenStore } from "../src/toss/client";

type Handler = (url: URL, init: RequestInit) => Response;

function mockFetch(handler: Handler) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

function memoryStore(): TokenStore & { saved: number } {
  let token: Awaited<ReturnType<TokenStore["load"]>> = null;
  const store = {
    saved: 0,
    load: async () => token,
    save: async (t: NonNullable<typeof token>) => {
      token = t;
      store.saved += 1;
    },
  };
  return store;
}

function client(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof TossClient>[0]> = {}) {
  const sleeps: number[] = [];
  const c = new TossClient({
    clientId: "id",
    clientSecret: "secret",
    accountSeq: 7,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { c, sleeps };
}

const tokenOk = () => json(200, { access_token: "tok-1", token_type: "Bearer", expires_in: 86400 });

describe("TossClient", () => {
  it("토큰을 저장해 두고 다음 실행에서도 다시 쓴다", async () => {
    const store = memoryStore();
    const { fetchImpl, calls } = mockFetch((url) =>
      url.pathname === "/oauth2/token" ? tokenOk() : json(200, { result: [{ symbol: "111111", lastPrice: "1000" }] }),
    );
    await client(fetchImpl, { tokenStore: store }).c.getPrices(["111111"]);
    await client(fetchImpl, { tokenStore: store }).c.getPrices(["111111"]);
    expect(calls.filter((x) => x.url.pathname === "/oauth2/token")).toHaveLength(1);
    expect(store.saved).toBe(1);
    const priceCall = calls.find((x) => x.url.pathname === "/api/v1/prices")!;
    expect((priceCall.init.headers as Record<string, string>).Authorization).toBe("Bearer tok-1");
  });

  it("429 면 Retry-After 만큼 기다렸다가 다시 한다", async () => {
    let n = 0;
    const { fetchImpl } = mockFetch((url) => {
      if (url.pathname === "/oauth2/token") return tokenOk();
      n += 1;
      return n === 1
        ? json(429, { error: { code: "rate-limit-exceeded", message: "too many" } }, { "Retry-After": "2" })
        : json(200, { result: { cashBuyingPower: "12345" } });
    });
    const { c, sleeps } = client(fetchImpl);
    expect(await c.getBuyingPower("KRW")).toBe(12345);
    expect(sleeps).toContain(2000);
  });

  it("오류 응답을 코드와 함께 TossApiError 로 바꾼다", async () => {
    const { fetchImpl } = mockFetch((url) =>
      url.pathname === "/oauth2/token"
        ? tokenOk()
        : json(422, { error: { requestId: "req-1", code: "insufficient-buying-power", message: "주문 가능 금액이 부족합니다." } }),
    );
    const err = await client(fetchImpl)
      .c.createOrder({ clientOrderId: "ab-1", symbol: "111111", side: "BUY", orderType: "MARKET", quantity: "1" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TossApiError);
    expect(err).toMatchObject({ status: 422, code: "insufficient-buying-power", requestId: "req-1" });
  });

  it("주문은 같은 clientOrderId 로만 재시도하고, 계좌 헤더를 붙인다", async () => {
    let n = 0;
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.pathname === "/oauth2/token") return tokenOk();
      n += 1;
      return n < 3
        ? json(500, { error: { code: "internal-error", message: "잠시 후" } })
        : json(200, { result: { orderId: "o-1", clientOrderId: "ab-1" } });
    });
    const r = await client(fetchImpl).c.createOrder({
      clientOrderId: "ab-1",
      symbol: "111111",
      side: "BUY",
      orderType: "LIMIT",
      price: "20000",
      quantity: "1",
      timeInForce: "DAY",
    });
    expect(r.orderId).toBe("o-1");
    const orderCalls = calls.filter((x) => x.url.pathname === "/api/v1/orders");
    expect(orderCalls).toHaveLength(3);
    for (const call of orderCalls) {
      expect(JSON.parse(String(call.init.body)).clientOrderId).toBe("ab-1");
      expect((call.init.headers as Record<string, string>)["X-Tossinvest-Account"]).toBe("7");
    }
  });

  it("토큰이 끊기면 한 번 새로 받고 다시 한다", async () => {
    let tokens = 0;
    let n = 0;
    const { fetchImpl } = mockFetch((url) => {
      if (url.pathname === "/oauth2/token") {
        tokens += 1;
        return json(200, { access_token: `tok-${tokens}`, expires_in: 86400 });
      }
      n += 1;
      return n === 1 ? json(401, { error: { code: "token-revoked", message: "revoked" } }) : json(200, { result: { items: [] } });
    });
    expect(await client(fetchImpl).c.getHoldings()).toEqual({ items: [] });
    expect(tokens).toBe(2);
  });

  it("허용 IP 가 아니면 알아보기 쉬운 안내를 붙인다", async () => {
    const { fetchImpl } = mockFetch(() => json(403, { error: "access_denied" }));
    await expect(client(fetchImpl).c.getAccounts()).rejects.toThrow(/허용 IP/);
  });

  it("계좌가 하나면 accountSeq 를 자동으로 고른다", async () => {
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.pathname === "/oauth2/token") return tokenOk();
      if (url.pathname === "/api/v1/accounts") return json(200, { result: [{ accountNo: "1", accountSeq: 3, accountType: "BROKERAGE" }] });
      return json(200, { result: { sellableQuantity: "4" } });
    });
    expect(await client(fetchImpl, { accountSeq: undefined }).c.getSellableQuantity("111111")).toBe(4);
    const call = calls.find((x) => x.url.pathname === "/api/v1/sellable-quantity")!;
    expect((call.init.headers as Record<string, string>)["X-Tossinvest-Account"]).toBe("3");
  });

  it("주문 목록은 다음 페이지까지 모은다", async () => {
    const { fetchImpl, calls } = mockFetch((url) => {
      if (url.pathname === "/oauth2/token") return tokenOk();
      const page2 = url.searchParams.get("cursor") === "c2";
      return json(200, {
        result: { orders: [{ orderId: page2 ? "o2" : "o1" }], nextCursor: page2 ? null : "c2", hasNext: !page2 },
      });
    });
    const orders = await client(fetchImpl).c.listOrders({ status: "CLOSED", symbol: "111111", from: "2026-12-07", to: "2026-12-07" });
    expect(orders.map((o) => o.orderId)).toEqual(["o1", "o2"]);
    const first = calls.find((x) => x.url.pathname === "/api/v1/orders")!;
    expect(first.url.searchParams.get("limit")).toBe("100");
    expect(first.url.searchParams.get("from")).toBe("2026-12-07");
  });
});
