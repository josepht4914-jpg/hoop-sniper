import {
  availableLiquidity,
  KalshiClient,
  KalshiOrderbook,
  kalshiYesProbability,
} from "../../src/services/markets/kalshi";

describe("kalshiYesProbability", () => {
  it("uses last_price when present", () => {
    expect(kalshiYesProbability({ ticker: "T", title: "", status: "active", last_price: 72 })).toBe(
      0.72,
    );
  });

  it("averages bid and ask when last_price missing", () => {
    expect(
      kalshiYesProbability({ ticker: "T", title: "", status: "active", yes_bid: 30, yes_ask: 40 }),
    ).toBe(0.35);
  });

  it("clamps to [0,1]", () => {
    expect(kalshiYesProbability({ ticker: "T", title: "", status: "active", last_price: 110 })).toBe(1);
    expect(kalshiYesProbability({ ticker: "T", title: "", status: "active", last_price: -5 })).toBe(0);
  });

  it("returns null when no price signal", () => {
    expect(kalshiYesProbability({ ticker: "T", title: "", status: "active" })).toBeNull();
  });
});

describe("availableLiquidity", () => {
  const book: KalshiOrderbook = {
    ticker: "T",
    yes: [{ price: 45, quantity: 100 }, { price: 40, quantity: 200 }],
    no: [{ price: 58, quantity: 150 }, { price: 55, quantity: 300 }],
  };

  it("counts yes-side bids >= price on a SELL YES", () => {
    expect(availableLiquidity(book, "yes", "sell", 40)).toBe(300); // 100 + 200
    expect(availableLiquidity(book, "yes", "sell", 45)).toBe(100);
    expect(availableLiquidity(book, "yes", "sell", 50)).toBe(0);
  });

  it("uses opposite-side orders when BUYing yes", () => {
    // buy YES at 45 cents → need NO bids >= 100-45=55 → 150+300=450
    expect(availableLiquidity(book, "yes", "buy", 45)).toBe(450);
  });

  it("returns 0 when no levels meet price", () => {
    expect(availableLiquidity(book, "no", "sell", 99)).toBe(0);
  });
});

describe("KalshiClient", () => {
  it("builds correct /markets query with filters", async () => {
    let capturedUrl = "";
    const fakeFetch: typeof fetch = async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ markets: [], cursor: null }),
        text: async () => "",
      } as unknown as Response;
    };
    const c = new KalshiClient({ baseUrl: "https://example.test/v2", fetchImpl: fakeFetch });
    await c.getMarkets({ seriesTicker: "KXNBA", status: "active", limit: 50 });
    expect(capturedUrl).toContain("series_ticker=KXNBA");
    expect(capturedUrl).toContain("status=active");
    expect(capturedUrl).toContain("limit=50");
  });

  it("throws on non-2xx response", async () => {
    const fakeFetch: typeof fetch = async () =>
      ({ ok: false, status: 403, text: async () => "forbidden" } as unknown as Response);
    const c = new KalshiClient({ fetchImpl: fakeFetch });
    await expect(c.getMarkets()).rejects.toThrow(/403/);
  });
});
