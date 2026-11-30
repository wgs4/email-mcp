/**
 * Unit tests for the PRIMARY delivery method: doveadm over SSH.
 *
 * Nothing here spawns ssh. `DoveadmRunner` is mocked, so the tests pin down the
 * exact remote command shapes, the closed subcommand list, quoting/refusal of
 * unsafe arguments, `-p`/`-i` handling, every per-message status path, and the
 * call-level failures (sudo, ssh, unknown user, missing mailbox).
 */

import type ConnectionManager from '../connections/manager.js';
import audit from '../safety/audit.js';
import type { RemoteRunOptions, RemoteRunResult } from '../services/maildir/remote.js';
import { MaildirRemoteError } from '../services/maildir/remote.js';
import type { MailboxDeliveryConfig } from '../types/index.js';
import type { DoveadmRunner, DoveadmSubcommand } from './doveadm-delivery.js';
import {
  buildDoveadmCommand,
  buildDoveadmSshArgs,
  DOVEADM_MAX_OUTPUT_BYTES,
  destinationLockKey,
  extractDoveadmGuid,
  extractDoveadmMessageId,
  isUsableDoveadmGuid,
  isUsableMessageId,
  parseDoveadmUids,
} from './doveadm-delivery.js';
import { ERROR_KIND, WARNING_KIND } from './error-kinds.js';
import type { DeliverArgs } from './mailbox-delivery.js';
import { MailboxDeliverer } from './mailbox-delivery.js';

const MESSAGE_ID = '<supplier-2026-11@example.com>';
const TEST_GUID = '1796070332.M327017P2629.3252474db49c,S=102,W=108';
const INTERNAL_DATE = new Date('2026-11-02T09:30:00.000Z');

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
    flags: new Set(['\\Seen', '\\Flagged']),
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
    search: vi.fn().mockResolvedValue([5]),
    _release: release,
  };
}

type FakeSourceClient = ReturnType<typeof createSourceClient>;

