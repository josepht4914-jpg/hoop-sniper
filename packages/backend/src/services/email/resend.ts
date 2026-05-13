// Resend email integration. Replaces whatever transactional email
// provider was being used before (the daily digest currently writes to
// services/social/dailyDigest.ts — point that at sendEmail() below).
//
// Required env:
//   RESEND_API_KEY  — re_xxx from resend.com dashboard
//   EMAIL_FROM      — verified sender (e.g. "Hoop Sniper <picks@hoopsniper.app>")
//
// Free tier: 3,000 emails/month + 100 emails/day. Plenty for the
// daily digest; upgrade to $20/mo for 50K/month if/when that's not
// enough.

import { Resend } from "resend";

let client: Resend | null = null;

function getClient(): Resend {
  if (client) return client;
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY is not set");
  client = new Resend(key);
  return client;
}

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  // Resend supports inline + attached attachments — daily digest uses
  // an inline PNG card. {filename, content (base64 string OR Buffer)}.
  attachments?: Array<{
    filename: string;
    content: Buffer | string;
    contentType?: string;
  }>;
  // Reply-To override. Useful so support replies don't go to the
  // noreply@hoopsniper.app sender.
  replyTo?: string;
  // Tags get logged in the Resend dashboard for filtering. Use them to
  // distinguish "daily-digest" from "trial-ending-reminder" etc.
  tags?: Array<{ name: string; value: string }>;
}

export async function sendEmail(input: SendEmailInput): Promise<{ id: string }> {
  const from = process.env.EMAIL_FROM;
  if (!from) throw new Error("EMAIL_FROM is not set");
  const r = await getClient().emails.send({
    from,
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text,
    attachments: input.attachments,
    replyTo: input.replyTo,
    tags: input.tags,
  });
  if (r.error) {
    throw new Error(`Resend send failed: ${r.error.message}`);
  }
  if (!r.data?.id) throw new Error("Resend returned no email ID");
  return { id: r.data.id };
}

// Convenience helper for plain-text-only emails (e.g. password reset
// links, account deletion confirmation).
export async function sendPlainEmail(
  to: string,
  subject: string,
  body: string,
): Promise<{ id: string }> {
  return sendEmail({
    to,
    subject,
    html: `<pre style="font-family: monospace; white-space: pre-wrap;">${escapeHtml(body)}</pre>`,
    text: body,
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
