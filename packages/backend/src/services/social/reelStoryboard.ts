// Reel storyboard — turns a set of picks into N keyframes for the
// multi-scene reel. Each "scene" is a 1080×1920 SVG that ffmpeg
// concatenates with crossfade transitions into a single mp4.
//
// Structure (15 second runtime):
//   Scene 1 (intro, 3s)  — brand + date
//   Scene 2 (hero, 4s)   — top pick, big number reveal
//   Scene 3 (support, 3s) — second pick
//   Scene 4 (support, 3s) — third pick
//   Scene 5 (outro, 2s)  — CTA + URL
//
// Same SVG is exported as a PNG for the IG carousel (slideshow) and
// a separate-resolution variant for Twitter (1200×675 landscape) so
// one render pass feeds all three video / image-only / carousel
// outputs.

import type { BestBet, BestGameBet } from "../bestBets/computeBestBets";
import { SITE_BEST_BETS_HOST_PATH } from "./brand";

export type Scene =
  | { kind: "intro"; dateLabel: string; brand: string }
  | { kind: "hero-player"; pick: BestBet; rank: number }
  | { kind: "hero-game"; pick: BestGameBet; rank: number }
  | { kind: "outro"; brandUrl: string };

export interface Storyboard {
  scenes: Scene[];
  // Total reel duration in seconds (sum of scene durations).
  totalSeconds: number;
  // Per-scene durations parallel to `scenes`. Used by the encoder
  // to build the ffmpeg xfade timing.
  durations: number[];
}

const SCENE_DURATIONS = {
  intro: 3,
  "hero-player": 4,
  "hero-game": 4,
  outro: 2,
} as const;

// Build a 4-6 scene storyboard from the top picks. Caps the body
// at 3 picks (intro + 3 picks + outro = 5 scenes), which gives
// ~14-17 seconds depending on which scene types fire — solid Reels
// length without overstaying.
export function buildStoryboard(input: {
  top: BestBet[];
  gameBets: BestGameBet[];
  now: Date;
  brand?: string;
}): Storyboard {
  const brand = input.brand ?? "HOOP SNIPER";
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
  })
    .format(input.now)
    .toUpperCase();

  const scenes: Scene[] = [{ kind: "intro", dateLabel, brand }];

  // Body: prefer player props (more visually striking), fall back
  // to game lines if no player picks. Cap at 3 body scenes so the
  // reel stays under ~17s.
  const bodyPicks = input.top.slice(0, 3);
  let rank = 1;
  for (const p of bodyPicks) {
    scenes.push({ kind: "hero-player", pick: p, rank: rank++ });
  }
  if (bodyPicks.length < 3) {
    for (const g of input.gameBets.slice(0, 3 - bodyPicks.length)) {
      scenes.push({ kind: "hero-game", pick: g, rank: rank++ });
    }
  }

  scenes.push({ kind: "outro", brandUrl: SITE_BEST_BETS_HOST_PATH });

  const durations = scenes.map((s) => SCENE_DURATIONS[s.kind]);
  return {
    scenes,
    durations,
    totalSeconds: durations.reduce((a, b) => a + b, 0),
  };
}