const ACCOUNT = {
  name: 'wgs-usa',
  email: 'alice@example.com',
  username: 'alice@test.local',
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

function ok(stdout = ''): RemoteRunResult {
  return {
    stdout: Buffer.from(stdout),
    stderr: '',
    exitCode: 0,
    timedOut: false,
    truncated: false,
  };
}

function fail(exitCode: number, stderr = ''): RemoteRunResult {
  return {
    stdout: Buffer.alloc(0),
    stderr,
    exitCode,
    timedOut: false,
    truncated: false,
  };
}

interface RunnerCall {
  subcommand: DoveadmSubcommand;
  args: string[];
  opts: RemoteRunOptions;
}

type Handler = (
  subcommand: DoveadmSubcommand,
  args: string[],
  callIndex: number,
) => RemoteRunResult;

function fakeRunner(handler: Handler): {
  runner: DoveadmRunner;
  calls: RunnerCall[];
  spy: ReturnType<typeof vi.fn>;
} {
  const calls: RunnerCall[] = [];
  const spy = vi.fn(
    async (subcommand: DoveadmSubcommand, args: string[], opts: RemoteRunOptions) => {
      calls.push({ subcommand, args, opts });
      return handler(subcommand, args, calls.length - 1);
    },
  );
  return { runner: { run: spy as unknown as DoveadmRunner['run'] }, calls, spy };
}

/** Standard happy path: mailbox exists, fetch matches, search empty then new uid. */
function happyPath(overrides: Partial<Record<DoveadmSubcommand, Handler>> = {}): Handler {
  let searchCount = 0;
  return (subcommand, args, callIndex) => {
    const override = overrides[subcommand];
    if (override) {
      return override(subcommand, args, callIndex);
    }
    if (subcommand === 'fetch') {
      return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
    }
    if (subcommand === 'search') {
      searchCount += 1;
      return ok(searchCount === 1 ? '' : '900');
    }
    return ok();
  };
}

const DOVEADM_CONFIG = {
  enabled: true,
  sshHost: 'mailserver',
  doveadmPath: '/usr/bin/doveadm',
  connectTimeoutSeconds: 10,
  commandTimeoutSeconds: 60,
  identityFile: '/home/test/.ssh/id_ed25519',
  sourceUsers: { 'wgs-usa': 'alice@test.local' },
};

const CONFIG: MailboxDeliveryConfig = {
  allowedDomains: ['example.com'],
  maxMessages: 50,
  defaultMethod: 'doveadm',
  doveadm: DOVEADM_CONFIG,
};

const BASE_ARGS: DeliverArgs & { method: 'doveadm' } = {
  sourceAccount: 'wgs-usa',
  sourceMailbox: 'INBOX',
  emailIds: ['5'],
  destAddress: 'bob@example.com',
  destMailbox: 'INBOX',
  markUnread: true,
  confirm: false,
  method: 'doveadm',
};

describe('buildDoveadmCommand', () => {
  it('builds fetch exactly', () => {
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'fetch', [
        '-u',
        'alice@test.local',
        '--',
        'hdr.message-id',
        'mailbox',
        'INBOX',
        'uid',
        '5',
      ]),
    ).toBe(
      "LC_ALL=C sudo -n '/usr/bin/doveadm' fetch '-u' 'alice@test.local' '--' 'hdr.message-id' 'mailbox' 'INBOX' 'uid' '5'",
    );
  });

  it('builds the source GUID fetch exactly', () => {
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'fetch', [
        '-u',
        'alice@test.local',
        '--',
        'guid hdr.message-id',
        'mailbox',
        'INBOX',
        'uid',
        '5',
      ]),
    ).toBe(
      "LC_ALL=C sudo -n '/usr/bin/doveadm' fetch '-u' 'alice@test.local' '--' 'guid hdr.message-id' 'mailbox' 'INBOX' 'uid' '5'",
    );
  });

  it('builds search exactly', () => {
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'search', [
        '-u',
        'bob@example.com',
        '--',
        'mailbox',
        'INBOX',
        'header',
        'Message-ID',
        MESSAGE_ID,
      ]),
    ).toBe(
      `LC_ALL=C sudo -n '/usr/bin/doveadm' search '-u' 'bob@example.com' '--' 'mailbox' 'INBOX' 'header' 'Message-ID' '${MESSAGE_ID}'`,
    );
  });

  it('builds copy exactly', () => {
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'copy', [
        '-u',
        'bob@example.com',
        '--',
        'INBOX',
        'user',
        'alice@test.local',
        'mailbox',
        'INBOX',
        'uid',
        '5',
        'guid',
        TEST_GUID,
      ]),
    ).toBe(
      `LC_ALL=C sudo -n '/usr/bin/doveadm' copy '-u' 'bob@example.com' '--' 'INBOX' 'user' 'alice@test.local' 'mailbox' 'INBOX' 'uid' '5' 'guid' '${TEST_GUID}'`,
    );
  });

  it('builds flags and mailbox exactly', () => {
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'flags', [
        'remove',
        '-u',
        'bob@example.com',
        '--',
        '\\Seen',
        'mailbox',
        'INBOX',
        'uid',
        '900',
      ]),
    ).toBe(
      "LC_ALL=C sudo -n '/usr/bin/doveadm' flags 'remove' '-u' 'bob@example.com' '--' '\\Seen' 'mailbox' 'INBOX' 'uid' '900'",
    );
    expect(
      buildDoveadmCommand('/usr/bin/doveadm', 'mailbox', [
        'status',
        '-u',
        'bob@example.com',
        '--',
        'messages',
        'INBOX',
      ]),
    ).toBe(
      "LC_ALL=C sudo -n '/usr/bin/doveadm' mailbox 'status' '-u' 'bob@example.com' '--' 'messages' 'INBOX'",
    );
  });

  it("escapes a single quote with shQuote's '\\'' form", () => {
    expect(buildDoveadmCommand('/usr/bin/doveadm', 'fetch', ['-u', "o'brien"])).toBe(
      "LC_ALL=C sudo -n '/usr/bin/doveadm' fetch '-u' 'o'\\''brien'",
    );
  });

  it.each([
    ['newline', 'a\nb'],
    ['carriage return', 'a\rb'],
    ['NUL', 'a\u0000b'],
  ])('refuses %s in an argument', (_label, value) => {
    expect(() => buildDoveadmCommand('/usr/bin/doveadm', 'fetch', [value])).toThrow();
  });

  it('refuses an invalid GUID argument', () => {
    expect(() =>
      buildDoveadmCommand('/usr/bin/doveadm', 'copy', [
        '-u',
        'bob@example.com',
        '--',
        'INBOX',
        'user',
        'alice@test.local',
        'mailbox',
        'INBOX',
        'uid',
        '5',
        'guid',
        'not a guid',
      ]),
    ).toThrow(/GUID/);
  });

  it('refuses a Message-ID argument outside the angle-bracket shape', () => {
    expect(() =>
      buildDoveadmCommand('/usr/bin/doveadm', 'search', [
        '-u',
        'bob@example.com',
        '--',
        'mailbox',
        'INBOX',
        'header',
        'Message-ID',
        'not-a-message-id',
      ]),
    ).toThrow(/Message-ID/);
  });

  it('refuses an option-shaped argument other than -u/--', () => {
    expect(() =>
      buildDoveadmCommand('/usr/bin/doveadm', 'search', ['-u', 'bob@example.com', '--', '-o']),
    ).toThrow(/option-like/);
  });

  it('refuses a subcommand outside the closed list', () => {
    expect(() =>
      buildDoveadmCommand('/usr/bin/doveadm', 'expunge' as DoveadmSubcommand, []),
    ).toThrow(/not allowed/);
  });

  it.each([
    ['relative path', 'doveadm'],
    ['dot segment', '/usr/../bin/doveadm'],
    ['shell metacharacter', '/usr/bin/doveadm;id'],
  ])('refuses a bad doveadm_path (%s)', (_label, doveadmPath) => {
    expect(() => buildDoveadmCommand(doveadmPath, 'fetch', [])).toThrow();
  });
});

