/**
 * Zod schemas for configuration validation.
 */

import { z } from 'zod';

import isPrivateOrLoopbackHost from '../utils/host.js';

export const ImapConfigSchema = z.object({
  host: z.string().min(1, 'IMAP host is required'),
  port: z.number().int().min(1).max(65535).default(993),
  tls: z.boolean().default(true),
  starttls: z.boolean().default(false),
  verify_ssl: z.boolean().default(true),
});

export const SmtpConfigSchema = z.object({
  host: z.string().min(1, 'SMTP host is required'),
  port: z.number().int().min(1).max(65535).default(465),
  tls: z.boolean().default(true),
  starttls: z.boolean().default(false),
  verify_ssl: z.boolean().default(true),
  pool: z
    .object({
      enabled: z.boolean().default(true),
      max_connections: z.number().int().min(1).default(1),
      max_messages: z.number().int().min(1).default(100),
    })
    .default({
      enabled: true,
      max_connections: 1,
      max_messages: 100,
    }),
});

export const OAuth2ConfigSchema = z.object({
  provider: z.enum(['google', 'microsoft', 'custom']),
  client_id: z.string().min(1, 'OAuth2 client_id is required'),
  client_secret: z.string().min(1, 'OAuth2 client_secret is required'),
  refresh_token: z.string().min(1, 'OAuth2 refresh_token is required'),
  // Custom provider endpoints (only when provider = "custom")
  token_url: z.string().url().optional(),
  auth_url: z.string().url().optional(),
  scopes: z.array(z.string()).optional(),
});

export const AccountConfigSchema = z
  .object({
    name: z.string().min(1, 'Account name is required'),
    email: z.string().email('Invalid email address'),
    full_name: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    oauth2: OAuth2ConfigSchema.optional(),
    imap: ImapConfigSchema,
    smtp: SmtpConfigSchema,
    sent_folder: z.string().optional(),
    save_to_sent: z.boolean().optional(),
    gmail_auto_save: z.boolean().optional(),
    // Declare a server-side full-text index. Dovecot's fts/fts_xapian plugins
    // index bodies but advertise no IMAP capability for it, so autodetection
    // cannot see them and every body search is reported as unindexed.
    has_fts: z.boolean().optional(),
  })
  .refine((data) => data.password ?? data.oauth2, {
    message: 'Either password or oauth2 config is required',
  });

export const WatcherConfigSchema = z.object({
  enabled: z.boolean().default(false),
  folders: z.array(z.string()).default(['INBOX']),
  idle_timeout: z.number().int().min(60).max(1740).default(1740),
});

export const HookRuleMatchSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  subject: z.string().optional(),
});

export const HookRuleActionsSchema = z.object({
  labels: z.array(z.string()).optional(),
  flag: z.boolean().optional(),
  mark_read: z.boolean().optional(),
  alert: z.boolean().optional(),
  add_to_calendar: z.boolean().optional(),
});

export const HookRuleSchema = z.object({
  name: z.string().min(1, 'Rule name is required'),
  match: HookRuleMatchSchema,
  actions: HookRuleActionsSchema,
});

export const AlertsConfigSchema = z.object({
  desktop: z.boolean().default(false),
  sound: z.boolean().default(false),
  urgency_threshold: z.enum(['urgent', 'high', 'normal', 'low']).default('high'),
  webhook_url: z.string().default(''),
  webhook_events: z.array(z.enum(['urgent', 'high', 'normal', 'low'])).default(['urgent', 'high']),
});

export const HooksConfigSchema = z.object({
  on_new_email: z.enum(['triage', 'notify', 'none']).default('notify'),
  preset: z
    .enum(['inbox-zero', 'gtd', 'priority-focus', 'notification-only', 'custom'])
    .default('priority-focus'),
  auto_label: z.boolean().default(false),
  auto_flag: z.boolean().default(false),
  batch_delay: z.number().int().min(1).max(60).default(5),
  custom_instructions: z.string().optional(),
  system_prompt: z.string().optional(),
  rules: z.array(HookRuleSchema).default([]),
  alerts: AlertsConfigSchema.default({
    desktop: false,
    sound: false,
    urgency_threshold: 'high',
    webhook_url: '',
    webhook_events: ['urgent', 'high'],
  }),
  auto_calendar: z.boolean().default(false),
  calendar_name: z.string().default(''),
  calendar_alarm_minutes: z.number().int().min(0).max(1440).default(15),
  calendar_confirm: z.boolean().default(true),
});

