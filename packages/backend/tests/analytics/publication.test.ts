import type { PrismaClient } from "@prisma/client";
import { forecastPublication } from "../../src/services/analytics/publishForecast";

function fixture() {
  const tip = Date.now() + 3_600_000;
  const tx = { game: { findUnique: jest.fn().mockResolvedValue({ date: new Date(tip) }) } };
  const db = { $transaction: jest.fn(fn => fn(tx)) } as unknown as PrismaClient;
  const controller = new AbortController();
  const snapshot = jest.fn(async () => {});
  const publication = forecastPublication(db, "game", tip, controller.signal);
  publication.stage(snapshot);
  return { publication, snapshot, controller, tx, db };
}

test("an optimistic loser or failed report write cannot contribute a training example", async () => {
  const { publication, snapshot } = fixture();
  expect(await publication.save(async () => null)).toBeNull();
  await expect(publication.save(async () => { throw Error("lost"); })).rejects.toThrow("lost");
  expect(snapshot).not.toHaveBeenCalled();
});

test("winner records the forecast inside the publication transaction, after saving", async () => {
  const { publication, snapshot, tx } = fixture();
  expect(await publication.save(async client => {
    expect(client).toBe(tx);
    expect(snapshot).not.toHaveBeenCalled();
    return 1;
  })).toEqual(1);
  expect(snapshot).toHaveBeenCalledWith(tx);
});

test("an abandoned writer rolls back and a moved tip cannot publish", async () => {
  const { publication, controller, tx, snapshot } = fixture();
  tx.game.findUnique.mockResolvedValueOnce({ date: new Date(0) });
  const save = jest.fn(async () => 1);
  expect(await publication.save(save)).toBeNull();
  expect(save).not.toHaveBeenCalled();
  snapshot.mockImplementationOnce(async () => controller.abort(Error("timeout")));
  await expect(publication.save(save)).rejects.toThrow("timeout");
});
