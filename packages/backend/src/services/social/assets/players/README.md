# Player action photos

Drop player action photos in this directory and the hero card renderer will use them in place of the NBA CDN headshot. The image becomes the dominant element on the left side of the card; nothing else changes.

## Naming convention

Two patterns work, in this priority order:

1. **Slug**: `{first-name-last-name}.png` (or `.jpg`)
   - "Shai Gilgeous-Alexander" → `shai-gilgeous-alexander.png`
   - "Karl-Anthony Towns" → `karl-anthony-towns.png`
   - Lowercase. Non-alphanumeric characters → hyphens. Leading/trailing hyphens stripped.
2. **Player ID**: `{nbaPlayerId}.png` (or `.jpg`)
   - "Shai Gilgeous-Alexander" → `1628983.png`
   - NBA's externalId on the Player model.

## What works visually

- **Action photos** (in-game, full body in jersey) — what the user reference asked for. Renders with a soft backing and no team-color overlay since they're already game-lit.
- **Background-removed cutouts** (transparent PNG) — work great. The canvas team-color glow becomes the background.
- **Full-frame photos with crowd backgrounds** — also work; the team-color glow blends with the crowd. Aspect ratios that approximate 2:3 portrait look best in the 660×1190 box.

## What's the fallback

If no asset exists for a player, the renderer falls through to the NBA CDN headshot at 1040×760. Head-only, but always available. The card still renders — just with less drama than an action shot.

## How the renderer resolves

`heroCardRenderer.ts → loadLocalPlayerImage(player)` tries:
1. `{slug}.png`
2. `{slug}.jpg`
3. `{playerId}.png`
4. `{playerId}.jpg`

First hit wins. Hits are cached in memory for the process lifetime so repeated renders of the same player don't re-read disk.

## Where to find action photos

- Getty Images (licensed)
- NBA.com news article photos (check the source, usually Getty/AP)
- Team social media posts
- AI-generated portraits (note IP concerns)

The repo doesn't ship any photos by default — drop your own here.
