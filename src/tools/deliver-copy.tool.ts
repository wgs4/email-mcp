/**
 * MCP tool: deliver_copy_to_mailbox
 *
 * Puts a COPY of one or more messages into another user's mailbox on the SAME
 * Dovecot server. Two methods:
 *   - doveadm over SSH (primary): server-side copy, no target password.
 *   - master-user IMAP login (optional): APPEND the raw RFC822.
 * Both preserve the original sender/date/Message-ID/MIME and INTERNALDATE, so
 * the copy reads as natively delivered. The source is never touched.
 *
 * Thin wrapper: validation, transport selection, dedup and the write all live
 * in MailboxDeliverer (src/routing/mailbox-delivery.ts). The tool only
 * sanitizes the two mailbox names, calls it, and formats the text + JSON.
 *
 * Registered only when `[mailbox_delivery]` has at least one method enabled AND
 * the server is not in read-only mode — the read-only gate is registration,
 * not a runtime error.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type ConnectionManager from '../connections/manager.js';
import type { DeliverResult } from '../routing/mailbox-delivery.js';
import { MailboxDeliverer } from '../routing/mailbox-delivery.js';
import { sanitizeMailboxName } from '../safety/validation.js';
import type { AppConfig, DeliveryMethod } from '../types/index.js';

const SearchSchema = z.object({
  from: z.string().optional().describe('From header contains this'),
  to: z.string().optional().describe('To header contains this'),
  subject: z.string().optional().describe('Subject contains this'),
  query: z.string().optional().describe('Free-text query (subject/from/body)'),
  since: z.string().optional().describe('Delivered on or after this date'),
  before: z.string().optional().describe('Delivered before this date'),
  on: z.string().optional().describe('Delivered on this date'),
});

function countStatus(result: DeliverResult, status: DeliverResult['results'][number]['status']) {
  return result.results.filter((r) => r.status === status).length;
}

/** Text header per the PRD, then the full JSON result. */
function summarize(result: DeliverResult & { method: DeliveryMethod }): string {
  const json = JSON.stringify(result, null, 2);
  const prefix = `[${result.method}] `;
  if (result.error_kind !== null) {
    return `${prefix}deliver_copy_to_mailbox failed (${result.error_kind}): ${result.error_message ?? 'unknown error'}\n\n${json}`;
  }

  const failed = countStatus(result, 'failed');
  const empty = result.results.length === 0 ? ' No messages matched.' : '';

  if (result.dry_run) {
    const would = countStatus(result, 'would_copy');
    const present = countStatus(result, 'already_present');
    const failedNote = failed > 0 ? ` ${failed} failed.` : '';
    const header =
      `Dry run: ${would} would be copied to ${result.dest_address} ${result.dest_mailbox}, ` +
      `${present} already present.${failedNote}${empty} Nothing was written. ` +
      'Call again with confirm=true to copy.';
    return `${prefix}${header}\n\n${json}`;
  }

  const copied = countStatus(result, 'copied');
  const present = countStatus(result, 'already_present') + countStatus(result, 'duplicate_skipped');
  const header = `Copied ${copied}/${result.results.length} (${present} already present, ${failed} failed).${empty}`;
  return `${prefix}${header}\n\n${json}`;
}

export default function registerDeliverCopyTool(
  server: McpServer,
  connections: ConnectionManager,
  config: AppConfig,
): void {
  const { mailboxDelivery } = config;
  const anyMethodEnabled =
    mailboxDelivery?.doveadm?.enabled === true || mailboxDelivery?.masterUser?.enabled === true;
  if (!mailboxDelivery || !anyMethodEnabled) {
    return;
  }

  const deliverer = new MailboxDeliverer(connections, mailboxDelivery);

  server.tool(
    'deliver_copy_to_mailbox',
    "Copy one or more emails into ANOTHER user's mailbox on the same Dovecot server. " +
      'The default method is doveadm over SSH; the optional imap_master method uses a ' +
      'master-user login. No target-user password is needed. The copy keeps the original ' +
      'sender/date/Message-ID/attachments and the INTERNALDATE, so it looks natively delivered, ' +
      'not forwarded. It arrives UNREAD by default. destAddress must be on ' +
      'mailbox_delivery.allowed_domains. Default is a DRY RUN: it proves the selected transport ' +
      'and reports what would be copied, writing nothing. Call again with confirm=true to write. ' +
      'Message-ID duplicates are skipped exactly. The source is never modified or deleted. ' +
      'Exactly one of emailIds or search is required.',
    {
      sourceAccount: z.string().describe('Source account name (from list_accounts)'),
      sourceMailbox: z
        .string()
        .default('INBOX')
        .describe('Source mailbox to read (default INBOX); never modified'),
      emailIds: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe('Source UID, or an array of UIDs. Exactly one of emailIds/search.'),
      search: SearchSchema.optional().describe(
        'Search the source mailbox (UID SEARCH) instead of listing UIDs. Exactly one of emailIds/search.',
      ),
      destAddress: z
        .string()
        .describe('Target mailbox owner, e.g. colleague@example.com (domain must be allowlisted)'),
      destMailbox: z
        .string()
        .default('INBOX')
        .describe('Destination mailbox (default INBOX); must already exist'),
      markUnread: z
        .boolean()
        .default(true)
        .describe('true: delivered without \\Seen. false: keep the source flags'),
      confirm: z
        .boolean()
        .default(false)
        .describe('false = dry run (writes nothing); true = actually copy'),
      method: z
        .enum(['doveadm', 'imap_master'])
        .optional()
        .describe(
          'Delivery method. Default: mailbox_delivery.default_method (doveadm when configured).',
        ),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async ({
      sourceAccount,
      sourceMailbox,
      emailIds,
      search,
      destAddress,
      destMailbox,
      markUnread,
      confirm,
      method,
    }) => {
      try {
        const cleanSource = sanitizeMailboxName(sourceMailbox);
        const cleanDest = sanitizeMailboxName(destMailbox);
        let ids: string[] | undefined;
        if (emailIds !== undefined) {
          ids = Array.isArray(emailIds) ? emailIds : [emailIds];
        }
        const result = await deliverer.deliver({
          sourceAccount,
          sourceMailbox: cleanSource,
          emailIds: ids,
          search,
          destAddress,
          destMailbox: cleanDest,
          markUnread,
          confirm,
          method,
        });
        return {
          ...(result.success ? {} : { isError: true }),
          content: [{ type: 'text' as const, text: summarize(result) }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `deliver_copy_to_mailbox failed: ${msg}`,
            },
          ],
        };
      }
    },
  );
}
