// Shadow forecast only. Do not multiply published projections by this ratio
// unless a prospective evaluation has validated the change.
type Absence = { id: string; name: string };
type Player = { id: string; min: number; basis: { recent?: { games: number } } };
type Season = { id: string; games: number; line: { min: number } };
type Box = { date: number; team: ReadonlyMap<string, { min: number }>; complete: boolean };
type Candidate = { minutes: number; games: number; absences: string[] };

export function confirmedOut(flags: readonly (Absence & { status: string })[]): Absence[] {
  // Doubtful players are withheld from the public board but are not confirmed out.
  const out = flags.filter(f => /^(out|suspended|inactive|ofs|ir|out for season)$/i.test(f.status));
  return [...new Map(out.map(f => [f.id, f])).values()];
}

// The caller passes one team, after filtering inactive players and applying
// the 240-minute cap. Compare with roles observed under the same joint
// absence, never add independent bonuses for overlapping injuries.
export function rotationCandidates(
  players: readonly Player[], out: readonly Absence[], roster: readonly Season[],
  boxes: readonly Box[], now: number,
): Map<string, Candidate> {
  const candidates = new Map<string, Candidate>();
  const regulars = out.filter(f => roster.some(p =>
    p.id === f.id && p.games >= 6 && p.line.min / p.games >= 20));
  if (!regulars.length) return candidates;
  const absences = regulars.map(p => p.name);
  const history = new Map<number, Box>();
  for (const b of boxes) {
    if (!b.complete || !(b.date < now) || regulars.some(p => b.team.has(p.id))) continue;
    // Integer ESPN minutes can differ from 240 by a few minutes. Avoid
    // extrapolating a short box score or overtime rotation to regulation.
    const total = [...b.team.values()].reduce((n, p) => n + p.min, 0);
    if (Math.abs(240 - total) <= 5) history.set(b.date, b);
  }
  if (history.size < 2) return candidates;
  const sample = [...history.values()].sort((a, b) => b.date - a.date).slice(0, 3);
  // Integer tenths make the cap exact, including after per-player rounding.
  const base = new Map(players.map(p => [p.id, Math.round(p.min * 10)]));
  let room = 2400 - [...base.values()].reduce((sum, m) => sum + m, 0);
  let demand = 0;
  const shifts = new Map<string, { games: number; delta: number }>();
  for (const p of players) {
    if (!p.basis.recent || p.basis.recent.games < 2 || p.min <= 0) continue;
    const gaps = sample.flatMap(b => {
      const line = b.team.get(p.id);
      return line && line.min > 0 && line.min <= 48 ? [line.min - p.min] : [];
    });
    if (gaps.length < 2) continue;
    // The published minutes already use recent games. Move only toward a
    // repeated residual, bounded by the less extreme game for n=2 and by
    // the median for n=3. Shrink toward the baseline with six prior games.
    gaps.sort((a, b) => a - b);
    const shift = gaps.length === 3 ? gaps[1] : Math.max(0, gaps[0]) + Math.min(0, gaps[1]);
    const shrunk = shift * gaps.length / (6 + gaps.length);
    const cap = Math.min(2.5, p.min * .2);
    const delta = Math.trunc(10 * Math.max(-cap, Math.min(cap, 42 - p.min, shrunk)));
    if (delta > 0) demand += delta;
    else room -= delta;
    shifts.set(p.id, { delta, games: gaps.length });
  }
  for (const [id, { delta, games }] of shifts) {
    const allowed = delta > 0 && demand > room ? Math.floor(delta * Math.max(0, room) / demand) : delta;
    candidates.set(id, { minutes: (base.get(id)! + allowed) / 10, games, absences });
  }
  return candidates;
}
