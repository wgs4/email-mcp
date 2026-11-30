/**
 * MailboxDeliverer — `deliver_copy_to_mailbox`.
 *
 * Copies one or more messages from a configured account into ANY mailbox on
 * the same Dovecot server. Two methods, selected per call:
 *
 *   - doveadm over SSH (PRIMARY, doveadm-delivery.ts): Dovecot performs a
 *     server-side copy; raw bytes, flags and INTERNALDATE are kept and no
 *     target-user password exists to leak.
 *   - master-user IMAP login (OPTIONAL): log in as
 *     "<destAddress><separator><master username>" and APPEND the raw RFC822.
 *
 * Both share the read-only IMAP source FETCH and the per-message result shape.
 *
 * Safety posture:
 *  - The source is opened read-only and never written to.
 *  - The master client is ephemeral, created per call, never cached, and is
 *    always logged out (or closed) in `finally`.
 *  - A missing destination mailbox is an error. We never create mailboxes in
 *    another user's account.
 *  - `confirm = false` is a DRY RUN: it still logs in as the master user and
 *    runs the Message-ID SEARCH so it proves the whole path works, but it never
 *    APPENDs.
 *  - The master password is never stored in config, never logged, and every
 *    returned error string passes through redactSecrets().
 *
 * `deliver()` never throws. Every failure — including validation and login —
 * is reported in the DeliverResult.
 */

import fs from 'node:fs/promises';

import type { ImapFlow, ImapFlowOptions } from 'imapflow';
import { ImapFlow as ImapFlowClient } from 'imapflow';

import type ConnectionManager from '../connections/manager.js';
import { redactSecrets } from '../connections/manager.js';
import audit from '../safety/audit.js';
import { canonicalMailboxName, sanitizeMailboxName } from '../safety/validation.js';
import type { SearchParams } from '../services/search-criteria.js';
import { buildSearchCriteria } from '../services/search-criteria.js';
import type {
  AccountConfig,
  DeliveryMethod,
  MailboxDeliveryConfig,
  MasterUserConfig,
} from '../types/index.js';
import isPrivateOrLoopbackHost from '../utils/host.js';
import type { FetchedSource, FetchedSourceMeta } from './cross-account-mover.js';
import { fetchSourceMessage, fetchSourceMetadata } from './cross-account-mover.js';
import type { DoveadmRunner } from './doveadm-delivery.js';
import {
  deliverWithDoveadm,
  destinationLockKey,
  SshDoveadmRunner,
  withDestinationLock,
} from './doveadm-delivery.js';
import type { ErrorKind, MoveWarning } from './error-kinds.js';
import { ERROR_KIND, MoveError, WARNING_KIND } from './error-kinds.js';

export type { DoveadmRunner, DoveadmSubcommand } from './doveadm-delivery.js';

export interface DeliverSearch {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  since?: string;
  before?: string;
  on?: string;
}

export interface DeliverArgs {
  sourceAccount: string;
  /** Already defaulted to 'INBOX' by the tool. */
  sourceMailbox: string;
  emailIds?: string[];
  search?: DeliverSearch;
  destAddress: string;
  /** Default 'INBOX'. */
  destMailbox: string;
  /** Default true: append with no \Seen. */
  markUnread: boolean;
  /** Default false = dry run. */
  confirm: boolean;
}

export type DeliverStatus =
  | 'would_copy'
  | 'already_present'
  | 'copied'
  | 'duplicate_skipped'
  | 'failed';

export interface DeliverItemResult {
  source_uid: number;
  message_id: string | null;
  date: string | null;
  from: string | null;
  subject: string | null;
  size_bytes: number | null;
  status: DeliverStatus;
  dest_uid: number | null;
  error_kind: string | null;
  error_message: string | null;
  warnings: { kind: string; message: string }[];
}

export interface DeliverResult {
  /** False when the call failed or any item failed. */
  success: boolean;
  dry_run: boolean;
  /** Call-level failure (validation, login, missing mailbox, too many). */
  error_kind: string | null;
  error_message: string | null;
  source_account: string;
  source_mailbox: string;
  dest_address: string;
  dest_mailbox: string;
  mark_unread: boolean;
  results: DeliverItemResult[];
}

/** `local@domain` — mirrors MaildirConfigSchema's MAILBOX_ADDR_RE. */
const DEST_ADDRESS_RE = /^[a-z0-9._+-]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const NONEXISTENT_RE = /NONEXISTENT|does not exist|doesn't exist|no such mailbox|not found/i;
const CONNECTION_ERROR_RE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EPIPE|socket|network/i;

