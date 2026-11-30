/**
 * Doveadm-over-SSH transport for `deliver_copy_to_mailbox` — the PRIMARY
 * delivery method (PRD v2).
 *
 * Why this exists: the mail server can copy a message between mailboxes itself
 * with `doveadm copy`, preserving raw bytes, flags and INTERNALDATE, without
 * needing a Dovecot master user. The only server-side privilege is ONE narrow
 * sudoers rule David adds himself:
 *
 *   itdept ALL=(root) NOPASSWD: /usr/bin/doveadm
 *
 * Safety model:
 *  - The only remote command shape is
 *      LC_ALL=C sudo -n '<doveadm_path>' <subcommand> <args...>
 *    with a closed subcommand list (fetch/search/copy/flags/mailbox). Every
 *    argument is single-quoted by the existing maildir `shQuote`; NUL/CR/LF is
 *    refused by `assertSafeArg`.
 *  - ssh runs without a local shell (`spawn`, argv array), BatchMode, stdin
 *    closed, `--` before the host, a connect timeout, a per-command wall-clock
 *    timeout, a 1 MiB stdout cap and the same kill-on-limit behaviour as the
 *    maildir runner. `-p` is sent only when `ssh_port` is configured.
 *  - Message bytes never travel over SSH. This is a server-side copy; the
 *    source body is read over IMAP only for metadata/verification.
 *
 * `doveadm-delivery.ts` owns the transport and the per-message loop. The
 * MailboxDeliverer owns validation, method selection, IMAP source FETCH and
 * audit so both methods share those pieces.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import type { RemoteRunOptions, RemoteRunResult } from '../services/maildir/remote.js';
import {
  assertSafeArg,
  firstLine,
  MaildirRemoteError,
  shQuote,
} from '../services/maildir/remote.js';
import type { DoveadmConfig } from '../types/index.js';
import type { FetchedSource } from './cross-account-mover.js';
import { ERROR_KIND, MoveError, WARNING_KIND } from './error-kinds.js';
import type { DeliverItemResult } from './mailbox-delivery.js';

/** The closed list of doveadm subcommands this module may run. */
export const DOVEADM_SUBCOMMANDS = ['fetch', 'search', 'copy', 'flags', 'mailbox'] as const;
export type DoveadmSubcommand = (typeof DOVEADM_SUBCOMMANDS)[number];

/** Same 1 MiB cap as the maildir remote runner. */
export const DOVEADM_MAX_OUTPUT_BYTES = 1024 * 1024;

const SSH_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/;
const DOVEADM_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const MESSAGE_ID_RE = /^<[^<>\s]{1,995}>$/;
const MESSAGE_ID_EXTRACT_RE = /<[^<>\s]{1,995}>/;
const STDERR_CAP = 64 * 1024;
const KILL_GRACE_MS = 2000;

export type DoveadmRunOptions = RemoteRunOptions;

/** The narrow surface unit tests mock. */
export interface DoveadmRunner {
  run: (
    subcommand: DoveadmSubcommand,
    args: string[],
    opts: DoveadmRunOptions,
  ) => Promise<RemoteRunResult>;
}

export function isDoveadmSubcommand(value: string): value is DoveadmSubcommand {
  return (DOVEADM_SUBCOMMANDS as readonly string[]).includes(value);
}

function assertDoveadmPath(doveadmPath: string): void {
  if (!DOVEADM_PATH_RE.test(doveadmPath)) {
    throw new MaildirRemoteError(
      'doveadm_path must be an absolute path of [A-Za-z0-9._/-].',
      'unsafe_argument',
    );
  }
  if (doveadmPath.split('/').some((segment) => segment === '..' || segment === '.')) {
    throw new MaildirRemoteError(
      'doveadm_path must not contain "." or ".." segments.',
      'unsafe_argument',
    );
  }
}

