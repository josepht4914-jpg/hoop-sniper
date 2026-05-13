// Topic library for the educational slideshow pipeline. Each topic is a
// concept-level lesson on better NBA prop betting, set up to rotate
// through the daily slideshow cron so the same topic doesn't fire two
// posts in a row.
//
// Each topic gives the content generator (educationalSlideshow.ts):
//   - `headline`  : the LOUD opening hook for slide 1
//   - `setup`     : a 1-line framing so the model knows what we're teaching
//   - `outline`   : the 4-6 teach points to expand into middle slides
//   - `closer`    : the "how Hoop Sniper applies this" angle for the apply slide
//   - `tone`      : voice variant (hot-take / educational / myth-busting)
//
// Adding a topic: append an entry. The orchestrator picks the topic
// that's been used least recently (or accepts an explicit topicSlug
// override for ad-hoc generation).
//
// Voice integrity: NO em-dashes (`—`) or en-dashes (`–`) in any string
// here. They flow directly into AI prompts and into the deterministic
// fallback template, where they ship verbatim to social. The whole
// reason we ban em-dashes is to avoid being flagged as AI-generated, so
// the source material can't contain them. Use commas, colons, periods,
// or line breaks. There's a unit test that asserts this.

export type SlideshowTone = "hot-take" | "educational" | "myth-busting";

export interface SlideshowTopic {
  slug: string;
  headline: string;
  setup: string;
  outline: string[];
  closer: string;
  tone: SlideshowTone;
}