describe('buildDoveadmSshArgs', () => {
  const base = { sshHost: 'mailserver', connectTimeoutSeconds: 10 };

  it('omits -p and -i when not configured', () => {
    const args = buildDoveadmSshArgs(base, 'REMOTE');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('ConnectTimeout=10');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('-i');
    expect(args.slice(-3)).toEqual(['--', 'mailserver', 'REMOTE']);
  });

  it('adds -p only when ssh_port is set', () => {
    const args = buildDoveadmSshArgs({ ...base, sshPort: 23500 }, 'REMOTE');
    const portIndex = args.indexOf('-p');
    expect(portIndex).toBeGreaterThan(-1);
    expect(args[portIndex + 1]).toBe('23500');
  });

  it('adds the identity file with IdentitiesOnly=yes', () => {
    const args = buildDoveadmSshArgs(
      { ...base, identityFile: '/home/test/.ssh/id_ed25519' },
      'REMOTE',
    );
    const identityIndex = args.indexOf('-i');
    expect(identityIndex).toBeGreaterThan(-1);
    expect(args[identityIndex + 1]).toBe('/home/test/.ssh/id_ed25519');
    expect(args[identityIndex + 2]).toBe('-o');
    expect(args[identityIndex + 3]).toBe('IdentitiesOnly=yes');
  });

  it('appends test-only extra options before --', () => {
    const args = buildDoveadmSshArgs(base, 'REMOTE', ['-o', 'StrictHostKeyChecking=no']);
    const separator = args.indexOf('--');
    expect(args.slice(separator - 2, separator)).toEqual(['-o', 'StrictHostKeyChecking=no']);
  });

  it('refuses a relative identity file and a bad host', () => {
    expect(() => buildDoveadmSshArgs({ ...base, identityFile: '.ssh/id' }, 'REMOTE')).toThrow();
    expect(() =>
      buildDoveadmSshArgs({ ...base, sshHost: '-oProxyCommand=id' }, 'REMOTE'),
    ).toThrow();
  });
});

describe('destinationLockKey', () => {
  it('normalizes bare/leading INBOX case-insensitively and preserves the rest', () => {
    expect(destinationLockKey('bob@example.com', 'inbox')).toBe(
      destinationLockKey('bob@example.com', 'INBOX'),
    );
    expect(destinationLockKey('bob@example.com', 'inbox/Sub')).toBe(
      destinationLockKey('bob@example.com', 'INBOX/Sub'),
    );
    expect(destinationLockKey('bob@example.com', 'inbox.Archive')).toBe(
      destinationLockKey('bob@example.com', 'INBOX.Archive'),
    );
    expect(destinationLockKey('BOB@example.com', 'INBOX')).toBe(
      destinationLockKey('bob@example.com', 'INBOX'),
    );
  });
});