/** The exact remote command line. Pure — exported for tests. */
export function buildDoveadmCommand(
  doveadmPath: string,
  subcommand: DoveadmSubcommand,
  args: string[],
): string {
  if (!isDoveadmSubcommand(subcommand)) {
    throw new MaildirRemoteError(
      `doveadm subcommand "${String(subcommand)}" is not allowed.`,
      'unsafe_argument',
    );
  }
  assertDoveadmPath(doveadmPath);
  // The only message IDs this builder may send are the ones the IMAP fetch
  // produced; enforce the RFC 5322 angle-bracket shape at the command boundary.
  args.forEach((arg, index) => {
    if (arg === 'Message-ID') {
      const value = args[index + 1];
      if (value === undefined || !MESSAGE_ID_RE.test(value)) {
        throw new MaildirRemoteError(
          'Refusing to pass an invalid Message-ID to doveadm.',
          'unsafe_argument',
        );
      }
    }
  });
  const quoted = args.map(shQuote).join(' ');
  return `LC_ALL=C sudo -n ${shQuote(doveadmPath)} ${subcommand}${quoted ? ` ${quoted}` : ''}`;
}

/** ssh argv (without the `ssh` binary itself). Pure — exported for tests. */
export function buildDoveadmSshArgs(
  config: Pick<DoveadmConfig, 'sshHost' | 'sshPort' | 'connectTimeoutSeconds' | 'identityFile'>,
  remoteCommand: string,
  extraOptions: string[] = [],
): string[] {
  if (!SSH_HOST_RE.test(config.sshHost)) {
    throw new MaildirRemoteError('Invalid mailbox_delivery.doveadm.ssh_host.', 'unsafe_argument');
  }
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${String(config.connectTimeoutSeconds)}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'RequestTTY=no',
  ];

  // `-p` only when explicitly configured; otherwise ssh_config / 22 must win.
  if (config.sshPort !== undefined) {
    if (!Number.isInteger(config.sshPort) || config.sshPort < 1 || config.sshPort > 65535) {
      throw new MaildirRemoteError('Invalid mailbox_delivery.doveadm.ssh_port.', 'unsafe_argument');
    }
    args.push('-p', String(config.sshPort));
  }

  if (config.identityFile !== undefined) {
    if (!path.isAbsolute(config.identityFile)) {
      throw new MaildirRemoteError(
        'mailbox_delivery.doveadm.identity_file must be an absolute path.',
        'unsafe_argument',
      );
    }
    assertSafeArg(config.identityFile);
    args.push('-i', config.identityFile, '-o', 'IdentitiesOnly=yes');
  }

  // Test-only extra argv (e.g. StrictHostKeyChecking=no). Local argv, never
  // interpolated into the remote command string.
  extraOptions.forEach((option) => {
    assertSafeArg(option);
    args.push(option);
  });

  args.push('--', config.sshHost, remoteCommand);
  return args;
}

export function isUsableMessageId(messageId: string | null | undefined): messageId is string {
  return typeof messageId === 'string' && MESSAGE_ID_RE.test(messageId);
}

/** Pull `<...>` out of doveadm's `hdr.message-id: <...>` output. */
export function extractDoveadmMessageId(stdout: Buffer | string): string | null {
  const text = typeof stdout === 'string' ? stdout : stdout.toString('utf-8');
  const match = MESSAGE_ID_EXTRACT_RE.exec(text);
  return match ? match[0] : null;
}

/**
 * `doveadm search` prints `mailbox-guid<TAB>uid` per line with the default
 * formatter (`username<TAB>mailbox-guid<TAB>uid` for a wildcard `-u`), so the
 * UID is the LAST token. A bare UID is accepted too for formatter variations
 * and for unit-test fixtures.
 */
export function parseDoveadmUids(stdout: Buffer | string): number[] {
  const text = typeof stdout === 'string' ? stdout : stdout.toString('utf-8');
  return text.split(/\r?\n/).reduce<number[]>((uids, line) => {
    const tokens = line.trim().split(/\s+/);
    const value = tokens[tokens.length - 1];
    if (/^\d+$/.test(value)) {
      const uid = Number.parseInt(value, 10);
      if (Number.isInteger(uid) && uid > 0) {
        uids.push(uid);
      }
    }
    return uids;
  }, []);
}

export interface SshDoveadmRunnerOptions {
  sshBinary?: string;
  /** Test-only extra ssh argv (never part of user config). */
  extraOptions?: string[];
}

/** Real runner: spawns the local `ssh` client against the mail server. */
export class SshDoveadmRunner implements DoveadmRunner {
  constructor(
    private readonly config: DoveadmConfig,
    private readonly options: SshDoveadmRunnerOptions = {},
  ) {}