function errorText(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  // imapflow's IMAP-level failures carry the useful server text on
  // `responseText` and only "Command failed" in `message`; without this the
  // Dovecot `NO [NONEXISTENT]` answer is indistinguishable from a broken
  // connection. Keep both so classification and the returned message are
  // accurate.
  const { responseText, serverResponseCode } = err as Error & {
    responseText?: unknown;
    serverResponseCode?: unknown;
  };
  if (
    typeof responseText === 'string' &&
    responseText.length > 0 &&
    !err.message.includes(responseText)
  ) {
    return `${err.message}: ${responseText}`;
  }
  if (typeof serverResponseCode === 'string' && serverResponseCode.length > 0) {
    return `${err.message}: [${serverResponseCode}]`;
  }
  return err.message;
}

function redact(message: string, password: string | undefined): string {
  return password ? redactSecrets(message, [password]) : message;
}

/** Same mapping the cross-account mover uses, minus the mover-only fallbacks. */
function classifyImapError(err: unknown, fallback: ErrorKind): MoveError {
  if (err instanceof MoveError) {
    return err;
  }
  const msg = errorText(err);
  if (/quota|OVERQUOTA/i.test(msg)) {
    return new MoveError(ERROR_KIND.QUOTA_EXCEEDED, `destination over quota: ${msg}`);
  }
  if (/connection|ECONNRESET|ETIMEDOUT|socket|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    return new MoveError(ERROR_KIND.CONNECTION_ERROR, msg);
  }
  return new MoveError(fallback, msg);
}

/**
 * `destination@domain` is checked against the EXACT allowlist. A subdomain is
 * deliberately not covered by its parent: the allowlist says which mailboxes a
 * master credential may reach, and `x.wgsusa.com` is a different mail system.
 */
export function validateDestAddress(
  address: string,
  allowedDomains: string[],
): { ok: true; address: string } | { ok: false; kind: string; message: string } {
  const normalized = address.trim().toLowerCase();
  if (normalized.startsWith('-')) {
    return {
      ok: false,
      kind: ERROR_KIND.DEST_ADDRESS_INVALID,
      message: `destAddress "${address}" must not start with "-"`,
    };
  }
  if (!DEST_ADDRESS_RE.test(normalized)) {
    return {
      ok: false,
      kind: ERROR_KIND.DEST_ADDRESS_INVALID,
      message: `destAddress "${address}" is not a valid local@domain address`,
    };
  }
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
  const allowed = allowedDomains.map((d) => d.toLowerCase());
  if (!allowed.includes(domain)) {
    return {
      ok: false,
      kind: ERROR_KIND.DEST_DOMAIN_NOT_ALLOWED,
      message: `destAddress domain "${domain}" is not in mailbox_delivery.allowed_domains (${allowed.join(', ') || 'empty'})`,
    };
  }
  return { ok: true, address: normalized };
}

/**
 * Flags that must not travel with a delivered copy. `\Recent` is server-owned
 * and `\Deleted` would make the copy invisible/expungeable. `markUnread` drops
 * `\Seen` so the recipient sees a new message; custom keywords are kept.
 */
export function filterFlags(flags: string[], markUnread: boolean): string[] {
  return flags.filter((flag) => {
    const lower = flag.toLowerCase();
    if (lower === '\\recent' || lower === '\\deleted') {
      return false;
    }
    if (markUnread && lower === '\\seen') {
      return false;
    }
    return true;
  });
}

/** The Dovecot master-user login string: `<user><separator><masteruser>`. */
export function buildMasterLoginUser(
  destAddress: string,
  separator: string,
  masterUser: string,
): string {
  return `${destAddress}${separator}${masterUser}`;
}

/**
 * Resolve the master password at call time. The environment wins; otherwise the
 * password file's first line (trimmed) is used. The password is never stored on
 * AppConfig and this function's errors never include it.
 *
 * The file mode is enforced like ssh does: any group/other bit is refused, so a
 * world-readable file holding a credential that can read every mailbox fails
 * loudly instead of being silently used.
 */
export async function resolveMasterPassword(
  config: MasterUserConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const fromEnv = env.EMAIL_MCP_MASTER_PASSWORD;
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return fromEnv;
  }

  if (!config.passwordFile) {
    throw new MoveError(
      ERROR_KIND.MASTER_PASSWORD_MISSING,
      'master user password is not configured: set EMAIL_MCP_MASTER_PASSWORD or mailbox_delivery.master_user.password_file',
    );
  }

  const file = config.passwordFile;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(file);
  } catch {
    throw new MoveError(
      ERROR_KIND.MASTER_PASSWORD_MISSING,
      `master password file "${file}" does not exist or is not readable`,
    );
  }
  // Low 9 bits are the permission bits; arithmetic instead of bitwise ops to
  // keep the repo's no-bitwise lint rule happy. perm % 0o100 is exactly the
  // group+other triad: non-zero iff either triad grants any access.
  const permissions = stat.mode % 0o1000;
  if (permissions % 0o100 !== 0) {
    const mode = permissions.toString(8).padStart(3, '0');
    throw new MoveError(
      ERROR_KIND.MASTER_PASSWORD_FILE_INSECURE,
      `master password file "${file}" has mode ${mode}; group/other access is refused (run: chmod 600 "${file}")`,
    );
  }

  let content: string;
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch {
    throw new MoveError(
      ERROR_KIND.MASTER_PASSWORD_MISSING,
      `master password file "${file}" could not be read`,
    );
  }
  const password = content.split(/\r?\n/, 1)[0].trim();
  if (password.length === 0) {
    throw new MoveError(
      ERROR_KIND.MASTER_PASSWORD_MISSING,
      `master password file "${file}" is empty`,
    );
  }
  return password;
}

