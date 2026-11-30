/**
 * deliver_copy_to_mailbox — tool wiring.
 *
 * The MCP SDK parses the zod schema before the handler runs, so this test
 * drives the registered handler directly and checks the seams: defaults,
 * sanitization, emailIds normalization, the text header + JSON, and isError.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type ConnectionManager from '../connections/manager.js';
import type { DeliverResult } from '../routing/mailbox-delivery.js';
import { MailboxDeliverer } from '../routing/mailbox-delivery.js';
import type { AppConfig, DeliveryMethod } from '../types/index.js';
import registerDeliverCopyTool from './deliver-copy.tool.js';

interface CapturedTool {
  name: string;
  description: string;
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: { type: 'text'; text: string }[];
  }>;
}

function fakeServer(): { server: McpServer; tools: CapturedTool[] } {
  const tools: CapturedTool[] = [];
  const server = {
    tool: (
      name: string,
      description: string,
      schema: Record<string, z.ZodType>,
      _annotations: unknown,
      handler: CapturedTool['handler'],
    ) => {
      tools.push({ name, description, schema, handler });
    },
  } as unknown as McpServer;
  return { server, tools };
}

function createConfig(enabled = true): AppConfig {
  return {
    settings: {
      rateLimit: 10,
      readOnly: false,
      watcher: { enabled: false, folders: ['INBOX'], idleTimeout: 1740 },
      hooks: {
        onNewEmail: 'notify',
        preset: 'priority-focus',
        autoLabel: false,
        autoFlag: false,
        batchDelay: 5,
        rules: [],
        alerts: {
          desktop: false,
          sound: false,
          urgencyThreshold: 'high',
          webhookUrl: '',
          webhookEvents: ['urgent', 'high'],
        },
      },
    },
    accounts: [],
    searches: [],
    mailboxDelivery: {
      allowedDomains: ['example.com'],
      maxMessages: 50,
      defaultMethod: 'imap_master',
      masterUser: {
        enabled,
        username: 'mcpmaster',
        separator: '*',
        allowInsecureAuth: true,
      },
    },
  };
}

function item(overrides: Partial<DeliverResult['results'][number]> = {}) {
  return {
    source_uid: 5,
    message_id: '<m@example.com>',
    date: '2026-11-02T09:30:00.000Z',
    from: 'Supplier <supplier@example.com>',
    subject: 'Order 12345',
    size_bytes: 120,
    status: 'would_copy' as const,
    dest_uid: null,
    error_kind: null,
    error_message: null,
    warnings: [],
    ...overrides,
  };
}

function result(
  overrides: Partial<DeliverResult & { method: DeliveryMethod }> = {},
): DeliverResult & { method: DeliveryMethod } {
  return {
    success: true,
    dry_run: true,
    method: 'imap_master',
    error_kind: null,
    error_message: null,
    source_account: 'wgs-usa',
    source_mailbox: 'INBOX',
    dest_address: 'colleague@example.com',
    dest_mailbox: 'INBOX',
    mark_unread: true,
    results: [item()],
    ...overrides,
  };
}

const connections = {} as unknown as ConnectionManager;

describe('deliver_copy_to_mailbox tool', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('is not registered when no delivery method is enabled or the section is absent', () => {
    const disabled = fakeServer();
    registerDeliverCopyTool(disabled.server, connections, createConfig(false));
    expect(disabled.tools).toHaveLength(0);

    const absent = fakeServer();
    const config = createConfig(true);
    delete config.mailboxDelivery;
    registerDeliverCopyTool(absent.server, connections, config);
    expect(absent.tools).toHaveLength(0);
  });

  it('exposes the documented schema with defaults', () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    const [tool] = tools;
    const schema = z.object(tool.schema);

    expect(tool.name).toBe('deliver_copy_to_mailbox');
    const parsed = schema.parse({
      sourceAccount: 'wgs-usa',
      destAddress: 'colleague@example.com',
      emailIds: '5',
    });
    expect(parsed).toMatchObject({
      sourceMailbox: 'INBOX',
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: false,
    });
    expect(schema.parse({ ...parsed, method: 'doveadm' }).method).toBe('doveadm');
    expect(schema.safeParse({ ...parsed, method: 'smtp' }).success).toBe(false);
    expect(tool.description).toContain('DRY RUN');
  });

  it('accepts emailIds as a string or an array of strings', () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    const schema = z.object(tools[0].schema);

    expect(
      schema.parse({ sourceAccount: 'a', destAddress: 'b@example.com', emailIds: '5' }).emailIds,
    ).toBe('5');
    expect(
      schema.parse({
        sourceAccount: 'a',
        destAddress: 'b@example.com',
        emailIds: ['5', '6'],
      }).emailIds,
    ).toEqual(['5', '6']);
    expect(schema.safeParse({ sourceAccount: 'a', destAddress: 'b@example.com' }).success).toBe(
      true,
    );
  });

  it('normalizes a single emailId and sanitizes both mailbox names', async () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    const deliver = vi.spyOn(MailboxDeliverer.prototype, 'deliver').mockResolvedValue(result());

    await tools[0].handler({
      sourceAccount: 'wgs-usa',
      sourceMailbox: ' INBOX ',
      destMailbox: ' INBOX.Archive ',
      destAddress: 'colleague@example.com',
      emailIds: '5',
      markUnread: true,
      confirm: false,
      method: 'doveadm',
    });

    const delivered = deliver.mock.calls[0][0];
    expect(delivered).toMatchObject({
      sourceMailbox: 'INBOX',
      destMailbox: 'INBOX.Archive',
      emailIds: ['5'],
      confirm: false,
      method: 'doveadm',
    });
  });

  it('prints the dry-run header and the JSON result', async () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    vi.spyOn(MailboxDeliverer.prototype, 'deliver').mockResolvedValue(
      result({
        results: [item(), item({ source_uid: 6, status: 'already_present', dest_uid: 77 })],
      }),
    );

    const r = await tools[0].handler({
      sourceAccount: 'wgs-usa',
      sourceMailbox: 'INBOX',
      destAddress: 'colleague@example.com',
      destMailbox: 'INBOX',
      emailIds: ['5', '6'],
      markUnread: true,
      confirm: false,
    });

    expect(r.isError).toBeUndefined();
    const [header, json] = r.content[0].text.split('\n\n');
    expect(header).toContain(
      '[imap_master] Dry run: 1 would be copied to colleague@example.com INBOX',
    );
    expect(header).toContain('1 already present');
    expect(header).toContain('Call again with confirm=true');
    expect(JSON.parse(json)).toMatchObject({ dry_run: true, success: true });
  });

  it('prints the write header and marks a failed item as isError', async () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    vi.spyOn(MailboxDeliverer.prototype, 'deliver').mockResolvedValue(
      result({
        success: false,
        dry_run: false,
        results: [
          item({ source_uid: 5, status: 'copied', dest_uid: 900 }),
          item({
            source_uid: 6,
            status: 'failed',
            error_kind: 'append_failed',
            error_message: 'NO',
          }),
        ],
      }),
    );

    const r = await tools[0].handler({
      sourceAccount: 'wgs-usa',
      sourceMailbox: 'INBOX',
      destAddress: 'colleague@example.com',
      destMailbox: 'INBOX',
      emailIds: ['5', '6'],
      markUnread: true,
      confirm: true,
    });

    expect(r.isError).toBe(true);
    expect(r.content[0].text.split('\n\n')[0]).toBe(
      '[imap_master] Copied 1/2 (0 already present, 1 failed).',
    );
  });

  it('reports a call-level failure in the header', async () => {
    const { server, tools } = fakeServer();
    registerDeliverCopyTool(server, connections, createConfig());
    vi.spyOn(MailboxDeliverer.prototype, 'deliver').mockResolvedValue(
      result({
        success: false,
        error_kind: 'dest_mailbox_not_found',
        error_message: 'no such mailbox',
        results: [],
      }),
    );

    const r = await tools[0].handler({
      sourceAccount: 'wgs-usa',
      sourceMailbox: 'INBOX',
      destAddress: 'colleague@example.com',
      destMailbox: 'INBOX',
      emailIds: '5',
      markUnread: true,
      confirm: true,
    });

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('dest_mailbox_not_found');
  });
});
