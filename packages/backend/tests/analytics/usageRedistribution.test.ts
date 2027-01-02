import { computeUsageRedistribution, UsageBoost } from "../../src/services/analytics/matchupAnalyzer";

// Minimal stub matching the relevant slice of TeamContext.topContributors[0]
// — every field the redistribution path reads. Anything else can be omitted
// because the function only touches these.
type ContribStub = {
  playerId: string;
  name: string;
  position: string | null;
  shots30d: number;
  baselinePpg: number;
  roughPpg: number;
  reboundsPerGame: number;
  assistsPerGame: number;
  threesMadePerGame: number | null;
  minutesLast7: number;
  seasonMinutesPerGame: number;
  minutesPerGame: number;
};

function contrib(overrides: Partial<ContribStub> & { playerId: string; name: string }): ContribStub {
  return {
    position: "G",
    shots30d: 0,
    baselinePpg: 0,
    roughPpg: 0,
    reboundsPerGame: 0,
    assistsPerGame: 0,
    threesMadePerGame: 0,
    minutesLast7: 0,
    seasonMinutesPerGame: 0,
    minutesPerGame: 0,
    ...overrides,
  };
}

// Run computeUsageRedistribution against the stub roster. The function
// only reads a subset of TeamContext.topContributors[number], so casting
// through `unknown` is safe and keeps the tests focused on behavior.
function run(
  contributors: ContribStub[],
  injuries: Array<{ playerId: string; status: string; firstName: string; lastName: string; position?: string | null }>,
  impactByPlayer: Record<string, number>,
): Record<string, UsageBoost> {
  return computeUsageRedistribution(
    contributors as unknown as Parameters<typeof computeUsageRedistribution>[0],
    injuries,
    impactByPlayer,
  );
}