export const SettingsSchema = z.object({
  rate_limit: z.number().int().min(1).default(10),
  read_only: z.boolean().default(false),
  watcher: WatcherConfigSchema.default({
    enabled: false,
    folders: ['INBOX'],
    idle_timeout: 1740,
  }),
  hooks: HooksConfigSchema.default({
    on_new_email: 'notify',
    preset: 'priority-focus',
    auto_label: false,
    auto_flag: false,
    batch_delay: 5,
    rules: [],
    alerts: {
      desktop: false,
      sound: false,
      urgency_threshold: 'high',
      webhook_url: '',
      webhook_events: ['urgent', 'high'],
    },
    auto_calendar: false,
    calendar_name: '',
    calendar_alarm_minutes: 15,
    calendar_confirm: true,
  }),
});

// ---------------------------------------------------------------------------
// Saved-search presets — `[[searches]]` in config.toml
// ---------------------------------------------------------------------------

export const SearchPresetSchema = z
  .object({
    name: z.string().min(1, 'Search preset name is required'),
    description: z.string().optional(),
    account: z.string().optional(),
    accounts: z.array(z.string()).optional(),
    mailbox: z.string().optional(),
    // SearchParams fields — snake_case to mirror TOML style.
    query: z.string().optional(),
    to: z.string().optional(),
    from: z.string().optional(),
    subject: z.string().optional(),
    cc: z.string().optional(),
    bcc: z.string().optional(),
    text: z.string().optional(),
    body: z.string().optional(),
    since: z.string().optional(),
    before: z.string().optional(),
    on: z.string().optional(),
    sent_since: z.string().optional(),
    sent_before: z.string().optional(),
    seen: z.boolean().optional(),
    flagged: z.boolean().optional(),
    answered: z.boolean().optional(),
    draft: z.boolean().optional(),
    deleted: z.boolean().optional(),
    keyword: z.union([z.string(), z.array(z.string())]).optional(),
    not_keyword: z.union([z.string(), z.array(z.string())]).optional(),
    header: z.record(z.string(), z.string()).optional(),
    larger_than: z.number().optional(),
    smaller_than: z.number().optional(),
    has_attachment: z.boolean().optional(),
    attachment_filename: z.string().optional(),
    attachment_mimetype: z.string().optional(),
    facets: z.array(z.enum(['sender', 'year', 'mailbox'])).optional(),
    gmail_raw: z.string().optional(),
  })
  .refine((p) => !(p.account && p.accounts && p.accounts.length > 0), {
    message: "Use 'account' OR 'accounts', not both",
  });

// ---------------------------------------------------------------------------
// Database — `[database]` in config.toml (cross-account routing engine)
// ---------------------------------------------------------------------------
// Optional. Only the routing tools (cross_account_move, apply_routing_rules,
// routing_rules_*) need it; the rest of email-mcp runs without it. The
// EMAIL_MCP_DATABASE_URL env var overrides this at load time (see loader).

export const DatabaseConfigSchema = z.object({
  url: z.string().min(1, 'database.url must be a non-empty Postgres connection string'),
});

// ---------------------------------------------------------------------------
// Maildir — `[maildir]` in config.toml (read-only raw Dovecot store search)
// ---------------------------------------------------------------------------
// Optional and OFF by default. When enabled, the maildir_* tools read every
// mailbox on the mail server over SSH through a narrow sudo rule. See
// docs/maildir-search.md for the privacy and safety model.

/** ssh_config host alias or user@host — never an ssh option. */
const SSH_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/;
/** Absolute POSIX path with conservative characters and no `..` segments. */
const ROOT_RE = /^\/[A-Za-z0-9._/-]*$/;
const UNIX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const MAILBOX_ADDR_RE = /^[a-z0-9._+-]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
/** Dovecot master-user account name. */
const MASTER_USERNAME_RE = /^[A-Za-z0-9._@+][A-Za-z0-9._@+-]{0,127}$/;
/** Dovecot auth_master_user_separator: one char, never alphanumeric or `@`. */
const MASTER_SEPARATOR_RE = /^[^A-Za-z0-9@]$/;

