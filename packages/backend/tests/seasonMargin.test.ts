import { expectedScore } from "../src/services/analytics/elo";
import { seasonHomeMargin } from "../src/services/analytics/seasonMargin";

test("recovers a signed home margin without a second venue adjustment", () => {
  expect(seasonHomeMargin(0.5)).toBe(0);
  const equal = expectedScore(1505, 1505, 40);
  expect(seasonHomeMargin(equal)).toBeCloseTo(1.992508624, 8);
  const awayFavored = expectedScore(1505 - 25, 1605 + 5, 40);
  expect(seasonHomeMargin(awayFavored)).toBeCloseTo(-4.483144404, 8);
  expect(seasonHomeMargin(1 - awayFavored)).toBeCloseTo(4.483144404, 8);
});

test("declines invalid or saturated probabilities", () => {
  for (const p of [NaN, Infinity, -Infinity, -0.001, 0, 1, 1.01]) expect(seasonHomeMargin(p)).toBeNull();
});
