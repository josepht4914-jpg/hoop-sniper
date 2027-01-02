import { assessCalibration, CalibrationRow, correctedForecast } from "../../src/services/analytics/walkForward";

const hour = 3_600_000;
const start = Date.parse("2026-01-01T22:00:00Z");
const now = Date.parse("2027-01-01T00:00:00Z");
const iso = (t: number) => new Date(t).toISOString();

function samples(n = 250): CalibrationRow[] {
  return Array.from({ length: n }, (_, i) => {
    const tip = start + Math.floor(i / 5) * 24 * hour;
    return {
      model: "slate-v1", market: "points", gameId: String(i), targetId: "player",
      captured: iso(tip - hour), tip: iso(tip), settled: iso(tip + 3 * hour),
      predicted: 15, actual: 17,
    };
  });
}

describe("frozen walk-forward guardrails", () => {
  test("deduplicates repeated observations and clusters correlated props by fixture", () => {
    const rows = samples(10).flatMap(g => Array.from({ length: 25 }, (_, i) => ({ ...g, targetId: String(i) })));
    const duplicate = { ...rows[0], predicted: 17, captured: iso(start - 1) };
    expect(assessCalibration([duplicate, ...rows, ...rows], now)[0]).toMatchObject({
      games: 10, observations: 250, status: "collecting", adjustment: 0, bias: 2,
    });
    const many = samples(120).map((g, i) => ({ ...g, gameId: String(i), tip: rows[0].tip,
      captured: rows[0].captured, settled: rows[0].settled }));
    expect(assessCalibration(many, now)[0]).toMatchObject({
      status: "collecting", trainingGames: 120, trainingDays: 1,
    });
  });

  test("future results, post-tip snapshots, ambiguous forecasts and invalid targets are excluded", () => {
    const [row] = samples(1);
    for (const bad of [{ settled: iso(now + 1) }, { captured: row.tip }, { settled: row.tip },
      { predicted: NaN }, { market: "winner", actual: 2, predicted: 0.5 }, { market: "toString" },
      { actual: -1 }, { targetId: "" }, { tip: "unknown" }, { generated: row.tip }, { generated: "unknown" }]) {
      expect(assessCalibration([{ ...row, ...bad }], now)).toEqual([]);
    }
    expect(assessCalibration([row, { ...row, actual: 12 }], now)).toEqual([]);
    expect(assessCalibration([row, { ...row, predicted: 12 }], now)).toEqual([]);
  });

  test("separates markets and versions and never groups players as extra training games", () => {
    const rows = samples(75);
    const inputs = ["winner", "margin", "total", "points", "rebounds", "assists", "threes", "pra"]
      .flatMap(market => rows.map(r => ({ ...r, market, predicted: 0.5, actual: 1 })));
    const results = assessCalibration([...inputs, ...rows.map(r => ({ ...r, model: "slate-v2" }))], now);
    expect(results.length).toBe(9);
    expect(results.every(r => r.status === "collecting" && r.games === 75)).toBe(true);
  });

  test("requires three complete later windows and ignores test forecasts issued before training settled", () => {
    const rows = samples();
    expect(assessCalibration(rows.slice(0, 249), now)[0]).toMatchObject({
      status: "testing", trainingGames: 100, windows: 2, adjustment: 0,
    });
    expect(assessCalibration(rows, now)[0]).toMatchObject({
      status: "validated", windows: 3, trainingGames: 100, trainingDays: 20, testGames: 150, metric: "MAE",
      adjustment: 1, baseline: 2, challenger: 1,
    });
    rows[100].captured = rows[99].settled;
    expect(assessCalibration(rows.reverse(), now)[0].status).toBe("testing");
  });

  test("outliers cannot dominate the frozen candidate and later results cannot refit it", () => {
    const rows = samples().map((g, i) => ({ ...g, actual: i === 0 ? 115 : 15 }));
    const a = assessCalibration(rows.slice(0, 100), now)[0];
    expect(a.candidate).toBeCloseTo(0.04);
    const b = assessCalibration(rows, now)[0];
    expect(b).toMatchObject({ candidate: a.candidate, status: "rejected", adjustment: 0 });
    const neutral = assessCalibration(samples().map(g => ({ ...g, actual: 15 })), now)[0];
    expect(neutral).toMatchObject({ candidate: 0, status: "rejected" });
  });

  test("late ingestion cannot move a cached forecast into the holdout", () => {
    const rows = samples();
    const cached = { ...rows[100], targetId: "another player", generated: rows[99].settled };
    expect(assessCalibration([...rows, cached], now)[0]).toMatchObject({
      status: "testing", trainingGames: 100, windows: 2, adjustment: 0,
    });
    cached.generated = iso(Date.parse(cached.generated) + 1);
    expect(assessCalibration([...rows, cached], now)[0].status).toBe("validated");
  });

  test("one bad window vetoes a positive average and cannot be rescued with more test data", () => {
    const rows = samples(450).map((g, i) => i >= 150 && i < 200 ? { ...g, actual: 13 } : g);
    const [r] = assessCalibration(rows, now);
    expect(r.challenger!).toBeLessThan(r.baseline!);
    expect(r).toMatchObject({ adjustment: 0, windows: 7, status: "rejected" });
    const drift = samples(300).map((g, i) => i < 250 ? g : { ...g, actual: 13 });
    expect(assessCalibration(drift, now)[0].status).toBe("rejected");
  });

  test("vetoes high variance across slates and large tail errors even if mean absolute error falls", () => {
    const noisy = samples().map((g, i) => i >= 100 && i % 50 >= 30 ? { ...g, actual: 13 } : g);
    const tail = samples().map((g, i) => i >= 100 && i % 5 === 0 ? { ...g, actual: 0 } : g);
    for (const rows of [noisy, tail]) {
      const [result] = assessCalibration(rows, now);
      expect(result.challenger!).toBeLessThan(result.baseline!);
      expect(result.status).toBe("rejected");
    }
  });

  test("uses Brier score for home-win probabilities and limits the change", () => {
    const rows = samples().map((g, i) => ({ ...g, market: "winner", predicted: 0.5, actual: i % 5 === 0 ? 0 : 1 }));
    const [r] = assessCalibration(rows, now);
    expect(r).toMatchObject({ metric: "Brier", baseline: 0.25, status: "validated", adjustment: 0.02 });
    expect(r.challenger).toBeCloseTo(0.2384);
    expect(correctedForecast("winner", 0.99, 0.02)).toBe(0.999);
    expect(correctedForecast("margin", -5, -100)).toBe(-6.5);
    expect(correctedForecast("assists", 0.1, -0.4)).toBe(0);
    expect(correctedForecast("threes", 4, 40)).toBe(4.25);
    expect(correctedForecast("winner", 1, 0)).toBe(1);
  });

  test.each([601, NaN, Infinity])("an invalid candidate cannot shrink the holdout (%s)", value => {
    const rows = samples().map((g, i) => ({ ...g, challenger: i === 100 ? value : 16 }));
    expect(assessCalibration(rows, now)[0]).toMatchObject({
      paired: true, status: "rejected", games: rows.length, adjustment: 0,
    });
  });

  test("compares pregame role changes as pairs without imposing an additive adjustment", () => {
    const rows = samples().map((g, i) => ({ ...g, challenger: i % 2 === 0 ? 16 : 17 }));
    expect(assessCalibration(rows, now)[0]).toMatchObject({
      paired: true, status: "validated", adjustment: 0, candidate: 0, baseline: 2, challenger: 0.5,
    });
    expect(assessCalibration([...rows.slice(0, -1), ...samples().slice(-1)], now)[0]).toMatchObject({
      status: "rejected", trainingGames: 0, trainingDays: 0,
    });
  });
});
