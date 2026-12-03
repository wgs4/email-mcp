/**
 * Shared TypeScript types for the Email MCP Server.
 */

// ---------------------------------------------------------------------------
// Address
// ---------------------------------------------------------------------------

export interface EmailAddress {
  name?: string;
  address: string;
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export interface Account {
  name: string;
  email: string;
  fullName?: string;
}

export interface ImapConfig {
  host: string;
  port: number;
  tls: boolean;
  starttls: boolean;
  verifySsl: boolean;
}

export interface SmtpConfig {
  host: string;
  port: number;
  tls: boolean;
  starttls: boolean;
  verifySsl: boolean;
  pool?: {
    enabled: boolean;
    maxConnections: number;
    maxMessages: number;
  };
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export interface OAuth2Config {
  provider: 'google' | 'microsoft' | 'custom';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  tokenExpiry?: number;
  // Custom provider endpoints (only when provider = "custom")
  tokenUrl?: string;
  authUrl?: string;
  scopes?: string[];
}

export interface AccountConfig {
  name: string;
  email: string;
  fullName?: string;
  username: string;
  password?: string;
  oauth2?: OAuth2Config;
  imap: ImapConfig;
  smtp: SmtpConfig;
  sentFolder?: string;
  saveToSent?: boolean;
  gmailAutoSave?: boolean;
  /**
   * Declare that this account's server maintains a full-text index for body
   * searches. REQUIRED for Dovecot: the fts / fts_xapian plugins index bodies
   * but advertise NO IMAP capability for it (verified against Dovecot 2.3.21 +
   * fts_xapian, whose CAPABILITY is `IMAP4rev1 SASL-IR LOGIN-REFERRALS ID
   * ENABLE IDLE LITERAL+ AUTH=...` — no `SEARCH=FUZZY`), so autodetection
   * cannot see it and every body search is reported as unindexed.
   *
   * Set `false` to force the unindexed reading even on a server that does
   * advertise `SEARCH=FUZZY`. Leave unset for autodetection.
   *
   * This only affects what we REPORT and how we advise the caller. Large body
   * scans run on a bounded isolated connection either way — see the body-scan
   * block in `imap.service.ts`.
   */
  hasFts?: boolean;
}

export interface WatcherConfig {
  enabled: boolean;
  folders: string[];
  idleTimeout: number;
}

// ---------------------------------------------------------------------------
// Hook Rules
// ---------------------------------------------------------------------------

export interface HookRuleMatch {
  from?: string;
  to?: string;
  subject?: string;
}

export interface HookRuleActions {
  labels?: string[];
  flag?: boolean;
  markRead?: boolean;
  alert?: boolean;
  /** Add the email's calendar event to the local calendar (triggers confirmation dialog). */
  addToCalendar?: boolean;
}

export interface HookRule {
  name: string;
  match: HookRuleMatch;
  actions: HookRuleActions;
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export interface AlertsConfig {
  desktop: boolean;
  sound: boolean;
  urgencyThreshold: 'urgent' | 'high' | 'normal' | 'low';
  webhookUrl: string;
  webhookEvents: ('urgent' | 'high' | 'normal' | 'low')[];
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export interface HooksConfig {
  onNewEmail: 'triage' | 'notify' | 'none';
  preset: 'inbox-zero' | 'gtd' | 'priority-focus' | 'notification-only' | 'custom';
  autoLabel: boolean;
  autoFlag: boolean;
  batchDelay: number;
  customInstructions?: string;
  systemPrompt?: string;
  rules: HookRule[];
  alerts: AlertsConfig;
  /** Automatically add calendar events detected in new emails to the local calendar. */
  autoCalendar?: boolean;
  /** Target calendar name for auto-add (empty = default calendar). */
  calendarName?: string;
  /** Minutes before event to show an alert (default: 15). */
  calendarAlarmMinutes?: number;
  /** Show a native confirmation dialog before adding (default: true). */
  calendarConfirm?: boolean;
}

export interface AppConfig {
  settings: {
    rateLimit: number;
    readOnly: boolean;
    watcher: WatcherConfig;
    hooks: HooksConfig;
  };
  accounts: AccountConfig[];
  /** Saved-search presets from `[[searches]]` in config.toml. Empty when none. */
  searches: SearchPreset[];
  /**
   * Postgres connection for the cross-account routing engine. Undefined when
   * neither `[database].url` in config.toml nor EMAIL_MCP_DATABASE_URL is set.
   * Only the routing tools require it; the rest of email-mcp runs without it.
   * EMAIL_MCP_DATABASE_URL takes precedence over the TOML value.
   */
  database?: { url: string };
  /**
   * Read-only raw Maildir search over SSH (`[maildir]` in config.toml).
   * Undefined when the section is absent. The maildir_* tools are registered
   * only when `enabled` is true.
   */
  maildir?: MaildirConfig;
  /**
   * Mailbox delivery (`[mailbox_delivery]` in config.toml). Undefined when the
   * section is absent. `deliver_copy_to_mailbox` is registered only when at
   * least one method is enabled. The master-user password is never stored here
   * — see `resolveMasterPassword()`.
   */
  mailboxDelivery?: MailboxDeliveryConfig;
}

/** Camel-cased `[maildir]` section. See docs/maildir-search.md. */
export interface MaildirConfig {
  indexedSweep?: boolean;
  enabled: boolean;
  sshHost: string;
  root: string;
  sudoUser: string;
  allowedDomains: string[];
  excludedDomains: string[];
  /** `user@domain` entries. */
  allowedUsers: string[];
  excludedUsers: string[];
  connectTimeoutSeconds: number;
  defaultTimeoutSeconds: number;
  maxTimeoutSeconds: number;
  maxResults: number;
  maxOutputBytes: number;
  maxMessageBytes: number;
  maxBodyChars: number;
  concurrency: number;
}

export type DeliveryMethod = 'doveadm' | 'imap_master';

/** Camel-cased `[mailbox_delivery.doveadm]` section. */
export interface DoveadmConfig {
  enabled: boolean;
  /** ssh_config alias or user@host. */
  sshHost: string;
  /** Optional ssh port; absent = ssh_config / 22. */
  sshPort?: number;
  /** Absolute path to doveadm, matching the sudoers rule. */
  doveadmPath: string;
  connectTimeoutSeconds: number;
  commandTimeoutSeconds: number;
  /** Optional ssh identity file, with `~` expanded by the loader. */
  identityFile?: string;
  /** Source account name → Dovecot login name, when they differ. */
  sourceUsers: Record<string, string>;
}

/** Camel-cased `[mailbox_delivery.master_user]` section. */
export interface MasterUserConfig {
  enabled: boolean;
  /** Dovecot master user account name. Required only when enabled. */
  username?: string;
  /** Path to the password file, with `~` expanded by the loader. */
  passwordFile?: string;
  /** Dovecot `auth_master_user_separator`. */
  separator: string;
  /** Test-only opt-in for a plaintext login on a loopback/private host. */
  allowInsecureAuth?: boolean;
  /** Optional master-login IMAP server; absent = the source account's imap. */
  imap?: ImapConfig;
}

/** Camel-cased `[mailbox_delivery]` section. */
export interface MailboxDeliveryConfig {
  /** Exact, lower-cased domains this tool may deliver into. */
  allowedDomains: string[];
  maxMessages: number;
  defaultMethod: DeliveryMethod;
  doveadm?: DoveadmConfig;
  masterUser?: MasterUserConfig;
}

// ---------------------------------------------------------------------------
// Saved-search presets
// ---------------------------------------------------------------------------

/**
 * Camel-cased view of a `[[searches]]` entry from config.toml. Bundles a
 * named filter combination that can be executed via `run_preset`.
 *
 * Every search parameter mirrors the `SearchParams` shape. Either `account`
 * (single-account) or `accounts` (cross-account) may be set — not both.
 */
export interface SearchPreset {
  name: string;
  description?: string;
  account?: string;
  accounts?: string[];
  mailbox?: string;
  query?: string;
  to?: string;
  from?: string;
  subject?: string;
  cc?: string;
  bcc?: string;
  text?: string;
  body?: string;
  since?: string;
  before?: string;
  on?: string;
  sentSince?: string;
  sentBefore?: string;
  seen?: boolean;
  flagged?: boolean;
  answered?: boolean;
  draft?: boolean;
  deleted?: boolean;
  keyword?: string | string[];
  notKeyword?: string | string[];
  header?: Record<string, string>;
  largerThan?: number;
  smallerThan?: number;
  hasAttachment?: boolean;
  attachmentFilename?: string;
  attachmentMimetype?: string;
  facets?: ('sender' | 'year' | 'mailbox')[];
  gmailRaw?: string;
}

// ---------------------------------------------------------------------------
// Mailbox
// ---------------------------------------------------------------------------

export interface Mailbox {
  name: string;
  path: string;
  specialUse?: string;
  totalMessages: number;
  unseenMessages: number;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export interface EmailMeta {
  id: string;
  subject: string;
  from: EmailAddress;
  to: EmailAddress[];
  date: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
  labels: string[];
  preview?: string;
  /**
   * Attachment metadata, populated when bodyStructure is fetched. Undefined
   * means "unknown" (e.g. envelope-only fetches); an empty array means the
   * message was inspected and has no attachments.
   */
  attachments?: AttachmentMeta[];
  /**
   * Account name — populated only by cross-account search
   * (`ImapService.searchAcrossAccounts`). Single-account callers leave this
   * undefined.
   */
  account?: string;
}

export interface AttachmentMeta {
  filename: string;
  mimeType: string;
  size: number;
}

export interface Email extends EmailMeta {
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  bodyText?: string;
  bodyHtml?: string;
  /**
   * Capped raw RFC822 source. Populated by `messageToEmail` ONLY when no
   * decodable text/html body part was recovered, so `get_email format=full`
   * still has an escape hatch instead of returning a blank section.
   * Undefined on the normal path to keep thread fetches memory-bounded.
   */
  raw?: string;
  /**
   * One-line reason body extraction produced nothing (oversized source,
   * MIME parse error, or no decodable part). Surfaced as a visible marker
   * so an extraction failure is never presented as a clean empty body.
   */
  bodyWarning?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  attachments: AttachmentMeta[];
  headers: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface SendResult {
  messageId: string;
  status: 'sent' | 'failed';
}

/**
 * IMAP SEARCH failure classification (R1 — search false-negatives).
 *
 * const-object-derived union mirroring ERROR_KIND/WARNING_KIND. Lives here in
 * the shared-contract leaf because `PaginatedResult` carries it; the runtime
 * error class + status builders live in `src/services/search-status.ts`.
 *
 * D8 (revised, locked): only three honest kinds. imapflow's `SearchCommand`
 * collapses a server `NO`, a swallowed socket-timeout, AND a local command
 * failure all into a single `false` — they are NOT distinguishable on the
 * shared client path. Fabricating a finer label (e.g. `server_no`) would be
 * the same silent-misclassification class this feature exists to fix.
 */
export const SEARCH_FAIL_KIND = {
  /** `client.search()` resolved non-array (`false`) — imapflow swallowed the cause. */
  SEARCH_FAILED: 'search_failed',
  /** `client.search()` rejected — a connection error that escaped SearchCommand. */
  CONNECTION_ERROR: 'connection_error',
  /** Our own bounded-wait expiry on an ephemeral connection (PR-2/R3). */
  TIMEOUT: 'timeout',
} as const;

export type SearchFailKind = (typeof SEARCH_FAIL_KIND)[keyof typeof SEARCH_FAIL_KIND];

export interface SearchStatus {
  kind: SearchFailKind;
  /** Human-readable explanation of what failed (never implies "zero matches"). */
  message: string;
  /**
   * Set by the R6 windowed fallback when a narrowed retry was applied.
   *
   * Present in BOTH outcomes of that retry, which is why it lives on the
   * status rather than beside `searchFailed`:
   *  - retry produced rows → `searchFailed` is UNSET, the result carries real
   *    items, and this marks them as covering only the last `sinceDays` days;
   *  - retry produced nothing → `searchFailed` is set with the ORIGINAL
   *    failure (a zero-row window proves nothing about the rest of the
   *    folder), and this records that the fallback was already tried.
   */
  windowed?: { applied: true; sinceDays: number };
  /** Actionable next step for the caller (narrow the query, retry, etc.). */
  suggestion: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  /** Optional human-readable warning (e.g. "Truncated to 5000 of 78000 matches"). */
  warning?: string;
  /**
   * When true, `total` is an approximation — typically because the server
   * returned more UIDs than the cap and results were truncated before counting.
   */
  totalApprox?: boolean;
  /**
   * Set when the underlying IMAP SEARCH failed (R1). Distinguishes a failure
   * from a genuine zero-match so callers never read an empty page as
   * authoritative. Always accompanied by `searchStatus` + `warning`.
   */
  searchFailed?: true;
  /**
   * Structured failure detail. Always present when `searchFailed` is set. Also
   * present WITHOUT `searchFailed` on an R6 windowed partial success, where it
   * carries the original failure plus `windowed` — the results are real but
   * cover only the fallback window (see `SearchStatus.windowed`).
   */
  searchStatus?: SearchStatus;
  /**
   * Message count of the opened mailbox (R8). Free under the search lock —
   * lets callers judge truncation/timeout risk on huge folders.
   */
  folderSize?: number;
  /** Optional bucketed counts across the full match set (capped). */
  facets?: FacetResult;
}

export interface FacetResult {
  /** Map of sender address (lowercased) → count. */
  sender?: Record<string, number>;
  /** Map of year (stringified) → count. */
  year?: Record<string, number>;
  /** Map of mailbox path → count. Reserved for cross-account search. */
  mailbox?: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Bulk Operations
// ---------------------------------------------------------------------------

export interface BulkResult {
  total: number;
  succeeded: number;
  failed: number;
  errors?: string[];
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

export interface Contact {
  name?: string;
  email: string;
  frequency: number;
  lastSeen: string;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditEntry {
  ts: string;
  tool: string;
  account: string;
  params: Record<string, unknown>;
  result: 'ok' | 'error';
  error?: string;
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

export interface ThreadResult {
  threadId: string;
  messages: Email[];
  participants: EmailAddress[];
  messageCount: number;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export interface EmailTemplate {
  name: string;
  description?: string;
  subject: string;
  body: string;
  variables: string[];
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  name: string;
  domains: string[];
  imap: ImapConfig;
  smtp: SmtpConfig;
  notes?: string;
  oauth2?: {
    authUrl: string;
    tokenUrl: string;
    scopes: string[];
  };
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export interface CalendarEvent {
  uid: string;
  summary: string;
  description?: string;
  start: string;
  end: string;
  location?: string;
  organizer?: EmailAddress;
  attendees: EmailAddress[];
  status: 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED';
  method?: string;
  recurrence?: string;
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

export interface SenderStat {
  email: string;
  name?: string;
  count: number;
}

export interface DailyVolume {
  date: string;
  count: number;
}

export interface EmailStats {
  period: 'day' | 'week' | 'month';
  dateRange: { from: string; to: string };
  totalReceived: number;
  unreadCount: number;
  flaggedCount: number;
  topSenders: SenderStat[];
  dailyVolume: DailyVolume[];
  hasAttachmentsCount: number;
  avgPerDay: number;
}

export interface QuotaInfo {
  usedMb: number;
  totalMb: number;
  percentage: number;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export type LabelStrategyType = 'protonmail' | 'gmail' | 'keyword' | 'unsupported';

export interface LabelInfo {
  name: string;
  path?: string;
  strategy: LabelStrategyType;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

export interface ScheduledEmail {
  id: string;
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  html: boolean;
  sendAt: string;
  createdAt: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  lastError?: string;
  draftMessageId?: string;
  draftMailbox?: string;
  inReplyTo?: string;
  references?: string[];
  sentAt?: string;
  sentMessageId?: string;
}

// ---------------------------------------------------------------------------
// Export & Attachment Save — PR 4
// ---------------------------------------------------------------------------

export interface ExportResult {
  path: string;
  rows_written: number;
  truncated: boolean;
  format: 'csv' | 'ndjson';
}

export interface AttachmentSaveResult {
  path: string;
  size: number;
  mimeType: string;
}

export interface BatchAttachmentResult {
  folder: string;
  files_saved: number;
  total_size: number;
  skipped: number;
  errors: { emailId: string; filename: string; error: string }[];
}
