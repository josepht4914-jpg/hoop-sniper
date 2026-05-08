# NBA Player-Prop Data Sources (May 2026)

Survey of viable replacements / supplements for the existing PrizePicks /
Underdog / DraftKings / The Odds API stack, focused on points / rebounds /
assists / threes-made over-unders.

## Source comparison

| Source | URL / Provider | Free tier | Paid tier | Player-prop coverage | Reliability | Per-call cost / quota | Pros | Cons |
|---|---|---|---|---|---|---|---|---|
| **The Odds API** | the-odds-api.com | 500 credits/mo | $30 (20K) / $59 (100K) / $119 (5M) / $249 (15M) | Player props live for US + AU books on paid plans; cost = `markets x regions` credits per call | High (proper API, no Cloudflare) | 1 credit/market/region; historical = 10x | Cheapest legit prop API; well-documented; same vendor already in stack | Player-prop markets burn credits fast (4 markets x 1 region = 4 credits/call); still need paid plan |
| **SportsGameOdds** | sportsgameodds.com | "Amateur" 2.5K objects/mo, 10 req/min | Rookie $99 (100K obj) / Pro $299 (unlimited) / All-Star custom | Full pre-game + live player props; 80+ books incl. DK, FD, BetMGM, Caesars, ESPN BET, Pinnacle | High | Object-based (1 event = 1 object) | Sharpest small-vendor coverage; free tier usable for 1-2 slates/day | $99 minimum to unlock real volume; new-ish company |
| **balldontlie GOAT** | balldontlie.io | Free tier (5 req/min) but **no props** | ALL-STAR $9.99 (no props), **GOAT $39.99/mo** (props) | Props endpoint on GOAT only: O/U pts/reb/ast/3PM + milestones | High (CDN-fronted but standard API) | 600 req/min on GOAT | Cheapest paid option with props; 48-hr free GOAT trial | Props gated behind top tier; limited book coverage detail |
| **OpticOdds** | opticodds.com | None | Custom (enterprise, ~$1K+/mo typical) | 200+ books incl. all major US, full prop + alternates | Very high | Enterprise SLA | Sharpest coverage; sub-second latency | Cost prohibitive for hobby tool; no self-serve |
| **OddsJam API** | oddsjam.com | None public | Enterprise quote | 100+ books, full props | Very high | Enterprise | Same league as OpticOdds | Custom quote only; targets bettors/operators |
| **SportsDataIO Odds API** | sportsdata.io | Free trial (limited time, all endpoints) | Quote-based, typically $200-500+/mo for odds | Pre-match + in-play + props + futures | High | Trial → contract | Trial covers everything; well-known vendor | Real pricing requires sales call; not a self-serve hobby tier |
| **Sportradar Odds Comparison Player Props** | developer.sportradar.com | Trial keys for dev | Enterprise | Full prop markets | Very high | Enterprise | Industry gold standard | Not realistic for a small project |
| **BettingPros** | bettingpros.com | Web UI free; no public API | Affiliate / partner deals | Aggregates DK, FD, BetMGM lines and consensus | n/a | n/a | Great human-readable reference | No documented public API; would require scraping their site |
| **RotoWire / FantasyData / Awesemo / Stokastic** | rotowire.com / fantasydata.com / etc. | Trial / consumer subs | $10-30/mo consumer or quote-based API | **Projections only** (model lines), not sportsbook lines | High for projections | Varies | Excellent fallback to fill gaps when books are dark | Not actual sportsbook lines; can't price juice or compare books |
| **Underdog Fantasy** (current) | api.underdogfantasy.com/beta/v6/over_under_lines | Effectively free (undocumented) | n/a | DFS pick'em lines (no juice, single line) | Medium - works but undocumented + brittle | Unmetered until rate-limited | Already integrated; 6.7MB JSON in 0.5s when working | DFS-style not true sportsbook; ToS gray area; the source can disappear |
| **PrizePicks** (current) | api.prizepicks.com | n/a | n/a | DFS pick'em | Dead - 100% Cloudflare 403 server-side | n/a | - | Permanently blocked |
| **DraftKings / FanDuel direct scraping** | sportsbook.draftkings.com etc. | n/a | n/a | Full prop boards | Dead direct; possible via residential proxies | See below | Authoritative source if it works | ToS violation; CF + bot defense |
| **ScraperAPI (proxy bypass)** | scraperapi.com | 5K trial | $49 Micro / $99 Starter (220K) / $249 Advanced (622K) | n/a (transport) | ~80-90% on basic CF | ~$0.30-1.35 per 1K reqs | Cheapest bypass option | Often fails on DK/FD's full anti-bot stack |
| **ZenRows** | zenrows.com | 1K trial | $69 Developer (250K basic) / $129 Startup (1M) / $299 Business (3M) | n/a (transport) | 90%+ on managed CF + Turnstile | $0.28/1K basic, 5x JS, 10x premium proxy, 25x both | Best CF success rate at indie pricing | Premium-proxy + JS multiplier means real cost is 25x base = ~$7/1K against DK |
| **Bright Data** | brightdata.com | $5 trial | Pay-as-you-go from ~$3-15/GB | n/a (transport) | 98%+ benchmarked | Bandwidth-priced | Highest success rate | Most expensive; overkill for prop pages |

## Recommendation (small-scale, <=5K calls/day, low budget)

**Try in this order:**

1. **The Odds API on the $30/mo "20K" plan** (first choice). The user already
   has the integration written; the only thing missing is a paid key. At 4
   prop markets x 1 US region = 4 credits per `/odds` call, 20K credits is
   ~5,000 calls/month - tight but workable if you cache aggressively (one
   pull per game per ~15 min covers a full slate). It is the only option
   that is self-serve, prop-capable, and under $50/mo, and it is already
   wired in. If quota becomes a real constraint, jump to the $59 / 100K plan.

2. **SportsGameOdds free "Amateur" tier as a backup feed** (second choice,
   $0). 2.5K objects/month at 10 req/min is enough to redundantly cover one
   prime-time slate per night with the same DK / FD / BetMGM books. Use it
   as a cross-check against The Odds API and as a hot-swap if Odds API
   credits run out late in the month.

3. **Keep Underdog Fantasy, but fix the backoff** (third). The endpoint
   actually works; the bug is local. Replace the 1-hour blanket cooldown
   with exponential-backoff-per-endpoint (e.g. 60s -> 5m -> 15m capped).
   Underdog gives you DFS-style "pick'em" lines that are useful as a
   sanity check even though they are not true sportsbook O/Us.

**Avoid for now:** balldontlie GOAT ($39.99 just for props is fine, but it
is more expensive than The Odds API for similar data); OpticOdds / OddsJam /
Sportradar (enterprise pricing); direct DK/FD scraping via ZenRows or
Bright Data (~$7/1K calls effective, ToS-hostile, fragile).

**Drop entirely:** PrizePicks (permanently dead) and the
DraftKings-direct-scrape path (Cloudflare + bot defense + ToS).

The realistic stack is: The Odds API ($30/mo) as primary, SportsGameOdds
free as secondary, Underdog as a third-opinion DFS feed. Total cost: $30/mo,
all three sources are documented APIs, none rely on scraping.
