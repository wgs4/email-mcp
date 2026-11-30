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
import { canonicalMailboxName } from '../safety/validation.js';
import type { RemoteRunOptions, RemoteRunResult } from '../services/maildir/remote.js';
import {
  assertSafeArg,
  firstLine,
  MaildirRemoteError,
  shQuote,
} from '../services/maildir/remote.js';
import type { DoveadmConfig } from '../types/index.js';
import type { FetchedSource, FetchedSourceMeta } from './cross-account-mover.js';
import DoveadmTransportError from './doveadm-errors.js';
import { ERROR_KIND, MoveError, WARNING_KIND } from './error-kinds.js';
import type { DeliverItemResult } from './mailbox-delivery.js';

export { default as DoveadmTransportError } from './doveadm-errors.js';

/** The closed list of doveadm subcommands this module may run. */
export const DOVEADM_SUBCOMMANDS = ['fetch', 'search', 'copy', 'flags', 'mailbox'] as const;
export type DoveadmSubcommand = (typeof DOVEADM_SUBCOMMANDS)[number];

/** Same 1 MiB cap as the maildir remote runner. */
export const DOVEADM_MAX_OUTPUT_BYTES = 1024 * 1024;

const SSH_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/;
const DOVEADM_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;
const MESSAGE_ID_RE = /^<[^<>\s]{1,995}>$/;
const MESSAGE_ID_EXTRACT_RE = /<[^<>\s]{1,995}>/;
/**
 * Dovecot message GUIDs vary by backend/hostname: pure hex on some, and the
 * maildir filename form on others (`<time>.M<usec>P<pid>.<hostname>,S=..,W=..`,
 * where the hostname can be `mail`, `wgs-mail01`, `mail.example.com`, or a
 * Postfix-style `V...` token). The value is only ever passed as a quoted,
 * `--`-guarded search argument, so the safe rule is a conservative character
 * set: no leading `-`, no whitespace/control/quote characters.
 */
const GUID_RE = /^[A-Za-z0-9][A-Za-z0-9._,=:+-]{0,254}$/;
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