  async run(
    subcommand: DoveadmSubcommand,
    args: string[],
    opts: DoveadmRunOptions,
  ): Promise<RemoteRunResult> {
    const command = buildDoveadmCommand(this.config.doveadmPath, subcommand, args);
    const sshArgs = buildDoveadmSshArgs(this.config, command, this.options.extraOptions ?? []);

    return new Promise((resolve, reject) => {
      const child = spawn(this.options.sshBinary ?? 'ssh', sshArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      let timedOut = false;
      let stderr = '';
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const kill = (): void => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
        killTimer.unref();
      };

      const timer = setTimeout(
        () => {
          timedOut = true;
          kill();
        },
        Math.max(1, opts.timeoutMs),
      );
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        if (truncated) return;
        const room = opts.maxBytes - bytes;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, Math.max(0, room)));
          bytes += Math.max(0, room);
          truncated = true;
          kill();
          return;
        }
        chunks.push(chunk);
        bytes += chunk.length;
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < STDERR_CAP) {
          stderr += chunk.toString('utf-8').slice(0, STDERR_CAP - stderr.length);
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(new MaildirRemoteError(`Could not start ssh: ${err.message}`, 'ssh_failed'));
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve({
          stdout: Buffer.concat(chunks, bytes),
          stderr,
          exitCode: code,
          timedOut,
          truncated,
        });
      });
    });
  }
}