export const MaildirConfigSchema = z.object({
  indexed_sweep: z.boolean().default(false),
  enabled: z.boolean().default(false),
  ssh_host: z
    .string()
    .regex(SSH_HOST_RE, 'maildir.ssh_host must be an ssh_config alias or user@host')
    .default('mailserver'),
  root: z
    .string()
    .regex(ROOT_RE, 'maildir.root must be an absolute path of [A-Za-z0-9._/-]')
    .refine((r) => !r.split('/').some((seg) => seg === '..' || seg === '.'), {
      message: 'maildir.root must not contain "." or ".." segments',
    })
    .default('/var/vmail'),
  sudo_user: z
    .string()
    .regex(UNIX_USER_RE, 'maildir.sudo_user must be a plain Unix user name')
    .default('vmail'),
  /** Empty = every domain under root. Lower-case domain names. */
  allowed_domains: z.array(z.string().toLowerCase().regex(DOMAIN_RE)).default([]),
  excluded_domains: z.array(z.string().toLowerCase().regex(DOMAIN_RE)).default([]),
  /** Empty = every mailbox. Entries are `user@domain`. */
  allowed_users: z.array(z.string().toLowerCase().regex(MAILBOX_ADDR_RE)).default([]),
  excluded_users: z.array(z.string().toLowerCase().regex(MAILBOX_ADDR_RE)).default([]),
  connect_timeout_seconds: z.number().int().min(1).max(60).default(10),
  default_timeout_seconds: z.number().int().min(5).max(1800).default(300),
  max_timeout_seconds: z.number().int().min(5).max(1800).default(900),
  max_results: z.number().int().min(1).max(20000).default(2000),
  /** Cap on stdout bytes read back from any one remote command. */
  max_output_bytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(256 * 1024 * 1024)
    .default(16 * 1024 * 1024),
  /** Largest message maildir_get_email / maildir_save_attachment will read. */
  max_message_bytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(512 * 1024 * 1024)
    .default(64 * 1024 * 1024),
  max_body_chars: z.number().int().min(1000).max(1_000_000).default(20000),
  concurrency: z.number().int().min(1).max(8).default(3),
});

// ---------------------------------------------------------------------------
// Mailbox delivery — `[mailbox_delivery]` in config.toml
// ---------------------------------------------------------------------------
// Optional and OFF by default. `deliver_copy_to_mailbox` has two mutually
// exclusive transports: doveadm over SSH (primary) and the optional Dovecot
// master-user IMAP login. The allowlist is required whenever the section is
// present because both methods can reach any mailbox on the server.

/** Doveadm path: absolute, conservative characters, no dot segments. */
const DOVEADM_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;

export const DoveadmConfigSchema = z.object({
  enabled: z.boolean().default(false),
  ssh_host: z
    .string()
    .regex(
      SSH_HOST_RE,
      'mailbox_delivery.doveadm.ssh_host must be an ssh_config alias or user@host',
    )
    .default('mailserver'),
  ssh_port: z.number().int().min(1).max(65535).optional(),
  doveadm_path: z
    .string()
    .regex(
      DOVEADM_PATH_RE,
      'mailbox_delivery.doveadm.doveadm_path must be an absolute path of [A-Za-z0-9._/-]',
    )
    .refine((p) => !p.split('/').some((seg) => seg === '..' || seg === '.'), {
      message: 'mailbox_delivery.doveadm.doveadm_path must not contain "." or ".." segments',
    })
    .default('/usr/bin/doveadm'),
  connect_timeout_seconds: z.number().int().min(1).max(60).default(10),
  command_timeout_seconds: z.number().int().min(5).max(600).default(60),
  /** Optional ssh identity file. The loader expands a leading `~`. */
  identity_file: z
    .string()
    .min(1)
    .refine((p) => p === '~' || p.startsWith('~/') || p.startsWith('/'), {
      message: 'mailbox_delivery.doveadm.identity_file must be an absolute path or start with ~/',
    })
    .refine((p) => !p.split('/').some((seg) => seg === '..'), {
      message: 'mailbox_delivery.doveadm.identity_file must not contain ".." segments',
    })
    .optional(),
  /** Source account name → Dovecot login name, when they differ. */
  source_users: z.record(z.string().min(1), z.string().min(1)).default({}),
});