export function isUsableDoveadmGuid(guid: string | null | undefined): guid is string {
  return typeof guid === 'string' && GUID_RE.test(guid);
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
  // Only `-u` is a legitimate option in any shape this module builds. A
  // mailbox/user value starting with "-" must never reach doveadm as an option.
  args.forEach((arg) => {
    if (arg.startsWith('-') && arg !== '-u' && arg !== '--') {
      throw new MaildirRemoteError(
        `Refusing to pass the option-like argument "${arg}" to doveadm.`,
        'unsafe_argument',
      );
    }
  });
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
    if (arg === 'guid') {
      const value = args[index + 1];
      if (value === undefined || !isUsableDoveadmGuid(value)) {
        throw new MaildirRemoteError(
          'Refusing to pass an invalid message GUID to doveadm.',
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

/** Pull the GUID line out of `doveadm fetch 'guid hdr.message-id'` output. */
export function extractDoveadmGuid(stdout: Buffer | string): string | null {
  const text = typeof stdout === 'string' ? stdout : stdout.toString('utf-8');
  const match = /(?:^|\n)guid:[ \t]*([^\r\n]+)/.exec(text);
  return match ? match[1].trim() : null;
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

/** Redact a configured identity-file path from any ssh/doveadm diagnostic. */
function redactIdentity(text: string, identityFile: string | undefined): string {
  if (!identityFile) {
    return text;
  }
  return text.split(identityFile).join('[identity-file]');
}

function toMoveError(err: unknown, context: string, config: DoveadmConfig): MoveError {
  if (err instanceof MoveError) {
    return err;
  }
  if (err instanceof MaildirRemoteError) {
    const message = redactIdentity(err.message, config.identityFile);
    if (err.kind === 'sudo_denied') {
      return new MoveError(ERROR_KIND.SUDO_DENIED, message);
    }
    if (err.kind === 'ssh_failed') {
      return new MoveError(ERROR_KIND.SSH_FAILED, message);
    }
    return new MoveError(ERROR_KIND.CONNECTION_ERROR, message);
  }
  return new MoveError(
    ERROR_KIND.CONNECTION_ERROR,
    `${context} failed: ${redactIdentity(
      err instanceof Error ? err.message : String(err),
      config.identityFile,
    )}`,
  );
}

const SUDO_DENIAL_RE =
  /a password is required|is not allowed to execute|not in the sudoers|a terminal is required/i;

/** A real sudo refusal, not a harmless warning (e.g. "unable to resolve host"). */
function isSudoDenial(result: RemoteRunResult): boolean {
  return (
    result.exitCode !== 0 && /^\s*sudo: /m.test(result.stderr) && SUDO_DENIAL_RE.test(result.stderr)
  );
}

/** Call-level transport failures. Item-level non-zero exits return normally. */
export function assertDoveadmTransport(
  result: RemoteRunResult,
  context: string,
  doveadmPath: string,
  identityFile?: string,
): void {
  const stderr = redactIdentity(result.stderr, identityFile);
  if (isSudoDenial(result)) {
    throw new DoveadmTransportError(
      ERROR_KIND.SUDO_DENIED,
      `${context}: the mail server refused sudo (${firstLine(stderr)}). ` +
        `Add this sudoers rule: itdept ALL=(root) NOPASSWD: ${doveadmPath}`,
    );
  }
  if (result.timedOut) {
    throw new DoveadmTransportError(ERROR_KIND.CONNECTION_ERROR, `${context} timed out`);
  }
  if (result.truncated) {
    throw new DoveadmTransportError(
      ERROR_KIND.CONNECTION_ERROR,
      `${context} produced more than ${String(DOVEADM_MAX_OUTPUT_BYTES)} bytes; refusing a partial result`,
    );
  }
  if (result.exitCode === null) {
    throw new DoveadmTransportError(
      ERROR_KIND.CONNECTION_ERROR,
      `${context} ended without an exit status`,
    );
  }
  if (result.exitCode === 255) {
    throw new DoveadmTransportError(
      ERROR_KIND.SSH_FAILED,
      `SSH to the mail server failed: ${firstLine(stderr) || 'exit 255'}`,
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
    const mapped = toMoveError(err, `doveadm ${subcommand}`, config);
    throw new DoveadmTransportError(mapped.kind, mapped.message);
  }
  assertDoveadmTransport(result, `doveadm ${subcommand}`, config.doveadmPath, config.identityFile);
  return result;
}

/**
 * In-process mutex keyed by (destination address, destination mailbox). Two
 * concurrent `deliver()` calls must not both miss dedup and copy, then race to
 * flag the same UID. The map is process-wide on purpose: separate deliverer
 * instances can share a destination.
 */
const destinationLocks = new Map<string, Promise<void>>();

export function destinationLockKey(destAddress: string, destMailbox: string): string {
  return `${destAddress.trim().toLowerCase()}\u0000${canonicalMailboxName(destMailbox)}`;
}

export async function withDestinationLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = destinationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(async () => gate);
  destinationLocks.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    tail
      .finally(() => {
        if (destinationLocks.get(key) === tail) {
          destinationLocks.delete(key);
        }
      })
      .catch(() => undefined);
  }
}

export interface DoveadmItem {
  uid: number;
  src: FetchedSource | FetchedSourceMeta | null;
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
  /** Called once per item as it reaches its audit point. */
  onResult?: (result: DeliverItemResult) => Promise<void>;
}

export interface DoveadmBatchOutcome {
  results: DeliverItemResult[];
  /** Call-level failure that stopped the batch, if any. */
  error: MoveError | null;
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

function notAttempted(item: DoveadmItem): DeliverItemResult {
  return itemFailed(
    item,
    ERROR_KIND.NOT_ATTEMPTED,
    'not attempted: an earlier transport failure aborted the batch',
  );
}

function destUserMissing(destAddress: string): MoveError {
  return new MoveError(
    ERROR_KIND.DEST_USER_NOT_FOUND,
    `destination user "${destAddress}" does not exist on the mail server`,
  );
}

function searchArgs(destAddress: string, destMailbox: string, messageId: string): string[] {
  return ['-u', destAddress, '--', 'mailbox', destMailbox, 'header', 'Message-ID', messageId];
}

function fetchMessageIdArgs(user: string, mailbox: string, uid: number): string[] {
  return ['-u', user, '--', 'hdr.message-id', 'mailbox', mailbox, 'uid', String(uid)];
}

function fetchGuidArgs(user: string, mailbox: string, uid: number): string[] {
  return ['-u', user, '--', 'guid hdr.message-id', 'mailbox', mailbox, 'uid', String(uid)];
}

/** The destination mailbox must exist before anything is copied. */
async function checkDestMailbox(params: DoveadmDeliveryParams): Promise<void> {
  const result = await runDoveadm(
    params.runner,
    params.config,
    'mailbox',
    ['status', '-u', params.destAddress, '--', 'messages', params.destMailbox],
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(result)) {
    throw destUserMissing(params.destAddress);
  }
  if (result.exitCode !== 0) {
    const stderr = redactIdentity(result.stderr, params.config.identityFile);
    throw new MoveError(
      ERROR_KIND.DEST_MAILBOX_NOT_FOUND,
      `destination mailbox "${params.destMailbox}" is not accessible: ${firstLine(stderr) || `exit ${String(result.exitCode)}`}`,
    );
  }
}

/**
 * F5: HEADER search is a case-insensitive substring match, so every candidate
 * UID is fetched and its Message-ID compared exactly. Only exact matches count.
 */
async function exactDestinationUids(
  params: DoveadmDeliveryParams,
  messageId: string,
): Promise<number[]> {
  const search = await runDoveadm(
    params.runner,
    params.config,
    'search',
    searchArgs(params.destAddress, params.destMailbox, messageId),
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(search)) {
    throw destUserMissing(params.destAddress);
  }
  if (search.exitCode !== 0) {
    const stderr = redactIdentity(search.stderr, params.config.identityFile);
    throw new MoveError(
      ERROR_KIND.DOVEADM_FAILED,
      `doveadm search in "${params.destMailbox}" failed: ${firstLine(stderr) || `exit ${String(search.exitCode)}`}`,
    );
  }

  const candidates = parseDoveadmUids(search.stdout);
  return candidates.reduce<Promise<number[]>>(async (accP, uid) => {
    const acc = await accP;
    let fetched: RemoteRunResult;
    try {
      fetched = await runDoveadm(
        params.runner,
        params.config,
        'fetch',
        fetchMessageIdArgs(params.destAddress, params.destMailbox, uid),
        params.timeoutMs,
      );
    } catch (err) {
      if (err instanceof MoveError && err.kind === ERROR_KIND.DEST_USER_NOT_FOUND) {
        throw err;
      }
      // A candidate we cannot read is not proof of "no duplicate": fail closed.
      throw new MoveError(
        ERROR_KIND.DEDUP_INCONCLUSIVE,
        `could not verify destination candidate uid ${uid}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (isUnknownDoveadmUser(fetched)) {
      throw destUserMissing(params.destAddress);
    }
    if (fetched.exitCode !== 0) {
      const stderr = redactIdentity(fetched.stderr, params.config.identityFile);
      throw new MoveError(
        ERROR_KIND.DEDUP_INCONCLUSIVE,
        `could not verify destination candidate uid ${uid}: ${firstLine(stderr) || `exit ${String(fetched.exitCode)}`}`,
      );
    }
    const candidateId = extractDoveadmMessageId(fetched.stdout);
    if (candidateId === null) {
      // Exit 0 with no row means the candidate disappeared.
      return acc;
    }
    if (candidateId === messageId) {
      acc.push(uid);
    }
    return acc;
  }, Promise.resolve([]));
}

async function deliverOneDoveadm(
  params: DoveadmDeliveryParams,
  item: DoveadmItem,
): Promise<DeliverItemResult> {
  const { uid, src, error } = item;
  if (!src) {
    const failed = itemFailed(
      item,
      error?.kind ?? ERROR_KIND.SOURCE_NOT_FOUND,
      error?.message ?? 'source message could not be fetched',
    );
    await params.onResult?.(failed);
    return failed;
  }
  if (error) {
    const failed = itemFailed(item, error.kind, error.message);
    await params.onResult?.(failed);
    return failed;
  }
  if (!isUsableMessageId(src.messageId)) {
    const failed = itemFailed(
      item,
      ERROR_KIND.NO_MESSAGE_ID,
      `uid ${uid} has no usable Message-ID; doveadm cannot dedup or find the copy`,
    );
    await params.onResult?.(failed);
    return failed;
  }
  const { messageId } = src;

  // 1. Source check. Fetch the immutable Dovecot GUID together with the
  // Message-ID and verify the latter exactly. COPY is then bound to the GUID.
  const check = await runDoveadm(
    params.runner,
    params.config,
    'fetch',
    fetchGuidArgs(params.sourceUser, params.sourceMailbox, uid),
    params.timeoutMs,
  );
  if (isUnknownDoveadmUser(check) || check.exitCode !== 0) {
    const stderr = redactIdentity(check.stderr, params.config.identityFile);
    const failed = itemFailed(
      item,
      ERROR_KIND.SOURCE_MISMATCH,
      `doveadm fetch for uid ${uid} failed: ${firstLine(stderr) || `exit ${String(check.exitCode)}`}`,
    );
    await params.onResult?.(failed);
    return failed;
  }
  const remoteMessageId = extractDoveadmMessageId(check.stdout);
  if (remoteMessageId !== messageId) {
    const failed = itemFailed(
      item,
      ERROR_KIND.SOURCE_MISMATCH,
      `doveadm returned Message-ID ${remoteMessageId ?? '(none)'} but IMAP returned ${messageId}; ` +
        'check mailbox_delivery.doveadm.source_users for this account',
    );
    await params.onResult?.(failed);
    return failed;
  }
  const sourceGuid = extractDoveadmGuid(check.stdout);
  if (!isUsableDoveadmGuid(sourceGuid)) {
    const failed = itemFailed(
      item,
      ERROR_KIND.SOURCE_MISMATCH,
      `doveadm returned no usable GUID for uid ${uid}; refusing an unbound COPY`,
    );
    await params.onResult?.(failed);
    return failed;
  }

  // F4: serialize dedup -> copy -> discovery -> flags per destination.
  return withDestinationLock(
    destinationLockKey(params.destAddress, params.destMailbox),
    async () => {
      // 2. Exact dedup. Verification failures are inconclusive, never "no duplicate".
      let existing: number[];
      try {
        existing = await exactDestinationUids(params, messageId);
      } catch (err) {
        if (err instanceof MoveError && err.kind === ERROR_KIND.DEDUP_INCONCLUSIVE) {
          const failed = itemFailed(item, err.kind, err.message);
          await params.onResult?.(failed);
          return failed;
        }
        throw err;
      }
      if (existing.length > 0) {
        const duplicate = itemResult(
          item,
          params.confirm ? 'duplicate_skipped' : 'already_present',
          existing[0],
          [],
        );
        await params.onResult?.(duplicate);
        return duplicate;
      }
      if (!params.confirm) {
        const dry = itemResult(item, 'would_copy', null, []);
        await params.onResult?.(dry);
        return dry;
      }

      // 3. Copy bound to the verified GUID. A reused UID with replacement mail
      // cannot match this GUID, so the predicate copies nothing.
      let copy: RemoteRunResult;
      try {
        copy = await runDoveadm(
          params.runner,
          params.config,
          'copy',
          [
            '-u',
            params.destAddress,
            '--',
            params.destMailbox,
            'user',
            params.sourceUser,
            'mailbox',
            params.sourceMailbox,
            'uid',
            String(uid),
            'guid',
            sourceGuid,
          ],
          params.timeoutMs,
        );
      } catch (err) {
        if (err instanceof DoveadmTransportError && err.kind !== ERROR_KIND.SUDO_DENIED) {
          throw new MoveError(
            ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN,
            `COPY may have been sent but its outcome is unknown: ${err.message}`,
          );
        }
        throw err;
      }
      if (isUnknownDoveadmUser(copy)) {
        throw destUserMissing(params.destAddress);
      }
      if (copy.exitCode !== 0) {
        const stderr = redactIdentity(copy.stderr, params.config.identityFile);
        const failed = itemFailed(
          item,
          ERROR_KIND.APPEND_FAILED,
          `doveadm copy failed: ${firstLine(stderr) || `exit ${String(copy.exitCode)}`}`,
        );
        await params.onResult?.(failed);
        return failed;
      }

      // 3a. Re-read the source identity. This only explains a zero
      // destination diff; the decision itself comes from the destination.
      let sourceChanged = false;
      try {
        const recheck = await runDoveadm(
          params.runner,
          params.config,
          'fetch',
          fetchGuidArgs(params.sourceUser, params.sourceMailbox, uid),
          params.timeoutMs,
        );
        const recheckGuid = extractDoveadmGuid(recheck.stdout);
        const recheckMessageId = extractDoveadmMessageId(recheck.stdout);
        if (
          isUnknownDoveadmUser(recheck) ||
          recheck.exitCode !== 0 ||
          recheckGuid !== sourceGuid ||
          recheckMessageId !== messageId
        ) {
          sourceChanged = true;
        }
      } catch {
        // A failed re-check is "unknown", not "changed"; only a completed
        // re-check that differs explains a zero destination diff.
        sourceChanged = false;
      }

      // 3b. Decide from the destination: exact UIDs after minus before.
      let after: number[];
      try {
        after = await exactDestinationUids(params, messageId);
      } catch (err) {
        const mapped =
          err instanceof MoveError ? err : toMoveError(err, 'doveadm search', params.config);
        throw new MoveError(
          ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN,
          `COPY was acknowledged but the destination outcome could not be determined: ${mapped.message}`,
        );
      }
      const added = after.filter((candidate) => !existing.includes(candidate));

      if (added.length === 0) {
        const failed = itemFailed(
          item,
          sourceChanged ? ERROR_KIND.SOURCE_CHANGED : ERROR_KIND.COPY_SELECTED_NOTHING,
          sourceChanged
            ? `source message changed during COPY (guid ${sourceGuid}); no new destination copy was found`
            : 'COPY exited 0 but no new exact destination UID appeared; the source identity is unchanged',
        );
        await params.onResult?.(failed);
        return failed;
      }

      const ambiguous = added.length > 1;
      const provisional = itemResult(
        item,
        'copied',
        ambiguous ? null : added[0],
        ambiguous
          ? [
              {
                kind: WARNING_KIND.DEST_UID_AMBIGUOUS,
                message:
                  `post-copy search found ${String(added.length)} new exact matches; ` +
                  'refusing to change flags on an ambiguous UID',
              },
            ]
          : [],
      );

      // Audit after the destination decision. Transport loss before this point
      // is delivery_outcome_unknown; after it, the item is genuinely copied.
      await params.onResult?.(provisional);
      if (ambiguous) {
        return provisional;
      }
      const destUid = added[0];

      // 6. Unread flags only when the UID is unambiguous.
      if (destUid !== null) {
        const flagsToRemove: string[] = [];
        if (params.markUnread) {
          flagsToRemove.push('\\Seen');
        }
        if (src.flags.some((flag) => flag.toLowerCase() === '\\deleted')) {
          flagsToRemove.push('\\Deleted');
        }
        await flagsToRemove.reduce<Promise<void>>(async (accP, flag) => {
          await accP;
          try {
            const flagResult = await runDoveadm(
              params.runner,
              params.config,
              'flags',
              [
                'remove',
                '-u',
                params.destAddress,
                '--',
                flag,
                'mailbox',
                params.destMailbox,
                'uid',
                String(destUid),
              ],
              params.timeoutMs,
            );
            if (flagResult.exitCode !== 0) {
              const stderr = redactIdentity(flagResult.stderr, params.config.identityFile);
              provisional.warnings.push({
                kind: WARNING_KIND.UNREAD_FLAG_FAILED,
                message: `doveadm flags remove ${flag} failed: ${firstLine(stderr) || `exit ${String(flagResult.exitCode)}`}`,
              });
            }
          } catch (err) {
            const mapped =
              err instanceof MoveError ? err : toMoveError(err, 'doveadm flags', params.config);
            provisional.warnings.push({
              kind: WARNING_KIND.UNREAD_FLAG_FAILED,
              message: `doveadm flags remove ${flag} failed: ${mapped.message}`,
            });
          }
        }, Promise.resolve());
      }

      return provisional;
    },
  );
}

/**
 * Destination preflight + the sequential per-message doveadm loop.
 * Call-level failures before a copy are returned as `error` plus the results
 * gathered so far; every remaining item is `not_attempted`. Once a copy has
 * landed, later failures are item warnings and the item stays `copied`.
 */
export async function deliverWithDoveadm(
  params: DoveadmDeliveryParams,
): Promise<DoveadmBatchOutcome> {
  await checkDestMailbox(params);
  let callError: MoveError | null = null;
  const results = await params.items.reduce<Promise<DeliverItemResult[]>>(async (accP, item) => {
    const acc = await accP;
    if (callError) {
      const failed = notAttempted(item);
      await params.onResult?.(failed);
      acc.push(failed);
      return acc;
    }
    try {
      acc.push(await deliverOneDoveadm(params, item));
    } catch (err) {
      callError =
        err instanceof MoveError ? err : toMoveError(err, 'doveadm delivery', params.config);
      const failed =
        callError.kind === ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN
          ? itemFailed(item, callError.kind, callError.message)
          : notAttempted(item);
      await params.onResult?.(failed);
      acc.push(failed);
    }
    return acc;
  }, Promise.resolve<DeliverItemResult[]>([]));
  return { results, error: callError };
}
