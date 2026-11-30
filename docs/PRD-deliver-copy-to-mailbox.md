# PRD: `deliver_copy_to_mailbox` — put a copy of a message into another user's mailbox

Status: approved by PM, 2026-11-30. Size: Medium.

## 1. Problem

`cross_account_copy` copies a message into another **configured** account with IMAP APPEND. It needs
that account's own password. An admin often must give a colleague a copy of a thread they were not on
("put the 5 supplier emails into a colleague's INBOX so they read them as if they were Cc'd"). We do not have
the colleague's password, and we must not need it.

Dovecot supports **master-user login**: log in as `<user><separator><masteruser>` with the master
user's password, and the session acts as `<user>`. Our server already has
`auth_master_user_separator = *` and a `master = yes` passdb. Only the master user itself is missing
(Rod creates it; out of scope for code).

## 2. Goal

One new MCP tool that copies one or more messages from a configured account into **any** mailbox on
the same Dovecot server, through a master-user IMAP login. The copy looks natively delivered (raw
RFC822 kept byte-for-byte: From, To, Cc, Date, Message-ID, MIME, attachments; INTERNALDATE kept). It
arrives **unread** by default.

Non-goals: doveadm-over-SSH (follow-up), copying between different servers, deleting anything,
changing the live server.

## 3. Config — new optional section `[master_user]`

```toml
[master_user]
enabled = false                       # tool is registered only when true (and settings.read_only = false)
username = "mcp-deliver"              # the Dovecot master user name
password_file = "~/.config/email-mcp/master-user.pass"  # file with the password (first line, trimmed)
# Env EMAIL_MCP_MASTER_PASSWORD overrides password_file.
separator = "*"                       # Dovecot auth_master_user_separator
allowed_domains = ["wgsusa.com", "allpedal.com", "warehousespeakers.com"]  # REQUIRED, non-empty
max_messages = 50                     # cap per call (1..500)
# Optional: IMAP server for the master login. When absent, use the SOURCE account's [accounts.imap].
# [master_user.imap]
# host = "mail.example.com"
# port = 993
# tls = true
# starttls = false
# verify_ssl = true
```

Rules:
- Zod schema `MasterUserConfigSchema` in `src/config/schema.ts`; `imap` reuses `ImapConfigSchema`
  (optional). `username` regex `^[A-Za-z0-9._@+-]{1,128}$`. `separator` 1 char, not alphanumeric,
  not `@`, default `*`. `allowed_domains` lower-cased, `DOMAIN_RE`, `.min(1)` when enabled.
- Loader maps to camel-case `MasterUserConfig` on `AppConfig.masterUser` (`enabled`, `username`,
  `passwordFile?` with `~` expanded, `separator`, `allowedDomains`, `maxMessages`, `imap?` camel
  shape matching account imap: `host, port, tls, starttls, verifySsl`).
- **The password is never stored in `AppConfig`.** It is read at call time by
  `resolveMasterPassword(cfg)`: env `EMAIL_MCP_MASTER_PASSWORD` first; else `password_file`. Refuse
  the file when its mode has any group/other bits (`mode & 0o077`), like ssh does: error
  `master_password_file_insecure` that names the path and says `chmod 600`. Missing both → error
  `master_password_missing`. Empty → same.
- The password never appears in tool output, errors, logs or audit lines. All error text passes through
  the existing `redactSecrets(text, [password])` helper.

## 4. Tool: `deliver_copy_to_mailbox`

Registered in `src/tools/register.ts` only when `!readOnly && config.masterUser?.enabled`.

Input (zod):

| name | type | default | notes |
|---|---|---|---|
| `sourceAccount` | string | — | configured account name |
| `sourceMailbox` | string | `INBOX` | sanitized with `sanitizeMailboxName` |
| `emailIds` | string \| string[] | — | source UIDs. Exactly one of `emailIds` / `search` |
| `search` | object | — | `{ from?, to?, subject?, query?, since?, before?, on? }` → `SearchParams` → `buildSearchCriteria` (reuse `src/services/search-criteria.ts`), run as UID SEARCH in the source mailbox |
| `destAddress` | string | — | the target mailbox owner, e.g. `colleague@example.com`; lower-cased; must match `local@domain` and its domain must be in `allowed_domains` (exact match, no subdomain wildcard) |
| `destMailbox` | string | `INBOX` | sanitized |
| `markUnread` | boolean | `true` | true: append with NO `\Seen`. false: keep source flags |
| `confirm` | boolean | `false` | false = **dry run** (writes nothing). true = write |

Always dropped from flags: `\Recent`, `\Deleted`. When `markUnread` is true also drop `\Seen`.
Custom keywords are kept.

Limits: more than `max_messages` resolved UIDs → refuse the whole call (`too_many_messages`), write
nothing. Zero resolved UIDs → success with an empty list and a clear message.

### Behaviour

1. Validate input and config (pure, no network). Errors → `isError: true` with an `error_kind`.
2. Resolve the UID list (direct, or UID SEARCH in the source mailbox, read-only).
3. FETCH each source message read-only (raw source, flags, INTERNALDATE, envelope). Reuse the
   existing fetch code from `src/routing/cross-account-mover.ts` by exporting it as a function
   (`fetchSourceMessage(connections, account, mailbox, uid)`); the mover keeps calling it. The source
   is never written to.
