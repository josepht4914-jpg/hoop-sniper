import { classifyWithSeasonUsage } from "../src/services/analytics/playerArchetype";

describe("season usage during an Advanced stats outage", () => {
  const wing = { position: "SF", minutesPerGame: 36, threesPer36: 2, astPct: 15 };

  it.each([null, undefined, NaN, Infinity, -1, 101])("leaves %s untagged", (usagePct) => {
    expect(classifyWithSeasonUsage({ ...wing, usagePct })).toBeNull();
  });

  it("distinguishes measured zero from a high usage season", () => {
    expect(classifyWithSeasonUsage({ ...wing, usagePct: 0 })).toBe("defensive-wing");
    expect(classifyWithSeasonUsage({ ...wing, usagePct: 34 })).toBe("alpha-volume-scorer");
  });
});
