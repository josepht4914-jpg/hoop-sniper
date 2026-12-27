import { assessCalibration, type CalibrationRow } from "../../src/services/analytics/walkForward";

const hour = 3_600_000;
const start = Date.UTC(2026, 0, 1, 20);
const end = Date.UTC(2026, 3, 1);
const iso = (t: number) => new Date(t).toISOString();

// Every fixture in a slate is published and settled together. Game counts
// are specified explicitly so no test has to infer its own split from scores.
function slates(first: number, counts: number[]): CalibrationRow[] {
  return counts.flatMap((count, d) => {
    const tip = start + (first + d) * 24 * hour;
    return Array.from({ length: count }, (_, i) => ({
      gameId: `${first + d}:${i}`, targetId: "A", model: "trial", market: "points",
      captured: iso(tip - hour), tip: iso(tip), settled: iso(tip + 3 * hour),
      predicted: 15, actual: 17,
    }));
  });
}

const train = slates(0, [8, 8, ...Array(12).fill(7)]); // 100 games, 14 slates
const week = [8, 7, 7, 7, 7, 7, 7]; // 50 games
const trial = [...train, ...slates(14, [...week, ...week, ...week])];
const balanced = [...train, ...slates(14, Array(21).fill(8))];
const check = (rows: CalibrationRow[], asOf = end) => assessCalibration(rows, asOf)[0];

test("the fourteenth slate starts at noon UTC and a settlement batch cannot split training", () => {
  const prior = slates(0, Array(13).fill(8)).map(r => ({ ...r, predicted: 17 }));
  const noon = Date.UTC(2026, 0, 14, 12);
  const settled = noon + 3 * hour;
  const batch = slates(13, [3]).map(r => ({
    ...r, captured: iso(noon - hour), tip: iso(noon), settled: iso(settled), predicted: 13,
  }));
  expect(check([...prior, ...batch.map(r => ({ ...r, tip: iso(noon - 1) }))])).toMatchObject({
    status: "collecting", trainingGames: 107, trainingDays: 13,
  });
  const rows = [...prior, ...batch];
  expect(check(rows, settled - 1)).toMatchObject({ status: "collecting", games: 104, trainingDays: 13 });
  const at = check(rows, settled);
  expect(at).toMatchObject({ status: "testing", trainingGames: 107, trainingDays: 14 });
  // Three misses of four points, 104 perfect forecasts and the 100-game neutral prior.
  expect(at.candidate).toBeCloseTo(12 / 207, 12);
});

test("a delayed player result can exclude a whole slate issued exactly at the training cutoff", () => {
  const issue = Date.parse(trial[100].captured);
  const lateTarget = { ...train[99], targetId: "B", settled: iso(issue) };
  expect(check([...trial, { ...lateTarget, settled: iso(issue - 1) }])).toMatchObject({
    trainingGames: 100, testGames: 150, windows: 3, status: "validated",
  });
  // The first eight forecasts were already issued. The next two complete
  // windows each contain six seven-game days and the following eight-game day.
  expect(check([...trial, lateTarget])).toMatchObject({
    trainingGames: 100, testGames: 100, windows: 2, status: "testing", adjustment: 0,
  });
});

test("a window needs both 50 games and seven days and keeps the entire closing slate", () => {
  const sixDays = [...train, ...slates(14, [10, 8, 8, 8, 8, 8])];
  expect(check(sixDays)).toMatchObject({ windows: 0, testGames: 0, baseline: null, challenger: null });
  const short = [...sixDays, ...slates(20, [3]), ...slates(21, Array(7).fill(7))];
  expect(check(short)).toMatchObject({ windows: 1, testGames: 53 });
  const two = [...short, ...slates(28, [2])];
  expect(check(two)).toMatchObject({ windows: 2, testGames: 104, adjustment: 0 });
  expect(check([...two, ...slates(29, week)])).toMatchObject({
    windows: 3, testGames: 154, status: "validated", adjustment: 1,
  });
});