describe("computeUsageRedistribution", () => {
  // Mirror the empirical KD-out / Sheppard scenario: KD (G/F, 36 MPG, impact 55)
  // sits. Sengun is the high-volume center and a clear volume absorber.
  // Sheppard is a low-MPG guard with headroom — the position-backup
  // bucket should pick him up even though his shots30d is not top 3.
  const kd = { playerId: "kd", lastName: "Durant", firstName: "Kevin", status: "out", position: "F" };
  const baseRoster: ContribStub[] = [
    contrib({ playerId: "sengun", name: "Sengun", position: "C", shots30d: 200, baselinePpg: 19.9, reboundsPerGame: 9, assistsPerGame: 6, threesMadePerGame: 1, minutesLast7: 31, seasonMinutesPerGame: 33 }),
    contrib({ playerId: "thompson", name: "Thompson", position: "G-F", shots30d: 180, baselinePpg: 20.7, reboundsPerGame: 7, assistsPerGame: 6, threesMadePerGame: 0, minutesLast7: 38, seasonMinutesPerGame: 38 }),
    contrib({ playerId: "kd", name: "Durant", position: "F", shots30d: 170, baselinePpg: 25.7, reboundsPerGame: 6, assistsPerGame: 4, threesMadePerGame: 2, minutesLast7: 36, seasonMinutesPerGame: 36 }),
    contrib({ playerId: "smith", name: "Smith Jr.", position: "F", shots30d: 130, baselinePpg: 17.9, reboundsPerGame: 6, assistsPerGame: 1, threesMadePerGame: 3, minutesLast7: 35, seasonMinutesPerGame: 35 }),
    contrib({ playerId: "sheppard", name: "Sheppard", position: "G", shots30d: 90, baselinePpg: 11.8, reboundsPerGame: 2, assistsPerGame: 3, threesMadePerGame: 3, minutesLast7: 23, seasonMinutesPerGame: 18 }),
    contrib({ playerId: "eason", name: "Eason", position: "F", shots30d: 80, baselinePpg: 10.2, reboundsPerGame: 6, assistsPerGame: 1, threesMadePerGame: 1, minutesLast7: 25, seasonMinutesPerGame: 25 }),
    contrib({ playerId: "okogie", name: "Okogie", position: "G", shots30d: 30, baselinePpg: 3.7, reboundsPerGame: 2, assistsPerGame: 1, threesMadePerGame: 0, minutesLast7: 14, seasonMinutesPerGame: 14 }),
  ];

  it("returns no boosts when no injured stars meet the impact threshold", () => {
    const result = run(baseRoster, [{ ...kd, status: "out" }], { kd: 10 });
    expect(result).toEqual({});
  });

  it("returns no boosts when injuries list is empty", () => {
    expect(run(baseRoster, [], { kd: 55 })).toEqual({});
  });

  it("emits volume-channel boosts for top 3 shot-takers when a star sits", () => {
    const result = run(baseRoster, [kd], { kd: 55 });
    // Top 3 by shots30d among non-injured: Sengun (200), Thompson (180), Smith (130).
    expect(result.sengun?.channel).toBe("volume");
    expect(result.thompson?.channel).toBe("volume");
    expect(result.smith?.channel).toBe("volume");
    // Sengun is the lead absorber → biggest boost.
    expect(result.sengun!.points).toBeGreaterThan(result.thompson!.points);
    expect(result.thompson!.points).toBeGreaterThan(result.smith!.points);
    // Volume channel reports zero minutes lift — these guys are already starting.
    expect(result.sengun!.minutesLift).toBe(0);
  });

  it("picks up a same-position backup with headroom (Eason) that the old shot-volume rule missed", () => {
    // Eason is F (matches KD's F), 25 MPG (has headroom), shots30d 80
    // (not in top-3 volume). The old rule skipped him entirely because
    // he wasn't a top-3 shot-taker; the new tier-A position match
    // promotes him as the lead backup.
    const result = run(baseRoster, [kd], { kd: 55 });
    expect(result.eason).toBeDefined();
    expect(result.eason!.channel).toBe("minutes");
    expect(result.eason!.minutesLift).toBeGreaterThan(5); // ≈ 0.30 × 36 ≈ 10.8
    expect(result.eason!.points).toBeGreaterThan(2.5);
  });

  it("falls back to the tier-B headroom pool for the #2 backup slot (Sheppard)", () => {
    // Tier A has only one match (Eason), so the second backup slot
    // falls back to the highest-MPG non-volume player regardless of
    // position. That's Sheppard — the same player the user originally
    // pointed at as the empirical KD-out beneficiary on Houston.
    const result = run(baseRoster, [kd], { kd: 55 });
    expect(result.sheppard).toBeDefined();
    expect(result.sheppard!.channel).toBe("minutes");
    expect(result.sheppard!.minutesLift).toBeGreaterThan(2);
    expect(result.sheppard!.points).toBeGreaterThan(1);
  });

  it("does NOT promote a deep-bench guard with no scoring rate ahead of a real backup", () => {
    // Okogie is G with 14 MPG headroom but a thin per-minute rate.
    // He should never beat Sheppard (also G headroom, ~3× the
    // per-minute production) for the backup slot.
    const result = run(baseRoster, [kd], { kd: 55 });
    if (result.okogie) {
      expect(result.okogie.points).toBeLessThan(result.sheppard!.points);
    }
  });

  it("excludes players already maxed at 30+ MPG from the backup channel", () => {
    // Thompson is a G-F, position-overlaps KD's F, but plays 38 MPG —
    // he can't absorb more minutes. Should appear ONLY as a volume
    // absorber, never as a minutes-channel beneficiary.
    const result = run(baseRoster, [kd], { kd: 55 });
    expect(result.thompson?.channel).toBe("volume");
  });

  it("scales boosts with injury status weight (out > doubtful > questionable)", () => {
    const out = run(baseRoster, [kd], { kd: 55 });
    const doubtful = run(baseRoster, [{ ...kd, status: "doubtful" }], { kd: 55 });
    const questionable = run(baseRoster, [{ ...kd, status: "questionable" }], { kd: 55 });
    expect(out.sengun!.points).toBeGreaterThan(doubtful.sengun?.points ?? 0);
    expect(doubtful.sengun?.points ?? 0).toBeGreaterThan(questionable.sengun?.points ?? 0);
  });

  it("compounds boosts across multiple out stars", () => {
    const single = run(baseRoster, [kd], { kd: 55 });
    const both = run(
      baseRoster,
      [kd, { playerId: "smith", lastName: "Smith Jr.", firstName: "Jabari", status: "out", position: "F" }],
      { kd: 55, smith: 35 },
    );
    expect(both.sengun!.points).toBeGreaterThan(single.sengun!.points);
  });

  it("falls back gracefully when the injured star has no position info", () => {
    // Without a position on the injured star, tier A can't match.
    // Tier B (headroom-only) still fires — somebody picks up the
    // minutes regardless of position knowledge. Volume bucket also fires.
    const noPos = { ...kd, position: null };
    const result = run(baseRoster, [noPos], { kd: 55 });
    expect(result.sengun?.channel).toBe("volume");
    // No player should be classified as a "same-position" backup
    // since the star has no position; minutes channel may still fire
    // but only via tier B and at most one slot.
    const minutesChannelEntries = Object.values(result).filter((v) => v.channel === "minutes");
    expect(minutesChannelEntries.length).toBeLessThanOrEqual(1);
  });

  it("keeps weighted availability distinct from a confirmed absence", () => {
    const result = run(baseRoster, [{ ...kd, status: "questionable" }], { kd: 80 });
    expect(result.sengun.reason).toContain("Durant questionable");
    expect(result.eason.reason).toContain("Durant questionable");
    expect(result.eason.minutesLift).toBe(2.7);
  });

  it("uses both eligible fallback slots when the injured position has no backup", () => {
    const result = run(baseRoster, [{ ...kd, position: "C" }], { kd: 55 });
    expect([result.eason, result.sheppard].every(r => r?.channel === "minutes")).toBe(true);
    expect([result.eason.minutesLift, result.sheppard.minutesLift].sort((a,b) => b-a)).toEqual([10.8, 4.3]);
  });

  it("populates a human-readable reason mentioning the out star", () => {
    const result = run(baseRoster, [kd], { kd: 55 });
    expect(result.sengun!.reason).toMatch(/Durant out/);
    expect(result.sheppard!.reason).toMatch(/Durant out/);
  });
});
