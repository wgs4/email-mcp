/**
 * send_email / reply_email / save_draft — text_body wiring.
 *
 * The MCP SDK validates schemas before the handler runs, so these tests drive
 * the registered handlers directly (the pattern used by the other tool tests).
 * They pin the seams: text_body is an optional input, it reaches each service
 * as textBody, and text_body with html=false is rejected before attachments
 * are resolved or SMTP is called.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Mock } from 'vitest';
import { z } from 'zod';

import audit from '../safety/audit.js';
import type ImapService from '../services/imap.service.js';
import type SmtpService from '../services/smtp.service.js';
import registerDraftTools from './drafts.tool.js';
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

const baseSendArgs = {
  account: 'test',
  to: ['recipient@example.com'],
  subject: 'Project update',
  body: '<p>Hello</p>',
};

const pendingAttachment = { content_base64: 'aGk=', filename: 'note.txt' };

type SaveDraftFn = (
  account: string,
  options: Record<string, unknown>,
) => Promise<{ id: number; mailbox: string }>;
type SaveDraftMock = Mock<SaveDraftFn>;

describe('HTML plain-text fallback tool wiring', () => {
  let smtpService: {
    sendEmail: ReturnType<typeof vi.fn>;
    replyToEmail: ReturnType<typeof vi.fn>;
    forwardEmail: ReturnType<typeof vi.fn>;
  };
  let imapService: {
    getEmail: ReturnType<typeof vi.fn>;
    resolveAttachmentsForSend: ReturnType<typeof vi.fn>;
    saveDraft: SaveDraftMock;
    saveDraftWithAttachments: SaveDraftMock;
  };
  let sendTool: CapturedTool;
  let replyTool: CapturedTool;
  let draftTool: CapturedTool;

  beforeEach(() => {
    vi.restoreAllMocks();
    // Never write synthetic test activity to the real audit log.
    vi.spyOn(audit, 'log').mockResolvedValue(undefined);

    smtpService = {
      sendEmail: vi.fn().mockResolvedValue({ messageId: '<sent@example.com>', status: 'sent' }),
      replyToEmail: vi.fn().mockResolvedValue({ messageId: '<reply@example.com>', status: 'sent' }),
      forwardEmail: vi.fn(),
    };
    imapService = {
      getEmail: vi.fn(),
      resolveAttachmentsForSend: vi.fn().mockResolvedValue([]),
      saveDraft: vi.fn<SaveDraftFn>(),
      saveDraftWithAttachments: vi.fn<SaveDraftFn>(),
    };

    const { server, tools } = fakeServer();
    registerSendTools(
      server,
      smtpService as unknown as SmtpService,
      imapService as unknown as ImapService,
    );
    registerDraftTools(
      server,
      imapService as unknown as ImapService,
      smtpService as unknown as SmtpService,
    );

    const findTool = (name: string): CapturedTool => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`${name} was not registered`);
      return tool;
    };
    sendTool = findTool('send_email');
    replyTool = findTool('reply_email');
    draftTool = findTool('save_draft');
  });

  it('exposes text_body as an optional send_email input', () => {
    const schema = z.object(sendTool.schema);

    expect(schema.shape.text_body).toBeDefined();
    expect(schema.shape.text_body.isOptional()).toBe(true);
    expect(schema.parse(baseSendArgs).text_body).toBeUndefined();
    expect(schema.parse({ ...baseSendArgs, text_body: 'Plain fallback' }).text_body).toBe(
      'Plain fallback',
    );
  });

  it('passes text_body to smtpService.sendEmail as textBody', async () => {
    const result = await sendTool.handler({
      ...baseSendArgs,
      html: true,
      text_body: 'Plain fallback',
    });

    expect(result.isError).toBeUndefined();
    expect(smtpService.sendEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        body: baseSendArgs.body,
        html: true,
        textBody: 'Plain fallback',
      }),
    );
  });

  it('rejects text_body with html=false before resolving attachments or sending', async () => {
    const result = await sendTool.handler({
      ...baseSendArgs,
      html: false,
      text_body: 'Plain fallback',
      attachments: [pendingAttachment],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('text_body is only valid with html=true');
    expect(imapService.resolveAttachmentsForSend).not.toHaveBeenCalled();
    expect(smtpService.sendEmail).not.toHaveBeenCalled();
  });

  it('passes reply_email text_body through as textBody', async () => {
    expect(z.object(replyTool.schema).shape.text_body.isOptional()).toBe(true);

    const result = await replyTool.handler({
      account: 'test',
      emailId: '42',
      mailbox: 'INBOX',
      body: '<p>Reply body</p>',
      replyAll: false,
      html: true,
      includeAttachments: false,
      text_body: 'Plain reply fallback',
    });

    expect(result.isError).toBeUndefined();
    expect(smtpService.replyToEmail).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        emailId: '42',
        body: '<p>Reply body</p>',
        html: true,
        textBody: 'Plain reply fallback',
      }),
    );
  });

  it('passes save_draft text_body to the draft service as textBody', async () => {
    expect(z.object(draftTool.schema).shape.text_body.isOptional()).toBe(true);

    imapService.saveDraft.mockResolvedValue({ id: 7, mailbox: 'Drafts' });
    // The real saveDraftWithAttachments resolves attachments and forwards the
    // options to saveDraft; this fake mirrors that hop so the assertion covers
    // either call path the tool implementation chooses.
    imapService.saveDraftWithAttachments.mockImplementation(
      async (account: string, options: Record<string, unknown>) =>
        imapService.saveDraft(account, options),
    );

    const result = await draftTool.handler({
      account: 'test',
      to: ['recipient@example.com'],
      subject: 'Draft subject',
      body: '<p>Draft body</p>',
      html: true,
      text_body: 'Plain draft fallback',
    });

    expect(result.isError).toBeUndefined();
    expect(imapService.saveDraft).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        body: '<p>Draft body</p>',
        html: true,
        textBody: 'Plain draft fallback',
      }),
    );
  });
});