4. Resolve the password and open ONE **ephemeral** ImapFlow client for the call:
   `auth.user = destAddress + separator + username`, host from `master_user.imap` or the source
   account's imap. `logger: false`. Attach an `error` listener before connect (same pattern as
   `ConnectionManager.createEphemeralImapClient`). Always `logout()`/`close()` in `finally`.
   This client is never cached and never shared.
5. `getMailboxLock(destMailbox)`; when the mailbox does not exist → error `dest_mailbox_not_found`
   (do NOT create mailboxes in another user's account).
6. Per message: if it has a Message-ID, UID SEARCH `HEADER Message-ID` in the destination. Hit →
   `already_present` (dry run) / `duplicate_skipped` (write). Miss → `would_copy` (dry run) /
   APPEND raw + filtered flags + INTERNALDATE → `copied` with `dest_uid`. No Message-ID → no dedup
   possible, add warning `no_message_id`.
7. Dry run does steps 1-6 except APPEND, so it also proves the master login works.
8. One failure does not stop the batch; each message gets its own result. Auth failure aborts the
   whole call with `master_login_failed` (no password in the text).
9. Audit: one `audit.log('deliver_copy_to_mailbox', sourceAccount, {...})` line **per message on a
   real write** with `{ source_mailbox, source_uid, message_id, dest_address, dest_mailbox, status,
   dest_uid }`. No subject, no body, no password. One summary line for a dry run
   (`dry_run: true`, count). Audit failure never fails the copy (warning `audit_log_skipped`).

### Output

Text header (`Dry run: 3 would be copied to colleague@… INBOX, 1 already present. Nothing was written.
Call again with confirm=true to copy.` / `Copied 4/5 (1 already present, 0 failed).`) followed by the
JSON result:

```json
{
  "dry_run": true,
  "source_account": "...", "source_mailbox": "INBOX",
  "dest_address": "...", "dest_mailbox": "INBOX", "mark_unread": true,
  "results": [
    { "source_uid": 335976, "message_id": "<...>", "date": "...", "from": "...", "subject": "...",
      "size_bytes": 12345, "status": "would_copy|already_present|copied|duplicate_skipped|failed",
      "dest_uid": null, "error_kind": null, "error_message": null, "warnings": [] }
  ]
}
```

`isError: true` when any message failed or the call failed.

## 5. Code layout

- `src/routing/mailbox-delivery.ts` — `MailboxDeliverer` class (validation, password resolution,
  master client, per-message loop). Pure helpers exported for unit tests:
  `validateDestAddress`, `filterFlags`, `buildMasterLoginUser`, `resolveMasterPassword`.
- `src/tools/deliver-copy.tool.ts` — the MCP tool (thin, like `cross-account-copy.tool.ts`).
- Unit tests next to the code (`*.test.ts`), mocked ImapFlow, same style as
  `src/routing/cross-account-copy.test.ts`.
- New error kinds in `src/routing/error-kinds.ts` as needed.

## 6. Test environment (required)

- Docker Dovecot 2.3.x test server on `beelink-docker`, container `email-mcp-test-dovecot`, IMAP
  (plain, no TLS) published on `192.168.1.196:31143` only. Files in `test/dovecot/` (Dockerfile,
  dovecot.conf, users, master-users), built on the Beelink (`docker --context beelink-docker build`).
  Script `scripts/dovecot-test-server.sh up|down|status`.
- Fake users only (all clearly fake passwords): `alice@test.local`, `bob@test.local`,
  `carol@other.example` (domain NOT on the allowlist). Master user `mcpmaster`.
- `vitest.config.dovecot.ts` (no GreenMail globalSetup), include
  `src/__integration__/**/*.dovecot.test.ts`; script `test:integration:dovecot`. Tests read
  `EMAIL_MCP_DOVECOT_TEST_HOST` / `EMAIL_MCP_DOVECOT_TEST_PORT` and skip when unset.
- Cases: dry run writes nothing; confirm copies; raw bytes equal source; INTERNALDATE kept; copy is
  unread; second run is `duplicate_skipped`; search mode; non-allowlisted domain refused; wrong master
  password → `master_login_failed` and the password is not in the output; missing dest mailbox →
  `dest_mailbox_not_found`; `markUnread=false` keeps `\Seen`.

## 7. Docs

- `docs/deliver-copy-to-mailbox.md`: what it does, config keys, **server setup for the mail admin**
  (create a master user line in `/etc/dovecot/vmail/master-users` with `doveadm pw -s SHA512-CRYPT`,
  file owner/mode, `doveadm reload`, test with `openssl s_client` / `curl imaps://` using
  `user*master`), security notes (master password = read/write to every mailbox; keep it in a 600
  file; allowlist), worked example (5 messages from a supplier thread into a colleague's INBOX —
  no real content), the doveadm follow-up.
- README section, `config.example.toml` block, CHANGELOG entry under Unreleased.

## 8. Acceptance

Unit tests, lint, typecheck, `format:check` pass; Dovecot integration tests pass against the Beelink
container; existing tests unchanged and passing.
