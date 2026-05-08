import { evaluateTrigger } from "../../src/services/bot/botEngine";

describe("evaluateTrigger", () => {
  it("buy_limit triggers when price <= target", () => {
    expect(evaluateTrigger("buy_limit", 0.25, 0.25)).toBe(true);
    expect(evaluateTrigger("buy_limit", 0.24, 0.25)).toBe(true);
    expect(evaluateTrigger("buy_limit", 0.26, 0.25)).toBe(false);
  });

  it("stop_loss triggers when price falls below stop", () => {
    expect(evaluateTrigger("stop_loss", 0.14, 0.15)).toBe(true);
    expect(evaluateTrigger("stop_loss", 0.15, 0.15)).toBe(true);
    expect(evaluateTrigger("stop_loss", 0.16, 0.15)).toBe(false);
  });

  it("take_profit triggers when price rises above target", () => {
    expect(evaluateTrigger("take_profit", 0.7, 0.7)).toBe(true);
    expect(evaluateTrigger("take_profit", 0.71, 0.7)).toBe(true);
    expect(evaluateTrigger("take_profit", 0.69, 0.7)).toBe(false);
  });

  it("returns false for unknown rule types", () => {
    expect(evaluateTrigger("unknown", 0.5, 0.5)).toBe(false);
  });
});
