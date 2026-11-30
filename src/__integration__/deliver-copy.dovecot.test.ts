/**
 * Integration tests for `deliver_copy_to_mailbox` against a real Dovecot 2.3
 * server.
 *
 * The server is a disposable container managed by
 * scripts/dovecot-test-server.sh (plain IMAP, no TLS, fake users only). The
 * suite is skipped unless EMAIL_MCP_DOVECOT_TEST_HOST is set:
 *
 *   scripts/dovecot-test-server.sh up
 *   EMAIL_MCP_DOVECOT_TEST_HOST=192.168.1.196 pnpm test:integration:dovecot
 *   scripts/dovecot-test-server.sh down
 *
 * Requires the parallel feat/deliver-to-mailbox module
 * (src/routing/mailbox-delivery.ts). This file intentionally does not fall back
 * to a mock: the point is to prove master-user login, byte-exact APPEND,
 * INTERNALDATE preservation and flag filtering against Dovecot itself.
 */

import { ImapFlow } from 'imapflow';

import ConnectionManager from '../connections/manager.js';
import { MailboxDeliverer } from '../routing/mailbox-delivery.js';
import type { AccountConfig, MasterUserConfig } from '../types/index.js';

const DOVECOT_HOST = process.env.EMAIL_MCP_DOVECOT_TEST_HOST ?? '';
const DOVECOT_PORT = Number.parseInt(process.env.EMAIL_MCP_DOVECOT_TEST_PORT ?? '31143', 10);

const ALICE = 'alice@test.local';
const ALICE_PASSWORD = 'alice-fake-pass';
const BOB = 'bob@test.local';
const BOB_PASSWORD = 'bob-fake-pass';
const CAROL = 'carol@other.example';
const CAROL_PASSWORD = 'carol-fake-pass';
const MASTER_USER = 'mcpmaster';
const MASTER_PASSWORD = 'master-fake-pass';

