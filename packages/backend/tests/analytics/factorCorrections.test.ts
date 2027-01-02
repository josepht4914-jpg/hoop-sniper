import { PLAYER_PROJECTION_VERSION } from "../../src/services/analytics/projectionVersion";
import {
  applyFactorCorrection,
  deriveFactorCorrections,
  getFactorCorrections,
  reconcilePlayerPropPredictions,
  _resetFactorCorrectionsCache,
  ReconciledPropRow,
} from "../../src/services/analytics/playerPropCalibration";

function row(overrides: Partial<ReconciledPropRow> & {
  factors: Array<{ label: string; delta: number }>;
  baseline: number;
  actualValue: number;
}): ReconciledPropRow {
  return {
    stat: "points",
    predictedMid: 20,
    bookLine: null,
    dnp: false,
    hitOver: null,
    reconciledAt: new Date("2026-04-15T00:00:00Z"),
    ...overrides,
  };
}

describe("deriveFactorCorrections", () => {
  // deriveFactorCorrections applies a 21-day recency half-life anchored
  // to Date.now(), and the fixture hardcodes reconciledAt = 2026-04-15.
  // Pin the clock to that same instant so every row carries weight 1 —
  // otherwise the expected scales decay a little more every real day
  // and the assertions rot on the wall clock. Safe to pin here: the
  // implementation reads Date.now() inside the call, not at import.
  beforeAll(() => {
    jest.useFakeTimers({ now: new Date("2026-04-15T00:00:00Z") });
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  it("does not train twice on the same component by counting its PRA copy", () => {
    const component = row({ baseline: 18, actualValue: 20, factors: [{ label: "Pace", delta: 1 }] });
    const combined = row({
      stat: "pra", baseline: 30, actualValue: 42, factors: [{ label: "Points · Pace", delta: 1 }],
    });
    expect(deriveFactorCorrections([component, combined])).toEqual(deriveFactorCorrections([component]));
  });

  it("historical lookups exclude later results and never reuse or replace live corrections", async () => {
    _resetFactorCorrectionsCache();
    const tipoff = new Date("2026-04-10T00:00:00Z");
    const sample = {
      ...row({ baseline: 18, actualValue: 20, factors: [{ label: "Pace", delta: 1 }] }),
      factors: [{ label: "Pace", delta: 1, projectionVersion: PLAYER_PROJECTION_VERSION }],
      predictedAt: new Date("2026-04-11T00:00:00Z"),
      game: { date: new Date("2026-04-11T01:00:00Z") },
      reconciledAt: new Date("2026-04-11T08:00:00Z"),
    };
    const findMany = jest.fn().mockResolvedValue([sample]);
    const prisma = { playerPropPrediction: { findMany } } as unknown as Parameters<typeof getFactorCorrections>[0];
    try {
      const live = await getFactorCorrections(prisma);
      expect(live["*::Pace"].samples).toBe(1);
      expect(await getFactorCorrections(prisma, tipoff)).toEqual({});
      expect(findMany.mock.calls[1][0].where.reconciledAt.lt).toEqual(tipoff);
      expect(await getFactorCorrections(prisma)).toBe(live);
      expect(findMany).toHaveBeenCalledTimes(2);
    } finally {
      _resetFactorCorrectionsCache();
    }
  });

  it("returns no corrections on cold start", () => {
    const c = deriveFactorCorrections([]);
    expect(c).toEqual({});
  });

  it("leaves a factor untouched when below the minimum sample size", () => {
    const rows = [
      row({
        baseline: 18,
        actualValue: 25,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"]).toEqual({
      scale: 1,
      samples: 1,
      rawScale: null,
      hitRate: null,
    });
  });

  it("computes a calibrated scale once the factor has fired enough times", () => {
    // Predicted +2 each time, actual delta averages +1 → factor over-eager
    // by 50% → rawScale = 0.5. Every actual is same-signed as the
    // prediction, so hitRate = 1 and the directional-correlation gate
    // saturates (directionalWeight = 1) — trust is pure shrinkage. With
    // the clock pinned each row weighs 1, so for the label-only tier
    // (SHRINK_K_LABEL=40): shrinkWeight = 20/(20+40) = 1/3 →
    // scale = 1 + (1/3)·(0.5 − 1) = 0.8333.
    const rows = Array.from({ length: 20 }, () =>
      row({
        baseline: 18,
        actualValue: 19, // +1 actual delta
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(20);
    expect(c["*::Heating up"].rawScale).toBeCloseTo(0.5, 1);
    expect(c["*::Heating up"].scale).toBeCloseTo(0.8333, 2);
  });

  it("shrinks more aggressively with smaller samples (just above MIN_FIRES)", () => {
    // 16 fires — just past the gate, so shrinkage stays heavy:
    // shrinkWeight = 16/(16+40) = 0.286 → scale = 1 − 0.5·0.286 = 0.8571.
    const rows = Array.from({ length: 16 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].scale).toBeCloseTo(0.8571, 2);
  });

  it("leaves a factor untouched when below MIN_FIRES even if data is consistent", () => {
    // 10 fires (was previously enough to produce a scale; now below the gate).
    const rows = Array.from({ length: 10 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"]).toEqual({
      scale: 1,
      samples: 10,
      rawScale: null,
      hitRate: null,
    });
  });

  it("converges toward the raw ratio as the sample grows", () => {
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        factors: [{ label: "Heating up", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    // Large-sample limit: shrinkWeight = 200/(200+40) ≈ 0.83 and the
    // directional gate saturates on consistent same-sign actuals, so
    // scale = 1 + 0.83·(0.5 − 1) = 0.5833 — most of the way from the
    // prior (1) to the rawScale (0.5).
    expect(c["*::Heating up"].scale).toBeCloseTo(0.5833, 2);
  });

  it("leaves a factor untouched when actual deltas are wrong-signed (directional gate)", () => {
    // Factor predicts +2 but actuals come in -2 each time → rawScale = -1.
    // The directional-correlation gate (May 2026) drives directionalWeight
    // to 0 because hitRate is 0 — no actuals matched the factor's
    // predicted sign. trustWeight = shrinkWeight × 0 = 0 → scale stays
    // at 1 (no calibration applied). This is even safer than the old
    // "clamp to 0" behavior: the calibrator now REFUSES to apply data
    // it can't trust, rather than zeroing the factor's effect.
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        actualValue: 16, // -2 actual delta
        factors: [{ label: "Tough matchup", delta: 2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Tough matchup"].rawScale).toBeCloseTo(-1, 1);
    expect(c["*::Tough matchup"].scale).toBe(1);
  });

  it("clamps the scale to the tier cap when a factor consistently undershoots", () => {
    // Factor predicts +1 but actuals come in +5 → rawScale = 5. The
    // unclamped scale is 1 + (200/240)·4 ≈ 4.33, so the clamp is doing
    // real work here, not just grazing the cap. Label-only tier uses
    // SCALE_MAX = 2.0 (was 1.5 before the May 2026 audit re-widened
    // it). Per-player tier still uses SCALE_MAX_PLAYER = 1.5; verified
    // separately.
    const rows = Array.from({ length: 200 }, () =>
      row({
        baseline: 18,
        predictedMid: 19, // baseline plus the one recorded +1 signal
        actualValue: 23,
        factors: [{ label: "Minutes lift", delta: 1 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Minutes lift"].rawScale).toBeCloseTo(5, 1);
    expect(c["*::Minutes lift"].scale).toBe(2);
  });

  it("ignores factors with delta below the noise threshold", () => {
    const rows = Array.from({ length: 30 }, () =>
      row({
        baseline: 18,
        actualValue: 19,
        // 0.2 is below the 0.3 noise floor — should not contribute.
        factors: [{ label: "Stronger at home", delta: 0.2 }],
      }),
    );
    const c = deriveFactorCorrections(rows);
    expect(c["*::Stronger at home"]).toBeUndefined();
  });

  it("excludes DNP rows from the sample", () => {
    // DNPs are excluded from the count; below MIN_FIRES the factor is
    // left at scale=1 with a non-DNP samples count.
    const rows = [
      ...Array.from({ length: 20 }, () =>
        row({
          dnp: true,
          baseline: 18,
          actualValue: 0,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
      ...Array.from({ length: 6 }, () =>
        row({
          baseline: 18,
          actualValue: 19,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(6); // only the 6 non-DNP rows
  });

  it("ignores rows with null actualValue", () => {
    const rows = [
      ...Array.from({ length: 20 }, () =>
        row({
          baseline: 18,
          actualValue: 0,
          factors: [{ label: "Heating up", delta: 2 }],
        }) as ReconciledPropRow,
      ).map((r) => ({ ...r, actualValue: null })),
      ...Array.from({ length: 8 }, () =>
        row({
          baseline: 18,
          actualValue: 19,
          factors: [{ label: "Heating up", delta: 2 }],
        }),
      ),
    ];
    const c = deriveFactorCorrections(rows);
    expect(c["*::Heating up"].samples).toBe(8);
  });
});

describe("applyFactorCorrection", () => {
  it("passes the delta through unchanged when no correction exists", () => {
    const result = applyFactorCorrection("Unknown", 1.5, {});
    expect(result.delta).toBe(1.5);
    expect(result.scale).toBe(1);
    expect(result.samples).toBe(0);
  });

  it("scales the delta by the correction factor", () => {
    const corrections = {
      "Heating up": { scale: 0.5, samples: 100, rawScale: 0.5 },
    };
    const result = applyFactorCorrection("Heating up", 2, corrections);
    expect(result.delta).toBe(1);
    expect(result.scale).toBe(0.5);
    expect(result.samples).toBe(100);
  });

  it("still applies a negative scale if one is somehow passed in (legacy/stale data)", () => {
    // The calibrator no longer produces negative scales (floor at 0), but
    // applyFactorCorrection is the dumb pipe at the application step — if
    // it receives a negative scale (e.g., from a stale cached corrections
    // map persisted before the floor was tightened), it still applies it
    // arithmetically. Keeps the function honest about what it does.
    const corrections = {
      "Tough matchup": { scale: -0.25, samples: 200, rawScale: -1 },
    };
    const result = applyFactorCorrection("Tough matchup", 2, corrections);
    expect(result.delta).toBe(-0.5);
  });

  it("handles undefined corrections map", () => {
    const result = applyFactorCorrection("Heating up", 2, undefined);
    expect(result.delta).toBe(2);
    expect(result.scale).toBe(1);
  });
});

describe("live correction reuse between batches", () => {
  const hour = 3_600_000;
  const now = Date.parse("2026-12-22T18:00Z");
  beforeEach(() => {
    jest.useFakeTimers({ now });
    _resetFactorCorrectionsCache();
  });
  afterEach(() => {
    _resetFactorCorrectionsCache();
    jest.useRealTimers();
  });

  function database() {
    const training = jest.fn().mockResolvedValue([]);
    const pending = jest.fn().mockResolvedValue([]);
    const update = jest.fn().mockResolvedValue({ id: "p" });
    const db = {
      playerPropPrediction: {
        findMany: (args: { where: { reconciledAt: unknown } }) =>
          args.where.reconciledAt === null ? pending() : training(),
        update,
      },
      $queryRaw: async () => [],
      game: { findUnique: async () => ({ date: new Date(now - 8 * hour), homeScore: 101, awayScore: 99 }) },
      // The second player's status is explicit. An absent log in a partial box stays pending.
      playerGameLog: { findMany: async () => [
        { playerId: "a", minutes: 34, points: 20 },
        { playerId: "b", minutes: 0, points: 0 },
      ] },
    } as unknown as Parameters<typeof getFactorCorrections>[0];
    return { db, training, pending, update };
  }
  const pick = { id: "p", playerId: "a", gameId: "g", stat: "points", bookLine: null };

  it("reuses the live result through staggered tips and no-op runs, expiring at six hours", async () => {
    const { db, training } = database();
    const first = await getFactorCorrections(db);
    jest.setSystemTime(now + 6 * hour - 1);
    await reconcilePlayerPropPredictions(db);
    expect(await getFactorCorrections(db)).toBe(first);
    expect(training).toHaveBeenCalledTimes(1);
    jest.setSystemTime(now + 6 * hour);
    expect(await getFactorCorrections(db)).not.toBe(first);
    expect(training).toHaveBeenCalledTimes(2);
  });

  it("invalidates after a committed grade even when the next write fails", async () => {
    const { db, pending, update, training } = database();
    const first = await getFactorCorrections(db);
    pending.mockResolvedValue([pick, { ...pick, id: "p2", playerId: "b" }]);
    update.mockResolvedValueOnce({ id: "p" }).mockRejectedValueOnce(new Error("interrupted"));
    await expect(reconcilePlayerPropPredictions(db)).rejects.toThrow("interrupted");
    expect(await getFactorCorrections(db)).not.toBe(first);
    expect(training).toHaveBeenCalledTimes(2);
  });

  it("prevents a pending pre-grade query from replacing the post-grade cache", async () => {
    const { db, pending, training } = database();
    let release!: () => void;
    training.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    const before = getFactorCorrections(db);
    pending.mockResolvedValue([{ ...pick, playerId: "b" }]);
    expect(await reconcilePlayerPropPredictions(db)).toMatchObject({ reconciled: 1 });
    const current = await getFactorCorrections(db);
    release();
    expect(await before).not.toBe(current);
    expect(await getFactorCorrections(db)).toBe(current);
    expect(training).toHaveBeenCalledTimes(2);
  });
});
