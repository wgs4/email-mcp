/**
 * Typed error/warning codes for the cross-account routing engine (D8/D9).
 *
 * const-object-derived unions: one source of truth, IDE refactor + autocomplete,
 * switch-statement exhaustiveness. Emitted in MoveResult and written to
 * email_move_log.error_kind.
 */

export const ERROR_KIND = {
  /** Source UID not in the source mailbox (already moved, or UIDVALIDITY changed). No-op. */
  SOURCE_NOT_FOUND: 'source_not_found',
  /** email_id is not a positive integer. */
  INVALID_EMAIL_ID: 'invalid_email_id',
  /** Destination account is not configured in email-mcp. */
  DEST_ACCOUNT_INVALID: 'dest_account_invalid',
  /** Source and destination are the same account — use move_email instead (D2). */
  SAME_ACCOUNT_MOVE: 'same_account_move',
  /** Copy: source and destination are the same account — use copy_email instead. */
  SAME_ACCOUNT_COPY: 'same_account_copy',
  /** IMAP APPEND to the destination was rejected (permissions, missing mailbox). */
  APPEND_FAILED: 'append_failed',
  /** Destination mailbox is over quota. */
  QUOTA_EXCEEDED: 'quota_exceeded',
  /** IMAP connection dropped mid-operation. */
  CONNECTION_ERROR: 'connection_error',
  /** Postgres host unreachable — lazy connect failed. */
  DATABASE_UNAVAILABLE: 'database_unavailable',
  /** Postgres reachable but auth/schema wrong (operator setup error). */
  DATABASE_MISCONFIGURED: 'database_misconfigured',
  /** [routing].enabled = false kill switch. */
  ROUTING_DISABLED: 'routing_disabled',
  /** APPEND succeeded but the audit-log INSERT failed — source NOT removed. */
  AUDIT_LOG_INSERT_FAILED: 'audit_log_insert_failed',
  /** APPEND + audit OK but the source UID MOVE to Trash (or EXPUNGE) failed. */
  SOURCE_CLEANUP_FAILED: 'source_cleanup_failed',
  /** Source advertises no MOVE and has no proven-safe UID EXPUNGE — fail closed (D18). */
  SOURCE_CLEANUP_UNSAFE: 'source_cleanup_unsafe',
  /** Source account has no SPECIAL-USE \Trash mailbox to MOVE into (D18). */
  TRASH_MAILBOX_NOT_FOUND: 'trash_mailbox_not_found',
  /** ticketNumber is not a 3–10 digit osTicket ticket number. */
  INVALID_TICKET_NUMBER: 'invalid_ticket_number',
  /** Subject already carries a different osTicket tag — that mail belongs elsewhere. */
  TICKET_TAG_CONFLICT: 'ticket_tag_conflict',
  /** Message has more than one top-level Subject field; osTicket's choice is ambiguous. */
  DUPLICATE_SUBJECT_HEADER: 'duplicate_subject_header',
  /** Subject field uses a bare CR/LF that is not a valid fold. */
  MALFORMED_SUBJECT_HEADER: 'malformed_subject_header',
  /** An encoded-word in the Subject cannot be decoded, so conflict detection is impossible. */
  UNDECODABLE_SUBJECT: 'undecodable_subject',
  /** Destination already had the Message-ID, but its Subject does not carry the requested tag. */
  DEDUP_TAG_MISMATCH: 'dedup_tag_mismatch',
  /** Tagged move requested but migration 003 has not been applied — refuse before APPEND. */
  MIGRATION_REQUIRED: 'migration_required',
  /** deliver_copy_to_mailbox: destAddress is not local@domain. */
  DEST_ADDRESS_INVALID: 'dest_address_invalid',
  /** deliver_copy_to_mailbox: destAddress domain is not in mailbox_delivery.allowed_domains. */
  DEST_DOMAIN_NOT_ALLOWED: 'dest_domain_not_allowed',
  /** No EMAIL_MCP_MASTER_PASSWORD and no usable mailbox_delivery.master_user.password_file. */
  MASTER_PASSWORD_MISSING: 'master_password_missing',
  /** The master password file is readable by group/other (mode & 0o077). */
  MASTER_PASSWORD_FILE_INSECURE: 'master_password_file_insecure',
  /** The master-user login was rejected by the server. */
  MASTER_LOGIN_FAILED: 'master_login_failed',
  /** The destination mailbox does not exist and must not be auto-created. */
  DEST_MAILBOX_NOT_FOUND: 'dest_mailbox_not_found',
  /** More resolved UIDs than mailbox_delivery.max_messages — nothing is written. */
  TOO_MANY_MESSAGES: 'too_many_messages',
  /** deliver_copy_to_mailbox needs exactly one of emailIds / search. */
  NO_SELECTION: 'no_selection',
  /** The requested delivery method (or mailbox_delivery.default_method) is disabled. */
  METHOD_NOT_ENABLED: 'method_not_enabled',
  /** doveadm fetch returned no Message-ID or one that differs from IMAP's. */
  SOURCE_MISMATCH: 'source_mismatch',
  /** doveadm says the destination user does not exist (exit 67). */
  DEST_USER_NOT_FOUND: 'dest_user_not_found',
  /** sudo refused the doveadm command (the narrow sudoers rule is missing). */
  SUDO_DENIED: 'sudo_denied',
  /** The ssh transport failed (exit 255). */
  SSH_FAILED: 'ssh_failed',
  /** A doveadm command failed in a way with no more specific kind. */
  DOVEADM_FAILED: 'doveadm_failed',
  /** doveadm cannot dedup or find a copy without a Message-ID (item failure). */
  NO_MESSAGE_ID: 'no_message_id',
  /** The source mailbox's UIDVALIDITY changed between UID resolution and FETCH. */
  SOURCE_CHANGED: 'source_changed',
  /** A batch transport failure left this item unprocessed. */
  NOT_ATTEMPTED: 'not_attempted',
  /** Source mailbox name is empty, wildcarded or starts with '-'. */
  SOURCE_MAILBOX_INVALID: 'source_mailbox_invalid',
  /** Destination mailbox name is empty, wildcarded or starts with '-'. */
  DEST_MAILBOX_INVALID: 'dest_mailbox_invalid',
  /** A doveadm user value starts with '-'. */
  SOURCE_USER_INVALID: 'source_user_invalid',
  /** The optional master-user login would run over plaintext IMAP. */
  MASTER_INSECURE_TRANSPORT: 'master_insecure_transport',
  /** A dedup candidate could not be read, so "no duplicate" is unproven. */
  DEDUP_INCONCLUSIVE: 'dedup_inconclusive',
  /** COPY/APPEND may have reached the server but its outcome was not acknowledged. */
  DELIVERY_OUTCOME_UNKNOWN: 'delivery_outcome_unknown',
  /** COPY exited 0 but the destination diff found no new exact message. */
  COPY_SELECTED_NOTHING: 'copy_selected_nothing',
} as const;

