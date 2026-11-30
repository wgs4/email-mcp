/**
 * send_email — threading wiring.
 *
 * The MCP SDK validates the schema before the handler runs, so this test drives
 * the registered `send_email` handler directly (the pattern used by the other
 * tool tests) and checks the seams: replyToEmailId resolves through
 * imapService.getEmail, the two threading input styles cannot be mixed, and an
 * invalid Message-ID aborts before attachments are resolved or SMTP is called.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import audit from '../safety/audit.js';
import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import registerSendTools from './send.tool.js';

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

function createMockEmail(overrides: Record<string, unknown> = {}) {
  return {
    messageId: '<original@example.com>',
    references: ['<earlier@example.com>'],
    ...overrides,
  };
}

const baseArgs = {
  account: 'test',
  to: ['recipient@example.com'],
  subject: 'Re: Project',
  body: 'Answer',
};

const pendingAttachment = { content_base64: 'aGk=', filename: 'note.txt' };

describe('send_email threading', () => {
  let smtpService: {
    sendEmail: ReturnType<typeof vi.fn>;
    replyToEmail: ReturnType<typeof vi.fn>;
    forwardEmail: ReturnType<typeof vi.fn>;
  };
  let imapService: {
    getEmail: ReturnType<typeof vi.fn>;
    resolveAttachmentsForSend: ReturnType<typeof vi.fn>;
  };
  let sendTool: CapturedTool;

  beforeEach(() => {
    vi.restoreAllMocks();
    // Never write synthetic test activity to the real audit log.
    vi.spyOn(audit, 'log').mockResolvedValue(undefined);

    smtpService = {
      sendEmail: vi.fn().mockResolvedValue({ messageId: '<sent@example.com>', status: 'sent' }),
      replyToEmail: vi.fn(),
      forwardEmail: vi.fn(),
    };
    imapService = {
      getEmail: vi.fn().mockResolvedValue(createMockEmail()),
      resolveAttachmentsForSend: vi.fn().mockResolvedValue([]),
    };

    const { server, tools } = fakeServer();
    registerSendTools(
      server,
      smtpService as unknown as SmtpService,
      imapService as unknown as ImapService,
    );

    const tool = tools.find((candidate) => candidate.name === 'send_email');
    if (!tool) throw new Error('send_email was not registered');
    sendTool = tool;
  });

  it('exposes the threading inputs in the schema with an INBOX default mailbox', () => {
    const schema = z.object(sendTool.schema);
    const parsed = schema.parse({
      ...baseArgs,
      inReplyTo: '<abc@example.com>',
      references: ['<a@example.com>'],
      replyToEmailId: '42',
      replyToMailbox: 'Archive',
    });

    expect(parsed.inReplyTo).toBe('<abc@example.com>');
    expect(parsed.references).toEqual(['<a@example.com>']);
    expect(parsed.replyToEmailId).toBe('42');
    expect(parsed.replyToMailbox).toBe('Archive');

    const withDefaults = schema.parse({ ...baseArgs, replyToEmailId: '42' });
    expect(withDefaults.replyToMailbox).toBe('INBOX');
  });

  it('derives In-Reply-To and References from replyToEmailId via imapService.getEmail', async () => {
    imapService.getEmail.mockResolvedValue(
      createMockEmail({
        messageId: '<original@example.com>',
        references: ['<earlier@example.com>'],
      }),
    );

    const result = await sendTool.handler({
      ...baseArgs,
      replyToEmailId: '42',
      replyToMailbox: 'Archive',
    });

    expect(result.isError).toBeUndefined();
    expect(imapService.getEmail).toHaveBeenCalledWith('test', '42', 'Archive');
    expect(smtpService.sendEmail).toHaveBeenCalledTimes(1);
    expect(smtpService.sendEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        inReplyTo: '<original@example.com>',
        references: ['<earlier@example.com>', '<original@example.com>'],
      }),
    );
  });

  it.each([
    ['inReplyTo', { inReplyTo: '<other@example.com>' }],
    ['references', { references: ['<other@example.com>'] }],
  ])('rejects replyToEmailId together with %s and sends nothing', async (_label, conflictingArgs) => {
    const result = await sendTool.handler({
      ...baseArgs,
      replyToEmailId: '42',
      replyToMailbox: 'INBOX',
      attachments: [pendingAttachment],
      ...conflictingArgs,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'use either replyToEmailId or inReplyTo/references, not both',
    );
    expect(smtpService.sendEmail).not.toHaveBeenCalled();
    expect(imapService.resolveAttachmentsForSend).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid inReplyTo', { inReplyTo: 'not-a-message-id' }],
    ['an invalid references entry', { references: ['<ok@example.com>', 'bad id'] }],
  ])('rejects %s before sending or resolving attachments', async (_label, invalidArgs) => {
    const result = await sendTool.handler({
      ...baseArgs,
      attachments: [pendingAttachment],
      ...invalidArgs,
    });

    expect(result.isError).toBe(true);
    expect(smtpService.sendEmail).not.toHaveBeenCalled();
    expect(imapService.resolveAttachmentsForSend).not.toHaveBeenCalled();
  });

  it('fails and sends nothing when the loaded original has no messageId', async () => {
    imapService.getEmail.mockResolvedValue(createMockEmail({ messageId: undefined }));

    const result = await sendTool.handler({
      ...baseArgs,
      replyToEmailId: '42',
      replyToMailbox: 'INBOX',
      attachments: [pendingAttachment],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/message-?id/i);
    expect(imapService.getEmail).toHaveBeenCalledWith('test', '42', 'INBOX');
    expect(smtpService.sendEmail).not.toHaveBeenCalled();
    expect(imapService.resolveAttachmentsForSend).not.toHaveBeenCalled();
  });

  it.each([
    '',
    '   ',
    '\t',
    '\n',
    ' \t\r\n ',
  ])('rejects blank replyToEmailId %j before lookup, attachments, or send', async (replyToEmailId) => {
    const result = await sendTool.handler({
      ...baseArgs,
      replyToEmailId,
      attachments: [pendingAttachment],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/replyToEmailId must not be empty/);
    expect(imapService.getEmail).not.toHaveBeenCalled();
    expect(imapService.resolveAttachmentsForSend).not.toHaveBeenCalled();
    expect(smtpService.sendEmail).not.toHaveBeenCalled();
  });

  it('sends with inReplyTo only and records the thread on the audit line', async () => {
    const result = await sendTool.handler({
      ...baseArgs,
      subject: 'Project update',
      inReplyTo: 'abc@example.com',
    });

    expect(result.isError).toBeUndefined();
    expect(imapService.getEmail).not.toHaveBeenCalled();
    expect(smtpService.sendEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        subject: 'Project update',
        inReplyTo: '<abc@example.com>',
        references: ['<abc@example.com>'],
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      'send_email',
      'test',
      expect.objectContaining({
        to: ['recipient@example.com'],
        subject: 'Project update',
        inReplyTo: '<abc@example.com>',
      }),
      'ok',
    );
    expect(result.content[0].text).toContain('In-Reply-To: <abc@example.com>');
    expect(result.content[0].text).toContain('Subject: Project update');
  });

  it('derives In-Reply-To from the last reference when only references are given', async () => {
    const result = await sendTool.handler({
      ...baseArgs,
      references: ['older@example.com', '<newer@example.com>'],
    });

    expect(result.isError).toBeUndefined();
    expect(smtpService.sendEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        subject: 'Re: Project',
        inReplyTo: '<newer@example.com>',
        references: ['<older@example.com>', '<newer@example.com>'],
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      'send_email',
      'test',
      expect.objectContaining({ inReplyTo: '<newer@example.com>' }),
      'ok',
    );
    expect(result.content[0].text).toContain('In-Reply-To: <newer@example.com>');
  });

  it('passes both explicit threading fields through without inventing entries', async () => {
    const result = await sendTool.handler({
      ...baseArgs,
      inReplyTo: 'mine@example.com',
      references: ['<older@example.com>'],
    });

    expect(result.isError).toBeUndefined();
    expect(smtpService.sendEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        subject: 'Re: Project',
        inReplyTo: '<mine@example.com>',
        references: ['<older@example.com>'],
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      'send_email',
      'test',
      expect.objectContaining({
        subject: 'Re: Project',
        inReplyTo: '<mine@example.com>',
      }),
      'ok',
    );
    expect(result.content[0].text).toContain('In-Reply-To: <mine@example.com>');
    expect(result.content[0].text).not.toContain('<older@example.com>');
  });
});
