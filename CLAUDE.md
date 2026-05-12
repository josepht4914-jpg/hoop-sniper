# PropEdge — agent guidance

NBA prop-bet analytics product. Backend in `packages/backend/` (Fastify + Prisma + TypeScript), frontend in `packages/frontend/` (Vite + React).

## Brand + content voice (locked, May 2026)

The product is positioned as **data-driven sharp analytics**, not a Discord-tout service. Landing page leads with "Math instead of vibes" and "Picks you can defend at the bar." Match that energy in every customer-facing string.

### Social posts use 3 rotating archetypes — don't collapse to one

1. **Long-form analytical (PropKitchen-style)** — 3-5 paragraph deep-dive: opponent defensive ranks by position, scoring breakdown by zone, historical H2H splits with sample size, game-by-game point totals, committal conclusion. Closer: `1u | <book>`. No emojis, no caps. Reference: @PropKitchen Harper / Edgecombe posts.
2. **Loud capper voice** — current `tweetCopy.ts` shape. CAPS + emoji ladders (🔥🔒💰), declarative confidence ("BOOK'S ASLEEP"), sportsbook shorthand (o6.5 ast). 280-char tweets, threaded.
3. **Money-flex / proof-of-profit** — after multi-pick wins. "$X in, $Y out, N/N hit." Sportsbook slip screenshot. Reference: @PropsEdgeAI's `$75 → $1,875, 6/6 picks hit` template.

A/B test variants. Don't fire three of the same archetype in a row.

### Hard bans across every archetype

- Em-dashes (`—`) or en-dashes (`–`). Long horizontal dashes are an AI tell readers flag. Use commas, colons, periods, line breaks.
- "guaranteed", "can't lose", "free money", "lock of the night" — X gambling-content moderation actively suppresses these.
- "tail me to riches", "follow my bio for more", paid-CTA framing — Feb 2026 X paid-partnership policy targets this exact pattern.
- LLM-tell vocabulary: "delve", "leverage", "tremendous", "navigate", "in the world of", "boasts", "underscore", "intricate".
- Hedging language ("could potentially see value"). Commit to calls.

### Visual benchmarks

- **Hero graphics**: PropKitchen-style movie poster. Full-body player cutout, distressed silver typography for the name, big green pick-line text, lightning/spotlight background, embedded stat panel with bar chart vs. line, brand mascot footer. `cardRenderer.ts` does NOT produce this — it produces a dashboard tile, which is fine for thread continuation but NOT strong enough for hero posts.
- **Thread continuation cards**: `cardRenderer.ts` 1200×675 — headshot circle, OVER/UNDER tile, last-10 bar chart, factor chips. Good as-is.
- **Slideshows (TikTok/IG carousel)**: `slideRenderer.ts` 1080×1920. Educational content, 6-8 slides with hook → teach → apply → cta.

## What's live

- `/api/admin/digest/send` body params: `recipient`, `count`, `dryRun`, `autoPostTweets`, `autoPostBluesky`, `includeStartedGames`. Body overrides env. Mid-action evening fires need `includeStartedGames: true`.
- `/api/admin/best-bets/email-now` — different pipeline (computeBestBets, not selectTopPicks). Uses old clean voice from `variants.ts`. Has its own dedupe via `daily_best_bets`/`social_post`.
- `/api/admin/slideshow/*` — fire / preview / list slideshows. Off by default in scheduler.
- `pickSelector.ts` dedupe now only counts `status: "sent"` rows (not skipped/failed). Dry-runs don't burn slots.
- Twitter: free tier doesn't allow media upload → 402 CreditsDepleted on image tweets. Either upgrade to Basic ($100/mo) or fall back to text-only on 402.
- Bluesky thread w/ images works on the free `propedge.bsky.social` account via app-password.

## What's NOT live but should be (open work)

- **Best-bets caching** — picks change between page reloads. Need to pin per-day snapshot. See `propedge_open_work` memory.
- **Expert consensus rendering** — `expertConsensus.ts` exists and scrapes Covers etc, but the page isn't showing the consensus rows. Likely a frontend wiring gap.
- **Long-form + money-flex post variants** — only `tweetCopy.ts` (loud) and `variants.ts` (old clean) exist. Need 2 more generators.
- **A/B engagement loop** — `socialPost.variant` is tracked, `/api/admin/social-posts/variant-summary` aggregates, but no engagement-pull cron and no admin tab surfacing the winner.
- **Hero graphic renderer** — PropKitchen movie-poster style. Needs full-body cutout source, distressed typography filter, lightning bg, team-color palette, mascot logo.

## Workflow guardrails

- Before claiming work is done, render an output or hit an endpoint and confirm the response matches. Don't trust the diff alone.
- Don't dry-run `/digest/send` against prod repeatedly — even with the dedupe fix, it pollutes `daily_picks` rows. Use `dryRun: true` for the FIRST sanity check, then commit to live.
- When voice is the question, default to checking `tweetCopy.ts` SYSTEM_PROMPT and the brand-voice memory before writing new copy.
- When design is the question, default to the PropKitchen visual benchmark, not the existing dashboard tile.
