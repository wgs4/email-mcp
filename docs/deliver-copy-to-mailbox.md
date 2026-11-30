# `deliver_copy_to_mailbox` — deliver a copy into another mailbox

Copy one or more messages from a configured account into another mailbox on the **same Dovecot
server**, without knowing the recipient's password. The copy is a native IMAP APPEND: the raw RFC822
message is kept byte-for-byte (From, To, Cc, Date, Message-ID, MIME, attachments), the original
INTERNALDATE is kept, and the message arrives unread by default.

> **Security.** The Dovecot master user this tool uses can log in as **every mailbox on the server**.
> Keep its password in a mode-600 file or the environment, enable the tool only on a machine that is
> allowed to hold that credential, and use `confirm: false` (the default) first. See
> [Security notes](#7-security-notes).

---

## 1. What it does

`deliver_copy_to_mailbox` solves the "put these messages in a colleague's mailbox" problem when the
colleague's password is not available and must not be needed. It logs in to Dovecot with a dedicated
**master user**:

```
<target-address>*<master-username>
```

Dovecot splits the username at `auth_master_user_separator` (`*` on our server) and opens a session
that acts as the target user. The tool only appends; it never reads, flags, moves or deletes anything
in the destination, and it never creates a destination mailbox.

The tool is registered only when both of these are true:

- `[master_user] enabled = true` in `config.toml`;
- `settings.read_only = false`.

The master password is resolved at call time, not at startup: a missing or insecure password file
is reported by the call (see below), and the tool stays registered.

The code lives in `src/routing/mailbox-delivery.ts` (`MailboxDeliverer`) and
`src/tools/deliver-copy.tool.ts` (the MCP tool).

### Copy semantics

| Property | Behaviour |
|---|---|
| Message bytes | Raw RFC822 source is APPENDed unchanged, including MIME parts and attachments. |
| INTERNALDATE | Kept from the source message. |
| Flags | `\Recent` and `\Deleted` are always dropped. `markUnread: true` (default) also drops `\Seen`; `markUnread: false` keeps the source flags. Custom keywords are kept. |
| Duplicate check | If the source has a `Message-ID`, the destination is searched for it. A hit is `already_present` on a dry run and `duplicate_skipped` on a write. No `Message-ID` means no dedup, with a `no_message_id` warning. |
| Destination mailbox | Must already exist. The tool returns `dest_mailbox_not_found`; it does not create folders in someone else's account. |
| Source mailbox | Opened read-only; the source is never modified. |
| Limits | `max_messages` per call (default 50, allowed 1..500). More resolved UIDs than the cap refuses the whole call and writes nothing. |
| Failures | Per-message failures do not stop the batch. A master login failure aborts the whole call. |

---

## 2. Configuration

Add an optional `[master_user]` section to `config.toml`. All keys are shown with their defaults.

```toml
[master_user]
enabled = false                       # tool is registered only when true
username = "mcp-deliver"              # Dovecot master user name
password_file = "~/.config/email-mcp/master-user.pass"  # first line, trimmed
separator = "*"                       # Dovecot auth_master_user_separator
allowed_domains = ["wgsusa.com", "allpedal.com", "warehousespeakers.com"]  # REQUIRED, non-empty
max_messages = 50                     # cap per call (1..500)

# Optional: IMAP server for the master login. When absent, the source
# account's [accounts.imap] settings are used.
# [master_user.imap]
# host = "mail.example.com"
# port = 993
# tls = true
# starttls = false
# verify_ssl = true
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Registers `deliver_copy_to_mailbox`. |
| `username` | — | The master user name from the server's master passwd-file. |
| `password_file` | — | File containing the master password on its first line. `~` is expanded. Ignored when `EMAIL_MCP_MASTER_PASSWORD` is set. |
| `separator` | `*` | Must match Dovecot's `auth_master_user_separator`. One character, not alphanumeric and not `@`. |
| `allowed_domains` | — | Exact, lower-cased destination domains. Required and non-empty when enabled. No subdomain wildcard. |
| `max_messages` | `50` | Maximum messages per call. Values above 500 are rejected by config validation. |
| `imap` | source account's IMAP | Host/port/TLS settings for the master login. Useful when the configured source account connects through a different address than the master user should use. |

**Password resolution.** At call time the tool:

1. uses `EMAIL_MCP_MASTER_PASSWORD` when set;
2. otherwise reads the first line of `password_file`, trimmed;
3. otherwise returns `master_password_missing`;
4. refuses a password file with any group/other permission bits (`mode & 0o077`) with
   `master_password_file_insecure`, naming the path and telling you to `chmod 600`.

The password is never stored in the parsed `AppConfig` and never appears in tool output, errors, logs
or audit lines.

The tool's input is:

| Input | Default | Notes |
|---|---|---|
| `sourceAccount` | — | A configured account name. |
| `sourceMailbox` | `INBOX` | Sanitized mailbox name. |
| `emailIds` | — | One UID or an array of UIDs. Exactly one of `emailIds` / `search`. |
| `search` | — | `{ from, to, subject, query, since, before, on }`, run as `UID SEARCH` in the source mailbox. |
| `destAddress` | — | Target mailbox owner, `local@domain`. Its domain must be in `allowed_domains`. |
| `destMailbox` | `INBOX` | Must exist. |
| `markUnread` | `true` | `true` appends without `\Seen`; `false` keeps the source flags. |
| `confirm` | `false` | `false` is a dry run and writes nothing. `true` appends. |

---

## 3. Server setup for the mail admin

This section is for the person who runs Dovecot. It assumes Dovecot **2.3** and a virtual-mailbox
layout like ours (`maildir:/var/vmail/%d/%n/Maildir`).

### 3.1 Prerequisites

The server needs:

- a master passdb pointing at `/etc/dovecot/vmail/master-users`, with `master = yes`;
- `auth_master_user_separator = *` (already configured on our server);
- a normal passdb + userdb so Dovecot can confirm the target user exists.

The relevant part of `dovecot.conf`:

```conf
auth_master_user_separator = *

passdb {
  driver = passwd-file
  master = yes
  result_success = continue
  args = username_format=%u /etc/dovecot/vmail/master-users
}

# ... the normal passdb and userdb follow, e.g. passwd-file or SQL ...
```

`result_success = continue` makes Dovecot continue to the normal passdb after the master password
matches, so a login for a **nonexistent** target user is refused instead of creating one. If your
normal passdb cannot verify a user without that user's password (PAM, or LDAP without
`auth_bind = yes`), `result_success = continue` cannot be used; check the behaviour in that setup
before enabling the tool.

### 3.2 Create the master user

Generate a SHA512-CRYPT hash:

```bash
doveadm pw -s SHA512-CRYPT
# Enter new password:
# Retype new password:
# {SHA512-CRYPT}$6$...
```

Add one line to `/etc/dovecot/vmail/master-users`:

```text
mcp-deliver:{SHA512-CRYPT}$6$...
```

Use a dedicated account (`mcp-deliver`), not a personal login. The master passwd-file has the same
simple `user:password` format as any passwd-file; the `{SHA512-CRYPT}` prefix tells Dovecot which
scheme the hash uses.

### 3.3 Owner and mode

The auth process runs as the unprivileged `dovecot` user, not as root. It needs to **read** the file:

```bash
sudo chown root:dovecot /etc/dovecot/vmail/master-users
sudo chmod 640 /etc/dovecot/vmail/master-users
```

The file must not be world-readable or writable by the mail users. Our test image uses exactly the
same `root:dovecot 0640` layout; with a root-owned `0600` file the auth process cannot open it and
every login fails with a permission error in the Dovecot log.

### 3.4 Reload and test a login

```bash
sudo doveadm reload
```

Test with an IMAP client. From a shell:

```bash
openssl s_client -connect mail.example.com:993 -crlf
```

After the TLS handshake, at the `* OK` greeting:

```text
a LOGIN "someone@example.com*mcp-deliver" "<password>"
a OK [CAPABILITY ...] Logged in
b LOGOUT
```

Replace `someone@example.com` with a real target mailbox and `<password>` with the master password.
`a OK` proves the master user can act as that target. A failed login returns `a NO`; check
`/var/log/mail.log` (or `doveadm log errors`) for the reason.

For a quick server-side check without TLS, `doveadm auth test` can also be used, but the IMAP login
above is the exact path the tool takes.

### 3.5 Rotate or remove

**Rotate:**

1. `doveadm pw -s SHA512-CRYPT` and generate a new hash.
2. Replace the `mcp-deliver:` line in `/etc/dovecot/vmail/master-users`.
3. Keep `root:dovecot 0640`.
4. `sudo doveadm reload`.
5. Update `password_file` or `EMAIL_MCP_MASTER_PASSWORD` on every machine that uses the tool.
6. Test the new login and confirm the old password now fails.

**Remove:**

1. Delete or comment out the `mcp-deliver:` line.
2. `sudo doveadm reload`.
3. Confirm a login with the old master password is refused.
4. Set `[master_user] enabled = false` and restart the MCP server so the tool disappears.

Removing the line does not touch any mail. It only removes the master login.

---

## 4. Worked example — a supplier thread into a colleague's INBOX

Scenario: the owner of the configured `work` account has five supplier messages in `INBOX`. A
colleague needs to read them as if they had been Cc'd. No real message content is shown here.

### Step 1: find the source UIDs

Use `search_emails` on `work` / `INBOX` with the supplier address and subject, or any other filter.
Note the five UIDs. (The `search` input on `deliver_copy_to_mailbox` can do this too; `emailIds` is
used here to make "exactly five" explicit.)

### Step 2: dry run

```json
{
  "sourceAccount": "work",
  "sourceMailbox": "INBOX",
  "emailIds": ["101", "102", "103", "104", "105"],
  "destAddress": "colleague@example.com",
  "destMailbox": "INBOX",
  "markUnread": true,
  "confirm": false
}
```

The response starts with:

```text
Dry run: 5 would be copied to colleague@example.com INBOX, 0 already present. Nothing was written.
Call again with confirm=true to copy.
```

and the JSON body lists five results with `"status": "would_copy"` and `"dest_uid": null`. Nothing was
written; the dry run also proved the master login worked.

### Step 3: confirm

Send the same call with `"confirm": true`:

```json
{
  "sourceAccount": "work",
  "sourceMailbox": "INBOX",
  "emailIds": ["101", "102", "103", "104", "105"],
  "destAddress": "colleague@example.com",
  "destMailbox": "INBOX",
  "markUnread": true,
  "confirm": true
}
```

The response starts with `Copied 5/5 (0 already present, 0 failed).` and each result has
`"status": "copied"` plus a `dest_uid`. Running the same call again reports `duplicate_skipped` for
all five and appends nothing.

If one message in the batch cannot be copied, the other four still are; the failed entry carries an
`error_kind` and the tool returns `isError: true`.

---

## 5. Output and error kinds

Every call returns a JSON body with `dry_run`, `source_account`, `source_mailbox`, `dest_address`,
`dest_mailbox`, `mark_unread`, and a `results` array. Each result has:

```json
{
  "source_uid": 101,
  "message_id": "<...>",
  "date": "...",
  "from": "...",
  "subject": "...",
  "size_bytes": 12345,
  "status": "would_copy|already_present|copied|duplicate_skipped|failed",
  "dest_uid": null,
  "error_kind": null,
  "error_message": null,
  "warnings": []
}
```

Top-level failures use these kinds:

| `error_kind` | Meaning |
|---|---|
| `no_selection` | Neither `emailIds` nor `search` was provided, or both were. |
| `dest_address_invalid` | `destAddress` is not a plain `local@domain` address. |
| `dest_domain_not_allowed` | The destination domain is not in `allowed_domains`. |
| `master_password_missing` | No environment password and no usable password file. |
| `master_password_file_insecure` | The password file has group/other permission bits. |
| `master_login_failed` | Dovecot rejected the master login. The password is never included. |
| `dest_mailbox_not_found` | The destination mailbox does not exist. |
| `too_many_messages` | More UIDs than `max_messages`; nothing was written. |

Messages without a `Message-ID` get a `no_message_id` warning, because dedup is impossible for them.
A failed audit write adds `audit_log_skipped` and never fails the copy.

---

## 6. Audit log

On a real write (`confirm: true`), the tool writes one local audit line **per message** to the usual
audit log:

```text
~/.local/share/email-mcp/audit.log
```

Each line records the operation, source account, source mailbox, source UID, Message-ID, destination
address, destination mailbox, status and destination UID. It does **not** record the subject, the
body, attachments, or the master password. A dry run writes one summary line with `dry_run: true`
and the count.

Audit failure is not allowed to fail a copy: the result gets an `audit_log_skipped` warning.

---

## 7. Security notes

- **The master password is server-wide.** It is not scoped to a mailbox or a domain. Anyone who has
  it can authenticate as any user on that Dovecot server and read, append, flag, move and delete
  their mail over IMAP. Treat it like a domain-admin credential.
- **Store it in a mode-600 file or the environment.** The tool refuses a password file with
  group/other bits. If you use `EMAIL_MCP_MASTER_PASSWORD`, keep it out of shell history and process
  listings where possible (a secret manager or a protected systemd/launchd environment is better
  than an interactive export).
- **Use a dedicated master user.** `mcp-deliver` should do nothing else. Do not reuse a personal
  login or a password that is valid anywhere else.
- **The domain allowlist is the app-level guard.** `allowed_domains` is exact and required; there is
  no subdomain wildcard. It limits where this tool will deliver, but it does **not** limit what the
  credential can do if it leaks.
- **Dry run first.** `confirm: false` is the default. It validates the addresses, performs the master
  login, resolves the source messages and checks the destination, but writes nothing.
- **No mailbox creation.** The destination must already exist. The tool will not create folders in
  another user's account.
- **Rotate on any suspicion.** Replace the passwd-file line, reload Dovecot, update the caller and
  test that the old password fails. Removing the line is enough to disable the path.
- **Read-only mode wins.** With `settings.read_only = true` the tool is not registered at all.

---

## 8. Follow-up: doveadm over SSH (not built)

A future alternative is to run `doveadm save -u <user> -m INBOX` over SSH on the mail server. It is
**not** implemented, for these reasons:

- it needs shell access from the MCP host to the mail server, plus a sudo rule for `doveadm`; that is
  a larger and less auditable surface than an IMAP credential;
- the IMAP path already works with the same master-user provisioning the server has, and it keeps
  the raw bytes, INTERNALDATE, flags, dedup and per-message results under the tool's control;
- `doveadm save` delivers into a mailbox directly and would need separate handling for quotas,
  mailbox creation, duplicates and audit;
- there is no current need that IMAP master login cannot meet.

Revisit it only if master-user IMAP login is unavailable or if a mailbox must be written without an
IMAP session.

---

## 9. Run the Dovecot integration tests

The suite uses a disposable Dovecot 2.3.21 container on the remote Docker host. It is **test-only**:
plain IMAP, no TLS, fake users and published passwords. Do not reuse its configuration anywhere else.

```bash
scripts/dovecot-test-server.sh up
EMAIL_MCP_DOVECOT_TEST_HOST=192.168.1.196 pnpm test:integration:dovecot
scripts/dovecot-test-server.sh status
scripts/dovecot-test-server.sh down
```

The port defaults to `31143`; override it with `EMAIL_MCP_DOVECOT_TEST_PORT`. The tests skip
themselves when `EMAIL_MCP_DOVECOT_TEST_HOST` is unset. JUnit and JSON output land in
`reports/dovecot-results.xml` and `reports/dovecot-results.json`.

The container publishes only `192.168.1.196:31143` and is named `email-mcp-test-dovecot`. The script
accepts `DOVECOT_TEST_CONTEXT` (Docker context, default `beelink-docker`),
`DOVECOT_TEST_BIND` (default `192.168.1.196`) and `DOVECOT_TEST_PORT` (default `31143`).