interface FetchedItem {
  uid: number;
  src: FetchedSource | FetchedSourceMeta | null;
  error: MoveError | null;
}

interface ResolvedUids {
  uids: number[];
  invalid: DeliverItemResult[];
  /** UIDVALIDITY captured with the UID list; 0n when no UIDs were resolved. */
  uidValidity: bigint;
}

function failedItem(
  uid: number | null,
  kind: string,
  message: string,
  src?: FetchedSourceMeta,
): DeliverItemResult {
  return {
    // 0 is the sentinel for "the caller's email_id never parsed into a UID".
    source_uid: uid ?? 0,
    message_id: src?.messageId ?? null,
    date: src?.internalDate ? src.internalDate.toISOString() : null,
    from: src?.from ?? null,
    subject: src?.subject ?? null,
    size_bytes: src?.sizeBytes ?? null,
    status: 'failed',
    dest_uid: null,
    error_kind: kind,
    error_message: message,
    warnings: [],
  };
}

function notAttemptedItem(item: FetchedItem): DeliverItemResult {
  return {
    source_uid: item.uid,
    message_id: item.src?.messageId ?? null,
    date: item.src?.internalDate ? item.src.internalDate.toISOString() : null,
    from: item.src?.from ?? null,
    subject: item.src?.subject ?? null,
    size_bytes: item.src?.sizeBytes ?? null,
    status: 'failed',
    dest_uid: null,
    error_kind: ERROR_KIND.NOT_ATTEMPTED,
    error_message: 'not attempted: an earlier transport failure aborted the batch',
    warnings: [],
  };
}

/**
 * F5: IMAP HEADER search is a case-insensitive substring match, so each
 * candidate is FETCHed and its envelope Message-ID compared exactly.
 */
async function exactImapUids(
  client: ImapFlow,
  candidates: number[],
  messageId: string,
): Promise<number[]> {
  return candidates.reduce<Promise<number[]>>(async (accP, uid) => {
    const acc = await accP;
    let msg: Awaited<ReturnType<ImapFlow['fetchOne']>>;
    try {
      msg = await client.fetchOne(String(uid), { uid: true, envelope: true }, { uid: true });
    } catch (err) {
      // Fail closed: an unreadable candidate is not proof of "no duplicate".
      throw new MoveError(
        ERROR_KIND.DEDUP_INCONCLUSIVE,
        `could not verify destination candidate uid ${uid}: ${errorText(err)}`,
      );
    }
    if (!msg) {
      // The candidate disappeared between SEARCH and FETCH.
      return acc;
    }
    const candidateId = msg.envelope?.messageId;
    if (typeof candidateId !== 'string' || candidateId.length === 0) {
      throw new MoveError(
        ERROR_KIND.DEDUP_INCONCLUSIVE,
        `destination candidate uid ${uid} has no readable Message-ID`,
      );
    }
    if (candidateId === messageId) {
      acc.push(uid);
    }
    return acc;
  }, Promise.resolve([]));
}

/** Empty/wildcard mailbox names and names starting with `-` are refused. */
function sanitizeDeliveryMailbox(
  name: string,
  invalidKind: string,
): { ok: true; name: string } | { ok: false; kind: string; message: string } {
  let cleaned: string;
  try {
    cleaned = sanitizeMailboxName(name);
  } catch (err) {
    return { ok: false, kind: invalidKind, message: `invalid mailbox: ${errorText(err)}` };
  }
  if (cleaned.startsWith('-')) {
    return {
      ok: false,
      kind: invalidKind,
      message: `mailbox "${cleaned}" must not start with "-"`,
    };
  }
  return { ok: true, name: canonicalMailboxName(cleaned) };
}

/** One audit line per message on a real write. Never subject/body/password. */
async function auditWrite(
  args: DeliverArgs,
  destMailbox: string,
  item: DeliverItemResult,
  password: string | undefined,
): Promise<void> {
  try {
    await audit.log(
      'deliver_copy_to_mailbox',
      args.sourceAccount,
      {
        source_mailbox: args.sourceMailbox,
        source_uid: item.source_uid,
        message_id: item.message_id,
        dest_address: args.destAddress,
        dest_mailbox: destMailbox,
        status: item.status,
        dest_uid: item.dest_uid,
      },
      item.status === 'failed' ? 'error' : 'ok',
      item.error_message ?? undefined,
    );
  } catch (err) {
    item.warnings.push({
      kind: WARNING_KIND.AUDIT_LOG_SKIPPED,
      message: `delivery was not audit-logged: ${redact(errorText(err), password)}`,
    });
  }
}

