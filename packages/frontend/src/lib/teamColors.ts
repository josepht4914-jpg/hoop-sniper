// Team brand colors + contrast helpers. Extracted from
// UpcomingGamesPage so the many consumers (PlayersPage, BestBetsPage,
// EloPage, TeamLogo, ...) don't have to import the 4,000-line page
// module — that shared import was the structural blocker for
// route-level code splitting.

// Primary team colors — official NBA brand colors, tuned slightly for
// readability on a white background (a few hex codes bumped a touch darker).
export const TEAM_COLOR: Record<string, string> = {
  ATL: "#E03A3E",
  BOS: "#007A33",
  BKN: "#000000",
  CHA: "#1D1160",
  CHI: "#CE1141",
  CLE: "#860038",
  DAL: "#00538C",
  DEN: "#0E2240",
  DET: "#C8102E",
  GSW: "#1D428A",
  HOU: "#CE1141",
  IND: "#002D62",
  LAC: "#C8102E",
  LAL: "#552583",
  MEM: "#5D76A9",
  MIA: "#98002E",
  MIL: "#00471B",
  MIN: "#0C2340",
  NOP: "#0C2340",
  NYK: "#F58426",
  OKC: "#007AC1",
  ORL: "#0077C0",
  PHI: "#006BB6",
  PHX: "#1D1160",
  POR: "#E03A3E",
  SAC: "#5A2D81",
  SAS: "#111111",
  TOR: "#CE1141",
  UTA: "#002B5C",
  WAS: "#002B5C",
};

const ESPN_CODES: Record<string,string> = {
  GS: "GSW", NY: "NYK", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS",
};
export function teamColor(abbrev: string): string {
  const code = abbrev.toUpperCase();
  return TEAM_COLOR[ESPN_CODES[code] ?? code] ?? "#0f172a";
}

// ---------------------------------------------------------------------------
// Readable team color — same brand color as `teamColor`, but pushed toward
// white or black if the raw hex would have insufficient contrast against
// the active theme background. Pure black (BKN, SAS) and very dark blues
// (DEN, MIN, NOP, IND, WAS) disappear in dark mode; very light hexes
// (NYK orange) wash out on a white canvas. Uses WCAG relative luminance
// + a contrast threshold of 4.0 (between AA-large 3.0 and AA-body 4.5)
// so brand identity stays recognizable when the raw hex is fine and we
// only nudge it when needed.
function srgbLuminance(hex: string): number {
  const c = hex.replace("#", "");
  if (c.length !== 6) return 0.5;
  const toLin = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLin(parseInt(c.slice(0, 2), 16));
  const g = toLin(parseInt(c.slice(2, 4), 16));
  const b = toLin(parseInt(c.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function teamBadgeText(background: string) {
  return srgbLuminance(background) > 0.179 ? "#000000" : "#ffffff";
}

function contrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixHex(a: string, b: string, t: number): string {
  const ca = a.replace("#", "");
  const cb = b.replace("#", "");
  const mix = (i: number): string => {
    const x = parseInt(ca.slice(i, i + 2), 16);
    const y = parseInt(cb.slice(i, i + 2), 16);
    const v = Math.round(x * (1 - t) + y * t);
    return v.toString(16).padStart(2, "0");
  };
  return `#${mix(0)}${mix(2)}${mix(4)}`;
}

export function readableTeamColor(abbrev: string, theme: "light" | "dark"): string {
  const base = teamColor(abbrev);
  // Background luminance — close to actual --bg-base / surface in
  // each theme. Slight conservatism (a touch lighter than pure white,
  // a touch darker than pure black) since the text usually sits on a
  // surface card rather than the page background.
  const bgHex = theme === "light" ? "#ffffff" : "#0f172a";
  const bgLum = srgbLuminance(bgHex);
  const targetHex = theme === "light" ? "#000000" : "#ffffff";
  // Threshold of 4.0 — body text wants 4.5 by WCAG AA but team
  // names here render bold which qualifies as "large text" (3.0 is
  // the AA bar). 4.0 sits between, keeping the color recognizably
  // the team's brand while staying legible.
  const TARGET_CONTRAST = 4;
  let cr = contrastRatio(srgbLuminance(base), bgLum);
  if (cr >= TARGET_CONTRAST) return base;
  let t = 0;
  let adjusted = base;
  // Mix in 12% increments toward white/black until we clear the
  // contrast bar. Cap at 70% mix so the brand color is never fully
  // washed out (BKN black would otherwise become near-white,
  // unrecognizable).
  while (cr < TARGET_CONTRAST && t < 0.7) {
    t += 0.12;
    adjusted = mixHex(base, targetHex, t);
    cr = contrastRatio(srgbLuminance(adjusted), bgLum);
  }
  return adjusted;
}
