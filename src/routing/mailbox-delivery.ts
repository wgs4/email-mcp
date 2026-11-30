/**
 * MailboxDeliverer — `deliver_copy_to_mailbox`.
 *
 * Copies one or more messages from a configured account into ANY mailbox on
 * the same Dovecot server through a master-user IMAP login:
 *
 *   auth.user = "<destAddress><separator><master username>"
 *
 * The session then acts as `<destAddress>` without ever needing that user's
 * password. Raw RFC822 is APPENDed byte-for-byte with the source INTERNALDATE,
 * so the copy looks natively delivered instead of forwarded.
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
import { sanitizeMailboxName } from '../safety/validation.js';
import type { SearchParams } from '../services/search-criteria.js';
import { buildSearchCriteria } from '../services/search-criteria.js';
import type { MasterUserConfig } from '../types/index.js';
import type { FetchedSource } from './cross-account-mover.js';
import { fetchSourceMessage } from './cross-account-mover.js';
import type { ErrorKind, MoveWarning } from './error-kinds.js';
import { ERROR_KIND, MoveError, WARNING_KIND } from './error-kinds.js';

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
  const { responseText } = err as Error & { responseText?: unknown };
  if (
    typeof responseText === 'string' &&
    responseText.length > 0 &&
    !err.message.includes(responseText)
  ) {
    return `${err.message}: ${responseText}`;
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
      message: `destAddress domain "${domain}" is not in master_user.allowed_domains (${allowed.join(', ') || 'empty'})`,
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
      'master user password is not configured: set EMAIL_MCP_MASTER_PASSWORD or master_user.password_file',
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
  src: FetchedSource | null;
  error: MoveError | null;
}

interface ResolvedUids {
  uids: number[];
  invalid: DeliverItemResult[];
}

function failedItem(
  uid: number | null,
  kind: string,
  message: string,
  src?: FetchedSource,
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

/** One audit line per message on a real write. Never subject/body/password. */
async function auditWrite(
  args: DeliverArgs,
  destMailbox: string,
  item: DeliverItemResult,
  password: string,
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
  password: string,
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
  if (NONEXISTENT_RE.test(msg)) {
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

/** One source message → dedup, APPEND (unless dry run), audit. */
async function deliverOne(
  client: ImapFlow,
  args: DeliverArgs,
  destMailbox: string,
  item: FetchedItem,
  password: string,
): Promise<DeliverItemResult> {
  const { uid, src, error } = item;
  if (!src) {
    const failed = failedItem(
      uid,
      error?.kind ?? ERROR_KIND.SOURCE_NOT_FOUND,
      redact(error?.message ?? '', password),
    );
    // A real-write call audits every message it attempted, failed fetches too.
    if (args.confirm) {
      await auditWrite(args, destMailbox, failed, password);
    }
    return failed;
  }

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
      if (found.length > 0) {
        dedupHit = true;
        [destUid] = found;
      }
    } else {
      warnings.push({
        kind: WARNING_KIND.NO_MESSAGE_ID,
        message: `uid ${uid} has no Message-ID; duplicate detection is impossible`,
      });
    }

    if (dedupHit) {
      status = args.confirm ? 'duplicate_skipped' : 'already_present';
    } else if (!args.confirm) {
      status = 'would_copy';
    } else {
      const flags = filterFlags(src.flags, args.markUnread);
      let appended: Awaited<ReturnType<ImapFlow['append']>>;
      try {
        appended = await client.append(destMailbox, src.raw, flags, src.internalDate);
      } catch (err) {
        throw classifyImapError(err, ERROR_KIND.APPEND_FAILED);
      }
      if (!appended || typeof appended.uid !== 'number') {
        throw new MoveError(
          ERROR_KIND.APPEND_FAILED,
          `APPEND to ${destMailbox} failed or returned no UID`,
        );
      }
      status = 'copied';
      destUid = appended.uid;
    }
  } catch (err) {
    const mapped = classifyImapError(err, ERROR_KIND.APPEND_FAILED);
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

  constructor(
    private readonly connections: ConnectionManager,
    private readonly config: MasterUserConfig,
    deps?: {
      createClient?: (opts: ImapFlowOptions) => ImapFlow;
      env?: NodeJS.ProcessEnv;
    },
  ) {
    this.createClient = deps?.createClient ?? ((opts) => new ImapFlowClient(opts));
    this.env = deps?.env ?? process.env;
  }

  async deliver(args: DeliverArgs): Promise<DeliverResult> {
    const { sourceAccount, markUnread, confirm } = args;
    const dryRun = !confirm;
    let { sourceMailbox, destMailbox, destAddress } = args;
    let password: string | undefined;
    let passwordError: MoveError | undefined;

    const failure = (kind: string, message: string): DeliverResult => ({
      success: false,
      dry_run: dryRun,
      error_kind: kind,
      error_message: redact(message, password),
      source_account: sourceAccount,
      source_mailbox: sourceMailbox,
      dest_address: destAddress,
      dest_mailbox: destMailbox,
      mark_unread: markUnread,
      results: [],
    });

    try {
      // 1. Pure validation first — no network, no password file read.
      try {
        sourceMailbox = sanitizeMailboxName(args.sourceMailbox);
      } catch (err) {
        return failure(ERROR_KIND.SOURCE_NOT_FOUND, `invalid source mailbox: ${errorText(err)}`);
      }
      try {
        destMailbox = sanitizeMailboxName(args.destMailbox);
      } catch (err) {
        return failure(
          ERROR_KIND.DEST_MAILBOX_NOT_FOUND,
          `invalid destination mailbox: ${errorText(err)}`,
        );
      }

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

      // 2. Resolve the password early so every later error can be redacted
      // with the one secret this call owns — but DEFER reporting a missing or
      // insecure password until we know there is actually something to copy.
      // That keeps pure validation errors (too many, invalid id, no matches)
      // ahead of a password-setup error, exactly as the PRD orders them.
      try {
        password = await resolveMasterPassword(this.config, this.env);
      } catch (err) {
        if (err instanceof MoveError) {
          passwordError = err;
        } else {
          throw err;
        }
      }

      // 3. Resolve the UID list. Search mode reads the source mailbox only.
      const { uids, invalid } = await this.resolveUids(args, sourceAccount, sourceMailbox);
      if (uids.length > this.config.maxMessages) {
        return failure(
          ERROR_KIND.TOO_MANY_MESSAGES,
          `${uids.length} messages resolved but master_user.max_messages is ${this.config.maxMessages}; nothing was written`,
        );
      }
      if (uids.length === 0) {
        const anyFailed = invalid.length > 0;
        return {
          success: !anyFailed,
          dry_run: dryRun,
          error_kind: null,
          error_message: null,
          source_account: sourceAccount,
          source_mailbox: sourceMailbox,
          dest_address: destAddress,
          dest_mailbox: destMailbox,
          mark_unread: markUnread,
          results: invalid,
        };
      }

      if (passwordError) {
        throw passwordError;
      }
      if (password === undefined) {
        throw new MoveError(
          ERROR_KIND.MASTER_PASSWORD_MISSING,
          'master user password could not be resolved',
        );
      }
      const masterPassword = password;

      // 4. FETCH every source message read-only. One fetch failure does not
      // stop the batch; it becomes this item's failed result.
      const fetched = await uids.reduce<Promise<FetchedItem[]>>(async (accP, uid) => {
        const acc = await accP;
        try {
          acc.push({
            uid,
            src: await fetchSourceMessage(this.connections, sourceAccount, sourceMailbox, uid),
            error: null,
          });
        } catch (err) {
          acc.push({
            uid,
            src: null,
            error: classifyImapError(err, ERROR_KIND.SOURCE_NOT_FOUND),
          });
        }
        return acc;
      }, Promise.resolve([]));

      // 5. ONE ephemeral master client for the whole call. Never cached.
      const server = this.config.imap ?? account.imap;
      const loginUser = buildMasterLoginUser(
        destAddress,
        this.config.separator,
        this.config.username,
      );
      const client = this.createClient({
        host: server.host,
        port: server.port,
        secure: server.tls,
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

          const results = await fetched.reduce<Promise<DeliverItemResult[]>>(async (accP, item) => {
            const acc = await accP;
            acc.push(await deliverOne(client, args, destMailbox, item, masterPassword));
            return acc;
          }, Promise.resolve([]));

          const all = [...invalid, ...results];

          // A dry run audits one summary line; a real write audits per message
          // (inside deliverOne). Audit failure is a warning, never a failure.
          if (dryRun) {
            await auditDryRun(args, sourceMailbox, destMailbox, destAddress, all, masterPassword);
          }

          const anyFailed = all.some((r) => r.status === 'failed');
          return {
            success: !anyFailed,
            dry_run: dryRun,
            error_kind: null,
            error_message: null,
            source_account: sourceAccount,
            source_mailbox: sourceMailbox,
            dest_address: destAddress,
            dest_mailbox: destMailbox,
            mark_unread: markUnread,
            results: all,
          };
        } finally {
          lock?.release();
        }
      } finally {
        await logoutAndClose(client);
      }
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
        return { uids: found, invalid: [] };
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
    return { uids, invalid };
  }
}
