// A pregame quote and its forecast must come from one run. The legacy
// prediction table retains the first quote but updates the projection.
// Only use that fallback when its two timestamps still match.
import { z } from "zod";

const saved = z.object({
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
  analysis: { generatedAt: Date; modelProjection: unknown } | undefined,
  tip: Date,
  asOf: Date,
) {
  const beforeTip = (when: Date) => when <= asOf && when < tip;
  if (!beforeTip(prediction.predictedAt)) return;
  if (analysis && beforeTip(analysis.generatedAt)) {
    const result = saved.safeParse(analysis.modelProjection);
    if (result.success) {
      const { markets, impliedMargin, impliedTotal } = result.data;
      if (!(Date.parse(markets.observedAt) <= +analysis.generatedAt)) return;
      return { ...markets, margin: impliedMargin, projectedTotal: impliedTotal };
    }
  }
  if (!prediction.bookCapturedAt || +prediction.bookCapturedAt !== +prediction.predictedAt) return;
  return {
    observedAt: prediction.bookCapturedAt.toISOString(),
    homeSpread: prediction.bookSpreadHome,
    spreadBook: prediction.bookSpreadBook?.trim(),
    total: prediction.bookTotal,
    totalBook: prediction.bookTotalBook?.trim(),
    margin: prediction.calibratedHomeMargin ?? prediction.predictedHomeMargin,
    projectedTotal: prediction.calibratedTotal ?? prediction.predictedTotal,
  };
}
