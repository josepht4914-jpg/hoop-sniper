// A pregame quote and its forecast must come from one run. The legacy
// prediction table retains the first quote but updates the projection.
// Only use that fallback when its two timestamps still match.
import { z } from "zod";

// The schedule can move without changing gameId. Only legacy reports
// lack an issued tip. A later game edit invalidates their pregame use,
// while score writes after tip must leave archived reports readable.
export function forecastMatchesTip(
  analysis: { modelProjection?: unknown; generatedAt: Date },
  game: { date: Date; updatedAt?: Date },
  asOf = Date.now(),
): boolean {
  const summary = analysis.modelProjection;
  if (summary && typeof summary === "object" && "issuedTip" in summary) {
    return summary.issuedTip === game.date.toISOString();
  }
  return +game.date <= asOf || !game.updatedAt || game.updatedAt <= analysis.generatedAt;
}

export function identifiedBook(book: unknown): book is string {
  // Missing totals used to be published with the literal source "book".
  return typeof book === "string" && !!book.trim() && book.trim().length <= 100 &&
    book.trim() !== "book" && !/^(?:unknown|implied)$/i.test(book.trim());
}

// A price may be refreshed after the original projection was issued.
// Compare its own observation time with the read clock and tipoff.
const propQuote = z.object({
  value: z.number().finite().positive(),
  book: z.string().trim().refine(identifiedBook),
  capturedAt: z.string().datetime(),
  isPregame: z.literal(true).optional(),
});
export function verifiedPropQuote(raw: unknown, asOf: number, tip: number) {
  const result = propQuote.safeParse(raw);
  if (!result.success) return;
  const when = Date.parse(result.data.capturedAt);
  if (when <= asOf && when < tip) return result.data;
}

export function savedVersion(value: unknown) {
  return typeof value === "string" && /^v[0-9]+$/.test(value) ? value : undefined;
}

// Older reports only stamped their players. All rows from a single
// analysis must agree before we can infer a version for its game lines.
export function reportVersion(version: unknown, players: unknown) {
  if (version != null) return savedVersion(version);
  if (!Array.isArray(players) || !players.length) return;
  const first = savedVersion(players[0]?.projectionVersion);
  return first && players.every(p => p?.projectionVersion === first) ? first : undefined;
}

const saved = z.object({
  projectionVersion: z.unknown().optional(),
  impliedMargin: z.number().finite(),
  impliedTotal: z.number().positive().finite(),
  markets: z.object({
    observedAt: z.string().datetime(),
    homeSpread: z.number().finite().optional(),
    spreadBook: z.string().trim().min(1).max(100).optional(),
    total: z.number().positive().finite().optional(),
    totalBook: z.string().trim().min(1).max(100).optional(),
  }),
});

type Prediction = {
  predictedAt: Date;
  predictedHomeMargin: number;
  calibratedHomeMargin: number | null;
  predictedTotal: number;
  calibratedTotal: number | null;
  bookCapturedAt: Date | null;
  bookSpreadHome: number | null;
  bookSpreadBook: string | null;
  bookTotal: number | null;
  bookTotalBook: string | null;
};

export function marketPair(
  prediction: Prediction,
  analysis: { generatedAt: Date; modelProjection: unknown; playerProjections?: unknown } | undefined,
  tip: Date,
  asOf: Date,
  gameUpdatedAt?: Date,
) {
  const beforeTip = (when: Date) => when <= asOf && when < tip;
  if (!beforeTip(prediction.predictedAt)) return;
  // A rescheduled analysis cannot authorize the legacy prediction fallback.
  if (analysis && !forecastMatchesTip(analysis, { date: tip, updatedAt: gameUpdatedAt }, +asOf)) return;
  if (analysis && beforeTip(analysis.generatedAt)) {
    const result = saved.safeParse(analysis.modelProjection);
    if (result.success) {
      const { markets, impliedMargin, impliedTotal } = result.data;
      if (!(Date.parse(markets.observedAt) <= +analysis.generatedAt)) return;
      return {
        ...markets, margin: impliedMargin, projectedTotal: impliedTotal,
        generatedAt: analysis.generatedAt.toISOString(),
        projectionVersion: reportVersion(result.data.projectionVersion, analysis.playerProjections),
      };
    }
  }
  if (tip > asOf && gameUpdatedAt && gameUpdatedAt > prediction.predictedAt) return;
  if (!prediction.bookCapturedAt || +prediction.bookCapturedAt !== +prediction.predictedAt) return;
  return {
    // This fallback has no projection version. Never borrow it from a
    // different analysis just because the two refer to the same game.
    generatedAt: prediction.predictedAt.toISOString(),
    projectionVersion: undefined,
    observedAt: prediction.bookCapturedAt.toISOString(),
    homeSpread: prediction.bookSpreadHome,
    spreadBook: prediction.bookSpreadBook?.trim(),
    total: prediction.bookTotal,
    totalBook: prediction.bookTotalBook?.trim(),
    margin: prediction.calibratedHomeMargin ?? prediction.predictedHomeMargin,
    projectedTotal: prediction.calibratedTotal ?? prediction.predictedTotal,
  };
}
