// Resend API wrapper. One function: sendEmail(opts) — sends an HTML email
// with optional PNG attachments. Resend takes attachments as base64 strings.
//
// Required env:
//   RESEND_API_KEY     — Resend dashboard → API Keys
//   RESEND_FROM        — verified sender address (e.g. "LFG <picks@yourdomain.com>")
//                        For testing without a verified domain, Resend allows
//                        "onboarding@resend.dev" as the from address — emails
//                        only deliver to the email registered on your Resend
//                        account though, so verify a real domain for prod.
//
// Optional:
//   RESEND_REPLY_TO    — reply-to header

const RESEND_URL = "https://api.resend.com/emails";

export interface EmailAttachment {
  filename: string;
  contentBase64: string;
  contentType?: string; // defaults to image/png if filename ends with .png
}

export interface SendEmailOpts {
  to: string | string[];
  subject: string;
  html: string;
  text?: string; // fallback for plain-text clients
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  id: string;
}

export async function sendEmail(opts: SendEmailOpts): Promise<SendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM ?? "Hoop Sniper <onboarding@resend.dev>";
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is not set");
  }
  const body: Record<string, unknown> = {
    from,
    to: Array.isArray(opts.to) ? opts.to : [opts.to],
    subject: opts.subject,
    html: opts.html,
  };
  if (opts.text) body.text = opts.text;
  if (process.env.RESEND_REPLY_TO) body.reply_to = process.env.RESEND_REPLY_TO;
  if (opts.attachments && opts.attachments.length > 0) {
    body.attachments = opts.attachments.map((a) => ({
      filename: a.filename,
      content: a.contentBase64,
      content_type: a.contentType ?? (a.filename.toLowerCase().endsWith(".png") ? "image/png" : "application/octet-stream"),
    }));
  }
  const res = await fetch(RESEND_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Resend send failed: ${res.status} ${errBody}`);
  }
  const json = (await res.json()) as { id: string };
  if (!json.id) throw new Error(`Resend returned no id: ${JSON.stringify(json)}`);
  return { id: json.id };
}
