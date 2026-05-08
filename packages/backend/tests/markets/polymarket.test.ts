import {
  parseClobTokenIds,
  PolymarketClient,
  polymarketYesProbability,
} from "../../src/services/markets/polymarket";

describe("polymarketYesProbability", () => {
  it("uses lastTradePrice", () => {
    expect(
      polymarketYesProbability({
        id: "1",
        conditionId: "c",
        question: "Q",
        slug: "s",
        lastTradePrice: 0.42,
      }),
    ).toBe(0.42);
  });

  it("averages best bid and ask", () => {
    expect(
      polymarketYesProbability({
        id: "1",
        conditionId: "c",
        question: "Q",
        slug: "s",
        bestBid: 0.4,
        bestAsk: 0.5,
      }),
    ).toBeCloseTo(0.45, 6);
  });

  it("returns null with no price info", () => {
    expect(
      polymarketYesProbability({ id: "1", conditionId: "c", question: "Q", slug: "s" }),
    ).toBeNull();
  });

  it("clamps to [0,1]", () => {
    expect(
      polymarketYesProbability({
        id: "1",
        conditionId: "c",
        question: "Q",
        slug: "s",
        lastTradePrice: 1.5,
      }),
    ).toBe(1);
  });
});

describe("parseClobTokenIds", () => {
  it("parses valid json array", () => {
    const ids = parseClobTokenIds({
      id: "1",
      conditionId: "c",
      question: "Q",
      slug: "s",
      clobTokenIds: '["tokYes","tokNo"]',
    });
    expect(ids).toEqual(["tokYes", "tokNo"]);
  });

  it("returns null for malformed", () => {
    expect(
      parseClobTokenIds({
        id: "1",
        conditionId: "c",
        question: "Q",
        slug: "s",
        clobTokenIds: "not-json",
      }),
    ).toBeNull();
  });

  it("returns null when missing", () => {
    expect(
      parseClobTokenIds({ id: "1", conditionId: "c", question: "Q", slug: "s" }),
    ).toBeNull();
  });
});

describe("PolymarketClient", () => {
  it("constructs event URL with tag_slug and pagination", async () => {
    let url = "";
    const fakeFetch: typeof fetch = async (u) => {
      url = String(u);
      return { ok: true, status: 200, json: async () => [], text: async () => "" } as unknown as Response;
    };
    const c = new PolymarketClient({ gammaBase: "https://gamma.test", fetchImpl: fakeFetch });
    await c.getEvents({ tagSlug: "nba", limit: 50, active: true });
    expect(url).toContain("tag_slug=nba");
    expect(url).toContain("limit=50");
    expect(url).toContain("active=true");
  });

  it("returns null price when CLOB returns error", async () => {
    const fakeFetch: typeof fetch = async () =>
      ({ ok: false, status: 500 } as unknown as Response);
    const c = new PolymarketClient({ fetchImpl: fakeFetch });
    expect(await c.getTokenPrice("tok1")).toBeNull();
  });
});