/**
 * A dry run writes no messages, so it audits one summary line. There is no
 * top-level warnings slot on DeliverResult, so a failure to write even that
 * line is surfaced once on the first item.
 */
async function auditDryRun(
  args: DeliverArgs,
  sourceMailbox: string,
  destMailbox: string,
  destAddress: string,
  results: DeliverItemResult[],
  password: string | undefined,
): Promise<void> {
  try {
    await audit.log(
      'deliver_copy_to_mailbox',
      args.sourceAccount,
      {
        source_mailbox: sourceMailbox,
        dest_address: destAddress,
        dest_mailbox: destMailbox,
        dry_run: true,
        count: results.length,
      },
      'ok',
    );
  } catch (err) {
    if (results.length > 0) {
      results[0].warnings.push({
        kind: WARNING_KIND.AUDIT_LOG_SKIPPED,
        message: `dry-run audit log was not written: ${redact(errorText(err), password)}`,
      });
    }
  }
}

function loginError(err: unknown, password: string, loginUser: string): MoveError {
  const msg = redact(errorText(err), password);
  if (CONNECTION_ERROR_RE.test(msg)) {
    return new MoveError(ERROR_KIND.CONNECTION_ERROR, `master login connection failed: ${msg}`);
  }
  return new MoveError(
    ERROR_KIND.MASTER_LOGIN_FAILED,
    `master login as "${loginUser}" failed: ${msg}`,
  );
}

function destLockError(err: unknown, destMailbox: string, password: string): MoveError {
  const msg = redact(errorText(err), password);
  // imapflow's mailbox-open failure carries the useful signal in three places:
  // `responseText` ("Mailbox doesn't exist: ..."), `serverResponseCode`
  // (NONEXISTENT) and, for some versions, a boolean `mailboxMissing`. Any of
  // them is enough; relying on `message` alone loses all three ("Command
  // failed").
  const details = err as { mailboxMissing?: unknown; serverResponseCode?: unknown };
  const missing =
    details.mailboxMissing === true ||
    (typeof details.serverResponseCode === 'string' &&
      details.serverResponseCode.toUpperCase() === 'NONEXISTENT') ||
    NONEXISTENT_RE.test(msg);
  if (missing) {
    return new MoveError(
      ERROR_KIND.DEST_MAILBOX_NOT_FOUND,
      `destination mailbox "${destMailbox}" does not exist; refusing to create it in another user's account`,
    );
  }
  return classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
}

/** Always end the ephemeral session: logout, falling back to close(). */
async function logoutAndClose(client: ImapFlow): Promise<void> {
  try {
    await client.logout();
  } catch {
    try {
      client.close();
    } catch {
      // Already closed — nothing left to release.
    }
  }
}

/** One source message → exact dedup, APPEND (unless dry run), audit. */
async function deliverOne(
  client: ImapFlow,
  args: DeliverArgs,
  destMailbox: string,
  item: FetchedItem,
  password: string,
): Promise<DeliverItemResult> {
  const { uid, src, error } = item;
  if (!src || error) {
    const failed = failedItem(
      uid,
      error?.kind ?? ERROR_KIND.SOURCE_NOT_FOUND,
      redact(error?.message ?? '', password),
      src ?? undefined,
    );
    // A real-write call audits every message it attempted, failed fetches too.
    if (args.confirm) {
      await auditWrite(args, destMailbox, failed, password);
    }
    return failed;
  }
  if (!('raw' in src) || !src.raw) {
    const failed = failedItem(
      uid,
      ERROR_KIND.SOURCE_NOT_FOUND,
      'raw source unavailable for the imap_master APPEND',
      src,
    );
    if (args.confirm) {
      await auditWrite(args, destMailbox, failed, password);
    }
    return failed;
  }
  const { raw } = src;

  const warnings: MoveWarning[] = [];
  const base = {
    source_uid: uid,
    message_id: src.messageId,
    date: src.internalDate ? src.internalDate.toISOString() : null,
    from: src.from,
    subject: src.subject,
    size_bytes: src.sizeBytes,
  };
  let status: DeliverStatus;
  let destUid: number | null = null;
  let errorKind: string | null = null;
  let errorMessage: string | null = null;

  try {
    const outcome = await withDestinationLock(
      destinationLockKey(args.destAddress, destMailbox),
      async () => {
        let dedupHit = false;
        if (src.messageId) {
          let found: number[] | false;
          try {
            found = await client.search({ header: { 'message-id': src.messageId } }, { uid: true });
          } catch (err) {
            throw classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
          }
          if (!Array.isArray(found)) {
            throw new MoveError(
              ERROR_KIND.CONNECTION_ERROR,
              `destination Message-ID SEARCH in ${destMailbox} did not complete`,
            );
          }
          const exact = await exactImapUids(client, found, src.messageId);
          if (exact.length > 0) {
            dedupHit = true;
            [destUid] = exact;
          }
        } else {
          warnings.push({
            kind: WARNING_KIND.NO_MESSAGE_ID,
            message: `uid ${uid} has no Message-ID; duplicate detection is impossible`,
          });
        }

        if (dedupHit) {
          return {
            status: (args.confirm ? 'duplicate_skipped' : 'already_present') as DeliverStatus,
            destUid,
          };
        }
        if (!args.confirm) {
          return { status: 'would_copy' as DeliverStatus, destUid: null };
        }

        const flags = filterFlags(src.flags, args.markUnread);
        let appended: Awaited<ReturnType<ImapFlow['append']>>;
        try {
          appended = await client.append(destMailbox, raw, flags, src.internalDate);
        } catch (err) {
          // APPEND may have reached the server before the transport died. The
          // outcome is unknown, not "not attempted".
          throw new MoveError(
            ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN,
            `APPEND may have been sent but its outcome is unknown: ${errorText(err)}`,
          );
        }
        if (!appended || typeof appended.uid !== 'number') {
          throw new MoveError(
            ERROR_KIND.APPEND_FAILED,
            `APPEND to ${destMailbox} failed or returned no UID`,
          );
        }
        return { status: 'copied' as DeliverStatus, destUid: appended.uid };
      },
    );
    status = outcome.status;
    destUid = outcome.destUid;
  } catch (err) {
    const mapped = classifyImapError(err, ERROR_KIND.APPEND_FAILED);
    if (mapped.kind === ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN) {
      throw mapped;
    }
    status = 'failed';
    errorKind = mapped.kind;
    errorMessage = redact(mapped.message, password);
  }

  const result: DeliverItemResult = {
    ...base,
    status,
    dest_uid: destUid,
    error_kind: errorKind,
    error_message: errorMessage,
    warnings,
  };

  if (args.confirm) {
    await auditWrite(args, destMailbox, result, password);
  }
  return result;
}

