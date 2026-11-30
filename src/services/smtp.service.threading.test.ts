/**
 * SmtpService.sendEmail — threading headers.
 *
 * The composer must carry In-Reply-To/References into the SAME raw bytes that
 * go to SMTP and to Sent, and must add neither header when no threading input
 * is supplied. Mocking follows smtp.service.test.ts.
 */

import type { IConnectionManager } from '../connections/types.js';
import type RateLimiter from '../safety/rate-limiter.js';
import type ImapService from './imap.service.js';
import SmtpService from './smtp.service.js';

function createMockTransport() {
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: '<test@example.com>' }),
  };
}

function createMockConnectionManager(mockTransport: ReturnType<typeof createMockTransport>) {
  return {
    getAccount: vi.fn().mockReturnValue({
      name: 'test',
      email: 'test@example.com',
      fullName: 'Test User',
      username: 'test@example.com',
      imap: { host: 'imap.example.com', port: 993, tls: true, starttls: false, verifySsl: true },
      smtp: { host: 'smtp.example.com', port: 465, tls: true, starttls: false, verifySsl: true },
    }),
    getAccountNames: vi.fn().mockReturnValue(['test']),
    getImapClient: vi.fn(),
    createEphemeralImapClient: vi.fn(),
    getSmtpTransport: vi.fn().mockResolvedValue(mockTransport),
    closeAll: vi.fn(),
  } satisfies IConnectionManager;
}

function createMockRateLimiter(allowed = true) {
  return {
    tryConsume: vi.fn().mockReturnValue(allowed),
    remaining: vi.fn().mockReturnValue(allowed ? 9 : 0),
  } as unknown as RateLimiter;
}

function createMockImapService() {
  return {
    appendToSent: vi.fn().mockResolvedValue(undefined),
  } as unknown as ImapService;
}

describe('SmtpService.sendEmail — threading headers', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let connections: ReturnType<typeof createMockConnectionManager>;
  let rateLimiter: RateLimiter;
  let imapService: ReturnType<typeof createMockImapService>;
  let service: SmtpService;

  beforeEach(() => {
    transport = createMockTransport();
    connections = createMockConnectionManager(transport);
    rateLimiter = createMockRateLimiter(true);
    imapService = createMockImapService();
    service = new SmtpService(connections, rateLimiter, imapService);
  });

  it('writes In-Reply-To and space-joined References into the raw message', async () => {
    await service.sendEmail('test', {
      to: ['recipient@example.com'],
      subject: 'Re: Project',
      body: 'Answer',
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });

    expect(transport.sendMail).toHaveBeenCalledTimes(1);
    const call = transport.sendMail.mock.calls[0][0];
    expect(call.raw).toBeInstanceOf(Buffer);

    const rawStr = (call.raw as Buffer).toString('utf-8');
    expect(rawStr).toContain('In-Reply-To: <b@example.com>');
    expect(rawStr).toContain('References: <a@example.com> <b@example.com>');
  });

  it('appends the SAME threaded raw bytes to the Sent folder', async () => {
    await service.sendEmail('test', {
      to: ['recipient@example.com'],
      subject: 'Re: Project',
      body: 'Answer',
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });

    expect(imapService.appendToSent).toHaveBeenCalledWith('test', expect.any(Buffer));
    const [[, appended]] = vi.mocked(imapService.appendToSent).mock.calls;
    const sent = transport.sendMail.mock.calls[0][0].raw as Buffer;

    expect((appended as Buffer).equals(sent)).toBe(true);
    const appendedStr = (appended as Buffer).toString('utf-8');
    expect(appendedStr).toContain('In-Reply-To: <b@example.com>');
    expect(appendedStr).toContain('References: <a@example.com> <b@example.com>');
  });

  it('adds no In-Reply-To or References header when threading is not requested', async () => {
    await service.sendEmail('test', {
      to: ['recipient@example.com'],
      subject: 'Unthreaded',
      body: 'Plain message',
    });

    const call = transport.sendMail.mock.calls[0][0];
    const rawStr = (call.raw as Buffer).toString('utf-8');

    expect(rawStr).not.toMatch(/^In-Reply-To:/im);
    expect(rawStr).not.toMatch(/^References:/im);
    // The rest of the message is still composed as before.
    expect(rawStr).toContain('To: recipient@example.com');
    expect(rawStr).toContain('Subject: Unthreaded');
    expect(rawStr).toContain('Plain message');
  });
});
