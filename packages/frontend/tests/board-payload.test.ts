import { expect, it } from "bun:test";
import { checkedBoard } from "../src/lib/boardPayload";

const spread = {
  gameId:"game", gameLabel:"DAL @ BOS", market:"spread", bookSource:"QA",
  side:"away", modelValue:1, bookLine:-5, edge:-4, score:1.6,
};

it("checks the point arithmetic before presenting a selection", () => {
  const total = {...spread, market:"total", side:"under", modelValue:220, bookLine:224};
  for (const value of [spread, total, {...spread, modelValue:-4, bookLine:0},
      {...spread, side:"home", bookLine:3, edge:4}]) {
    expect(checkedBoard({data:[], gameBets:[value]}, false)).toMatchObject({gameBets:[value]});
  }
  for (const value of [{...spread, side:"home", edge:6}, {...spread, edge:-2},
      {...spread, modelValue:5, edge:-0.01}, {...total, edge:-6}, {...total, side:"over"}]) {
    expect(() => checkedBoard({data:[], gameBets:[value]}, false)).toThrow("Invalid game line");
  }
});

it("filters legacy spread-derived probabilities without discarding real spreads or pregame quotes", () => {
  const quote = {...spread, market:"moneyline", modelValue:0.62, bookLine:0.55, edge:-0.07};
  const gameBets = [spread, {...quote, rationale:"vs spread-implied 55%"}, {...quote, bookSource:"implied"}, quote];
  expect(checkedBoard({data:[], gameBets, totalQualifyingGames:4}, false))
    .toMatchObject({gameBets:[spread, quote], totalQualifyingGames:2});
});