export class MailboxDeliverer {
  private readonly createClient: (opts: ImapFlowOptions) => ImapFlow;

  private readonly env: NodeJS.ProcessEnv;

  private readonly doveadmRunner: DoveadmRunner | undefined;

  private readonly sshExtraOptions: string[];

  constructor(
    private readonly connections: ConnectionManager,
    private readonly config: MailboxDeliveryConfig,
    deps?: {
      createClient?: (opts: ImapFlowOptions) => ImapFlow;
      env?: NodeJS.ProcessEnv;
      doveadmRunner?: DoveadmRunner;
      sshExtraOptions?: string[];
    },
  ) {
    this.createClient = deps?.createClient ?? ((opts) => new ImapFlowClient(opts));
    this.env = deps?.env ?? process.env;
    this.doveadmRunner = deps?.doveadmRunner;
    this.sshExtraOptions = deps?.sshExtraOptions ?? [];
  }

  async deliver(
    args: DeliverArgs & { method?: DeliveryMethod },
  ): Promise<DeliverResult & { method: DeliveryMethod }> {
    const method = args.method ?? this.config.defaultMethod;
    const { sourceAccount, markUnread, confirm } = args;
    const dryRun = !confirm;
    let { sourceMailbox, destMailbox, destAddress } = args;
    let password: string | undefined;
    let passwordError: MoveError | undefined;

    const failure = (
      kind: string,
      message: string,
    ): DeliverResult & { method: DeliveryMethod } => ({
      success: false,
      dry_run: dryRun,
      method,
      error_kind: kind,
      error_message: redact(message, password),
      source_account: sourceAccount,
      source_mailbox: sourceMailbox,
      dest_address: destAddress,
      dest_mailbox: destMailbox,
      mark_unread: markUnread,
      results: [],
    });

    const finish = (results: DeliverItemResult[]): DeliverResult & { method: DeliveryMethod } => ({
      success: !results.some((r) => r.status === 'failed'),
      dry_run: dryRun,
      method,
      error_kind: null,
      error_message: null,
      source_account: sourceAccount,
      source_mailbox: sourceMailbox,
      dest_address: destAddress,
      dest_mailbox: destMailbox,
      mark_unread: markUnread,
      results,
    });

    try {
      // 1. Pure validation first — no network, no password file read.
      const sourceChecked = sanitizeDeliveryMailbox(
        args.sourceMailbox,
        ERROR_KIND.SOURCE_MAILBOX_INVALID,
      );
      if (!sourceChecked.ok) {
        return failure(sourceChecked.kind, sourceChecked.message);
      }
      sourceMailbox = sourceChecked.name;

      const destChecked = sanitizeDeliveryMailbox(
        args.destMailbox,
        ERROR_KIND.DEST_MAILBOX_INVALID,
      );
      if (!destChecked.ok) {
        return failure(destChecked.kind, destChecked.message);
      }
      destMailbox = destChecked.name;

      const hasIds = Array.isArray(args.emailIds) && args.emailIds.length > 0;
      const hasSearch = args.search !== undefined;
      if (hasIds === hasSearch) {
        return failure(
          ERROR_KIND.NO_SELECTION,
          'provide exactly one of emailIds or search (neither or both were given)',
        );
      }

      if (!this.connections.getAccountNames().includes(sourceAccount)) {
        return failure(
          ERROR_KIND.SOURCE_NOT_FOUND,
          `source account "${sourceAccount}" not configured`,
        );
      }
      const account = this.connections.getAccount(sourceAccount);

      const dest = validateDestAddress(destAddress, this.config.allowedDomains);
      if (!dest.ok) {
        return failure(dest.kind, dest.message);
      }
      destAddress = dest.address;

      // 2. The chosen method must be enabled in [mailbox_delivery]. This is a
      // config/registration gate, not an IMAP capability.
      if (method === 'doveadm') {
        if (this.config.doveadm?.enabled !== true) {
          return failure(
            ERROR_KIND.METHOD_NOT_ENABLED,
            'method "doveadm" is not enabled in [mailbox_delivery.doveadm]',
          );
        }
      } else if (this.config.masterUser?.enabled !== true) {
        return failure(
          ERROR_KIND.METHOD_NOT_ENABLED,
          'method "imap_master" is not enabled in [mailbox_delivery.master_user]',
        );
      }

      // 3. The master password is only relevant to the optional imap_master
      // method. Resolve it early for redaction, but DEFER reporting a missing
      // or insecure password until we know there is something to copy.
      const masterConfig = this.config.masterUser;
      if (method === 'imap_master' && masterConfig) {
        try {
          password = await resolveMasterPassword(masterConfig, this.env);
        } catch (err) {
          if (err instanceof MoveError) {
            passwordError = err;
          } else {
            throw err;
          }
        }
      }

      // 4. Resolve the UID list together with the source mailbox's
      // UIDVALIDITY. UIDs mean nothing without the generation they belong to.
      const { uids, invalid, uidValidity } = await this.resolveUids(
        args,
        sourceAccount,
        sourceMailbox,
      );
      if (uids.length > this.config.maxMessages) {
        return failure(
          ERROR_KIND.TOO_MANY_MESSAGES,
          `${uids.length} messages resolved but mailbox_delivery.max_messages is ${this.config.maxMessages}; nothing was written`,
        );
      }
      if (uids.length === 0) {
        if (confirm && invalid.length > 0) {
          await invalid.reduce<Promise<void>>(async (accP, result) => {
            await accP;
            await auditWrite(args, destMailbox, result, password);
          }, Promise.resolve());
        }
        return finish(invalid);
      }

      if (method === 'imap_master') {
        if (passwordError) {
          throw passwordError;
        }
        if (password === undefined) {
          throw new MoveError(
            ERROR_KIND.MASTER_PASSWORD_MISSING,
            'master user password could not be resolved',
          );
        }
      }

      // 5. FETCH every source message read-only over IMAP, for both methods.
      // The doveadm path only needs metadata; the optional APPEND path needs
      // the raw bytes. One fetch failure does not stop the batch.
      const fetched = await uids.reduce<Promise<FetchedItem[]>>(async (accP, uid) => {
        const acc = await accP;
        try {
          const meta =
            method === 'doveadm'
              ? await fetchSourceMetadata(this.connections, sourceAccount, sourceMailbox, uid)
              : await fetchSourceMessage(this.connections, sourceAccount, sourceMailbox, uid);
          if (meta.uidValidity !== uidValidity) {
            acc.push({
              uid,
              src: meta,
              error: new MoveError(
                ERROR_KIND.SOURCE_CHANGED,
                `source mailbox UIDVALIDITY changed between UID resolution and FETCH ` +
                  `(${String(uidValidity)} -> ${String(meta.uidValidity)})`,
              ),
            });
          } else {
            acc.push({ uid, src: meta, error: null });
          }
        } catch (err) {
          acc.push({
            uid,
            src: null,
            error: classifyImapError(err, ERROR_KIND.SOURCE_NOT_FOUND),
          });
        }
        return acc;
      }, Promise.resolve([]));

      if (method === 'doveadm') {
        return await this.deliverDoveadm(
          args,
          account,
          fetched,
          invalid,
          sourceMailbox,
          destMailbox,
          destAddress,
        );
      }

      return await this.deliverImapMaster(
        args,
        account,
        fetched,
        invalid,
        sourceMailbox,
        destMailbox,
        destAddress,
        password,
      );
    } catch (err) {
      if (err instanceof MoveError) {
        return failure(err.kind, err.message);
      }
      return failure(
        ERROR_KIND.CONNECTION_ERROR,
        `deliver_copy_to_mailbox failed: ${errorText(err)}`,
      );
    }
  }

