/**
 * Unit tests for the master-user delivery path.
 *
 * No live IMAP: the source client and the master client are both stubs, and the
 * only "server" answers are the ones each test sets up. The tests that matter
 * most pin down what the path must NOT do — no APPEND on a dry run, no writes
 * after a too-many refusal, no source mutation, no password in any output.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ImapFlow, ImapFlowOptions } from 'imapflow';

import type ConnectionManager from '../connections/manager.js';
import audit from '../safety/audit.js';
import type { MailboxDeliveryConfig, MasterUserConfig } from '../types/index.js';
import { ERROR_KIND, MoveError, WARNING_KIND } from './error-kinds.js';
import type { DeliverArgs } from './mailbox-delivery.js';
import {
  buildMasterLoginUser,
  filterFlags,
  MailboxDeliverer,
  resolveMasterPassword,
  validateDestAddress,
} from './mailbox-delivery.js';

const MESSAGE_ID = '<supplier-2026-11@example.com>';
const INTERNAL_DATE = new Date('2026-11-02T09:30:00.000Z');
const PASSWORD = 'master-pass-123';

function rawMessage(messageId = MESSAGE_ID): Buffer {
  return Buffer.from(
    `Message-ID: ${messageId}\r\n` +
      'From: Supplier <supplier@example.com>\r\n' +
      'Subject: Order 12345\r\n\r\nbody',
  );
}

function fetchResult(overrides: Record<string, unknown> = {}) {
  return {
    uid: 5,
    source: rawMessage(),
    flags: new Set(['\\Seen', '\\Flagged', '\\Recent', '\\Deleted', '$Custom']),
    internalDate: INTERNAL_DATE,
    envelope: {
      messageId: MESSAGE_ID,
      subject: 'Order 12345',
      from: [{ name: 'Supplier', address: 'supplier@example.com' }],
    },
    ...overrides,
  };
}

function createSourceClient() {
  const release = vi.fn();
  return {
    mailbox: { uidValidity: 7n },
    getMailboxLock: vi.fn().mockResolvedValue({ release }),
    fetchOne: vi.fn().mockResolvedValue(fetchResult()),
    search: vi.fn().mockResolvedValue([5, 6]),
    _release: release,
  };
}

type FakeSourceClient = ReturnType<typeof createSourceClient>;

function createMasterClient() {
  const release = vi.fn();
  return {
    on: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release }),
    search: vi.fn().mockResolvedValue([]),
    fetchOne: vi.fn().mockResolvedValue({
      uid: 432,
      envelope: { messageId: MESSAGE_ID },
    }),
    append: vi.fn().mockResolvedValue({ uid: 900 }),
    _release: release,
  };
}

type FakeMasterClient = ReturnType<typeof createMasterClient>;

const ACCOUNT = {
  name: 'wgs-usa',
  email: 'wgs-usa@example.com',
  username: 'wgs-usa@example.com',
  password: 'account-password',
  imap: {
    host: 'imap.example.com',
    port: 993,
    tls: true,
    starttls: false,
    verifySsl: true,
  },
  smtp: {},
};

function fakeConnections(source: FakeSourceClient): ConnectionManager {
  return {
    getAccountNames: () => ['wgs-usa'],
    getAccount: () => ACCOUNT,
    getImapClient: async () => source,
  } as unknown as ConnectionManager;
}

const MASTER_CONFIG: MasterUserConfig = {
  enabled: true,
  username: 'mcpmaster',
  separator: '*',
  allowInsecureAuth: true,
};

const CONFIG: MailboxDeliveryConfig = {
  allowedDomains: ['example.com'],
  maxMessages: 50,
  defaultMethod: 'imap_master',
  masterUser: MASTER_CONFIG,
};

const BASE_ARGS: DeliverArgs = {
  sourceAccount: 'wgs-usa',
  sourceMailbox: 'INBOX',
  emailIds: ['5'],
  destAddress: 'colleague@example.com',
  destMailbox: 'INBOX',
  markUnread: true,
  confirm: false,
};

describe('validateDestAddress', () => {
  const allowed = ['example.com'];

  it('accepts a valid address and lower-cases it', () => {
    expect(validateDestAddress(' Colleague@EXAMPLE.com ', allowed)).toEqual({
      ok: true,
      address: 'colleague@example.com',
    });
  });

  it.each([
    'colleague',
    'colleague@',
    '@example.com',
    'mel isa@example.com',
    'a@b@example.com',
  ])('rejects malformed address %j', (address) => {
    const r = validateDestAddress(address, allowed);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe(ERROR_KIND.DEST_ADDRESS_INVALID);
    }
  });

  it('refuses a domain that is not on the exact allowlist', () => {
    const r = validateDestAddress('colleague@other.example', allowed);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe(ERROR_KIND.DEST_DOMAIN_NOT_ALLOWED);
    }
  });

  it('refuses a subdomain of an allowed domain', () => {
    const r = validateDestAddress('colleague@sub.example.com', allowed);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe(ERROR_KIND.DEST_DOMAIN_NOT_ALLOWED);
    }
  });

  it('compares the allowlist case-insensitively', () => {
    expect(validateDestAddress('colleague@example.com', ['EXAMPLE.COM'])).toEqual({
      ok: true,
      address: 'colleague@example.com',
    });
  });
});

describe('filterFlags', () => {
  it('always drops \\Recent and \\Deleted and keeps custom keywords', () => {
    expect(filterFlags(['\\Recent', '\\Deleted', '$Custom', '\\Flagged'], true)).toEqual([
      '$Custom',
      '\\Flagged',
    ]);
  });

  it('drops \\Seen when markUnread is true, case-insensitively', () => {
    expect(filterFlags(['\\SEEN', '\\Flagged'], true)).toEqual(['\\Flagged']);
  });

  it('keeps \\Seen when markUnread is false', () => {
    expect(filterFlags(['\\Seen', '\\Recent', '\\Deleted'], false)).toEqual(['\\Seen']);
  });
});

describe('buildMasterLoginUser', () => {
  it('builds <dest><separator><master>', () => {
    expect(buildMasterLoginUser('colleague@example.com', '*', 'mcpmaster')).toBe(
      'colleague@example.com*mcpmaster',
    );
  });

  it('honours a different separator', () => {
    expect(buildMasterLoginUser('colleague@example.com', '+', 'mcpmaster')).toBe(
      'colleague@example.com+mcpmaster',
    );
  });
});

describe('resolveMasterPassword', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'email-mcp-master-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function passwordFile(name: string, contents: string, mode: number): Promise<string> {
    const file = path.join(tmpDir, name);
    await fs.writeFile(file, contents, 'utf-8');
    await fs.chmod(file, mode);
    return file;
  }

  it('env wins over the password file', async () => {
    const file = await passwordFile('pass', 'from-file\n', 0o600);
    const password = await resolveMasterPassword(
      { ...MASTER_CONFIG, passwordFile: file },
      { EMAIL_MCP_MASTER_PASSWORD: 'from-env' },
    );
    expect(password).toBe('from-env');
  });

  it('reads the first line of a 0600 file, trimmed', async () => {
    const file = await passwordFile('pass', '  from-file  \nsecond-line\n', 0o600);
    const password = await resolveMasterPassword({ ...MASTER_CONFIG, passwordFile: file }, {});
    expect(password).toBe('from-file');
  });

  it('refuses a group/other-readable file and says chmod 600', async () => {
    const file = await passwordFile('pass', 'secret\n', 0o644);
    await expect(
      resolveMasterPassword({ ...MASTER_CONFIG, passwordFile: file }, {}),
    ).rejects.toMatchObject({
      kind: ERROR_KIND.MASTER_PASSWORD_FILE_INSECURE,
    });
  });

  it('allows 0600 (owner-only) even though other+group owner bits are set', async () => {
    const file = await passwordFile('pass', 'secret\n', 0o600);
    await expect(resolveMasterPassword({ ...MASTER_CONFIG, passwordFile: file }, {})).resolves.toBe(
      'secret',
    );
  });

  it('reports master_password_missing when there is no env and no file path', async () => {
    await expect(resolveMasterPassword(MASTER_CONFIG, {})).rejects.toMatchObject({
      kind: ERROR_KIND.MASTER_PASSWORD_MISSING,
    });
  });

  it('reports master_password_missing when the file does not exist', async () => {
    await expect(
      resolveMasterPassword({ ...MASTER_CONFIG, passwordFile: path.join(tmpDir, 'nope') }, {}),
    ).rejects.toMatchObject({ kind: ERROR_KIND.MASTER_PASSWORD_MISSING });
  });

  it('reports master_password_missing when the file is empty', async () => {
    const file = await passwordFile('pass', '\n', 0o600);
    await expect(
      resolveMasterPassword({ ...MASTER_CONFIG, passwordFile: file }, {}),
    ).rejects.toMatchObject({ kind: ERROR_KIND.MASTER_PASSWORD_MISSING });
  });
});

describe('MailboxDeliverer', () => {
  let source: FakeSourceClient;
  let master: FakeMasterClient;
  let createClient: ReturnType<typeof vi.fn>;
  let auditLog: ReturnType<typeof vi.spyOn>;
  let deliverer: MailboxDeliverer;

  function makeDeliverer(config: MailboxDeliveryConfig = CONFIG): MailboxDeliverer {
    createClient = vi.fn().mockReturnValue(master as unknown as ImapFlow);
    return new MailboxDeliverer(fakeConnections(source), config, {
      createClient: createClient as unknown as (opts: ImapFlowOptions) => ImapFlow,
      env: { EMAIL_MCP_MASTER_PASSWORD: PASSWORD },
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    source = createSourceClient();
    master = createMasterClient();
    // Never write synthetic test activity to ~/.local/share/email-mcp/audit.log.
    auditLog = vi.spyOn(audit, 'log').mockResolvedValue(undefined);
    deliverer = makeDeliverer();
  });

  it('rejects an invalid destAddress before opening any client', async () => {
    const r = await deliverer.deliver({ ...BASE_ARGS, destAddress: 'not-an-address' });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DEST_ADDRESS_INVALID);
    expect(r.results).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();
    expect(source.fetchOne).not.toHaveBeenCalled();
  });

  it('rejects a domain outside the allowlist', async () => {
    const r = await deliverer.deliver({ ...BASE_ARGS, destAddress: 'colleague@other.example' });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DEST_DOMAIN_NOT_ALLOWED);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('rejects neither/both of emailIds and search', async () => {
    const neither = await deliverer.deliver({ ...BASE_ARGS, emailIds: undefined });
    expect(neither.error_kind).toBe(ERROR_KIND.NO_SELECTION);

    const both = await deliverer.deliver({
      ...BASE_ARGS,
      search: { from: 'supplier@example.com' },
    });
    expect(both.error_kind).toBe(ERROR_KIND.NO_SELECTION);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('dry run logs in and runs the Message-ID SEARCH but never APPENDs', async () => {
    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(true);
    expect(r.dry_run).toBe(true);
    expect(r.method).toBe('imap_master');
    expect(r.results).toHaveLength(1);
    expect(r.results[0].status).toBe('would_copy');
    expect(r.results[0].source_uid).toBe(5);
    expect(r.results[0].message_id).toBe(MESSAGE_ID);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(master.connect).toHaveBeenCalledTimes(1);
    expect(master.search).toHaveBeenCalledWith(
      { header: { 'message-id': MESSAGE_ID } },
      { uid: true },
    );
    expect(master.append).not.toHaveBeenCalled();
    expect(master.logout).toHaveBeenCalledTimes(1);
  });

  it('builds the master login from destAddress + separator + username', async () => {
    await deliverer.deliver(BASE_ARGS);

    const options = createClient.mock.calls[0][0] as ImapFlowOptions;
    expect(options.auth).toEqual({
      user: 'colleague@example.com*mcpmaster',
      pass: PASSWORD,
    });
    expect(options.logger).toBe(false);
    expect(options.host).toBe('imap.example.com');
  });

  it('confirm APPENDs the raw bytes, filtered flags and INTERNALDATE', async () => {
    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(true);
    expect(r.dry_run).toBe(false);
    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].dest_uid).toBe(900);
    expect(master.append).toHaveBeenCalledWith(
      'INBOX',
      rawMessage(),
      ['\\Flagged', '$Custom'],
      INTERNAL_DATE,
    );
  });

  it('keeps \\Seen when markUnread is false', async () => {
    await deliverer.deliver({ ...BASE_ARGS, confirm: true, markUnread: false });

    expect(master.append).toHaveBeenCalledWith(
      'INBOX',
      rawMessage(),
      ['\\Seen', '\\Flagged', '$Custom'],
      INTERNAL_DATE,
    );
  });

  it('reports duplicate_skipped on a Message-ID hit and writes nothing', async () => {
    master.search.mockResolvedValue([432]);

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(true);
    expect(r.results[0].status).toBe('duplicate_skipped');
    expect(r.results[0].dest_uid).toBe(432);
    expect(master.append).not.toHaveBeenCalled();
  });

  it('reports already_present on a dry-run Message-ID hit', async () => {
    master.search.mockResolvedValue([432]);

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.results[0].status).toBe('already_present');
    expect(master.append).not.toHaveBeenCalled();
  });

  it('warns no_message_id and still copies when there is no Message-ID', async () => {
    source.fetchOne.mockResolvedValue(
      fetchResult({
        envelope: {
          messageId: null,
          subject: 'Order 12345',
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(true);
    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].warnings.map((w) => w.kind)).toContain(WARNING_KIND.NO_MESSAGE_ID);
    expect(master.search).not.toHaveBeenCalled();
    expect(master.append).toHaveBeenCalledTimes(1);
  });

  it('maps a login failure to master_login_failed and never echoes the password', async () => {
    master.connect.mockRejectedValue(new Error(`Authentication failed for ${PASSWORD}`));

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.MASTER_LOGIN_FAILED);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(master.append).not.toHaveBeenCalled();
  });

  it('refuses too_many_messages before any fetch, login or write', async () => {
    const tooSmall = makeDeliverer({ ...CONFIG, maxMessages: 1 });

    const r = await tooSmall.deliver({ ...BASE_ARGS, emailIds: ['5', '6'], confirm: true });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.TOO_MANY_MESSAGES);
    expect(r.results).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();
    expect(source.fetchOne).not.toHaveBeenCalled();
    expect(master.append).not.toHaveBeenCalled();
  });

  it('reports too_many_messages before a missing password', async () => {
    createClient = vi.fn().mockReturnValue(master as unknown as ImapFlow);
    const noPassword = new MailboxDeliverer(
      fakeConnections(source),
      { ...CONFIG, maxMessages: 1 },
      { createClient: createClient as unknown as (opts: ImapFlowOptions) => ImapFlow, env: {} },
    );

    const r = await noPassword.deliver({
      ...BASE_ARGS,
      emailIds: ['5', '6'],
      confirm: true,
    });

    expect(r.error_kind).toBe(ERROR_KIND.TOO_MANY_MESSAGES);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('reports master_password_missing only when there is something to copy', async () => {
    createClient = vi.fn().mockReturnValue(master as unknown as ImapFlow);
    const noPassword = new MailboxDeliverer(fakeConnections(source), CONFIG, {
      createClient: createClient as unknown as (opts: ImapFlowOptions) => ImapFlow,
      env: {},
    });

    const r = await noPassword.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.MASTER_PASSWORD_MISSING);
    expect(createClient).not.toHaveBeenCalled();
    expect(master.append).not.toHaveBeenCalled();
  });

  it('returns empty success without a password when nothing matches', async () => {
    source.search.mockResolvedValue([]);
    createClient = vi.fn().mockReturnValue(master as unknown as ImapFlow);
    const noPassword = new MailboxDeliverer(fakeConnections(source), CONFIG, {
      createClient: createClient as unknown as (opts: ImapFlowOptions) => ImapFlow,
      env: {},
    });

    const r = await noPassword.deliver({
      ...BASE_ARGS,
      emailIds: undefined,
      search: {},
      confirm: true,
    });

    expect(r.success).toBe(true);
    expect(r.results).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('search mode runs UID SEARCH on the source mailbox and copies every hit', async () => {
    source.fetchOne.mockImplementation(async (seq: string) =>
      fetchResult({
        uid: Number(seq),
        source: rawMessage(`<supplier-${seq}@example.com>`),
        envelope: {
          messageId: `<supplier-${seq}@example.com>`,
          subject: `Order ${seq}`,
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: undefined,
      search: { from: 'supplier@example.com' },
      confirm: true,
    });

    expect(r.success).toBe(true);
    expect(r.results.map((x) => x.status)).toEqual(['copied', 'copied']);
    expect(source.search).toHaveBeenCalledWith({ from: 'supplier@example.com' }, { uid: true });
    expect(master.append).toHaveBeenCalledTimes(2);
  });

  it('one item failing does not stop the others', async () => {
    source.fetchOne.mockImplementation(async (seq: string) =>
      seq === '5' ? null : fetchResult({ uid: 6 }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, emailIds: ['5', '6'], confirm: true });

    expect(r.success).toBe(false);
    expect(r.results).toHaveLength(2);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.SOURCE_NOT_FOUND);
    expect(r.results[1].status).toBe('copied');
    expect(master.append).toHaveBeenCalledTimes(1);
    // Both attempted messages are audited on a real write, failures included.
    expect(auditLog).toHaveBeenCalledTimes(2);
  });

  it('maps a missing destination mailbox to dest_mailbox_not_found, no APPEND', async () => {
    // imapflow puts the Dovecot answer on responseText; message is only
    // "Command failed". This is the shape that reaches us against a real server.
    master.getMailboxLock.mockRejectedValue(
      Object.assign(new Error('Command failed'), {
        responseText: 'NO [NONEXISTENT] Mailbox does not exist: INBOX.Archive',
      }),
    );

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      destMailbox: 'INBOX.Archive',
      confirm: true,
    });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_NOT_FOUND);
    expect(master.append).not.toHaveBeenCalled();
    expect(master.logout).toHaveBeenCalledTimes(1);
  });

  it('maps mailboxMissing/serverResponseCode to dest_mailbox_not_found too', async () => {
    master.getMailboxLock.mockRejectedValue(
      Object.assign(new Error('Command failed'), { mailboxMissing: true }),
    );
    const byFlag = await deliverer.deliver({ ...BASE_ARGS, confirm: true });
    expect(byFlag.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_NOT_FOUND);

    master.getMailboxLock.mockRejectedValue(
      Object.assign(new Error('Command failed'), { serverResponseCode: 'NONEXISTENT' }),
    );
    const byCode = await deliverer.deliver({ ...BASE_ARGS, confirm: true });
    expect(byCode.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_NOT_FOUND);
  });

  it('always logs out, including when the destination lock fails', async () => {
    master.getMailboxLock.mockRejectedValue(new Error('boom'));

    await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(master.logout).toHaveBeenCalledTimes(1);
  });

  it('falls back to close() when logout fails', async () => {
    master.logout.mockRejectedValue(new Error('connection already gone'));

    await deliverer.deliver(BASE_ARGS);

    expect(master.logout).toHaveBeenCalledTimes(1);
    expect(master.close).toHaveBeenCalledTimes(1);
  });

  it('audits one line per message on a real write, with no subject/body', async () => {
    await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledWith(
      'deliver_copy_to_mailbox',
      'wgs-usa',
      {
        source_mailbox: 'INBOX',
        source_uid: 5,
        message_id: MESSAGE_ID,
        dest_address: 'colleague@example.com',
        dest_mailbox: 'INBOX',
        status: 'copied',
        dest_uid: 900,
      },
      'ok',
      undefined,
    );
    const params = (auditLog.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(JSON.stringify(params)).not.toContain('Order 12345');
  });

  it('audits one summary line on a dry run', async () => {
    await deliverer.deliver(BASE_ARGS);

    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledWith(
      'deliver_copy_to_mailbox',
      'wgs-usa',
      {
        source_mailbox: 'INBOX',
        dest_address: 'colleague@example.com',
        dest_mailbox: 'INBOX',
        dry_run: true,
        count: 1,
      },
      'ok',
    );
  });

  it('downgrades an audit failure to a warning, never a failure', async () => {
    auditLog.mockRejectedValue(new Error('disk full'));

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(true);
    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].warnings.map((w) => w.kind)).toContain(WARNING_KIND.AUDIT_LOG_SKIPPED);
  });

  it('audits invalid email ids even when no valid UID remains', async () => {
    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: ['abc', 'def'],
      confirm: true,
    });

    expect(r.results).toHaveLength(2);
    expect(r.results.every((entry) => entry.error_kind === ERROR_KIND.INVALID_EMAIL_ID)).toBe(true);
    expect(auditLog).toHaveBeenCalledTimes(2);
  });

  it('keeps earlier copied results and audits when a later APPEND fails', async () => {
    source.fetchOne.mockImplementation(async (seq: string) =>
      fetchResult({
        uid: Number(seq),
        source: rawMessage(`<supplier-${seq}@example.com>`),
        envelope: {
          messageId: `<supplier-${seq}@example.com>`,
          subject: `Order ${seq}`,
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );
    master.append.mockResolvedValueOnce({ uid: 900 }).mockResolvedValueOnce(false);

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: ['5', '6'],
      confirm: true,
    });

    expect(r.success).toBe(false);
    expect(r.results.map((entry) => entry.status)).toEqual(['copied', 'failed']);
    expect(r.results[1].error_kind).toBe(ERROR_KIND.APPEND_FAILED);
    expect(auditLog).toHaveBeenCalledTimes(2);
  });

  it('reports invalid emailIds per item without stopping valid ones', async () => {
    const r = await deliverer.deliver({ ...BASE_ARGS, emailIds: ['abc', '5'], confirm: true });

    expect(r.success).toBe(false);
    expect(r.results).toHaveLength(2);
    expect(r.results[0].error_kind).toBe(ERROR_KIND.INVALID_EMAIL_ID);
    expect(r.results[1].status).toBe('copied');
  });

  it('returns success with an empty list when nothing matches', async () => {
    source.search.mockResolvedValue([]);

    const r = await deliverer.deliver({ ...BASE_ARGS, emailIds: undefined, search: {} });

    expect(r.success).toBe(true);
    expect(r.results).toEqual([]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('never throws, even when the source client rejects unexpectedly', async () => {
    source.getMailboxLock.mockRejectedValue(new Error('socket hang up'));

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: undefined,
      search: { from: 'x@example.com' },
    });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.CONNECTION_ERROR);
  });

  it('fails source_changed when UIDVALIDITY moves between resolution and FETCH', async () => {
    let locks = 0;
    source.getMailboxLock.mockImplementation(async () => {
      locks += 1;
      source.mailbox.uidValidity = locks === 1 ? 7n : 8n;
      return { release: vi.fn() };
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.SOURCE_CHANGED);
    expect(master.append).not.toHaveBeenCalled();
  });

  it('refuses mailbox names starting with "-" with a specific kind', async () => {
    const badSource = await deliverer.deliver({ ...BASE_ARGS, sourceMailbox: '-Archive' });
    expect(badSource.error_kind).toBe(ERROR_KIND.SOURCE_MAILBOX_INVALID);

    const badDest = await deliverer.deliver({ ...BASE_ARGS, destMailbox: '-Archive' });
    expect(badDest.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_INVALID);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('refuses a destAddress starting with "-"', async () => {
    const r = await deliverer.deliver({ ...BASE_ARGS, destAddress: '-bob@example.com' });
    expect(r.error_kind).toBe(ERROR_KIND.DEST_ADDRESS_INVALID);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('does not treat a case-different Message-ID as an exact duplicate', async () => {
    source.fetchOne.mockResolvedValue(
      fetchResult({
        envelope: {
          messageId: '<job@example.com>',
          subject: 'Order 12345',
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );
    master.search.mockResolvedValue([432]);
    master.fetchOne.mockResolvedValue({
      uid: 432,
      envelope: { messageId: '<Job@example.com>' },
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
    expect(master.append).toHaveBeenCalledTimes(1);
  });

  it('passes doSTARTTLS when starttls=true and tls=false', async () => {
    const config: MailboxDeliveryConfig = {
      ...CONFIG,
      masterUser: {
        ...MASTER_CONFIG,
        imap: {
          host: '127.0.0.1',
          port: 143,
          tls: false,
          starttls: true,
          verifySsl: false,
        },
      },
    };
    const starttlsDeliverer = makeDeliverer(config);

    await starttlsDeliverer.deliver(BASE_ARGS);

    const opts = createClient.mock.calls[0][0] as ImapFlowOptions;
    expect(opts.doSTARTTLS).toBe(true);
    expect(opts.secure).toBe(false);
  });

  it('refuses a plaintext master login unless the test opt-in is set', async () => {
    const config: MailboxDeliveryConfig = {
      ...CONFIG,
      masterUser: {
        ...MASTER_CONFIG,
        allowInsecureAuth: false,
        imap: {
          host: '127.0.0.1',
          port: 143,
          tls: false,
          starttls: false,
          verifySsl: false,
        },
      },
    };
    const insecureDeliverer = makeDeliverer(config);

    const r = await insecureDeliverer.deliver(BASE_ARGS);

    expect(r.error_kind).toBe(ERROR_KIND.MASTER_INSECURE_TRANSPORT);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('audits an invalid email id on a real write', async () => {
    await deliverer.deliver({ ...BASE_ARGS, emailIds: ['abc', '5'], confirm: true });

    const auditedUids = auditLog.mock.calls.map(
      (call: unknown[]) => (call[2] as { source_uid: number }).source_uid,
    );
    expect(auditedUids).toContain(0);
    expect(auditedUids).toContain(5);
  });

  it('canonicalizes INBOX for the destination lock and server calls', async () => {
    const r = await deliverer.deliver({
      ...BASE_ARGS,
      sourceMailbox: 'inbox',
      destMailbox: 'inbox',
      confirm: true,
    });

    expect(r.source_mailbox).toBe('INBOX');
    expect(r.dest_mailbox).toBe('INBOX');
    expect(master.getMailboxLock).toHaveBeenCalledWith('INBOX');
    expect(master.append).toHaveBeenCalledWith(
      'INBOX',
      rawMessage(),
      ['\\Flagged', '$Custom'],
      INTERNAL_DATE,
    );
  });

  it('fails dedup_inconclusive when a candidate cannot be read', async () => {
    master.search.mockResolvedValue([432]);
    master.fetchOne.mockRejectedValue(new Error('connection reset during candidate fetch'));

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.DEDUP_INCONCLUSIVE);
    expect(master.append).not.toHaveBeenCalled();
  });

  it('fails dedup_inconclusive when a candidate has no readable Message-ID', async () => {
    master.search.mockResolvedValue([432]);
    master.fetchOne.mockResolvedValue({ uid: 432, envelope: {} });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].error_kind).toBe(ERROR_KIND.DEDUP_INCONCLUSIVE);
    expect(master.append).not.toHaveBeenCalled();
  });

  it('skips a candidate confirmed gone and proceeds with APPEND', async () => {
    master.search.mockResolvedValue([432]);
    master.fetchOne.mockResolvedValue(false);

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
    expect(master.append).toHaveBeenCalledTimes(1);
  });

  it('marks the current item delivery_outcome_unknown when APPEND loses its ack', async () => {
    source.fetchOne.mockImplementation(async (seq: string) =>
      fetchResult({
        uid: Number(seq),
        source: rawMessage(`<supplier-${seq}@example.com>`),
        envelope: {
          messageId: `<supplier-${seq}@example.com>`,
          subject: `Order ${seq}`,
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );
    master.append.mockRejectedValueOnce(new Error('socket closed while awaiting APPEND'));

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: ['5', '6'],
      confirm: true,
    });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN);
    expect(r.results.map((entry) => entry.error_kind)).toEqual([
      ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN,
      ERROR_KIND.NOT_ATTEMPTED,
    ]);
    expect(auditLog).toHaveBeenCalledTimes(2);
    expect(String(auditLog.mock.calls[0][4])).toContain('outcome is unknown');
  });

  it('never includes the password in a raw source error message', async () => {
    source.getMailboxLock.mockRejectedValue(new MoveError(ERROR_KIND.CONNECTION_ERROR, PASSWORD));

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: undefined,
      search: { from: 'x@example.com' },
    });

    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });
});