test("conflicting replays at a later capture exclude the same fixture in all six arrival orders", () => {
  const rest = trial.slice(0, -1);
  const first = trial[249];
  const a = { ...first, captured: iso(Date.parse(first.tip) - 1), predicted: 16 };
  const b = { ...a, predicted: 17 };
  expect(check([...rest, a, first, a])).toMatchObject({ status: "validated", baseline: 2 });
  const excluded = check(rest);
  expect(excluded).toMatchObject({ status: "testing", games: 249, adjustment: 0 });
  for (const order of [[first,a,b], [first,b,a], [a,first,b], [a,b,first], [b,first,a], [b,a,first]]) {
    expect(check([...rest, ...order])).toEqual(excluded);
  }
});

test("the minimum relative gain accepts exactly one percent but rejects one binary step below it", () => {
  // Baseline MAE is 25. A quarter point is exactly 1%, with no variance
  // between slates and no competing change in the direction of squared loss.
  for (const delta of [-1 / 1024, 0, 1 / 1024]) {
    const rows = trial.map(r => ({ ...r, actual: 40, challenger: 15.25 + delta }));
    expect(check(rows)).toMatchObject({
      paired: true, baseline: 25, challenger: 24.75 - delta, adjustment: 0,
      status: delta < 0 ? "rejected" : "validated",
    });
  }
});

test("dispersion is measured across slates, even when every game in each slate agrees", () => {
  // Twenty daily gains of 3 and one loss L give mean (60-L)/21 and
  // standard error (3+L)/21. They meet the 3.5-SE threshold at L=11.
  // Six good days in the opening week easily cover one loss in both metrics.
  for (const loss of [11 - 1 / 1024, 11 + 1 / 1024]) {
    const rows = balanced.map(r => r.gameId.startsWith("14:")
      ? { ...r, predicted: 20, actual: 20, challenger: 20 + loss }
      : { ...r, predicted: 10, actual: 20, challenger: 13 });
    const result = check(rows);
    expect(result.baseline).toBeCloseTo(200 / 21, 12);
    expect(result.challenger).toBeCloseTo((140 + loss) / 21, 12);
    expect(result.status).toBe(loss < 11 ? "validated" : "rejected");
  }
});

test("paired errors weight games equally even when weighting by player would reverse the decision", () => {
  // Seven games improve from 2 to 1. One game worsens from 1 to 2, first
  // with a single player and then with twenty players making the same miss.
  for (const players of [1, 20]) {
    const rows = balanced.flatMap(r => r.gameId.endsWith(":7")
      ? Array.from({ length: players }, (_, i) => ({ ...r, targetId: String(i), predicted: 16, challenger: 15 }))
      : [{ ...r, challenger: 16 }]);
    expect(check(rows.reverse())).toMatchObject({
      paired: true, status: "validated", testGames: 168, baseline: 15 / 8, challenger: 9 / 8, adjustment: 0,
    });
  }
});

test("a better Brier score still fails when the likelihood of the observed outcomes falls", () => {
  // Against 50/50, seven hits at 75% and one surprise at p have joint
  // likelihood ratio (3/2)^7 * 2p, below 1 for 1/64 and above 1 for 1/32.
  for (const actual of [0, 1]) {
    for (const p of [1 / 64, 1 / 32]) {
      const rows = balanced.map(r => {
        const observedProbability = r.gameId.endsWith(":7") ? p : 0.75;
        return { ...r, market: "winner", actual, predicted: 0.5,
          challenger: actual ? observedProbability : 1 - observedProbability };
      });
      const result = check(rows);
      expect(result).toMatchObject({ metric: "Brier", paired: true, baseline: 0.25, adjustment: 0 });
      expect(result.challenger).toBeCloseTo((7 / 16 + (1 - p) ** 2) / 8, 12);
      expect(result.status).toBe(p === 1 / 64 ? "rejected" : "validated");
    }
  }
});