  /** Primary method: server-side doveadm copy over SSH. */
  private async deliverDoveadm(
    args: DeliverArgs,
    account: AccountConfig,
    fetched: FetchedItem[],
    invalid: DeliverItemResult[],
    sourceMailbox: string,
    destMailbox: string,
    destAddress: string,
  ): Promise<DeliverResult & { method: DeliveryMethod }> {
    const { doveadm } = this.config;
    if (!doveadm) {
      throw new MoveError(ERROR_KIND.METHOD_NOT_ENABLED, 'doveadm is not configured');
    }
    const runner =
      this.doveadmRunner ?? new SshDoveadmRunner(doveadm, { extraOptions: this.sshExtraOptions });
    const sourceUser = doveadm.sourceUsers[args.sourceAccount] ?? account.username;
    if (sourceUser.startsWith('-')) {
      throw new MoveError(
        ERROR_KIND.SOURCE_USER_INVALID,
        `source user "${sourceUser}" must not start with "-"`,
      );
    }

    const outcome = await deliverWithDoveadm({
      runner,
      config: doveadm,
      sourceUser,
      sourceMailbox,
      destAddress,
      destMailbox,
      markUnread: args.markUnread,
      confirm: args.confirm,
      timeoutMs: doveadm.commandTimeoutSeconds * 1000,
      items: fetched,
      // Audit each item as it reaches its audit point. A later transport
      // failure cannot erase copies that already landed.
      onResult: args.confirm
        ? async (result) => auditWrite(args, destMailbox, result, undefined)
        : undefined,
    });
    const all = [...invalid, ...outcome.results];

    if (args.confirm) {
      await invalid.reduce<Promise<void>>(async (accP, result) => {
        await accP;
        await auditWrite(args, destMailbox, result, undefined);
      }, Promise.resolve());
    } else if (all.length > 0) {
      await auditDryRun(args, sourceMailbox, destMailbox, destAddress, all, undefined);
    }

    return {
      success: outcome.error === null && !all.some((r) => r.status === 'failed'),
      dry_run: !args.confirm,
      method: 'doveadm',
      error_kind: outcome.error?.kind ?? null,
      error_message: outcome.error?.message ?? null,
      source_account: args.sourceAccount,
      source_mailbox: sourceMailbox,
      dest_address: destAddress,
      dest_mailbox: destMailbox,
      mark_unread: args.markUnread,
      results: all,
    };
  }

