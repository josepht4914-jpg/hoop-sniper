# Hoop Sniper design guide

Start with today's games. A fan should be able to see who plays, when the game starts, and how one player's projection compares with another's before reading about the model. Keep the site free and accountless.

## References and project decisions

This guide adapts three analyses in [VoltAgent’s collection](https://github.com/VoltAgent/awesome-design-md). The project’s own tokens below take precedence.

| Reference | How it applies here |
| --- | --- |
| [WIRED](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/wired/DESIGN.md) | The date, serif headline, white page and ruled rows in `LandingPage.tsx` give the scoreboard the hierarchy of a sports section. |
| [IBM](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/ibm/DESIGN.md) | Use a fixed column for each number, a square active underline on matchup buttons and one-pixel section rules. See `components/projections.css` and `components/ratings.css`. |
| [Linear](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/linear.app/DESIGN.md) | The game board layers navy surfaces with small tonal steps and one warm accent. Apply this through the theme tokens in `styles.css`. |

## Colors and hierarchy

All source paths below are relative to `packages/frontend/src/`. Change shared values in `styles.css`. Components should use semantic variables so the theme switch works immediately.

| Role | Dark | Light |
| --- | --- | --- |
| Canvas · `--app-bg` | #0c131e | #f6f8fa |
| Data surface · `--app-surface` | #152335 | #ffffff |
| Primary text · `--app-text` | #ecf0fa | #152335 |
| Caption · `--app-text-3` | #a5b4c7 | #526171 |
| Rule · `--app-border` | #334357 | #d6dce1 |
| Selection or action · `--app-accent` | #ff985e | #a23409 |
| Text on accent fills · `--app-on-accent` | #0c131e | #ffffff |

The landing page always uses white paper with navy ink, a #b5370a action color and a navy projection panel. Team colors belong to logos and probability bars. Reserve outcome colors for results with visible labels. Use flat surfaces, compact corners of 2–4px, square table edges and no ornamental glow. Keep the selected matchup and navigation item visibly underlined.

## Type, spacing and layout

- Use `--headline` (Georgia, Times New Roman, serif) for the page heading. Scale the scoreboard headline from 2 to 2.95rem and the game board and projection headings from 2.1 to 3.4rem. Use the Inter/system stack for navigation, names and values. Let fonts fall back immediately.
- Set tabular numerals, right-align numbers and left-align player names. Use the mono stack for dates, records, compact table labels and status. Put the unit in the heading. Keep the number visible when a chart is present.
- Align content to a 1200px landing spread or 1400px app shell. Center the projections list at 880px. Use 4px steps for spacing, 12–16px within rows and 24–48px between sections.
- Stack fixtures before projections at 850px and below. Hide decorative emblems first on narrow phones. Preserve team codes, scores, times, sources and actions. The app menu collapses through 1060px. Check 320, 390, 768, 1061 and 1440px with long names and a four-letter team code.

## Interactions and data

- Keep the game board link in the dateline, above the loading area. The scoreboard row opens game details. In `pages/LandingPage.tsx`, show win chances, records and their graphic only for a fresh matching pregame forecast. Require matching game ID, both teams and tip time. Retain the ESPN timestamp, date and time zone, stale notice and retry actions.
- `components/Projections.tsx` sorts by the selected stat. The small bar beneath each selected value runs from zero to the highest displayed value for that matchup and column. Omit bars for an all-zero column. Preserve exact numbers and the directional arrow. Keep explanations, sample sizes and update times accessible.
- Use native links and buttons, a visible focus outline and 44px primary touch targets. Preserve `aria-sort`, `aria-pressed` and `aria-expanded`. Decorative bars are hidden from assistive technology. A failed logo should leave a readable team code.
- Keep started picks and quotes with missing clocks in the archive. Only upcoming picks with verified times belong on the dashboard or in share text. Describe line movement without guessing who placed a wager.
- Accuracy links directly to single-game reviews and a separate Calibration view. Keep individual forecast errors separate from the results of testing adjustments across games.
- On detail pages, use `BackLink` from `components/NavigationHistory.tsx` with a direct-visit fallback. Keep search and filter choices in `useViewState` so Back and Forward restore the same view without exposing search text in the URL. Skip links should move focus without adding a history entry.
- Keep loading, empty, delayed, offline and stale states distinct. Never place simulated results in the live board. Label examples explicitly. A visual change must leave the forecast math, model inputs and request count intact.

## Review a change

Run `npm run build -w packages/frontend`, `node --test packages/frontend/tests/*.test.mjs`, and the relevant Bun tests. With Playwright and Chromium configured, run `npm run test:headless -w packages/frontend`. Check the rendered page in both app themes, verify keyboard access and compare the result with this guide. Report any steps that could not run.

Example request for the next change

> Read DESIGN.md and update the projections table so I can compare assists faster. Keep sorting and explanations intact. Verify long names, zero values and both themes on desktop and mobile.
