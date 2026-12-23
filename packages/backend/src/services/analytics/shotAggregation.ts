/**
 * Shot Aggregation Service
 *
 * Aggregates shot data into hex/bin grids or predefined court zones.
 * Court coordinates follow NBA standard: x in [-250, 250], y in [-47, 423] (tenths of feet).
 *
 * Two modes:
 * - "hex": divides court into hexagonal bins (default bin size: 30 units ≈ 3 feet)
 * - "zone": groups shots by named zones (paint, mid-range, corner 3, above-break 3, etc.)
 */

interface ShotInput {
  x: number;
  y: number;
  made: boolean;
  shotType: string;
  shotZone?: string | null;
  shotDistance?: number | null;
}

interface AggregationOptions {
  mode: "hex" | "zone";
  minAttempts: number;
  binSize?: number; // hex bin size in coordinate units (default 30)
}

interface ShotBin {
  binKey: string;
  centerX: number;
  centerY: number;
  attempts: number;
  makes: number;
  fgPct: number;
  expectedPoints: number;
  sampleSize: number;
}

interface ZoneBin {
  zone: string;
  attempts: number;
  makes: number;
  fgPct: number;
  expectedPoints: number;
  sampleSize: number;
}

type AggregationResult = { mode: "hex"; bins: ShotBin[] } | { mode: "zone"; zones: ZoneBin[] };

// --- Named zone classification ---
// Based on standard NBA shot zone chart
function classifyZone(x: number, y: number): string {
  const dist = Math.sqrt(x * x + y * y);

  // Restricted area: within 40 units (4 feet) of basket
  if (dist <= 40) return "Restricted Area";

  // Paint (non-restricted): within the lane, y < 190 and |x| < 80
  if (Math.abs(x) < 80 && y < 190 && y >= 0) return "Paint (Non-RA)";

  // All inputs are tenths of feet. The straight sideline meets the arc
  // at the intersection of x = ±220 and r = 237.5.
  if (y <= Math.sqrt(237.5 ** 2 - 220 ** 2) && Math.abs(x) > 220) return x > 0 ? "Right Corner 3" : "Left Corner 3";

  // Above the break 3: beyond arc
  if (dist > 237.5) {
    if (x > 80) return "Right Wing 3";
    if (x < -80) return "Left Wing 3";
    return "Center 3";
  }

  // Mid-range zones
  if (x > 80) return "Right Mid-Range";
  if (x < -80) return "Left Mid-Range";
  return "Center Mid-Range";
}

// --- Hex binning ---
function hexBinKey(x: number, y: number, size: number): { key: string; cx: number; cy: number } {
  // Offset hex grid: shift every other row by half a bin
  const row = Math.round(y / (size * 0.866)); // 0.866 ≈ sqrt(3)/2
  const colOffset = row % 2 === 0 ? 0 : size / 2;
  const col = Math.round((x - colOffset) / size);
  const cx = col * size + colOffset;
  const cy = row * size * 0.866;
  return { key: `${col},${row}`, cx: Math.round(cx), cy: Math.round(cy) };
}

export function isFreeThrow(shotType: string): boolean {
  return /(?:\bfree[ _-]*throw\b|^\s*ft\b)/i.test(shotType);
}

function pointsForShot(shotType: string, made: boolean): number {
  if (!made) return 0;
  if (isFreeThrow(shotType)) return 1;
  return /^\s*(?:3|three)\s*$/i.test(shotType) ||
    /\b(?:3|three)[ _-]*(?:pts?|points?|pointer)\b/i.test(shotType) ? 3 : 2;
}

export function getShotAggregation(shots: ShotInput[], options: AggregationOptions): AggregationResult {
  const { mode, minAttempts, binSize = 30 } = options;
  shots = shots.filter(s => !isFreeThrow(s.shotType));

  if (mode === "zone") {
    const zoneMap = new Map<string, { attempts: number; makes: number; totalExpectedPts: number }>();

    for (const shot of shots) {
      const zone = shot.shotZone ?? classifyZone(shot.x, shot.y);
      const entry = zoneMap.get(zone) ?? { attempts: 0, makes: 0, totalExpectedPts: 0 };
      entry.attempts++;
      if (shot.made) entry.makes++;
      entry.totalExpectedPts += pointsForShot(shot.shotType, shot.made);
      zoneMap.set(zone, entry);
    }

    const zones: ZoneBin[] = [];
    for (const [zone, data] of zoneMap) {
      if (data.attempts >= minAttempts) {
        zones.push({
          zone,
          attempts: data.attempts,
          makes: data.makes,
          fgPct: data.makes / data.attempts,
          expectedPoints: data.totalExpectedPts / data.attempts,
          sampleSize: data.attempts,
        });
      }
    }

    return { mode: "zone", zones: zones.sort((a, b) => b.attempts - a.attempts) };
  }

  // Hex binning
  const binMap = new Map<string, { cx: number; cy: number; attempts: number; makes: number; totalExpectedPts: number }>();

  for (const shot of shots) {
    const { key, cx, cy } = hexBinKey(shot.x, shot.y, binSize);
    const entry = binMap.get(key) ?? { cx, cy, attempts: 0, makes: 0, totalExpectedPts: 0 };
    entry.attempts++;
    if (shot.made) entry.makes++;
    entry.totalExpectedPts += pointsForShot(shot.shotType, shot.made);
    binMap.set(key, entry);
  }

  const bins: ShotBin[] = [];
  for (const [binKey, data] of binMap) {
    if (data.attempts >= minAttempts) {
      bins.push({
        binKey,
        centerX: data.cx,
        centerY: data.cy,
        attempts: data.attempts,
        makes: data.makes,
        fgPct: data.makes / data.attempts,
        expectedPoints: data.totalExpectedPts / data.attempts,
        sampleSize: data.attempts,
      });
    }
  }

  return { mode: "hex", bins: bins.sort((a, b) => b.attempts - a.attempts) };
}

// Re-export for tests
export { classifyZone, hexBinKey, pointsForShot };
export type { ShotInput, AggregationOptions, ShotBin, ZoneBin, AggregationResult };