  /** Optional second method: Dovecot master-user IMAP login + APPEND. */
  private async deliverImapMaster(
    args: DeliverArgs,
    account: AccountConfig,
    fetched: FetchedItem[],
    invalid: DeliverItemResult[],
    sourceMailbox: string,
    destMailbox: string,
    destAddress: string,
    password: string | undefined,
  ): Promise<DeliverResult & { method: DeliveryMethod }> {
    const { masterUser } = this.config;
    if (!masterUser?.username || !password) {
      throw new MoveError(
        ERROR_KIND.METHOD_NOT_ENABLED,
        'imap_master is not configured, has no username, or has no password',
      );
    }
    if (masterUser.username.startsWith('-')) {
      throw new MoveError(
        ERROR_KIND.SOURCE_USER_INVALID,
        `master user "${masterUser.username}" must not start with "-"`,
      );
    }

    const server = masterUser.imap ?? account.imap;
    if (
      !server.tls &&
      !server.starttls &&
      (!masterUser.allowInsecureAuth || !isPrivateOrLoopbackHost(server.host))
    ) {
      throw new MoveError(
        ERROR_KIND.MASTER_INSECURE_TRANSPORT,
        'master-user login would run over plaintext IMAP; set starttls=true or tls=true ' +
          '(allow_insecure_auth is a loopback/private test opt-in only)',
      );
    }

    const loginUser = buildMasterLoginUser(destAddress, masterUser.separator, masterUser.username);
    const client = this.createClient({
      host: server.host,
      port: server.port,
      secure: server.tls,
      // doSTARTTLS makes STARTTLS mandatory: imapflow fails the connection
      // before LOGIN if the server does not offer it.
      ...(server.starttls && !server.tls ? { doSTARTTLS: true } : {}),
      tls: { rejectUnauthorized: server.verifySsl },
      auth: { user: loginUser, pass: password },
      logger: false,
    });
    // Attach before connect(): an unhandled 'error' event would crash the
    // process. The awaited command still surfaces the failure to us.
    client.on('error', () => {
      // Intentionally empty — errors are reported by the rejected command.
    });

    try {
      try {
        await client.connect();
      } catch (err) {
        throw loginError(err, password, loginUser);
      }

      let lock: { release: () => void } | undefined;
      try {
        try {
          lock = await client.getMailboxLock(destMailbox);
        } catch (err) {
          throw destLockError(err, destMailbox, password);
        }

        const batchError: { error: MoveError | null } = { error: null };
        const results = await fetched.reduce<Promise<DeliverItemResult[]>>(async (accP, item) => {
          const acc = await accP;
          if (batchError.error) {
            const skipped = notAttemptedItem(item);
            if (args.confirm) await auditWrite(args, destMailbox, skipped, password);
            acc.push(skipped);
            return acc;
          }
          try {
            acc.push(await deliverOne(client, args, destMailbox, item, password));
          } catch (err) {
            batchError.error =
              err instanceof MoveError ? err : classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
            const failed =
              batchError.error.kind === ERROR_KIND.DELIVERY_OUTCOME_UNKNOWN
                ? failedItem(
                    item.uid,
                    batchError.error.kind,
                    batchError.error.message,
                    item.src ?? undefined,
                  )
                : notAttemptedItem(item);
            if (args.confirm) await auditWrite(args, destMailbox, failed, password);
            acc.push(failed);
          }
          return acc;
        }, Promise.resolve([]));

        const all = [...invalid, ...results];

        if (args.confirm) {
          await invalid.reduce<Promise<void>>(async (accP, result) => {
            await accP;
            await auditWrite(args, destMailbox, result, password);
          }, Promise.resolve());
        } else if (all.length > 0) {
          await auditDryRun(args, sourceMailbox, destMailbox, destAddress, all, password);
        }

        return {
          success: batchError.error === null && !all.some((r) => r.status === 'failed'),
          dry_run: !args.confirm,
          method: 'imap_master',
          error_kind: batchError.error?.kind ?? null,
          error_message: batchError.error?.message ?? null,
          source_account: args.sourceAccount,
          source_mailbox: sourceMailbox,
          dest_address: destAddress,
          dest_mailbox: destMailbox,
          mark_unread: args.markUnread,
          results: all,
        };
      } finally {
        try {
          lock?.release();
        } catch {
          // The results are already built; a release failure must not erase them.
        }
      }
    } finally {
      await logoutAndClose(client);
    }
  }