export const SLIDESHOW_TOPICS: SlideshowTopic[] = [
  {
    slug: "line-shopping",
    headline: "YOU'RE LEAVING 3% ON THE TABLE",
    setup:
      "Most books set their own prop lines. A 0.5 point difference on the same prop is the difference between a coin flip and a cash. Line shopping is the easiest edge in betting and most bettors skip it.",
    outline: [
      "Books don't share a single line. DK, FD, MGM, Caesars each set their own",
      "A typical NBA prop varies by 0.5 to 1.5 points across the major books",
      "On 50/50 props, 1 point is roughly 8-10% of EV. Huge over a season",
      "Most bettors stick with one book out of habit and pay the toll on every bet",
      "Hoop Sniper surfaces the best line across books on every pick we publish",
    ],
    closer:
      "Every pick on Hoop Sniper shows the best-available line and which book it's at, so you're not leaving free EV on the table.",
    tone: "educational",
  },
  {
    slug: "bankroll-units",
    headline: "WHY YOU KEEP GOING BROKE",
    setup:
      "It's almost never picks. It's bankroll. Most bettors stake 5-10% per play, which guarantees ruin even with a winning model. Proper unit sizing is the difference between compounding and busting.",
    outline: [
      "A 1u stake = 1% of your bankroll, no more",
      "Even a 55% model bets risk ruin if you stake 5%+ per play",
      "Kelly criterion is a ceiling, not a target. Half-Kelly is the smart compromise",
      "Tracking bankroll daily forces you to scale stakes correctly as it grows",
      "The math: at 2u/bet, a 5-loss streak (normal) is 10% drawdown. At 5u/bet, it's a 25% hole",
    ],
    closer:
      "Hoop Sniper tracks every pick at 1u with a transparent ROI log so you can size your bets to your bankroll instead of feel.",
    tone: "educational",
  },
  {
    slug: "pace-prop-edge",
    headline: "PACE IS THE PROP CHEAT CODE",
    setup:
      "Fast games produce more possessions. More possessions produce more counting stats. Props on players in top-pace games clear at notably higher rates than the league average and the books are slow to adjust.",
    outline: [
      "An average NBA game has ~99 possessions. Top-pace games run 105+, roughly 6% more possessions",
      "6% more possessions = 6% more shots, rebounds, assists across the roster",
      "Books adjust pace into the total but underweight it on individual props",
      "The league's top-pace teams shift week to week, so check the live ranks before betting",
      "Props in top-pace games hit OVER at meaningfully higher rates than the average",
    ],
    closer:
      "Pace is one of the input factors Hoop Sniper weights on every projection, so you'll see the +pace tag in the factor stack on pace-favored picks.",
    tone: "educational",
  },
  {
    slug: "dvp-rankings",
    headline: "DvP IS THE ONLY RANKING THAT MATTERS",
    setup:
      "Defense vs position. The single most predictive stat for NBA props nobody talks about. Books bake the team defensive rating into prop lines, but they're slow to adjust when a team's weakness is position-specific.",
    outline: [
      "DvP = how many fantasy points a team gives up to a specific position",
      "A team can be top-5 in defensive rating overall AND bottom-10 vs centers",
      "Books price the overall number into player lines and miss the positional split",
      "Starting bigs vs bottom-tier vs-PF defenses clear OVERs at notably higher rates",
      "PG props vs top-tier vs-PG defenses see UNDERs cash more often than the line implies",
    ],
    closer:
      "Hoop Sniper's factor stack surfaces the DvP rank for every pick so you can see when the matchup is the entire reason we're on it.",
    tone: "educational",
  },
  {
    slug: "props-beat-sides",
    headline: "PROPS ARE EASIER THAN SIDES. FIGHT ME.",
    setup:
      "Sides and totals are where the sharpest money lives. The book takes its biggest action on them and the lines are tightest. Player props are the soft side of the menu and most casual bettors don't even play them.",
    outline: [
      "NBA sides are bet by sharps to a few percent of edge max. Books sweat them",
      "Player props handle is a fraction of side handle: less attention, looser lines",
      "Most prop lines don't move until 30 minutes before tip. Late inefficiency",
      "Injury news creates immediate prop edge while sides barely budge",
      "A single player has 4-6 prop markets (pts / reb / ast / 3pm / PRA). More spots to find edge",
    ],
    closer:
      "Hoop Sniper is built around player props for this reason: more inefficient markets, more spots to find edge.",
    tone: "hot-take",
  },
  {
    slug: "recent-form-trap",
    headline: "STOP CHASING LAST GAME",
    setup:
      "Recency bias is the most common bettor mistake. A player drops 40 and the public hammers him next game. Books know this and shade the line. The fade is often the better play.",
    outline: [
      "After a big scoring night, NBA players regress meaningfully toward their season norm",
      "The book moves the line up anyway, so you're paying a premium for noise",
      "Last 3 games is a noisier signal than last 10",
      "Season average is the floor. Last 10 weighted is the real number",
      "When recent form AND matchup BOTH point the same way, that's a real signal",
    ],
    closer:
      "Hoop Sniper weights season average, last 10, last 5, and last 3 separately. The model knows the difference between a real trend and a hot streak.",
    tone: "myth-busting",
  },
  {
    slug: "the-vig-math",
    headline: "WHAT -110 ACTUALLY COSTS YOU",
    setup:
      "Most bettors don't know what number they need to hit to break even at -110. It's not 50%. It's 52.4%. That 2.4% is the vig, and over a year it compounds to a huge drag on your bankroll.",
    outline: [
      "-110 means you risk $110 to win $100. Implied probability: 52.4%",
      "Hit 50% of -110 bets and you LOSE money every month",
      "A 53% winrate on -110 is barely profitable. The vig eats most of it",
      "Reduced juice books (-105) cut the break-even to 51.2%, meaningful over volume",
      "The first edge is finding lines off true probability. The second is paying less vig",
    ],
    closer:
      "Hoop Sniper's model edge accounts for vig. When we publish a +3 edge, that's AFTER taking the juice out.",
    tone: "educational",
  },
  {
    slug: "fade-the-public",
    headline: "TAILING THE PUBLIC IS A TRAP",
    setup:
      "There's a stat that says betting against the public wins long-term. It's half true. Blind contrarian betting is just as broken as blind tailing. The real edge is knowing WHEN the public is wrong.",
    outline: [
      "Public ticket % is misleading. Sharps bet bigger, fewer tickets",
      "Real contrarian signal: when public tickets are stacked on one side but the money % is balanced or leaning the OTHER way (that's sharps fading)",
      "Primetime games warp public action. Lakers / Warriors get heavy ticket share every night",
      "Fading prime time is one of the most consistent prop edges in the sport",
      "The fade only works when the model also agrees. Never fade blind",
    ],
    closer:
      "Hoop Sniper's factor stack flags primetime games and weights against public bias, so you'll see the contrarian tag on plays that fit.",
    tone: "myth-busting",
  },
  {
    slug: "injury-news-edge",
    headline: "10 MINUTES THAT MOVE LINES",
    setup:
      "Injury news drops in the hours before tip, and sometimes minutes before. The first 10 minutes after the news is the highest-EV window in sports betting. Books take time to recalculate every prop on the slate. You don't have to.",
    outline: [
      "A starter scratched means usage redistributes across the lineup",
      "Backup PGs see meaningful minutes and assist spikes when the starter sits",
      "Bigs go up most: extra rebounds and points per game with the starter PF out",
      "Books take 5-15 minutes to move all affected prop lines",
      "Anyone watching the news feed can grab 30-90 seconds of soft lines",
    ],
    closer:
      "Hoop Sniper re-runs every projection the moment injury news drops, so picks are live by tip-off, not the morning before.",
    tone: "educational",
  },
  {
    slug: "tracking-your-bets",
    headline: "IF YOU DON'T TRACK, YOU'RE GAMBLING",
    setup:
      "Most bettors think they're up. Most are down. The difference is whether you actually log every bet. Closing line value is the only thing that proves you have an edge, and you can't measure it without records.",
    outline: [
      "CLV (closing line value) is the truest measure of betting skill",
      "You beat the closer? You'll win long-term, regardless of short-term variance",
      "A 100-bet sample is still noise. 500 starts to be signal. 1000 is real",
      "Track every bet with: line, stake, book, result, closer",
      "Most bettors lie to themselves about their record. The spreadsheet doesn't",
    ],
    closer:
      "Hoop Sniper publishes its track record live: every pick, every result, every miss. The math is in public.",
    tone: "educational",
  },
];

// Pick the topic that's been used least recently. Cheap rotation logic:
// looks at the last N daily_slideshows rows and avoids the most recent
// dedupeWindow topics. Falls back to the first never-used topic, or, if
// every topic has been used, the oldest one in the window.
export function pickNextTopic(
  recentSlugs: string[],
  override?: string,
): SlideshowTopic {
  if (override) {
    const hit = SLIDESHOW_TOPICS.find((t) => t.slug === override);
    if (hit) return hit;
  }
  // Topics never used yet: return the first one in declaration order.
  const unused = SLIDESHOW_TOPICS.filter((t) => !recentSlugs.includes(t.slug));
  if (unused.length > 0) return unused[0];
  // Everything's been used: pick the one used longest ago.
  // recentSlugs is in most-recent-first order, so the topic with the
  // highest index in recentSlugs (or absent) is the oldest.
  return [...SLIDESHOW_TOPICS].sort((a, b) => {
    const ai = recentSlugs.indexOf(a.slug);
    const bi = recentSlugs.indexOf(b.slug);
    return (ai === -1 ? Infinity : ai) - (bi === -1 ? Infinity : bi);
  })[SLIDESHOW_TOPICS.length - 1];
}
