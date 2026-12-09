import { Request, Response } from "express";
import { ContactService } from "../services/contact.service";
import { SupportTicketService } from "../services/support_ticket.service";

type BrevoMailbox = {
  Address?: string;
  Name?: string;
  address?: string;
  name?: string;
};

type BrevoInboundItem = {
  Subject?: string;
  RawTextBody?: string | null;
  RawHtmlBody?: string | null;
  ExtractedMarkdownMessage?: string | null;
  From?: BrevoMailbox;
  To?: BrevoMailbox[] | BrevoMailbox;
  Recipients?: BrevoMailbox[];
  Cc?: BrevoMailbox[];
  Headers?: Record<string, string | string[]> | Array<Record<string, string>>;
};

function mailboxAddress(box?: BrevoMailbox | string | null): string {
  if (!box) return "";
  if (typeof box === "string") return box.trim().toLowerCase();
  return String(box.Address || box.address || "")
    .trim()
    .toLowerCase();
}

function collectAddresses(
  value?: BrevoMailbox[] | BrevoMailbox | string[] | string | null
): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map(mailboxAddress).filter(Boolean);
}

function headerValues(
  headers: BrevoInboundItem["Headers"],
  key: string
): string[] {
  if (!headers) return [];
  const wanted = key.toLowerCase();

  if (Array.isArray(headers)) {
    const out: string[] = [];
    for (const row of headers) {
      for (const [k, v] of Object.entries(row || {})) {
        if (k.toLowerCase() === wanted && v != null) out.push(String(v));
      }
    }
    return out;
  }

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== wanted || v == null) continue;
    return Array.isArray(v) ? v.map(String) : [String(v)];
  }
  return [];
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractMessageBody(item: BrevoInboundItem): string {
  const markdown = String(item.ExtractedMarkdownMessage || "").trim();
  if (markdown) return markdown;

  const text = String(item.RawTextBody || "").trim();
  if (text) return text;

  const html = String(item.RawHtmlBody || "").trim();
  if (html) return stripHtml(html);

  return "";
}

function authorizeInbound(req: Request): boolean {
  const expected = process.env.BREVO_INBOUND_WEBHOOK_TOKEN;
  if (!expected) return true; // optional shared secret
  const header =
    (req.headers["x-booqly-inbound-token"] as string) ||
    (req.headers["x-inbound-token"] as string) ||
    "";
  const query = typeof req.query.token === "string" ? req.query.token : "";
  return header === expected || query === expected;
}

/**
 * Brevo inbound parse webhook.
 * When a user replies to a support email, attach that reply to the ticket thread
 * (SupportTicketMessage) — never to in-app chat.
 *
 * POST /webhook/brevo/inbound
 */
export const handleBrevoInboundEmail = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    if (!authorizeInbound(req)) {
      res.status(401).json({ status: false, message: "Unauthorized" });
      return;
    }

    const items: BrevoInboundItem[] = Array.isArray(req.body?.items)
      ? req.body.items
      : req.body?.Subject || req.body?.From
        ? [req.body]
        : [];

    if (!items.length) {
      res.status(200).json({ status: true, message: "No inbound items", processed: 0 });
      return;
    }

    const results: Array<{ ticketNumber: string | null; ok: boolean; error?: string }> =
      [];

    for (const item of items) {
      const fromEmail = mailboxAddress(item.From);
      const toAddresses = [
        ...collectAddresses(item.To),
        ...collectAddresses(item.Recipients),
        ...collectAddresses(item.Cc),
      ];
      const subject = String(item.Subject || "");
      const ticketHeader = headerValues(item.Headers, "X-Booqly-Ticket")[0];
      const ticketNumber = ContactService.extractTicketNumber(
        ticketHeader,
        ...toAddresses,
        subject
      );
      const message = extractMessageBody(item);

      console.log(
        `[SupportInbound] subject="${subject}" from="${fromEmail}" to=${JSON.stringify(
          toAddresses
        )} ticket=${ticketNumber || "none"} bodyLen=${message.length}`
      );

      if (!ticketNumber || !fromEmail || !message) {
        results.push({
          ticketNumber,
          ok: false,
          error: `Could not resolve ticket, sender, or message body (from=${fromEmail || "none"}, ticket=${ticketNumber || "none"}, bodyLen=${message.length})`,
        });
        continue;
      }

      try {
        await SupportTicketService.addMessageFromInboundEmail({
          ticketNumber,
          fromEmail,
          message,
        });
        results.push({ ticketNumber, ok: true });
      } catch (err: any) {
        console.error(
          `[SupportInbound] Failed for ${ticketNumber} from ${fromEmail}:`,
          err?.message || err
        );
        results.push({
          ticketNumber,
          ok: false,
          error: err?.message || "Failed to attach reply",
        });
      }
    }

    res.status(200).json({
      status: true,
      message: "Inbound email processed",
      processed: results.filter((r) => r.ok).length,
      results,
    });
  } catch (error) {
    console.error("[SupportInbound] Webhook error:", error);
    // Acknowledge to avoid endless Brevo retries on unexpected errors after logging.
    res.status(200).json({
      status: false,
      message: "Inbound webhook handled with errors",
    });
  }
};
