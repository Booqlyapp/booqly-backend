import nodemailer from 'nodemailer';

interface ContactEmailData {
  name: string;
  email: string;
  subject: string;
  message: string;
  category?: string;
  relatedBooking?: string;
  ticketNumber?: string;
  role?: string;
}

interface SupportReplyEmailData {
  toEmail: string;
  toName: string;
  ticketNumber: string;
  subject: string;
  message: string;
  adminName?: string;
}

export class ContactService {
  private static createTransporter() {
    return nodemailer.createTransport({
      host: process.env.BREVO_SMTP_HOST || 'smtp-relay.brevo.com',
      port: parseInt(process.env.BREVO_SMTP_PORT || '587'),
      secure: false,
      auth: {
        user: process.env.BREVO_SMTP_LOGIN,
        pass: process.env.BREVO_SMTP_KEY,
      },
    });
  }

  /** Reply-To so the user can email back into the same ticket thread. */
  static supportReplyAddress(ticketNumber: string): string {
    const domain =
      process.env.SUPPORT_REPLY_DOMAIN ||
      process.env.BREVO_INBOUND_DOMAIN ||
      '';
    const cleaned = String(ticketNumber || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');
    if (domain && cleaned) {
      // e.g. TK-0002@reply.booqlyapp.com
      return `${cleaned}@${domain}`;
    }
    // Fallback: keep replies going to the support inbox; inbound matcher
    // still keys off the ticket number in the subject line.
    return (
      process.env.CONTACT_RECIPIENT_EMAIL ||
      process.env.BREVO_VERIFIED_SENDER ||
      'support@booqlyapp.com'
    );
  }

  static extractTicketNumber(...sources: Array<string | null | undefined>): string | null {
    for (const source of sources) {
      if (!source) continue;
      const match = String(source).match(/\b(TK-\d{4,})\b/i);
      if (match?.[1]) return match[1].toUpperCase();
    }
    return null;
  }

  /**
   * Email the ticket owner when an admin sends a Support reply.
   * User can reply to that email; inbound webhook maps it back to the ticket.
   */
  static async sendSupportReplyToUser(data: SupportReplyEmailData): Promise<void> {
    const transporter = this.createTransporter();
    const ticketNumber = String(data.ticketNumber || '').trim().toUpperCase();
    const replyTo = this.supportReplyAddress(ticketNumber);
    // From MUST be on the inbound reply domain. Many clients ignore Reply-To and
    // reply to From — if From is info@booqlyapp.com, replies never hit Brevo.
    const fromAddress = replyTo.includes('@reply.') || replyTo.includes('@')
      ? replyTo
      : process.env.BREVO_VERIFIED_SENDER || 'info@booqlyapp.com';
    const adminName =
      (data.adminName && data.adminName.trim()) || 'Booqly Support';
    const greeting =
      (data.toName && data.toName.trim()) || 'there';
    const subjectLine = `[Booqly Support] ${ticketNumber} · ${data.subject}`;
    const safeMessage = String(data.message || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>Support reply</title>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: #759CC9; color: white; padding: 24px 20px; text-align: center; border-radius: 8px 8px 0 0; }
            .header h1 { margin: 0; font-size: 22px; }
            .content { background: #F6FBFF; padding: 28px; border: 1px solid #E4E7EC; }
            .message { white-space: pre-wrap; background: #fff; border: 1px solid #E4E7EC; border-radius: 6px; padding: 14px; }
            .footer { background: #f9f9f9; padding: 16px 20px; text-align: center; font-size: 12px; color: #667085; border-radius: 0 0 8px 8px; border: 1px solid #E4E7EC; border-top: none; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header"><h1>Booqly Support</h1></div>
            <div class="content">
              <p>Hi ${greeting},</p>
              <p><strong>${adminName}</strong> replied to your support ticket <strong>${ticketNumber}</strong> (${data.subject}):</p>
              <div class="message">${safeMessage}</div>
              <p style="margin-top: 20px;">Reply to this email to continue the conversation. Your reply will be added to the same support ticket.</p>
            </div>
            <div class="footer">
              <p>Ticket ${ticketNumber} · Please keep the ticket number in the subject when replying.</p>
            </div>
          </div>
        </body>
        </html>
      `;
    const text = `Hi ${greeting},\n\n${adminName} replied to your support ticket ${ticketNumber} (${data.subject}):\n\n${data.message}\n\nReply to this email to continue the conversation on the same ticket.\n`;

    const buildOptions = (from: string) => ({
      from: `"Booqly Support" <${from}>`,
      to: data.toEmail,
      replyTo: replyTo,
      subject: subjectLine,
      headers: {
        'X-Booqly-Ticket': ticketNumber,
      },
      html,
      text,
    });

    let info;
    try {
      info = await transporter.sendMail(buildOptions(fromAddress));
    } catch (sendErr: any) {
      // Fallback if Brevo rejects ticket-local From on reply domain.
      const fallbackFrom =
        process.env.BREVO_VERIFIED_SENDER || 'info@booqlyapp.com';
      console.warn(
        `[ContactService] From ${fromAddress} failed (${sendErr?.message}). Retrying with ${fallbackFrom} + Reply-To ${replyTo}`
      );
      info = await transporter.sendMail(buildOptions(fallbackFrom));
    }
    console.log(
      `[ContactService] Support reply emailed to ${data.toEmail} for ${ticketNumber}. MessageId: ${info.messageId}`
    );
  }

  static async sendContactEmail(data: ContactEmailData): Promise<void> {
    const transporter = this.createTransporter();

    const recipientEmail = process.env.CONTACT_RECIPIENT_EMAIL || 'support@booqlyapp.com';
    const verifiedSender = process.env.BREVO_VERIFIED_SENDER || 'info@booqlyapp.com';
    const isAppSupport = Boolean(data.ticketNumber || data.category);

    console.log(`[ContactService] Sending email to: ${recipientEmail} via Brevo SMTP`);
    console.log(`[ContactService] SMTP Host: ${process.env.BREVO_SMTP_HOST}`);
    console.log(`[ContactService] SMTP Login set: ${!!process.env.BREVO_SMTP_LOGIN}`);
    console.log(`[ContactService] SMTP Key set: ${!!process.env.BREVO_SMTP_KEY}`);

    const subjectPrefix = isAppSupport ? '[Booqly Support]' : '[Booqly Contact]';
    const title = isAppSupport ? 'New Support Request' : 'New Contact Message';

    const extraFieldsHtml = [
      data.ticketNumber
        ? `<div class="field"><div class="field-label">Ticket</div><div class="field-value">${data.ticketNumber}</div></div>`
        : '',
      data.category
        ? `<div class="field"><div class="field-label">Category</div><div class="field-value">${data.category}</div></div>`
        : '',
      data.role
        ? `<div class="field"><div class="field-label">User role</div><div class="field-value">${data.role}</div></div>`
        : '',
      data.relatedBooking
        ? `<div class="field"><div class="field-label">Related booking</div><div class="field-value">${data.relatedBooking}</div></div>`
        : '',
    ].join('');

    const mailOptions = {
      from: `"Booqly" <${verifiedSender}>`,
      to: recipientEmail,
      replyTo: data.email,
      subject: `${subjectPrefix} ${data.subject}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>${title}</title>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: #759CC9; color: white; padding: 24px 20px; text-align: center; border-radius: 8px 8px 0 0; }
            .header h1 { margin: 0; font-size: 24px; }
            .content { background: #F6FBFF; padding: 28px; border: 1px solid #E4E7EC; }
            .field { margin-bottom: 20px; }
            .field-label { font-size: 12px; font-weight: bold; text-transform: uppercase; color: #759CC9; letter-spacing: 0.05em; margin-bottom: 4px; }
            .field-value { font-size: 15px; color: #0E1724; background: #fff; border: 1px solid #E4E7EC; border-radius: 6px; padding: 10px 14px; }
            .message-value { white-space: pre-wrap; }
            .footer { background: #f9f9f9; padding: 16px 20px; text-align: center; font-size: 12px; color: #667085; border-radius: 0 0 8px 8px; border: 1px solid #E4E7EC; border-top: none; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>${title}</h1>
            </div>
            <div class="content">
              <div class="field">
                <div class="field-label">From</div>
                <div class="field-value">${data.name}</div>
              </div>
              <div class="field">
                <div class="field-label">Email</div>
                <div class="field-value">${data.email}</div>
              </div>
              ${extraFieldsHtml}
              <div class="field">
                <div class="field-label">Subject</div>
                <div class="field-value">${data.subject}</div>
              </div>
              <div class="field">
                <div class="field-label">Message</div>
                <div class="field-value message-value">${data.message}</div>
              </div>
            </div>
            <div class="footer">
              <p>${
                isAppSupport
                  ? 'This message was sent via the Booqly app Contact Support form.'
                  : 'This message was sent via the Booqly website contact form at booqlyapp.com'
              }</p>
              <p>Reply directly to this email to respond to ${data.name}.</p>
            </div>
          </div>
        </body>
        </html>
      `,
      text: `${title}\n\nFrom: ${data.name}\nEmail: ${data.email}\n${
        data.ticketNumber ? `Ticket: ${data.ticketNumber}\n` : ''
      }${data.category ? `Category: ${data.category}\n` : ''}${
        data.relatedBooking ? `Related booking: ${data.relatedBooking}\n` : ''
      }Subject: ${data.subject}\n\nMessage:\n${data.message}`,
    };

    try {
      const info = await transporter.sendMail(mailOptions);
      console.log(`[ContactService] Email sent successfully. MessageId: ${info.messageId}`);
    } catch (smtpError: any) {
      console.error(`[ContactService] SMTP Error: ${smtpError.message}`);
      console.error(`[ContactService] SMTP Error Code: ${smtpError.code}`);
      console.error(`[ContactService] SMTP Response: ${smtpError.response}`);
      throw smtpError;
    }
  }
}
