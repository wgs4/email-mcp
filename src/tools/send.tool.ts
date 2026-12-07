/**
 * MCP tools: send_email, reply_email, forward_email
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import audit from '../safety/audit.js';
import { validateInputLength } from '../safety/validation.js';

import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import { buildThreadHeaders, threadHeadersFromOriginal } from '../services/threading.js';
import { buildBodyParts } from '../utils/mail-body.js';
import { adaptAttachmentInput, attachmentInputSchema } from './attachment-input.js';

export default function registerSendTools(
  server: McpServer,
  smtpService: SmtpService,
  imapService: ImapService,
): void {
  // ---------------------------------------------------------------------------
  // send_email
  // ---------------------------------------------------------------------------
  server.tool(
    'send_email',
    'Send a new email. Supports plain text or HTML body, CC, BCC, and attachments ' +
      '(from a local path, inline base64 bytes, or a reference to an attachment on an existing message). ' +
      'To join an existing conversation, pass inReplyTo and/or references, or replyToEmailId ' +
      '(the server loads that message and sets In-Reply-To and References). The subject is not changed.',
    {
      account: z.string().describe('Account name from list_accounts'),
      to: z.array(z.string().email()).min(1).describe('Recipient email addresses'),
      subject: z.string().describe('Email subject'),
      body: z.string().describe('Email body content'),
      cc: z.array(z.string().email()).optional().describe('CC recipients'),
      bcc: z.array(z.string().email()).optional().describe('BCC recipients'),
      html: z
        .boolean()
        .default(false)
        .describe(
          'Send as HTML (default: plain text). An HTML send always includes a plain-text alternative.',
        ),
      text_body: z
        .string()
        .optional()
        .describe(
          'Plain-text alternative sent alongside an HTML body (html=true), so the message is multipart/alternative. Omit it and a plain-text version is generated from the HTML automatically. Not valid when html=false.',
        ),
      attachments: z
        .array(attachmentInputSchema)
        .optional()
        .describe(
          'Attachments to include. Each entry is one of: ' +
            '{ path }: read bytes from a local file (use absolute path); ' +
            '{ content_base64, filename }: provide bytes inline; ' +
            '{ source_email_id, source_mailbox, filename }: carry an attachment from another message ' +
            'without round-tripping bytes through this MCP. Strict failure: if any attachment cannot ' +
            'be resolved, the email is NOT sent.',
        ),
      inReplyTo: z
        .string()
        .optional()
        .describe(
          'Message-ID of the message being answered. Angle brackets optional ' +
            '(abc@host and <abc@host> are the same). Sets In-Reply-To and, when references ' +
            'is omitted, References. Do not combine with replyToEmailId.',
        ),
      references: z
        .array(z.string())
        .optional()
        .describe(
          'Message-IDs for the References header, oldest first. Angle brackets optional. ' +
            'Duplicates are removed (case-sensitive, first wins). When inReplyTo is omitted, ' +
            'In-Reply-To is the last entry. Max 100. Do not combine with replyToEmailId.',
        ),
      replyToEmailId: z
        .string()
        .optional()
        .describe(
          'Email ID (from list_emails or get_email) to thread onto. The server loads that ' +
            'message and sets In-Reply-To and References from it. Recipients still come from ' +
            'to/cc/bcc. Do not combine with inReplyTo or references.',
        ),
      replyToMailbox: z
        .string()
        .default('INBOX')
        .describe('Mailbox of replyToEmailId (default INBOX)'),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (params) => {
      let thread: { inReplyTo?: string; references?: string[] } = {};
      try {
        validateInputLength(params.subject, 998, 'Subject');
        validateInputLength(params.body, 5_000_000, 'Body');

        // text_body without html throws here, before threading, attachments, or SMTP.
        buildBodyParts(params.body, !!params.html, params.text_body);

        // Threading is resolved and validated BEFORE attachments and SMTP.
        // A bad Message-ID, a blank replyToEmailId, a missing original id, or
        // mixing replyToEmailId with explicit headers throws here, so nothing
        // is sent. Presence is `!== undefined`: "" is supplied, not omitted.
        if (params.replyToEmailId !== undefined) {
          if (params.replyToEmailId.trim() === '') {
            throw new Error('replyToEmailId must not be empty');
          }
          if (params.inReplyTo !== undefined || params.references !== undefined) {
            throw new Error('use either replyToEmailId or inReplyTo/references, not both');
          }
          const original = await imapService.getEmail(
            params.account,
            params.replyToEmailId,
            params.replyToMailbox,
          );
          thread = threadHeadersFromOriginal(original);
        } else if (params.inReplyTo !== undefined || params.references !== undefined) {
          thread = buildThreadHeaders({
            inReplyTo: params.inReplyTo,
            references: params.references,
          });
        }

        // Resolve attachments BEFORE sending — strict failure means a bad
        // attachment aborts the whole send rather than mailing a partial.
        const resolvedAttachments =
          params.attachments && params.attachments.length > 0
            ? await imapService.resolveAttachmentsForSend(
                params.account,
                params.attachments.map(adaptAttachmentInput),
              )
            : undefined;

        const result = await smtpService.sendEmail(params.account, {
          to: params.to,
          subject: params.subject,
          body: params.body,
          cc: params.cc,
          bcc: params.bcc,
          html: params.html,
          textBody: params.text_body,
          attachments: resolvedAttachments,
          inReplyTo: thread.inReplyTo,
          references: thread.references,
        });
        await audit.log(
          'send_email',
          params.account,
          {
            to: params.to,
            subject: params.subject,
            attachmentCount: params.attachments?.length ?? 0,
            ...(thread.inReplyTo ? { inReplyTo: thread.inReplyTo } : {}),
          },
          'ok',
        );
        const threadLine = thread.inReplyTo ? `\nIn-Reply-To: ${thread.inReplyTo}` : '';
        return {
          content: [
            {
              type: 'text' as const,
              text: `✅ Email sent successfully!\nTo: ${params.to.join(', ')}\nSubject: ${params.subject}\nMessage-ID: ${result.messageId}${threadLine}`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log(
          'send_email',
          params.account,
          {
            to: params.to,
            subject: params.subject,
            ...(thread.inReplyTo ? { inReplyTo: thread.inReplyTo } : {}),
          },
          'error',
          errMsg,
        );
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to send email: ${errMsg}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // reply_email
  // ---------------------------------------------------------------------------
  server.tool(
    'reply_email',
    'Reply to an email with proper threading (In-Reply-To & References headers). Use get_email first to read the original.',
    {
      account: z.string().describe('Account name from list_accounts'),
      emailId: z.string().describe('Email ID to reply to (from list_emails or get_email)'),
      mailbox: z.string().default('INBOX').describe('Mailbox where the original email is'),
      body: z.string().describe('Reply body content'),
      replyAll: z.boolean().default(false).describe('Reply to all recipients'),
      html: z
        .boolean()
        .default(false)
        .describe('Send as HTML. An HTML send always includes a plain-text alternative.'),
      text_body: z
        .string()
        .optional()
        .describe(
          'Plain-text alternative sent alongside an HTML body (html=true), so the message is multipart/alternative. Omit it and a plain-text version is generated from the HTML automatically. Not valid when html=false.',
        ),
      includeAttachments: z
        .boolean()
        .default(false)
        .describe('Re-attach attachments from the original email to this reply'),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (params) => {
      try {
        // text_body without html throws here, before the original is loaded or SMTP is called.
        buildBodyParts(params.body, !!params.html, params.text_body);

        const result = await smtpService.replyToEmail(params.account, {
          emailId: params.emailId,
          mailbox: params.mailbox,
          body: params.body,
          replyAll: params.replyAll,
          html: params.html,
          textBody: params.text_body,
          includeAttachments: params.includeAttachments,
        });
        await audit.log(
          'reply_email',
          params.account,
          { emailId: params.emailId, mailbox: params.mailbox },
          'ok',
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: `✅ Reply sent successfully!\nMessage-ID: ${result.messageId}`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log(
          'reply_email',
          params.account,
          { emailId: params.emailId, mailbox: params.mailbox },
          'error',
          errMsg,
        );
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to reply: ${errMsg}`,
            },
          ],
        };
      }
    },
  );

  // ---------------------------------------------------------------------------
  // forward_email
  // ---------------------------------------------------------------------------
  server.tool(
    'forward_email',
    'Forward an email to new recipients with optional additional message. The original email is quoted below and its attachments are carried across by default. Strict failure: if an attachment cannot be fetched, nothing is sent (use includeAttachments=false to forward the body alone).',
    {
      account: z.string().describe('Account name from list_accounts'),
      emailId: z.string().describe('Email ID to forward (from list_emails or get_email)'),
      mailbox: z.string().default('INBOX').describe('Mailbox where the original email is'),
      to: z.array(z.string().email()).min(1).describe('Forward to these recipients'),
      body: z.string().optional().describe('Additional message above the forwarded content'),
      cc: z.array(z.string().email()).optional().describe('CC recipients'),
      includeAttachments: z
        .boolean()
        .default(true)
        .describe(
          "Carry the original email's attachments into the forward (default true). Set false for a body-only forward.",
        ),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (params) => {
      try {
        const result = await smtpService.forwardEmail(params.account, params);
        await audit.log(
          'forward_email',
          params.account,
          { to: params.to, emailId: params.emailId },
          'ok',
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: `✅ Email forwarded successfully!\nTo: ${params.to.join(', ')}\nMessage-ID: ${result.messageId}`,
            },
          ],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await audit.log(
          'forward_email',
          params.account,
          { to: params.to, emailId: params.emailId },
          'error',
          errMsg,
        );
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Failed to forward: ${errMsg}`,
            },
          ],
        };
      }
    },
  );
}