describe('doveadm output helpers', () => {
  it('validates Message-ID shape', () => {
    expect(isUsableMessageId(MESSAGE_ID)).toBe(true);
    expect(isUsableMessageId(null)).toBe(false);
    expect(isUsableMessageId('')).toBe(false);
    expect(isUsableMessageId('not-an-id')).toBe(false);
    expect(isUsableMessageId('<a b>')).toBe(false);
  });

  it('extracts a Message-ID from doveadm fetch output', () => {
    expect(extractDoveadmMessageId(`hdr.message-id: ${MESSAGE_ID}\n`)).toBe(MESSAGE_ID);
    expect(extractDoveadmMessageId('hdr.message-id: NIL')).toBeNull();
  });

  it('extracts GUIDs and accepts every realistic maildir/hostname form', () => {
    const output = `guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}\n`;
    expect(extractDoveadmGuid(output)).toBe(TEST_GUID);

    const valid = [
      '0123456789abcdef0123456789abcdef',
      '1764512345.M123456P7890.mail,S=1234,W=1260',
      '1764512345.M123456P7890.wgs-mail01,S=1234,W=1260',
      '1764512345.V801I1a2bM123456.mail.example.com,S=99',
    ];
    for (const guid of valid) {
      expect(isUsableDoveadmGuid(guid)).toBe(true);
    }

    expect(isUsableDoveadmGuid('-leading-dash')).toBe(false);
    expect(isUsableDoveadmGuid('not a guid')).toBe(false);
    expect(isUsableDoveadmGuid('bad"guid')).toBe(false);
    expect(isUsableDoveadmGuid('bad;guid')).toBe(false);
    expect(isUsableDoveadmGuid(null)).toBe(false);
  });

  it("parses bare UIDs and doveadm's default guid<TAB>uid output", () => {
    expect(parseDoveadmUids('900\n901\n\nnot-a-uid\n0\n')).toEqual([900, 901]);
    expect(
      parseDoveadmUids(
        '3a94c928d66ebe4bda04000015811c6a\t900\n3a94c928d66ebe4bda04000015811c6a\t901\n',
      ),
    ).toEqual([900, 901]);
    expect(parseDoveadmUids('bob@test.local\t3a94c928d66ebe4bda04000015811c6a\t42\n')).toEqual([
      42,
    ]);
  });
});

