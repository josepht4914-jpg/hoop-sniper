// Discord webhook publisher. Simplest social client in the stack:
// no OAuth, no session, no API key — just POST JSON to the webhook
// URL. The URL itself is the secret.
//
// Setup: create a Discord server (free), go to a channel → ⚙ →
// Integrations → Webhooks → New Webhook → copy the URL. Paste
// into DISCORD_WEBHOOK_URL. Done.
//
// Why Discord? Many betting communities live on Discord. Your own
// server becomes a place for users to discuss picks, ask questions,
// invite friends — converts passive readers into a sticky community.
// The webhook handles the auto-broadcast; replies + reactions happen
// natively.
//
// Required env:
//   DISCORD_WEBHOOK_URL    full webhook URL from Discord channel settings

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  // Decimal RGB color (e.g. 0x22d3ee → 2282734). Discord renders this
  // as the embed's left border.
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: { text: string };
  thumbnail?: { url: string };
  timestamp?: string;
}

export interface PostDiscordResult {
  status: "sent" | "skipped" | "failed";
  reason?: string;
}

export function loadDiscordWebhookUrl(): string | null {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return null;
  if (!/^https:\/\/discord(app)?\.com\/api\/webhooks\//.test(url)) {
    // Treat a misconfigured URL the same as missing — better than
    // POST'ing somewhere random with our pick content.
    return null;
  }
  return url;
}

export async function postDiscord(opts: {
  content?: string;
  embeds?: DiscordEmbed[];
  username?: string;
}): Promise<PostDiscordResult> {
  const url = loadDiscordWebhookUrl();
  if (!url) return { status: "skipped", reason: "discord webhook not configured" };

  if (!opts.content && (!opts.embeds || opts.embeds.length === 0)) {
    return { status: "skipped", reason: "no content" };
  }

  // Discord caps: 2000 chars for content, 10 embeds per message,
  // 6000 total embed chars. Truncate content defensively; embeds
  // are short enough by construction that we don't need to clamp
  // them here.
  const content =
    opts.content && opts.content.length > 1900
      ? opts.content.slice(0, 1899) + "…"
      : opts.content;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: opts.username ?? "PropEdge",
        content,
        embeds: opts.embeds?.slice(0, 10),
        // Don't @-mention anyone — webhook posts shouldn't ping
        // everyone in the server.
        allowed_mentions: { parse: [] },
      }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { status: "failed", reason: `discord ${res.status}: ${t.slice(0, 200)}` };
    }
    return { status: "sent" };
  } catch (err) {
    return { status: "failed", reason: (err as Error).message };
  }
}