export const MasterUserConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    username: z
      .string()
      .regex(MASTER_USERNAME_RE, 'master_user.username must match [A-Za-z0-9._@+-]{1,128}')
      .optional(),
    password_file: z.string().min(1).optional(),
    separator: z
      .string()
      .regex(MASTER_SEPARATOR_RE, 'master_user.separator must be one non-alphanumeric character')
      .default('*'),
    /**
     * Test-only escape hatch for the optional master-user method. A plaintext
     * login carries a server-wide credential, so it is refused unless this is
     * true AND the server host is loopback/private.
     */
    allow_insecure_auth: z.boolean().default(false),
    /** Optional master-login server; when absent the source account's IMAP is used. */
    imap: ImapConfigSchema.optional(),
  })
  .superRefine((c, ctx) => {
    if (c.enabled && c.username === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['username'],
        message: 'master_user.username is required when master_user.enabled = true',
      });
    }
    if (c.enabled && c.imap && !c.imap.tls && !c.imap.starttls && !c.allow_insecure_auth) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['imap'],
        message:
          'master_insecure_transport: master_user.imap needs tls=true or starttls=true; ' +
          'plaintext master login requires allow_insecure_auth=true on a loopback/private host',
      });
    }
    if (
      c.enabled &&
      c.imap &&
      !c.imap.tls &&
      !c.imap.starttls &&
      c.allow_insecure_auth &&
      !isPrivateOrLoopbackHost(c.imap.host)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['imap'],
        message:
          'master_insecure_transport: plaintext master login is only allowed for a ' +
          'loopback/private host',
      });
    }
  });

export const MailboxDeliveryConfigSchema = z
  .object({
    /** Exact domains only — a subdomain is not covered by its parent. */
    allowed_domains: z.array(z.string().toLowerCase().regex(DOMAIN_RE)).default([]),
    max_messages: z.number().int().min(1).max(500).default(50),
    default_method: z.enum(['doveadm', 'imap_master']).default('doveadm'),
    doveadm: DoveadmConfigSchema.optional(),
    master_user: MasterUserConfigSchema.optional(),
  })
  .superRefine((c, ctx) => {
    // A fully disabled section is a valid kill switch: it simply does not
    // register the tool. The allowlist and default_method are required only
    // when at least one method is live.
    const anyEnabled = c.doveadm?.enabled === true || c.master_user?.enabled === true;
    if (!anyEnabled) {
      return;
    }
    if (c.allowed_domains.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_domains'],
        message: 'mailbox_delivery.allowed_domains must be non-empty when a method is enabled',
      });
    }
    const defaultEnabled =
      c.default_method === 'doveadm'
        ? c.doveadm?.enabled === true
        : c.master_user?.enabled === true;
    if (!defaultEnabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['default_method'],
        message: 'mailbox_delivery.default_method must name an enabled method',
      });
    }
  });

export const AppConfigFileSchema = z.object({
  database: DatabaseConfigSchema.optional(),
  maildir: MaildirConfigSchema.optional(),
  mailbox_delivery: MailboxDeliveryConfigSchema.optional(),
  settings: SettingsSchema.default({
    rate_limit: 10,
    read_only: false,
    watcher: {
      enabled: false,
      folders: ['INBOX'],
      idle_timeout: 1740,
    },
    hooks: {
      on_new_email: 'notify',
      preset: 'priority-focus',
      auto_label: false,
      auto_flag: false,
      batch_delay: 5,
      rules: [],
      alerts: {
        desktop: false,
        sound: false,
        urgency_threshold: 'high',
        webhook_url: '',
        webhook_events: ['urgent', 'high'],
      },
      auto_calendar: false,
      calendar_name: '',
      calendar_alarm_minutes: 15,
      calendar_confirm: true,
    },
  }),
  accounts: z.array(AccountConfigSchema).min(1, 'At least one account is required'),
  searches: z.array(SearchPresetSchema).default([]),
});

export type RawAccountConfig = z.infer<typeof AccountConfigSchema>;
export type RawAppConfig = z.infer<typeof AppConfigFileSchema>;
export type RawSearchPreset = z.infer<typeof SearchPresetSchema>;
export type RawDatabaseConfig = z.infer<typeof DatabaseConfigSchema>;
export type RawMaildirConfig = z.infer<typeof MaildirConfigSchema>;
export type RawDoveadmConfig = z.infer<typeof DoveadmConfigSchema>;
export type RawMasterUserConfig = z.infer<typeof MasterUserConfigSchema>;
export type RawMailboxDeliveryConfig = z.infer<typeof MailboxDeliveryConfigSchema>;