function toMoveError(err: unknown, context: string): MoveError {
  if (err instanceof MoveError) {
    return err;
  }
  if (err instanceof MaildirRemoteError) {
    if (err.kind === 'sudo_denied') {
      return new MoveError(ERROR_KIND.SUDO_DENIED, err.message);
    }
    if (err.kind === 'ssh_failed') {
      return new MoveError(ERROR_KIND.SSH_FAILED, err.message);
    }
    return new MoveError(ERROR_KIND.CONNECTION_ERROR, err.message);
  }
  return new MoveError(
    ERROR_KIND.CONNECTION_ERROR,
    `${context} failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** Call-level transport failures. Item-level non-zero exits return normally. */
export function assertDoveadmTransport(
  result: RemoteRunResult,
  context: string,
  doveadmPath: string,
): void {
  if (/^\s*sudo: /m.test(result.stderr)) {
    throw new MoveError(
      ERROR_KIND.SUDO_DENIED,
      `${context}: the mail server refused sudo (${firstLine(result.stderr)}). ` +
        `Add this sudoers rule: itdept ALL=(root) NOPASSWD: ${doveadmPath}`,
    );
  }
  if (result.timedOut) {
    throw new MoveError(ERROR_KIND.CONNECTION_ERROR, `${context} timed out`);
  }
  if (result.truncated) {
    throw new MoveError(
      ERROR_KIND.CONNECTION_ERROR,
      `${context} produced more than ${String(DOVEADM_MAX_OUTPUT_BYTES)} bytes; refusing a partial result`,
    );
  }
  if (result.exitCode === null) {
    throw new MoveError(ERROR_KIND.CONNECTION_ERROR, `${context} ended without an exit status`);
  }
  if (result.exitCode === 255) {
    throw new MoveError(
      ERROR_KIND.SSH_FAILED,
      `SSH to the mail server failed: ${firstLine(result.stderr) || 'exit 255'}`,
    );
  }
}

export function isUnknownDoveadmUser(result: RemoteRunResult): boolean {
  return (
    result.exitCode === 67 ||
    /User doesn'?t exist|User does not exist|unknown user/i.test(result.stderr)
  );
}

async function runDoveadm(
  runner: DoveadmRunner,
  config: DoveadmConfig,
  subcommand: DoveadmSubcommand,
  args: string[],
  timeoutMs: number,
): Promise<RemoteRunResult> {
  let result: RemoteRunResult;
  try {
    result = await runner.run(subcommand, args, {
      timeoutMs,
      maxBytes: DOVEADM_MAX_OUTPUT_BYTES,
    });
  } catch (err) {
    throw toMoveError(err, `doveadm ${subcommand}`);
  }
  assertDoveadmTransport(result, `doveadm ${subcommand}`, config.doveadmPath);
  return result;
}

export interface DoveadmItem {
  uid: number;
  src: FetchedSource | null;
  error: MoveError | null;
}

export interface DoveadmDeliveryParams {
  runner: DoveadmRunner;
  config: DoveadmConfig;
  sourceUser: string;
  sourceMailbox: string;
  destAddress: string;
  destMailbox: string;
  markUnread: boolean;
  confirm: boolean;
  timeoutMs: number;
  items: DoveadmItem[];
  /** Called as each item finishes, so a later call-level failure cannot lose
   *  the audit lines for copies that already landed. */
  onResult?: (result: DeliverItemResult) => Promise<void>;
}

function itemResult(
  item: DoveadmItem,
  status: DeliverItemResult['status'],
  destUid: number | null,
  warnings: DeliverItemResult['warnings'],
  errorKind: string | null = null,
  errorMessage: string | null = null,
): DeliverItemResult {
  const { src } = item;
  return {
    source_uid: item.uid,
    message_id: src?.messageId ?? null,
    date: src?.internalDate ? src.internalDate.toISOString() : null,
    from: src?.from ?? null,
    subject: src?.subject ?? null,
    size_bytes: src?.sizeBytes ?? null,
    status,
    dest_uid: destUid,
    error_kind: errorKind,
    error_message: errorMessage === null ? null : firstLine(errorMessage),
    warnings,
  };
}

function itemFailed(item: DoveadmItem, kind: string, message: string): DeliverItemResult {
  return itemResult(item, 'failed', null, [], kind, message);
}

function destUserMissing(destAddress: string): MoveError {
  return new MoveError(
    ERROR_KIND.DEST_USER_NOT_FOUND,
    `destination user "${destAddress}" does not exist on the mail server`,
  );
}

function searchArgs(destAddress: string, destMailbox: string, messageId: string): string[] {
  return ['-u', destAddress, 'mailbox', destMailbox, 'header', 'Message-ID', messageId];
}

/** The destination mailbox must exist before anything is copied. */
async function checkDestMailbox(params: DoveadmDeliveryParams): Promise<void> {
  const result = await runDoveadm(
    params.runner,
    params.config,
    'mailbox',
    ['status', '-u', params.destAddress, 'messages', params.destMailbox],
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(result)) {
    throw destUserMissing(params.destAddress);
  }
  if (result.exitCode !== 0) {
    throw new MoveError(
      ERROR_KIND.DEST_MAILBOX_NOT_FOUND,
      `destination mailbox "${params.destMailbox}" is not accessible: ${firstLine(result.stderr) || `exit ${String(result.exitCode)}`}`,
    );
  }
}

async function deliverOneDoveadm(
  params: DoveadmDeliveryParams,
  item: DoveadmItem,
): Promise<DeliverItemResult> {
  const { uid, src, error } = item;
  if (!src) {
    return itemFailed(
      item,
      error?.kind ?? ERROR_KIND.SOURCE_NOT_FOUND,
      error?.message ?? 'source message could not be fetched',
    );
  }
  if (!isUsableMessageId(src.messageId)) {
    return itemFailed(
      item,
      ERROR_KIND.NO_MESSAGE_ID,
      `uid ${uid} has no usable Message-ID; doveadm cannot dedup or find the copy`,
    );
  }
  const { messageId } = src;

  // 1. Source check: the source account must be on THIS server's doveadm and
  // the fetched Message-ID must be the same one IMAP returned.
  const check = await runDoveadm(
    params.runner,
    params.config,
    'fetch',
    [
      '-u',
      params.sourceUser,
      'hdr.message-id',
      'mailbox',
      params.sourceMailbox,
      'uid',
      String(uid),
    ],
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(check) || check.exitCode !== 0) {
    return itemFailed(
      item,
      ERROR_KIND.SOURCE_MISMATCH,
      `doveadm fetch for uid ${uid} failed: ${firstLine(check.stderr) || `exit ${String(check.exitCode)}`}`,
    );
  }
  const remoteMessageId = extractDoveadmMessageId(check.stdout);
  if (remoteMessageId !== messageId) {
    return itemFailed(
      item,
      ERROR_KIND.SOURCE_MISMATCH,
      `doveadm returned Message-ID ${remoteMessageId ?? '(none)'} but IMAP returned ${messageId}; ` +
        'check mailbox_delivery.doveadm.source_users for this account',
    );
  }

  // 2. Dedup by Message-ID in the destination mailbox.
  const preSearch = await runDoveadm(
    params.runner,
    params.config,
    'search',
    searchArgs(params.destAddress, params.destMailbox, messageId),
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(preSearch)) {
    throw destUserMissing(params.destAddress);
  }
  if (preSearch.exitCode !== 0) {
    return itemFailed(
      item,
      ERROR_KIND.DOVEADM_FAILED,
      `doveadm search in "${params.destMailbox}" failed: ${firstLine(preSearch.stderr) || `exit ${String(preSearch.exitCode)}`}`,
    );
  }
  const existing = parseDoveadmUids(preSearch.stdout);
  if (existing.length > 0) {
    return itemResult(
      item,
      params.confirm ? 'duplicate_skipped' : 'already_present',
      existing[0],
      [],
    );
  }
  if (!params.confirm) {
    return itemResult(item, 'would_copy', null, []);
  }

  // 3. Server-side copy: Dovecot keeps raw bytes, flags and INTERNALDATE.
  const copy = await runDoveadm(
    params.runner,
    params.config,
    'copy',
    [
      '-u',
      params.destAddress,
      params.destMailbox,
      'user',
      params.sourceUser,
      'mailbox',
      params.sourceMailbox,
      'uid',
      String(uid),
    ],
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(copy)) {
    throw destUserMissing(params.destAddress);
  }
  if (copy.exitCode !== 0) {
    return itemFailed(
      item,
      ERROR_KIND.APPEND_FAILED,
      `doveadm copy failed: ${firstLine(copy.stderr) || `exit ${String(copy.exitCode)}`}`,
    );
  }

  // 4. Find the new UID: same search, take the highest.
  const warnings: DeliverItemResult['warnings'] = [];
  let destUid: number | null = null;
  const postSearch = await runDoveadm(
    params.runner,
    params.config,
    'search',
    searchArgs(params.destAddress, params.destMailbox, messageId),
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(postSearch)) {
    throw destUserMissing(params.destAddress);
  }
  if (postSearch.exitCode === 0) {
    const found = parseDoveadmUids(postSearch.stdout);
    if (found.length > 0) {
      destUid = Math.max(...found);
    }
  }
  if (destUid === null) {
    warnings.push({
      kind: WARNING_KIND.DEST_UID_UNKNOWN,
      message: 'copy succeeded but the new UID was not found by the Message-ID search',
    });
  }

  // 5. Unread: always drop \Seen when markUnread. \Deleted is never carried,
  // even with markUnread=false (a delivered message must not look deleted).
  const flagsToRemove: string[] = [];
  if (params.markUnread) {
    flagsToRemove.push('\\Seen');
  }
  if (src.flags.some((flag) => flag.toLowerCase() === '\\deleted')) {
    flagsToRemove.push('\\Deleted');
  }
  if (destUid !== null) {
    await flagsToRemove.reduce<Promise<void>>(async (accP, flag) => {
      await accP;
      const flagResult = await runDoveadm(
        params.runner,
        params.config,
        'flags',
        [
          'remove',
          '-u',
          params.destAddress,
          flag,
          'mailbox',
          params.destMailbox,
          'uid',
          String(destUid),
        ],
        params.timeoutMs,
      );
      if (isUnknownDoveadmUser(flagResult)) {
        throw destUserMissing(params.destAddress);
      }
      if (flagResult.exitCode !== 0) {
        warnings.push({
          kind: WARNING_KIND.FLAG_NOT_SET,
          message: `doveadm flags remove ${flag} failed: ${firstLine(flagResult.stderr) || `exit ${String(flagResult.exitCode)}`}`,
        });
      }
    }, Promise.resolve());
  }

  return itemResult(item, 'copied', destUid, warnings);
}

/**
 * Destination preflight + the sequential per-message doveadm loop.
 * Call-level failures (sudo/ssh/missing mailbox/unknown user) throw MoveError;
 * per-message failures are returned as failed results.
 */
export async function deliverWithDoveadm(
  params: DoveadmDeliveryParams,
): Promise<DeliverItemResult[]> {
  await checkDestMailbox(params);
  return params.items.reduce<Promise<DeliverItemResult[]>>(async (accP, item) => {
    const acc = await accP;
    const result = await deliverOneDoveadm(params, item);
    if (params.onResult) {
      await params.onResult(result);
    }
    acc.push(result);
    return acc;
  }, Promise.resolve<DeliverItemResult[]>([]));
}