  /** Direct UIDs, or one read-only UID SEARCH in the source mailbox. */
  private async resolveUids(
    args: DeliverArgs,
    sourceAccount: string,
    sourceMailbox: string,
  ): Promise<ResolvedUids> {
    if (args.search !== undefined) {
      const client = await this.connections.getImapClient(sourceAccount);
      let lock: { release: () => void } | undefined;
      try {
        lock = await client.getMailboxLock(sourceMailbox);
      } catch (err) {
        if (NONEXISTENT_RE.test(errorText(err))) {
          throw new MoveError(
            ERROR_KIND.SOURCE_NOT_FOUND,
            `source mailbox "${sourceMailbox}" does not exist`,
          );
        }
        throw classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
      }
      try {
        const uidValidity = client.mailbox ? client.mailbox.uidValidity : undefined;
        if (typeof uidValidity !== 'bigint') {
          throw new MoveError(
            ERROR_KIND.CONNECTION_ERROR,
            `source mailbox "${sourceMailbox}" did not report UIDVALIDITY`,
          );
        }
        const { criteria } = buildSearchCriteria(args.search as SearchParams, {
          isGmail: this.connections.getAccount(sourceAccount).imap.host === 'imap.gmail.com',
        });
        const found = await client.search(criteria, { uid: true });
        if (!Array.isArray(found)) {
          throw new MoveError(
            ERROR_KIND.CONNECTION_ERROR,
            `UID SEARCH in ${sourceMailbox} did not complete`,
          );
        }
        return { uids: found, invalid: [], uidValidity };
      } catch (err) {
        throw classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
      } finally {
        lock?.release();
      }
    }

    const uids: number[] = [];
    const invalid: DeliverItemResult[] = [];
    (args.emailIds ?? []).forEach((raw) => {
      const uid = Number.parseInt(raw, 10);
      if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(uid) || uid <= 0) {
        invalid.push(
          failedItem(
            null,
            ERROR_KIND.INVALID_EMAIL_ID,
            `email_id "${raw}" is not a positive integer`,
          ),
        );
        return;
      }
      uids.push(uid);
    });

    if (uids.length === 0) {
      return { uids, invalid, uidValidity: 0n };
    }

    // Direct UIDs still need the generation they came from. Opening the
    // mailbox is the only way to read UIDVALIDITY; the fetch pass re-checks it.
    const client = await this.connections.getImapClient(sourceAccount);
    let lock: { release: () => void } | undefined;
    try {
      lock = await client.getMailboxLock(sourceMailbox);
      const uidValidity = client.mailbox ? client.mailbox.uidValidity : undefined;
      if (typeof uidValidity !== 'bigint') {
        throw new MoveError(
          ERROR_KIND.CONNECTION_ERROR,
          `source mailbox "${sourceMailbox}" did not report UIDVALIDITY`,
        );
      }
      return { uids, invalid, uidValidity };
    } catch (err) {
      if (NONEXISTENT_RE.test(errorText(err))) {
        throw new MoveError(
          ERROR_KIND.SOURCE_NOT_FOUND,
          `source mailbox "${sourceMailbox}" does not exist`,
        );
      }
      throw classifyImapError(err, ERROR_KIND.CONNECTION_ERROR);
    } finally {
      lock?.release();
    }
  }
}
