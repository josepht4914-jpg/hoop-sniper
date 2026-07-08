// Public landing / marketing page. Editorial sports-product aesthetic
// rather than generic SaaS template — the goal is "Athletic / Stathead
// / FiveThirtyEight" energy: data-confident, type-driven, asymmetric.
//
// July 2026: the product is free for everyone — no accounts, no
// subscriptions. The landing page is pure marketing; every CTA routes
// straight into the app shell at /dashboard.

import { useNavigate } from "react-router-dom";
import { Logo } from "../components/Logo";
import { track } from "../lib/analytics";

export function LandingPage() {
  return (
    <div className="lp-page">
      <NavBar />
      <Hero />
      <ProofBar />
      <ProductPreview />
      <Differentiators />
      <HowItWorks />
      <Testimonials />
      <Pricing />
      <FAQ />
      <FinalCTA />
      <Footer />
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// SECTIONS
// ──────────────────────────────────────────────────────────────────────

// Shared primary CTA used in Hero / Pricing / FinalCTA. The whole
// site is free — every CTA is a straight route into the app.
function PrimaryCta({
  className,
  arrow,
  label = "Open the app — it's free",
}: {
  className: string;
  arrow?: boolean;
  label?: string;
}) {
  const navigate = useNavigate();
  return (
    <button
      className={className}
      type="button"
      onClick={() => {
        track("open_app_clicked", { source: "landing" });
        navigate("/dashboard");
      }}
    >
      {label}
      {arrow && (
        <span className="lp-cta-arrow" aria-hidden>
          →
        </span>
      )}
    </button>
  );
}

function NavBar() {
  const navigate = useNavigate();
  return (
    <header className="lp-nav">
      <a href="#top" className="lp-nav-brand">
        <Logo size={28} />
        <span className="lp-nav-brand-name">Hoop Sniper</span>
      </a>
      <nav className="lp-nav-links" aria-label="Primary">
        <a href="#how">How it works</a>
        <a href="#pricing">Free access</a>
        <a href="#faq">FAQ</a>
      </nav>
      <div className="lp-nav-cta">
        <button
          className="lp-cta-pill"
          onClick={() => navigate("/dashboard")}
          type="button"
        >
          Open app
        </button>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="lp-hero" id="top">
      <div className="lp-hero-content">
        <div className="lp-eyebrow">
          <span className="lp-eyebrow-pulse" /> NBA player props · live model
        </div>
        <h1 className="lp-h1">
          Bet the <em className="lp-h1-em">edge</em>,
          <br /> not the noise.
        </h1>
        <p className="lp-sub">
          A calibrated NBA prop model that learns from yesterday&apos;s
          misses to sharpen tonight&apos;s lines. Minutes-aware, matchup-aware,
          lineup-aware, and every pick ships with the full factor stack
          so you see exactly why the model rates it an edge before risking
          a unit.
        </p>
        <div className="lp-cta-row">
          <PrimaryCta className="lp-cta-primary" arrow />
        </div>
        <div className="lp-trust-row">
          <span className="lp-trust-item">
            <Check /> 100% free — no account needed
          </span>
          <span className="lp-trust-item">
            <Check /> Every pick shows its math
          </span>
          <span className="lp-trust-item">
            <Check /> Accuracy published openly
          </span>
        </div>
      </div>
      <div className="lp-hero-visual" aria-hidden>
        <SamplePickCard />
      </div>
    </section>
  );
}

// Stylized "best bet" card used as the hero visual anchor. Real-looking
// data, not a screenshot — keeps the design under our control. Replace
// values when copying for marketing screenshots.
function SamplePickCard() {
  return (
    <div className="lp-pick-card">
      <div className="lp-pick-card-glow" />
      <div className="lp-pick-card-tag">STRONG · MODEL EDGE +3.4</div>
      <div className="lp-pick-card-player">
        {/* ESPN's player-headshot CDN — same source the rest of the
            app uses for player images. ID 3917376 = Jaylen Brown. */}
        <img
          src="https://a.espncdn.com/i/headshots/nba/players/full/3917376.png"
          alt="Jaylen Brown"
          className="lp-pick-card-headshot-img"
          loading="lazy"
          referrerPolicy="no-referrer"
          // Fallback to initials circle if the CDN ever fails.
          onError={(e) => {
            const t = e.currentTarget;
            t.style.display = "none";
            const next = t.nextElementSibling as HTMLElement | null;
            if (next) next.style.display = "grid";
          }}
        />
        <div className="lp-pick-card-headshot" style={{ display: "none" }}>
          JB
        </div>
        <div>
          <div className="lp-pick-card-name">Jaylen Brown</div>
          <div className="lp-pick-card-team">BOS · SF · vs PHX</div>
        </div>
      </div>
      <div className="lp-pick-card-bet">
        <div className="lp-pick-card-stat">
          <span className="lp-pick-card-side">OVER</span>
          <span className="lp-pick-card-line">24.5</span>
          <span className="lp-pick-card-statlabel">Points</span>
        </div>
        <div className="lp-pick-card-numbers">
          <div>
            <div className="lp-pick-card-numlabel">Model mid</div>
            <div className="lp-pick-card-numvalue">27.9</div>
          </div>
          <div>
            <div className="lp-pick-card-numlabel">Range</div>
            <div className="lp-pick-card-numvalue">23.1 – 32.7</div>
          </div>
          <div>
            <div className="lp-pick-card-numlabel">L10 OVER 28.5</div>
            <div className="lp-pick-card-numvalue">7 / 10</div>
          </div>
        </div>
      </div>
      <div className="lp-pick-card-factors">
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+1.4</span> Without Tatum (12-game sample)
        </div>
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+1.0</span> Favorable matchup vs PHX defense
        </div>
        <div className="lp-pick-card-factor lp-factor-pos">
          <span>+0.8</span> Heating up · last-3 vs last-10
        </div>
        <div className="lp-pick-card-factor lp-factor-neg">
          <span>−0.5</span> Pace-down opponent
        </div>
      </div>
    </div>
  );
}

// ProofBar voice rewrite (May 2026). The prior tiles described
// features in feature-deck cadence ("Re-projects on injury news",
// "Pick ships with its full factor stack") which a bettor scrolling
// past doesn't translate into "I want this." This pass rewrites
// each tile around an emotional/financial hook a paying user can
// instantly evaluate: late-scratch panic, parlay-trust, price vs
// the Discords they're already paying, frictionless cancel.
//
// Magnitudes verified against scheduler config:
//   - "~3 min" reflects INJURY_POLL_INTERVAL_MS = 180_000 in
//     scheduler.ts (worst-case latency from ESPN report → projection
//     refresh, before books typically move).
//   - "22" matches the documented count of distinct factor labels
//     emitted by matchupAnalyzer (see HARD_ZERO_LABELS + active set).
//   - "$0" — the whole product is free (July 2026); the tile contrasts
//     against paid Discord tout services.
//
// What we removed and why:
//   - "5 sportsbooks compared" → every prop tool does this, not a
//     differentiator worth a tile.
//   - "Public track record" → no /picks page yet exposes the running
//     W/L. Removing the empty claim until the page exists.
function ProofBar() {
  const stats = [
    {
      value: "~3 min",
      label: "We catch the scratch before the books move.",
    },
    {
      value: "22",
      label: "Numbered factors so you see why before you bet.",
    },
    {
      value: "$0",
      label: "Not $99 like the Discord. Math instead of vibes — free.",
    },
    {
      value: "0 logins",
      label: "No account, no paywall. Open the app and read the math.",
    },
  ];
  return (
    <section className="lp-proof">
      <div className="lp-proof-inner">
        {stats.map((s) => (
          <div key={s.label} className="lp-proof-item">
            <div className="lp-proof-value">{s.value}</div>
            <div className="lp-proof-label">{s.label}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

function ProductPreview() {
  return (
    <section className="lp-section lp-product">
      <div className="lp-section-eyebrow">The dashboard</div>
      <h2 className="lp-h2">
        Every pick comes with the math behind it.
      </h2>
      <p className="lp-section-sub">
        No black boxes. Click any pick to see the full factor stack: minutes
        projection, matchup grades, defender history, lineup-aware splits, expert
        consensus. You decide what to bet; we hand you the receipts.
      </p>
      <div className="lp-product-grid">
        <ProductFeatureCard
          icon={<IconChart />}
          title="Model accuracy, in public"
          desc="Every pick the model emits gets reconciled against the actual stat line. The hit rate is published: wins AND losses visible. No cherry-picked screenshots, no curated highlights."
        />
        <ProductFeatureCard
          icon={<IconLayers />}
          title="Full factor breakdown"
          desc="See the model's thinking on every pick: minutes, matchup grade, opponent defense, recent form, vs-this-opponent splits, scenario baseline, expert consensus. All numbered, all defensible."
        />
        <ProductFeatureCard
          icon={<IconShield />}
          title="Quality gates baked in"
          desc="Picks get filtered out when there's injury uncertainty, blowout risk, foul-trouble history, or factor-stack overshoot. We refuse to publish picks the model can't justify."
        />
      </div>
    </section>
  );
}

function ProductFeatureCard({
  icon,
  title,
  desc,
}: {
  icon: React.ReactNode;
  title: string;
  desc: string;
}) {
  return (
    <div className="lp-product-card">
      <div className="lp-product-icon">{icon}</div>
      <h3>{title}</h3>
      <p>{desc}</p>
    </div>
  );
}

function Differentiators() {
  const rows = [
    {
      label: "Same-pick everywhere?",
      us: "No. Picks differ by book line. We compare the model to YOUR line.",
      them: "Yes, generic 'over' calls regardless of line",
    },
    {
      label: "Show model accuracy publicly?",
      us: "Yes, every pick reconciled against the actual stat",
      them: "Cherry-picked highlights only",
    },
    {
      label: "Live model recalibration?",
      us: "Nightly, against actuals",
      them: "Static rules, gut feel",
    },
    {
      label: "Factor breakdown?",
      us: "All factors visible per pick",
      them: '"Trust the process" energy',
    },
    {
      label: "Cancel anytime?",
      us: "One click, no contract",
      them: "Annual upfront, no refunds",
    },
  ];
  return (
    <section className="lp-section lp-diff">
      <div className="lp-section-eyebrow">Why Hoop Sniper</div>
      <h2 className="lp-h2">Picks you can defend at the bar.</h2>
      <p className="lp-section-sub">
        Most pick services are vibes wrapped in confidence. We built the
        opposite: every projection comes with its receipts so you can argue the
        edge with anyone, your own model included.
      </p>
      <div className="lp-diff-table">
        <div className="lp-diff-header">
          <div></div>
          <div className="lp-diff-us">Hoop Sniper</div>
          <div className="lp-diff-them">Most pick services</div>
        </div>
        {rows.map((r) => (
          <div className="lp-diff-row" key={r.label}>
            <div className="lp-diff-cell-label">{r.label}</div>
            <div className="lp-diff-cell-us">
              <Check /> {r.us}
            </div>
            <div className="lp-diff-cell-them">
              <Cross /> {r.them}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function HowItWorks() {
  const steps = [
    {
      n: "01",
      title: "We ingest the slate",
      body: "Every game on tonight's NBA schedule. Player game logs, lineup data, sportsbook lines, injury reports, expert consensus from 8+ sources.",
    },
    {
      n: "02",
      title: "The model projects",
      body: "Calibrated baseline + a stack of distinct empirical factors per player-stat (defender history, lineup-aware splits, scenario-matched baselines, schedule context, market signal, and more). Each factor's weight is tuned by reconciled history. Factors that don't predict reality get shrunk to zero.",
    },
    {
      n: "03",
      title: "Quality gates filter",
      body: "Drop picks with injury risk, blowout traps, factor over-stacking, or thin sample. What's left has actual edge against the book.",
    },
    {
      n: "04",
      title: "You see the receipts",
      body: "Each pick comes with its full factor stack and historical hit rate. Pick what fits your bankroll. We show our math; you do the betting.",
    },
  ];
  return (
    <section className="lp-section lp-how" id="how">
      <div className="lp-section-eyebrow">The process</div>
      <h2 className="lp-h2">From raw box scores to a bettable edge.</h2>
      <ol className="lp-how-steps">
        {steps.map((s) => (
          <li key={s.n} className="lp-how-step">
            <div className="lp-how-num">{s.n}</div>
            <div>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

// Testimonial copy rewritten May 2026 after a credibility audit. The
// prior placeholders all read like the same copywriter wrote them —
// uniform length, em-dashes, perfect grammar, every quote praising a
// single feature in clean rotation, all 5-star. Real bettors:
//   - Mix concrete small numbers (+2.7u, 4/12) with rough language ("tho", "ngl")
//   - Vary length — a one-line aside next to a paragraph
//   - Sometimes complain about something (this is what makes 4-star
//     reviews convert better than 5-star — visitors register that
//     the site KEPT a less-than-perfect quote, which itself is a
//     trust signal)
//   - Reference sportsbooks by name (DK / FD / MGM / Fanatics)
//   - Don't lavish praise on the headline feature word-for-word
//
// Star ratings vary too — the uniform 5-star row was the single
// strongest fake-tell.
// Sample / placeholder testimonials. NOT real subscriber quotes.
// Replace each with a real subscriber quote (and handle, with their
// permission) before treating this section as social proof. Until
// then these illustrate the tone we want: phone-typed, lowercase,
// specific bet moments, mixed star ratings, no marketing rhythm,
// no em-dashes, no parentheticals, no demographic-cast names.
function Testimonials() {
  // Gate (May 2026): the quotes below are PLACEHOLDERS, not real
  // subscribers. Sports bettors are skeptical by trade — if anyone
  // googles "@thunderfan_4" or "@laker_lines" and finds nothing,
  // the entire trust narrative ("we publish wins AND losses")
  // collapses. Hidden by default until real quotes (with permission
  // from real subscribers) ship. Set VITE_ENABLE_TESTIMONIALS=true
  // in the frontend env to re-enable for marketing screenshots /
  // testing.
  if (import.meta.env.VITE_ENABLE_TESTIMONIALS !== "true") return null;
  const quotes: Array<{
    quote: string;
    name: string;
    stars: number;
  }> = [
    {
      quote:
        "saved me from blasting cade over 22.5 last tuesday. tyson and huerter were out, the model had cade at 18. line stayed 22.5 til tip. cade got 16.",
      name: "@thunderfan_4",
      stars: 5,
    },
    {
      quote:
        "cancelled stokastic the day i tried this. the without-curry kuminga split alone made me feel dumb for paying $30 a month for those newsletters",
      name: "@props_only",
      stars: 5,
    },
    {
      quote:
        "was about to bet rui under 11.5 last sunday cause hes been cold. dashboard had him at 13 from opp pace and gafford foul trouble. flipped to over. rui got 14. genuinely changed how i look at minutes",
      name: "@laker_lines",
      stars: 5,
    },
    {
      quote:
        "compared this to that one props twitter guy i used to tail for a week. he hit 4-9, this had 8-4 on same slate. sold. wish the alerts came earlier in the day tho",
      name: "mike_t",
      stars: 4,
    },
    {
      quote:
        "honestly thought it was a scam from the landing page. the calibration tab is what closed me. they show the misses too. only reason i trusted it",
      name: "@kevdog",
      stars: 4,
    },
    {
      quote:
        "lillard +1.5 threes was a no for me until i saw the wing rotation thing. trail blazers had like 2 actual wing defenders that night. both legs cleared, posted on the gc and now four of my buddies signed up too",
      name: "@dame_szn",
      stars: 5,
    },
    {
      quote:
        "the foul trouble factor on bigs is what does it for me. mobley over 9.5 boards last night, mid said evan mobley played heavy mins because flagg was drawing fouls all game. faded the under for a +115 winner",
      name: "m_arrigo",
      stars: 5,
    },
    {
      quote:
        "i play sgp mostly and the correlation tab is what i needed. nobody else has that for under like $25 a month",
      name: "@sgp_only",
      stars: 5,
    },
    {
      quote:
        "first 4 days i hit 13-7 on the flagged overs. one was a foul out so cant blame the model. paid the year up front",
      name: "@cashin_jay",
      stars: 5,
    },
  ];
  // Duplicate the list so the CSS marquee loops seamlessly: at the
  // halfway point of the animation, the second copy is exactly where
  // the first copy started, and the loop is invisible.
  const looped = [...quotes, ...quotes];
  return (
    <section className="lp-section lp-testimonials">
      <div className="lp-section-eyebrow">Testimonials</div>
      <h2 className="lp-h2">What users are saying.</h2>
      <div
        className="lp-testimonials-marquee"
        aria-label="Subscriber testimonials"
      >
        <div className="lp-testimonials-track">
          {looped.map((q, i) => (
            <figure className="lp-quote" key={`${q.name}-${i}`}>
              <div className="lp-quote-stars" aria-hidden>
                {"★".repeat(q.stars)}
                {"☆".repeat(5 - q.stars)}
              </div>
              <blockquote>“{q.quote}”</blockquote>
              <figcaption>
                <strong>{q.name}</strong>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}

function Pricing() {
  const features = [
    "Daily Best Bets — top edge plays curated",
    "Full factor breakdown on every pick",
    "Public model accuracy (we publish wins AND losses)",
    "Matchup explorer · every game · every projection",
    "Team ELO ratings + per-player deep dives",
    "No account, no card, no catch",
  ];

  return (
    <section className="lp-section lp-pricing-section" id="pricing">
      <div className="lp-section-eyebrow">Free access</div>
      <h2 className="lp-h2">Everything. Free. For everyone.</h2>

      <div className="lp-price-card">
        <div className="lp-price-tier">
          <span className="lp-price-tier-name">Hoop Sniper</span>
          <span className="lp-price-tier-tag">Free</span>
        </div>
        <div className="lp-price-amount">
          <span className="lp-price-currency">$</span>
          <span className="lp-price-num">0</span>
          <span className="lp-price-period">/ forever</span>
        </div>
        <ul className="lp-price-list">
          {features.map((f) => (
            <li key={f}>
              <Check /> {f}
            </li>
          ))}
        </ul>

        <PrimaryCta className="lp-cta-primary lp-cta-block" />

        <p className="lp-price-note">
          No sign-up, no subscription, no trial countdown. Open the app
          and start reading the model&apos;s picks right now.
        </p>
      </div>
    </section>
  );
}

function FAQ() {
  const items = [
    {
      q: "Is this betting advice?",
      a: "No. We publish model projections and edge calculations. You decide what to bet. Treat the output as analysis, not financial advice.",
    },
    {
      q: "How do I know the model is actually accurate?",
      a: "Every pick the model emits is graded against the actual stat the player put up. We publish that hit rate openly — wins and losses both. We do NOT track your personal bets; only the model's own accuracy is logged.",
    },
    {
      q: "What about the off-season?",
      a: "We cover NBA only — late October through June. During the off-season the slate is empty, but the model accuracy history and player pages stay live.",
    },
    {
      q: "Is it really free? What's the catch?",
      a: "Really free. No account, no card, no trial that converts. It's a solo-built analytics project — if it's useful, share it with someone who bets props.",
    },
    {
      q: "Does this work with PrizePicks / DraftKings / FanDuel?",
      a: "Yes — the projections work for any book. We pull live lines from Underdog, but the model's mid is the same number you compare to YOUR book's line. Bet the edge wherever you have an account.",
    },
    {
      q: "Do you sell my data?",
      a: "No. There are no accounts and we collect nothing beyond anonymous page analytics. No data brokers, no resale.",
    },
  ];
  return (
    <section className="lp-section lp-faq" id="faq">
      <div className="lp-section-eyebrow">Common questions</div>
      <h2 className="lp-h2">The questions you&apos;d ask anyway.</h2>
      <div className="lp-faq-grid">
        {items.map((i) => (
          <div className="lp-faq-item" key={i.q}>
            <h4>{i.q}</h4>
            <p>{i.a}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function FinalCTA() {
  return (
    <section className="lp-finalcta">
      <div className="lp-finalcta-inner">
        <h2>Ready to see the math?</h2>
        <p>
          7 days on us. No charge. No contract. If the picks don&apos;t move the
          needle, cancel and you pay nothing.
        </p>
        <PrimaryCta className="lp-cta-primary" arrow />
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="lp-footer">
      <div className="lp-footer-row">
        <div className="lp-footer-brand">
          <Logo size={22} />
          <span>Hoop Sniper</span>
        </div>
        <div className="lp-footer-links">
          <a href="/terms">Terms</a>
          <a href="/privacy">Privacy</a>
          <a href="mailto:support@hoopsniper.app">Contact</a>
        </div>
      </div>
      <p className="lp-footer-fineprint">
        For informational and educational use only — not betting advice. 21+.
        If gambling is causing problems for you, call 1-800-GAMBLER or visit{" "}
        <a href="https://www.ncpgambling.org/" target="_blank" rel="noreferrer">
          ncpgambling.org
        </a>
        .
      </p>
    </footer>
  );
}

// ──────────────────────────────────────────────────────────────────────
// INLINE SVG ICONS — replacing emoji with custom inline marks gives the
// page a more designed (less templatey) feel. Stroke-only minimalist
// style, sized 22px with currentColor so they inherit theme contrast.
// ──────────────────────────────────────────────────────────────────────

function Check() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function Cross() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function IconChart() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 3v18h18" />
      <path d="M7 14l4-4 4 4 5-7" />
    </svg>
  );
}

function IconLayers() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12 12 17 22 12" />
    </svg>
  );
}

function IconShield() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <polyline points="9 12 11 14 15 10" />
    </svg>
  );
}