export type ErrorKind = (typeof ERROR_KIND)[keyof typeof ERROR_KIND];

export const WARNING_KIND = {
  /** $Routed keyword not settable — destination PERMANENTFLAGS rejects custom keywords. */
  FLAG_NOT_SET: 'flag_not_set',
  /** Source cleanup used STORE \Deleted + UID EXPUNGE (non-MOVE, proven-safe server). */
  EXPUNGE_FALLBACK: 'expunge_fallback',
  /** dest_mailbox was remapped via SPECIAL-USE (e.g. "INBOX" → "[Gmail]/All Mail"). */
  DEST_MAILBOX_REMAPPED: 'dest_mailbox_remapped',
  /**
   * COPY only: the best-effort audit-log INSERT did not happen (no
   * [database].url, Postgres down, un-migrated schema, failed INSERT). The copy
   * itself succeeded — a non-destructive operation is never blocked by the
   * audit log, unlike a move (see cross-account-mover.ts's header).
   */
  AUDIT_LOG_SKIPPED: 'audit_log_skipped',
  /** deliver_copy_to_mailbox: the source has no Message-ID, so dedup is impossible. */
  NO_MESSAGE_ID: 'no_message_id',
  /** doveadm copy succeeded but the new UID could not be located afterwards. */
  DEST_UID_UNKNOWN: 'dest_uid_unknown',
  /** The post-copy search did not identify exactly one new UID. */
  DEST_UID_AMBIGUOUS: 'dest_uid_ambiguous',
  /** The copy landed but the flag cleanup failed. */
  UNREAD_FLAG_FAILED: 'unread_flag_failed',
} as const;

export type WarningKind = (typeof WARNING_KIND)[keyof typeof WARNING_KIND];

export interface MoveWarning {
  kind: WarningKind;
  message: string;
}

/** D18: which source-cleanup path the move actually took. Mirrors email_move_log.source_cleanup. */
export type SourceCleanup = 'moved_to_trash' | 'expunged' | 'skipped_unsafe' | 'skipped_no_trash';

/** A move-engine error carrying a typed kind, thrown by the saga and mapped to MoveResult. */
export class MoveError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'MoveError';
  }
}