/** Unique per run so reruns never collide with earlier messages. */
const MARKER = `deliver-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const INTERNALDATE_FLOW = new Date('2023-02-14T09:15:00.000Z');
const INTERNALDATE_SEEN = new Date('2023-02-14T09:20:00.000Z');
const INTERNALDATE_THREAD_1 = new Date('2023-02-14T09:25:00.000Z');
const INTERNALDATE_THREAD_2 = new Date('2023-02-14T09:30:00.000Z');

interface SeedSpec {
  key: 'flow' | 'seen' | 'thread1' | 'thread2';
  subject: string;
  messageId: string;
  flags: string[];
  internalDate: Date;
  withAttachment?: boolean;
  inReplyTo?: string;
}

function messageIdFor(key: string): string {
  return `<${MARKER}-${key}@test.local>`;
}

function buildRaw(spec: SeedSpec): Buffer {
  const lines = [
    'From: Supplier Example <supplier@example.test>',
    `To: ${ALICE}`,
    `Cc: ${CAROL}`,
    'Date: Tue, 14 Feb 2023 09:15:00 +0000',
    `Message-ID: ${spec.messageId}`,
    `Subject: ${spec.subject}`,
    ...(spec.inReplyTo ? [`In-Reply-To: ${spec.inReplyTo}`] : []),
    'MIME-Version: 1.0',
  ];

  if (spec.withAttachment) {
    const boundary = `----dovecot-deliver-${spec.key}`;
    lines.push(
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      'Body of the seeded supplier message.',
      `--${boundary}`,
      'Content-Type: text/plain; name="quote.txt"',
      'Content-Disposition: attachment; filename="quote.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('fake attachment body, not real email content\n').toString('base64'),
      `--${boundary}--`,
    );
  } else {
    lines.push(
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      'Body of the seeded supplier message.',
    );
  }

  return Buffer.from(`${lines.join('\r\n')}\r\n`);
}

interface FoundMessage {
  uid: number;
  source: Buffer;
  flags: Set<string>;
  internalDate: Date;
  subject: string | undefined;
}

/**
 * Search the currently selected mailbox for one Message-ID and fetch the
 * fields the assertions need. Caller owns the mailbox lock.
 */
async function findMessage(client: ImapFlow, messageId: string): Promise<FoundMessage | null> {
  const uids = await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
  if (uids.length === 0) return null;

  const message = await client.fetchOne(
    uids[0],
    { source: true, flags: true, internalDate: true, envelope: true, size: true },
    { uid: true },
  );
  if (!message || !message.source) {
    throw new Error(`FETCH returned no source for ${messageId}`);
  }

  return {
    uid: message.uid,
    source: message.source,
    flags: message.flags ?? new Set<string>(),
    internalDate: new Date(message.internalDate ?? 0),
    subject: message.envelope?.subject,
  };
}

async function withClient<T>(
  user: string,
  password: string,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = new ImapFlow({
    host: DOVECOT_HOST,
    port: DOVECOT_PORT,
    secure: false,
    auth: { user, pass: password },
    tls: { rejectUnauthorized: false },
    logger: false,
  });
  // ImapFlow emits 'error' outside an awaited call too; without a listener Node
  // would crash the worker instead of surfacing the failure in the test.
  client.on('error', () => {});

  await client.connect();
  try {
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      /* the server may already have closed the connection */
    }
  }
}

async function findInMailbox(
  user: string,
  password: string,
  mailbox: string,
  messageId: string,
): Promise<FoundMessage | null> {
  return withClient(user, password, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      return await findMessage(client, messageId);
    } finally {
      lock.release();
    }
  });
}

async function findUidsInMailbox(
  user: string,
  password: string,
  mailbox: string,
  messageId: string,
): Promise<number[]> {
  return withClient(user, password, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      return await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
    } finally {
      lock.release();
    }
  });
}

const describeDovecot = describe.skipIf(!DOVECOT_HOST);

describeDovecot('deliver_copy_to_mailbox against Dovecot (integration)', () => {
  let connections: ConnectionManager;
  let masterConfig: MasterUserConfig;
  let deliverer: MailboxDeliverer;
  const seeded = new Map<SeedSpec['key'], { spec: SeedSpec; uid: number; aliceSource: Buffer }>();

  beforeAll(async () => {
    const imap = {
      host: DOVECOT_HOST,
      port: DOVECOT_PORT,
      tls: false,
      starttls: false,
      verifySsl: false,
    };

    const aliceAccount: AccountConfig = {
      name: 'alice',
      email: ALICE,
      fullName: 'Alice Test',
      username: ALICE,
      password: ALICE_PASSWORD,
      imap,
      // SMTP is required by AccountConfig but this suite never sends mail.
      smtp: {
        host: DOVECOT_HOST,
        port: 1,
        tls: false,
        starttls: false,
        verifySsl: false,
      },
    };

    connections = new ConnectionManager([aliceAccount]);
    masterConfig = {
      enabled: true,
      username: MASTER_USER,
      separator: '*',
      allowedDomains: ['test.local'],
      maxMessages: 50,
      imap,
    };
    deliverer = new MailboxDeliverer(connections, masterConfig, {
      env: { EMAIL_MCP_MASTER_PASSWORD: MASTER_PASSWORD },
    });

    const specs: SeedSpec[] = [
      {
        key: 'flow',
        subject: `${MARKER} flow`,
        messageId: messageIdFor('flow'),
        flags: [],
        internalDate: INTERNALDATE_FLOW,
        withAttachment: true,
      },
      {
        key: 'seen',
        subject: `${MARKER} seen`,
        messageId: messageIdFor('seen'),
        flags: ['\\Seen'],
        internalDate: INTERNALDATE_SEEN,
      },
      {
        key: 'thread1',
        subject: `${MARKER}-thread one`,
        messageId: messageIdFor('thread1'),
        flags: [],
        internalDate: INTERNALDATE_THREAD_1,
      },
      {
        key: 'thread2',
        subject: `${MARKER}-thread two`,
        messageId: messageIdFor('thread2'),
        flags: [],
        internalDate: INTERNALDATE_THREAD_2,
        inReplyTo: messageIdFor('thread1'),
      },
    ];

    // Seed alice's INBOX with alice's own credentials. The deliverer's source
    // login is a separate connection managed by ConnectionManager.
    await withClient(ALICE, ALICE_PASSWORD, async (client) => {
      for (const spec of specs) {
        const result = await client.append('INBOX', buildRaw(spec), spec.flags, spec.internalDate);
        if (!result) throw new Error(`APPEND failed for ${spec.subject}`);
      }
    });

    // Resolve the source UIDs and keep the exact bytes alice's server returns,
    // so the copy comparison is against real server bytes rather than our input.
    await withClient(ALICE, ALICE_PASSWORD, async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        for (const spec of specs) {
          const found = await findMessage(client, spec.messageId);
          if (!found) throw new Error(`seeded message not found: ${spec.subject}`);
          seeded.set(spec.key, { spec, uid: found.uid, aliceSource: found.source });
        }
      } finally {
        lock.release();
      }
    });
  });

  afterAll(async () => {
    await connections?.closeAll();

    // Remove every message this run appended, from both mailboxes. Unique
    // subjects keep this from touching anything seeded by another run.
    for (const [user, password] of [
      [ALICE, ALICE_PASSWORD],
      [BOB, BOB_PASSWORD],
      [CAROL, CAROL_PASSWORD],
    ] as const) {
      try {
        await withClient(user, password, async (client) => {
          const lock = await client.getMailboxLock('INBOX');
          try {
            const uids = await client.search({ subject: MARKER }, { uid: true });
            if (uids.length > 0) await client.messageDelete(uids, { uid: true });
          } finally {
            lock.release();
          }
        });
      } catch (error) {
        console.warn(`cleanup failed for ${user}: ${String(error)}`);
      }
    }
  });

  it('dry run reports would_copy and writes nothing', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const before = await findInMailbox(BOB, BOB_PASSWORD, 'INBOX', flow.spec.messageId);
    expect(before).toBeNull();

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: false,
    });

    expect(result.success).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe('would_copy');
    expect(result.results[0]?.dest_uid).toBeNull();
    expect(result.results[0]?.message_id).toBe(flow.spec.messageId);

    const after = await findInMailbox(BOB, BOB_PASSWORD, 'INBOX', flow.spec.messageId);
    expect(after).toBeNull();
  });

  it('confirm copies byte-for-byte, keeps INTERNALDATE and arrives unread', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.dry_run).toBe(false);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe('copied');
    expect(result.results[0]?.dest_uid).toEqual(expect.any(Number));
    expect(result.results[0]?.size_bytes).toBe(flow.aliceSource.length);

    const bobCopy = await findInMailbox(BOB, BOB_PASSWORD, 'INBOX', flow.spec.messageId);
    if (!bobCopy) throw new Error('bob copy not found');

    // Raw source must be identical, including MIME boundaries and attachment.
    expect(bobCopy.source.equals(flow.aliceSource)).toBe(true);
    expect(bobCopy.internalDate.getTime()).toBe(flow.spec.internalDate.getTime());
    expect(bobCopy.flags.has('\\Seen')).toBe(false);
    expect(bobCopy.subject).toBe(flow.spec.subject);
  });

  it('a rerun reports duplicate_skipped and creates no second copy', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe('duplicate_skipped');

    const matches = await findUidsInMailbox(BOB, BOB_PASSWORD, 'INBOX', flow.spec.messageId);
    expect(matches).toHaveLength(1);
  });

  it('search mode finds the thread by subject and copies every match', async () => {
    const thread1 = seeded.get('thread1');
    const thread2 = seeded.get('thread2');
    if (!thread1 || !thread2) throw new Error('thread fixtures missing');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      search: { subject: `${MARKER}-thread` },
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results.map((entry) => entry.status)).toEqual(['copied', 'copied']);

    for (const thread of [thread1, thread2]) {
      const copy = await findInMailbox(BOB, BOB_PASSWORD, 'INBOX', thread.spec.messageId);
      expect(copy).not.toBeNull();
      expect(copy?.source.equals(thread.aliceSource)).toBe(true);
    }
  });

  it('refuses a destination domain outside allowed_domains and writes nothing', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: CAROL,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(false);
    expect(result.error_kind).toBe('dest_domain_not_allowed');

    // carol is a real user on the test server, so we can prove nothing landed.
    const carolCopy = await findInMailbox(CAROL, CAROL_PASSWORD, 'INBOX', flow.spec.messageId);
    expect(carolCopy).toBeNull();
  });

  it('wrong master password fails as master_login_failed without leaking the password', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const wrongPassword = 'wrong-master-fake-pass';
    const badDeliverer = new MailboxDeliverer(connections, masterConfig, {
      env: { EMAIL_MCP_MASTER_PASSWORD: wrongPassword },
    });

    const result = await badDeliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(false);
    expect(result.error_kind).toBe('master_login_failed');
    expect(JSON.stringify(result)).not.toContain(wrongPassword);
  });

  // Dovecot's NO response to SELECT reaches ImapFlow as a generic
  // "Command failed" error with `mailboxMissing: true`. The deliverer must map
  // that field to dest_mailbox_not_found, not connection_error.
  it('reports dest_mailbox_not_found instead of creating a folder', async () => {
    const flow = seeded.get('flow');
    if (!flow) throw new Error('flow fixture missing');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(flow.uid)],
      destAddress: BOB,
      destMailbox: 'NoSuchFolder',
      markUnread: true,
      confirm: true,
    });

    expect(result.success).toBe(false);
    expect(result.error_kind).toBe('dest_mailbox_not_found');
  });

  it('markUnread=false keeps the source \\Seen flag', async () => {
    const seen = seeded.get('seen');
    if (!seen) throw new Error('seen fixture missing');
    expect(seen.spec.flags).toContain('\\Seen');

    const result = await deliverer.deliver({
      sourceAccount: 'alice',
      sourceMailbox: 'INBOX',
      emailIds: [String(seen.uid)],
      destAddress: BOB,
      destMailbox: 'INBOX',
      markUnread: false,
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.results[0]?.status).toBe('copied');

    const bobCopy = await findInMailbox(BOB, BOB_PASSWORD, 'INBOX', seen.spec.messageId);
    if (!bobCopy) throw new Error('bob copy of the seen message not found');
    expect(bobCopy.flags.has('\\Seen')).toBe(true);
    expect(bobCopy.source.equals(seen.aliceSource)).toBe(true);
  });
});