describe('MailboxDeliverer doveadm method', () => {
  let source: FakeSourceClient;
  let auditLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    source = createSourceClient();
    auditLog = vi.spyOn(audit, 'log').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeDeliverer(
    handler: Handler,
    config: MailboxDeliveryConfig = CONFIG,
  ): { deliverer: MailboxDeliverer; calls: RunnerCall[] } {
    const { runner, calls } = fakeRunner(handler);
    const deliverer = new MailboxDeliverer(fakeConnections(source), config, {
      doveadmRunner: runner,
      env: {},
    });
    return { deliverer, calls };
  }

  it('dry run issues only mailbox/fetch/search — no copy or flags', async () => {
    const { deliverer, calls } = makeDeliverer(happyPath());

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(true);
    expect(r.dry_run).toBe(true);
    expect(r.method).toBe('doveadm');
    expect(r.results[0].status).toBe('would_copy');
    expect(r.results[0].message_id).toBe(MESSAGE_ID);
    expect(calls.map((c) => c.subcommand)).toEqual(['mailbox', 'fetch', 'search']);
    expect(calls[0].opts).toEqual({
      timeoutMs: 60_000,
      maxBytes: DOVEADM_MAX_OUTPUT_BYTES,
    });
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][2]).toMatchObject({ dry_run: true, count: 1 });
  });

  it('confirm copies server-side, finds the highest new UID and removes \\Seen', async () => {
    const { deliverer, calls } = makeDeliverer(happyPath());

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(true);
    expect(r.dry_run).toBe(false);
    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].dest_uid).toBe(900);
    expect(calls.map((c) => c.subcommand)).toEqual([
      'mailbox',
      'fetch',
      'search',
      'copy',
      'fetch',
      'search',
      'fetch',
      'flags',
    ]);
    expect(calls[3].args).toEqual([
      '-u',
      'bob@example.com',
      '--',
      'INBOX',
      'user',
      'alice@test.local',
      'mailbox',
      'INBOX',
      'uid',
      '5',
      'guid',
      TEST_GUID,
    ]);
    expect(calls[7].args).toEqual([
      'remove',
      '-u',
      'bob@example.com',
      '--',
      '\\Seen',
      'mailbox',
      'INBOX',
      'uid',
      '900',
    ]);
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][2]).toMatchObject({
      source_uid: 5,
      status: 'copied',
      // Audit happens after the destination diff decides one new UID.
      dest_uid: 900,
    });
  });

  it('reports duplicate_skipped on a dedup hit without copying', async () => {
    const { deliverer, calls } = makeDeliverer(
      happyPath({
        search: () => ok('432\n433'),
      }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('duplicate_skipped');
    expect(r.results[0].dest_uid).toBe(432);
    expect(calls.some((c) => c.subcommand === 'copy')).toBe(false);
    expect(calls.some((c) => c.subcommand === 'flags')).toBe(false);
  });

  it('reports already_present on a dry-run dedup hit', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        search: () => ok('432'),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.results[0].status).toBe('already_present');
  });

  it('fails an item with no_message_id before any fetch/search', async () => {
    source.fetchOne.mockResolvedValue(
      fetchResult({
        envelope: {
          messageId: null,
          subject: 'Order 12345',
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );
    const { deliverer, calls } = makeDeliverer(happyPath());

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBeNull();
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.NO_MESSAGE_ID);
    expect(calls.map((c) => c.subcommand)).toEqual(['mailbox']);
  });

  it('fails source_mismatch when doveadm returns a different Message-ID', async () => {
    const { deliverer, calls } = makeDeliverer(
      happyPath({
        fetch: () => ok('hdr.message-id: <different@example.com>'),
      }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.SOURCE_MISMATCH);
    expect(calls.some((c) => c.subcommand === 'search')).toBe(false);
  });

  it('treats an unknown source user as source_mismatch (item failure)', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        fetch: () => fail(67, "doveadm: Error: User doesn't exist: alice@test.local"),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(false);
    expect(r.results[0].error_kind).toBe(ERROR_KIND.SOURCE_MISMATCH);
  });

  it('maps a missing destination mailbox to a call-level dest_mailbox_not_found', async () => {
    const { deliverer, calls } = makeDeliverer(
      happyPath({
        mailbox: () => fail(1, "doveadm mailbox status: Mailbox doesn't exist: NoSuchFolder"),
      }),
    );

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      destMailbox: 'NoSuchFolder',
      confirm: true,
    });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_NOT_FOUND);
    expect(r.results).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('maps an unknown destination user to a call-level dest_user_not_found', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => fail(67, "doveadm: Error: User doesn't exist: nobody@example.com"),
      }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.DEST_USER_NOT_FOUND);
    expect(r.results).toEqual([]);
  });

  it('maps a sudo refusal to sudo_denied with the sudoers hint', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => fail(1, 'sudo: a password is required'),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.error_kind).toBe(ERROR_KIND.SUDO_DENIED);
    expect(r.error_message).toContain('sudoers');
    expect(r.error_message).toContain('/usr/bin/doveadm');
  });

  it('maps ssh exit 255 to ssh_failed', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => fail(255, 'ssh: connect to host mailserver port 22: Connection refused'),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.error_kind).toBe(ERROR_KIND.SSH_FAILED);
  });

  it('maps a timed-out command to connection_error', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => ({ ...ok(), timedOut: true }),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.error_kind).toBe(ERROR_KIND.CONNECTION_ERROR);
    expect(r.error_message).toContain('timed out');
  });

  it('refuses a method that is not enabled before running anything', async () => {
    const disabled: MailboxDeliveryConfig = {
      ...CONFIG,
      doveadm: { ...DOVEADM_CONFIG, enabled: false },
    };
    const { deliverer, calls } = makeDeliverer(happyPath(), disabled);

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.METHOD_NOT_ENABLED);
    expect(r.method).toBe('doveadm');
    expect(calls).toEqual([]);
  });

  it('uses the source account username when source_users has no override', async () => {
    const config: MailboxDeliveryConfig = {
      ...CONFIG,
      doveadm: { ...DOVEADM_CONFIG, sourceUsers: {} },
    };
    const { deliverer, calls } = makeDeliverer(happyPath(), config);

    await deliverer.deliver(BASE_ARGS);

    expect(calls[1].args).toEqual([
      '-u',
      'alice@test.local',
      '--',
      'guid hdr.message-id',
      'mailbox',
      'INBOX',
      'uid',
      '5',
    ]);
  });

  it('keeps flags when markUnread is false and there is no \\Deleted', async () => {
    const { deliverer, calls } = makeDeliverer(happyPath());

    await deliverer.deliver({ ...BASE_ARGS, confirm: true, markUnread: false });

    expect(calls.some((c) => c.subcommand === 'flags')).toBe(false);
  });

  it('always removes \\Deleted even when markUnread is false', async () => {
    source.fetchOne.mockResolvedValue(fetchResult({ flags: new Set(['\\Seen', '\\Deleted']) }));
    const { deliverer, calls } = makeDeliverer(happyPath());

    await deliverer.deliver({ ...BASE_ARGS, confirm: true, markUnread: false });

    const flagsCall = calls.find((c) => c.subcommand === 'flags');
    expect(flagsCall?.args).toEqual([
      'remove',
      '-u',
      'bob@example.com',
      '--',
      '\\Deleted',
      'mailbox',
      'INBOX',
      'uid',
      '900',
    ]);
  });

  it('still reports copied and removes Seen when the source vanishes after COPY', async () => {
    let sourceFetches = 0;
    let searches = 0;
    const { deliverer, calls } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        if (args[1] === 'alice@test.local') {
          sourceFetches += 1;
          return sourceFetches === 1
            ? ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`)
            : ok(''); // source expunged right after COPY
        }
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') {
        searches += 1;
        return searches === 1 ? ok('') : ok('900');
      }
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].dest_uid).toBe(900);
    expect(calls.some((c) => c.subcommand === 'flags')).toBe(true);
    expect(calls.find((c) => c.subcommand === 'flags')?.args).toContain('\\Seen');
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][2]).toMatchObject({ status: 'copied', dest_uid: 900 });
  });

  it('fails copy_selected_nothing when the destination diff is empty', async () => {
    let searchCount = 0;
    const { deliverer } = makeDeliverer(
      happyPath({
        search: () => {
          searchCount += 1;
          return ok(searchCount === 1 ? '' : '');
        },
      }),
    );

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.COPY_SELECTED_NOTHING);
    expect(r.results[0].dest_uid).toBeNull();
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('maps a runner-thrown MaildirRemoteError to the matching kind', async () => {
    const deliverer = new MailboxDeliverer(fakeConnections(source), CONFIG, {
      doveadmRunner: {
        run: async () => {
          throw new MaildirRemoteError('sudo refused', 'sudo_denied');
        },
      } as unknown as DoveadmRunner,
      env: {},
    });

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.SUDO_DENIED);
    expect(r.error_message).toContain('sudo refused');
  });

  it('resolves the source user from source_users when configured', async () => {
    const config: MailboxDeliveryConfig = {
      ...CONFIG,
      doveadm: { ...DOVEADM_CONFIG, sourceUsers: { 'wgs-usa': 'david@test.local' } },
    };
    const { deliverer, calls } = makeDeliverer(happyPath(), config);

    await deliverer.deliver(BASE_ARGS);

    expect(calls[1].args[1]).toBe('david@test.local');
  });

  it('does not treat a case-different destination Message-ID as a duplicate', async () => {
    const sourceId = '<Case@example.com>';
    const destId = '<case@example.com>';
    source.fetchOne.mockResolvedValue(
      fetchResult({
        envelope: {
          messageId: sourceId,
          subject: 'Order 12345',
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
      }),
    );
    const { deliverer, calls } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'fetch') {
        const user = args[1];
        const uid = Number(args[7]);
        let messageId = sourceId;
        if (user !== 'alice@test.local' && uid === 500) {
          messageId = destId;
        }
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${messageId}`);
      }
      if (subcommand === 'search') {
        return ok(calls.some((c) => c.subcommand === 'copy') ? '500\n900' : '500');
      }
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
    expect(calls.some((c) => c.subcommand === 'copy')).toBe(true);
  });

  it('serializes concurrent deliveries to the same destination', async () => {
    let nextUid = 900;
    const destUids: number[] = [];
    const copies: number[] = [];
    const flagged: string[] = [];
    const handler: Handler = (subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') {
        return ok(destUids.map((uid) => `guid\t${uid}`).join('\n'));
      }
      if (subcommand === 'copy') {
        destUids.push(nextUid);
        copies.push(nextUid);
        nextUid += 1;
        return ok();
      }
      if (subcommand === 'flags') {
        flagged.push(args[8]);
        return ok();
      }
      return ok();
    };
    const { deliverer } = makeDeliverer(handler);

    const [first, second] = await Promise.all([
      deliverer.deliver({ ...BASE_ARGS, confirm: true }),
      deliverer.deliver({ ...BASE_ARGS, destMailbox: 'inbox', confirm: true }),
    ]);

    expect(copies).toHaveLength(1);
    expect(flagged).toHaveLength(1);
    expect([first.results[0].status, second.results[0].status].sort()).toEqual([
      'copied',
      'duplicate_skipped',
    ]);
  });

  it('returns partial results and not_attempted on a mid-batch transport failure', async () => {
    source.fetchOne.mockImplementation(async (seq: string) =>
      fetchResult({
        uid: Number(seq),
        envelope: {
          messageId: `<supplier-${seq}@example.com>`,
          subject: `Order ${seq}`,
          from: [{ name: 'Supplier', address: 'supplier@example.com' }],
        },
        source: rawMessage(`<supplier-${seq}@example.com>`),
      }),
    );
    let searches = 0;
    const { deliverer } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        const uid = Number(args[7]);
        if (args[1] === 'alice@test.local' && uid === 6) {
          return fail(255, 'ssh: connection reset by peer');
        }
        return ok(
          `guid: ${TEST_GUID}\nhdr.message-id: <supplier-${uid === 900 ? 5 : uid}@example.com>`,
        );
      }
      if (subcommand === 'search') {
        searches += 1;
        return searches === 1 ? ok('') : ok('900');
      }
      return ok();
    });

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      emailIds: ['5', '6'],
      confirm: true,
    });

    expect(r.success).toBe(false);
    expect(r.error_kind).toBe(ERROR_KIND.SSH_FAILED);
    expect(r.results.map((entry) => entry.status)).toEqual(['copied', 'failed']);
    expect(r.results[1].error_kind).toBe(ERROR_KIND.NOT_ATTEMPTED);
    expect(auditLog).toHaveBeenCalledTimes(2);
  });

  it('reports delivery_outcome_unknown when the post-copy destination search times out', async () => {
    let searches = 0;
    const { deliverer, calls } = makeDeliverer((subcommand) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') {
        searches += 1;
        return searches === 1 ? ok('') : { ...ok(), timedOut: true };
      }
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN);
    expect(calls.some((c) => c.subcommand === 'flags')).toBe(false);
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('does not touch flags when post-copy discovery finds two new UIDs', async () => {
    let searches = 0;
    const { deliverer, calls } = makeDeliverer((subcommand) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') {
        searches += 1;
        return searches === 1 ? ok('') : ok('900\n901');
      }
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
    expect(r.results[0].dest_uid).toBeNull();
    expect(r.results[0].warnings.map((w) => w.kind)).toContain(WARNING_KIND.DEST_UID_AMBIGUOUS);
    expect(calls.some((c) => c.subcommand === 'flags')).toBe(false);
  });

  it('ignores a harmless sudo warning on exit 0', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => ({ ...ok(), stderr: 'sudo: unable to resolve host mailserver' }),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.success).toBe(true);
    expect(r.error_kind).toBeNull();
    expect(r.results[0].status).toBe('would_copy');
  });

  it('refuses an option-shaped destination mailbox before running anything', async () => {
    const { deliverer, calls } = makeDeliverer(happyPath());

    const r = await deliverer.deliver({ ...BASE_ARGS, destMailbox: '-Archive' });

    expect(r.error_kind).toBe(ERROR_KIND.DEST_MAILBOX_INVALID);
    expect(calls).toEqual([]);
  });

  it('refuses an option-shaped source user before running anything', async () => {
    const config: MailboxDeliveryConfig = {
      ...CONFIG,
      doveadm: { ...DOVEADM_CONFIG, sourceUsers: { 'wgs-usa': '-bad' } },
    };
    const { deliverer, calls } = makeDeliverer(happyPath(), config);

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.error_kind).toBe(ERROR_KIND.SOURCE_USER_INVALID);
    expect(calls).toEqual([]);
  });

  it('redacts the identity-file path from an ssh error', async () => {
    const { deliverer } = makeDeliverer(
      happyPath({
        mailbox: () => fail(1, 'Load key "/home/test/.ssh/id_ed25519": invalid format'),
      }),
    );

    const r = await deliverer.deliver(BASE_ARGS);

    expect(r.error_message).not.toContain('/home/test/.ssh/id_ed25519');
    expect(r.error_message).toContain('[identity-file]');
  });

  it('fails source_changed when the source GUID changes during COPY', async () => {
    const changedGuid = '1796070332.M327017P2629.000000000000,S=102,W=108';
    let sourceFetches = 0;
    const { deliverer, calls } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        if (args[1] === 'alice@test.local') {
          sourceFetches += 1;
          const guid = sourceFetches === 1 ? TEST_GUID : changedGuid;
          return ok(`guid: ${guid}\nhdr.message-id: ${MESSAGE_ID}`);
        }
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') return ok('');
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.SOURCE_CHANGED);
    expect(calls.some((c) => c.subcommand === 'flags')).toBe(false);
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('fails dedup_inconclusive when a candidate cannot be read', async () => {
    const { deliverer, calls } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        if (args[1] === 'alice@test.local') {
          return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
        }
        return fail(1, 'temporary failure reading candidate');
      }
      if (subcommand === 'search') return ok('432');
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.success).toBe(false);
    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.DEDUP_INCONCLUSIVE);
    expect(calls.some((c) => c.subcommand === 'copy')).toBe(false);
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('fails dedup_inconclusive when a candidate fetch throws', async () => {
    const { runner } = fakeRunner((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'search') return ok('432');
      if (subcommand === 'fetch' && args[1] === 'alice@test.local') {
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      throw new Error('socket reset during candidate verification');
    });
    const deliverer = new MailboxDeliverer(fakeConnections(source), CONFIG, {
      doveadmRunner: runner,
      env: {},
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('failed');
    expect(r.results[0].error_kind).toBe(ERROR_KIND.DEDUP_INCONCLUSIVE);
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('skips a candidate confirmed gone and proceeds with the copy', async () => {
    let searches = 0;
    const { deliverer } = makeDeliverer((subcommand, args) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        if (args[1] === 'alice@test.local' || Number(args[7]) === 900) {
          return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
        }
        return ok(''); // candidate disappeared between SEARCH and FETCH
      }
      if (subcommand === 'search') {
        searches += 1;
        return searches === 1 ? ok('432') : ok('900');
      }
      return ok();
    });

    const r = await deliverer.deliver({ ...BASE_ARGS, confirm: true });

    expect(r.results[0].status).toBe('copied');
  });

  it('marks the current item delivery_outcome_unknown when COPY loses its ack', async () => {
    const { deliverer, calls } = makeDeliverer((subcommand) => {
      if (subcommand === 'mailbox') return ok();
      if (subcommand === 'fetch') {
        return ok(`guid: ${TEST_GUID}\nhdr.message-id: ${MESSAGE_ID}`);
      }
      if (subcommand === 'search') return ok('');
      if (subcommand === 'copy') {
        return { ...ok(), timedOut: true };
      }
      return ok();
    });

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
    expect(calls.filter((c) => c.subcommand === 'copy')).toHaveLength(1);
    expect(auditLog).toHaveBeenCalledTimes(2);
    expect(auditLog.mock.calls[0][2]).toMatchObject({ status: 'failed' });
    expect(String(auditLog.mock.calls[0][4])).toContain('outcome is unknown');
  });

  it('canonicalizes INBOX for the destination lock and server arguments', async () => {
    const { deliverer, calls } = makeDeliverer(happyPath());

    const r = await deliverer.deliver({
      ...BASE_ARGS,
      sourceMailbox: 'inbox',
      destMailbox: 'inbox',
      confirm: true,
    });

    expect(r.source_mailbox).toBe('INBOX');
    expect(r.dest_mailbox).toBe('INBOX');
    expect(calls[0].args).toEqual(['status', '-u', 'bob@example.com', '--', 'messages', 'INBOX']);
    expect(calls[1].args[5]).toBe('INBOX');
  });

  it('audits an invalid email id on a real write', async () => {
    const { deliverer } = makeDeliverer(happyPath());

    await deliverer.deliver({ ...BASE_ARGS, emailIds: ['abc', '5'], confirm: true });

    const auditedUids = auditLog.mock.calls.map(
      (call: unknown[]) => (call[2] as { source_uid: number }).source_uid,
    );
    expect(auditedUids).toContain(0);
    expect(auditedUids).toContain(5);
  });

  it('fetches only metadata from IMAP on the doveadm path', async () => {
    const { deliverer } = makeDeliverer(happyPath());

    await deliverer.deliver(BASE_ARGS);

    const fetchArgs = source.fetchOne.mock.calls[0][1] as Record<string, unknown>;
    expect(fetchArgs.source).toBeUndefined();
    expect(fetchArgs.size).toBe(true);
    expect(fetchArgs.envelope).toBe(true);
    expect(fetchArgs.flags).toBe(true);
  });

  it('returns method imap_master when that method is selected', async () => {
    // The imap_master path is covered in mailbox-delivery.test.ts; this only
    // pins the selected method into the result shape.
    const { deliverer } = makeDeliverer(happyPath());
    const r = await deliverer.deliver({ ...BASE_ARGS, method: 'imap_master' });

    expect(r.method).toBe('imap_master');
    expect(r.error_kind).toBe(ERROR_KIND.METHOD_NOT_ENABLED);
  });
});
