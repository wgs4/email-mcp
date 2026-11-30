# `deliver_copy_to_mailbox` — deliver a copy into another mailbox

Copy one or more messages from a configured account into another mailbox on the **same Dovecot
server**. The default method runs `doveadm copy` on the mail server over SSH, allowed by one sudoers
rule. The recipient's password is never needed. Only the SSH control leg carries commands; no message
bytes travel over it, because Dovecot performs a server-side copy and keeps the raw RFC822 message,
its flags and its INTERNALDATE.

> **Root-equivalent warning.** `itdept ALL=(root) NOPASSWD: /usr/bin/doveadm` is **equivalent to root**
> on the mail server for anyone who holds `itdept`'s SSH key. `doveadm` accepts `-c` and `-o`, which
> can load code as root; the rule is not a sandbox. Keep the key at least as safe as the root
> password, and see [Optional hardening](#33-optional-hardening-recommended).

An optional master-user IMAP method (`method: "imap_master"`) remains available for servers where
`doveadm` over SSH is not set up. It is off unless configured and nothing in the primary path depends
on it.

> **Security.** The doveadm rule is root-equivalent: the SSH account can run any
> `doveadm` command as root, and `-c`/`-o` can load code as root. The optional master user can log in
> as every mailbox over IMAP. Protect the SSH key, keep the domain allowlist tight, and use
> `confirm: false` (the default) first. See [Security notes](#8-security-notes).

---

## 1. What it does

`deliver_copy_to_mailbox` solves the "put these messages in a colleague's mailbox" problem when the
colleague's password is not available and must not be needed. It resolves the source messages through
the configured IMAP account, then either:

- **doveadm (default):** runs `doveadm copy` on the mail server over SSH, with
  `LC_ALL=C sudo -n /usr/bin/doveadm ...`; or
- **master-user IMAP (optional):** logs in as `<target>*<master>` and APPENDs the raw message.

The tool is registered only when `settings.read_only = false` and at least one method is enabled:

- `[mailbox_delivery.doveadm] enabled = true`;
- `[mailbox_delivery.master_user] enabled = true`.

`default_method` selects the method when the caller does not pass `method`.

| Property | Behaviour |
|---|---|
| Message bytes | doveadm copy is server-side: raw RFC822 is kept, including MIME parts and attachments. Only commands cross the SSH leg; the message does not. |
| INTERNALDATE | Kept by Dovecot. |
| Flags | Dovecot's copy keeps the source flags. With `markUnread: true` (default), `\Seen` is removed after the copy. `\Deleted` is always removed. Custom keywords are kept. |
| Duplicate check | The destination is searched by `Message-ID`. A hit is `already_present` on a dry run and `duplicate_skipped` on a write. No `Message-ID` means no dedup and a `failed` item with `no_message_id`. |
| Destination mailbox | Must already exist. A missing mailbox is `dest_mailbox_not_found`; the tool does not create folders in someone else's account. |
| Destination user | Must exist on the mail server. An unknown user is `dest_user_not_found`. |
| Source mailbox | Opened read-only; the source is never modified. |
| Limits | `max_messages` per call (default 50, allowed 1..500). More resolved UIDs than the cap refuses the whole call and writes nothing. |
| Failures | Per-message failures do not stop the batch. Transport failures (sudo, SSH, missing destination mailbox/user) abort the whole call. |

---

## 2. Configuration

Add a `[mailbox_delivery]` section to `config.toml`. Both methods are shown; the master-user block is
optional.

```toml
[mailbox_delivery]
allowed_domains = ["wgsusa.com", "allpedal.com", "warehousespeakers.com"]  # required when enabled
max_messages = 50                     # cap per call (1..500)
default_method = "doveadm"            # "doveadm" | "imap_master"

[mailbox_delivery.doveadm]
enabled = true
ssh_host = "mailserver"               # ssh_config alias or user@host
ssh_port = 23500                      # optional; omit to use ssh_config / 22
doveadm_path = "/usr/bin/doveadm"     # must be absolute, must match the sudoers rule
connect_timeout_seconds = 10
command_timeout_seconds = 60
# Optional: identity file for the SSH login. The loader expands "~".
# identity_file = "~/.ssh/id_ed25519"
# Dovecot login name of each SOURCE account, when it differs from the account's username.
# source_users = { "wgs-usa" = "owner@example.com" }

# Optional second method. Off unless enabled.
[mailbox_delivery.master_user]
enabled = false
username = "mcp-deliver"
password_file = "~/.config/email-mcp/master-user.pass"   # env EMAIL_MCP_MASTER_PASSWORD wins
separator = "*"
# [mailbox_delivery.master_user.imap]  host/port/tls/starttls/verify_ssl — default: source account's imap
```

| Key | Default | Meaning |
|---|---|---|
| `allowed_domains` | `[]` | Exact, lower-cased destination domains. Required and non-empty when a method is enabled. No subdomain wildcard. |
| `max_messages` | `50` | Maximum messages per call. Values above 500 are rejected by config validation. |
| `default_method` | `doveadm` | Method used when the caller omits `method`. Must name an enabled method. |
| `doveadm.enabled` | `false` | Enables the doveadm-over-SSH method. |
| `doveadm.ssh_host` | `mailserver` | SSH destination, either an `ssh_config` alias or `user@host`. |
| `doveadm.ssh_port` | — | Optional SSH port. Omit to let `ssh_config` (or 22) decide. |
| `doveadm.doveadm_path` | `/usr/bin/doveadm` | Absolute path to `doveadm`; must match the sudoers rule exactly. |
| `doveadm.connect_timeout_seconds` | `10` | SSH connect timeout. |
| `doveadm.command_timeout_seconds` | `60` | Per-command wall-clock timeout. |
| `doveadm.identity_file` | — | Optional SSH identity file. The loader expands `~`; must resolve to an absolute path. |
| `doveadm.source_users` | `{}` | Map of configured source account name to its Dovecot login name, when different. |
| `master_user.allow_insecure_auth` | `false` | Test-only: allow a plaintext master login on a loopback/private host. Never for production. |
| `master_user.*` | disabled | Optional IMAP master-user method; see [section 6](#6-optional-master-user-imap-method). |

### Input

| Input | Default | Notes |
|---|---|---|
| `sourceAccount` | — | A configured account name. |
| `sourceMailbox` | `INBOX` | Sanitized mailbox name. |
| `emailIds` | — | One UID or an array of UIDs. Exactly one of `emailIds` / `search`. |
| `search` | — | `{ from, to, subject, query, since, before, on }`, run as `UID SEARCH` in the source mailbox. |
| `destAddress` | — | Target mailbox owner, `local@domain`. Its domain must be in `allowed_domains`. |
| `destMailbox` | `INBOX` | Must exist. |
| `markUnread` | `true` | `true` removes `\Seen` after the copy; `false` keeps the source flags. |
| `confirm` | `false` | `false` is a dry run and writes nothing. `true` copies. |
| `method` | `default_method` | `"doveadm"` or `"imap_master"`. A method that is not enabled returns `method_not_enabled`. |

Every result includes `"method": "doveadm"` or `"method": "imap_master"`.

---

## 3. Server setup (one time, by the mail admin)

This is the primary doveadm path. It assumes the mail server is Dovecot 2.3 and that the SSH account
is `itdept`.

### 3.1 Check doveadm's path

```bash
ssh -p 23500 itdept@192.168.1.147
which doveadm
```

It must print:

```text
/usr/bin/doveadm
```

If it prints a different path, either create a symlink at `/usr/bin/doveadm` or change both the
sudoers rule and `doveadm_path` to the same absolute path. They must match exactly.

### 3.2 Add the sudoers rule

```bash
sudo visudo -f /etc/sudoers.d/email-mcp-doveadm
```

Add exactly this line, save and exit:

```text
itdept ALL=(root) NOPASSWD: /usr/bin/doveadm
```

Then set the mode and validate the file:

```bash
sudo chmod 0440 /etc/sudoers.d/email-mcp-doveadm
sudo visudo -cf /etc/sudoers.d/email-mcp-doveadm
```

It must print:

```text
/etc/sudoers.d/email-mcp-doveadm: parsed OK
```

Before relying on the tool, accept the SSH host key once **from the machine that runs
`email-mcp`**. The tool uses `BatchMode=yes`, which never prompts; an unknown host key is reported as
`ssh_failed`:

```bash
ssh -p 23500 itdept@<server> true
```

Test the rule without a password prompt on the server:

```bash
sudo -n /usr/bin/doveadm user '*' | head -3
```

If that prints mail users, the rule works. If it asks for a password or says `sudo: a password is
required`, the rule is missing, the path is different, or the file mode is wrong.

### 3.3 Optional hardening (recommended)

Replace the raw rule with a root-owned wrapper that accepts only the five subcommand shapes this
tool builds. The wrapper hard-codes `/usr/bin/doveadm`, so `which doveadm` must still print exactly
that path (section 3.1). It refuses every option except `-u`/`--` in the expected positions, and it
refuses wildcard users/mailboxes and non-numeric UIDs.

Copy it from the machine that runs `email-mcp` — do not assume the repo exists on the mail server:

```bash
scp -P 23500 scripts/email-mcp-doveadm-wrapper.sh itdept@<server>:/tmp/email-mcp-doveadm
# then, as root / the mail admin on the server:
sudo install -o root -g root -m 0755 /tmp/email-mcp-doveadm /usr/local/sbin/email-mcp-doveadm
```

Then use this sudoers line instead of the raw one:

```text
itdept ALL=(root) NOPASSWD: /usr/local/sbin/email-mcp-doveadm
```

and set:

```toml
[mailbox_delivery.doveadm]
doveadm_path = "/usr/local/sbin/email-mcp-doveadm"
```

**Optional domain allowlist.** If `/etc/email-mcp-doveadm.domains` exists (root-owned, one domain
per line), the wrapper requires every `-u` and `user` value to be `local@domain` with a domain in
that file. Without the file, the wrapper accepts any non-wildcard user.

```bash
# on the mail server, as root / the mail admin
sudo tee /etc/email-mcp-doveadm.domains >/dev/null <<'EOF'
wgsusa.com
allpedal.com
warehousespeakers.com
EOF
sudo chown root:root /etc/email-mcp-doveadm.domains
sudo chmod 0644 /etc/email-mcp-doveadm.domains
```

**What the wrapper does and does not fix.** It removes the raw rule's root-equivalence (`-c`/`-o`,
shells, other doveadm subcommands). It does **not** reduce the wrapper's own subcommands to the
caller's own mail: the SSH account can still read, copy and flag mail of **every user it accepts**.
Pin domains with the allowlist file and protect `itdept`'s SSH key as carefully as the root password.
The wrapper cannot make `doveadm` safe for arbitrary input; it restricts what the SSH account can
ask sudo to run. Validate the sudoers file with `visudo -cf` exactly as above.

### 3.4 What the rule allows

**The rule is equivalent to root.** Only the binary path is restricted. `itdept` may run any
`doveadm` command as root, and `doveadm` accepts `-c` (config file) and `-o` (setting override),
which can load code as root (`-o mail_plugin_dir=... -o mail_plugins=...` is the classic example).
`doveadm` can also read, copy, flag, move and delete messages in every mailbox on the server.
Protect `itdept`'s SSH key as carefully as the root password. Key login only is configured on the
test server; do the same on the real host.

### 3.5 Remove the rule

```bash
sudo rm /etc/sudoers.d/email-mcp-doveadm
sudo -n /usr/bin/doveadm user '*'   # must now fail
```

Removing the rule does not touch any mail. It only removes the delivery path.

## 4. How the doveadm method works

1. Resolve the source UIDs (direct UIDs, or `UID SEARCH` in the source mailbox) together with the
   source mailbox's UIDVALIDITY. Fetch each source message read-only over IMAP: flags, INTERNALDATE,
   envelope and size. The doveadm path does not fetch the raw body; the optional `imap_master` path
   does, because it APPENDs it.
2. **Source check:** `doveadm fetch -u '<srcUser>' 'guid hdr.message-id' mailbox '<srcMailbox>' uid
   '<uid>'`. The Message-ID must equal the one IMAP returned; the immutable Dovecot message GUID is
   retained for the COPY. A mismatch or empty result is a per-item `source_mismatch`, usually because
   the source account is not on this server or `source_users` is wrong. A missing/invalid GUID is
   refused rather than falling back to a weaker UID-only copy. GUIDs are validated before use:
   pure hex (mdbox/other backends) or the maildir form with its timestamp/pid/hostname plus `S=`/`W=`
   sizes (hostnames such as `mail`, `wgs-mail01`, `mail.example.com` are all accepted); anything
   outside the conservative GUID character set is refused.
3. **Destination check:** `doveadm mailbox status -u '<dest>' messages '<destMailbox>'`.
   - exit 67 / "User doesn't exist" → `dest_user_not_found` (call-level);
   - any other non-zero exit (for example 68 / "Mailbox doesn't exist") →
     `dest_mailbox_not_found` (call-level, nothing written).
4. **Dedup:** `doveadm search -u '<dest>' mailbox '<destMailbox>' header 'Message-ID' '<msgid>'`.
   Dovecot prints one line per hit as `<mailbox-guid> <uid>`; the UID is the last token. HEADER
   search is a case-insensitive substring, so every candidate UID is then
   `doveadm fetch -u '<dest>' 'hdr.message-id' mailbox '<destMailbox>' uid '<candidate>'` and compared
   exactly. Only exact Message-ID matches count. A candidate that cannot be read makes the verification
   inconclusive (`dedup_inconclusive`) and nothing is written; only a candidate confirmed gone is
   skipped. An exact match is `already_present` (dry run) or `duplicate_skipped` (confirm).
5. **Copy (confirm only):**
   `doveadm copy -u '<dest>' '<destMailbox>' user '<srcUser>' mailbox '<srcMailbox>' uid '<uid>'
   guid '<guid>'`. The copy predicate is bound to the verified GUID, not the searchable Message-ID, so
   a reused UID cannot copy replacement mail. Dovecot keeps the raw bytes, flags and INTERNALDATE.
5a. **Decide from the destination.** Re-read the source `guid hdr.message-id` as an explanation, then
   repeat the exact search from step 4 and subtract the pre-copy set:
   - exactly one new UID → `copied`; remove `\Seen` (and `\Deleted` when present);
   - zero new UIDs → `failed`: `source_changed` if the source re-check differs, otherwise
     `copy_selected_nothing`;
   - more than one new UID → `copied` with the warning `dest_uid_ambiguous`, flags untouched.
   The audit line is written after this decision. A changed/expired source only explains a zero; it
   does not turn a real one-UID destination result into a failure.
6. **Audit:** write the per-message audit line once the destination decision is known. A transport
   failure before the decision is `delivery_outcome_unknown`; a failure after it is a flag warning.
7. **Unread (confirm, `markUnread`):** `doveadm flags remove -u '<dest>' '\Seen' mailbox
   '<destMailbox>' uid '<destUid>'`. `\Deleted` is removed too. With `markUnread: false`, the copied
   flags are left alone. A flag failure is the warning `unread_flag_failed`, not a lost copy.

Dovecot treats the root mailbox name `INBOX` case-insensitively. The tool canonicalizes bare `INBOX`
and the **leading** `INBOX` component of `inbox/Sub` or `inbox.Sub` before using it in the destination
mutex key and in every command; a non-leading `INBOX` component and all other mailbox names keep their
case.


Every remote argument is single-quoted; arguments containing NUL, CR or LF are refused, as are
option-shaped values (a mailbox or user starting with `-`). Every command places `--` after its
options (the Dovecot 2.3 test server accepts this for all five subcommands). The only subcommands the
tool will run are `fetch`, `search`, `copy`, `flags` and `mailbox`. Only the SSH control leg carries
commands; no message bytes travel over it in this version.

A per-destination in-process mutex serializes dedup → copy → discovery → flags, so two concurrent
calls to the same mailbox cannot both copy the same message. The lock is per **process**: two separate
`email-mcp` processes do not coordinate with each other. A transport failure mid-batch returns the
results and audit lines gathered so far plus the call-level `error_kind`. If the failure happened
during or after COPY/APPEND was sent, the current item is `failed` with `delivery_outcome_unknown`
(its audit line says the outcome is unknown); only untouched trailing items are `failed` with
`not_attempted`.

A dry run performs steps 1-4 (including the source check, destination check and dedup search) and
issues no `copy` or `flags` commands.

### Error kinds

| `error_kind` | Meaning | What to do |
|---|---|---|
| `method_not_enabled` | The requested method is not enabled in `[mailbox_delivery]`. | Enable it or pick an enabled `method`. |
| `dest_address_invalid` | `destAddress` is not a plain `local@domain` address. | Correct the address. |
| `dest_domain_not_allowed` | The destination domain is not in `allowed_domains`. | Add the exact domain or choose another recipient. |
| `sudo_denied` | The SSH user could not run the sudoers rule. | Add the exact line from section 3 (or the wrapper rule). |
| `ssh_failed` | SSH itself failed (connection, host key, key, port). | Check ssh_host/port/key/known_hosts. |
| `source_changed` | UIDVALIDITY or the message GUID changed while the operation ran. | Retry; the GUID-bound copy selected nothing. |
| `source_mismatch` | `doveadm fetch` did not return the same Message-ID/usable GUID as IMAP. | Check `source_users` and that the source is on this server. |
| `source_mailbox_invalid`, `dest_mailbox_invalid` | Empty/wildcard mailbox name, or one starting with `-`. | Use a normal mailbox name. |
| `source_user_invalid` | A doveadm user value starts with `-`. | Fix the configured login name. |
| `dedup_inconclusive` | A HEADER candidate could not be read, so "no duplicate" is unproven. | Nothing was written; retry once the server is reachable. |
| `delivery_outcome_unknown` | COPY/APPEND may have reached the server but no exit status was received. | **Run a dry run.** It reports `already_present` if the copy landed; do not blindly retry confirm. |
| `copy_selected_nothing` | COPY exited 0, the source identity is unchanged, and the destination diff found no new exact message. | Check the destination and retry confirm; the copy did not land. |
| `not_attempted` | The item was not processed because an earlier transport failure aborted the batch. | Retry after the transport problem is fixed. |
| `no_message_id` | The source message has no usable Message-ID. | Use a message with a valid Message-ID (doveadm cannot dedup or discover it). |
| `dest_mailbox_not_found` | The destination mailbox does not exist (doveadm exit 68). | Create it or choose an existing mailbox. |
| `dest_user_not_found` | The destination user does not exist (doveadm exit 67). | Check the address/domain. |
| `too_many_messages` | More UIDs than `max_messages`; nothing was written. | Narrow the selection or raise `max_messages`. |
| `no_selection` | Neither `emailIds` nor `search` was provided, or both were. | Provide exactly one. |
| `master_insecure_transport` | Optional IMAP method: plaintext login is refused. | Set TLS/STARTTLS; `allow_insecure_auth` is test-only. |
| `master_password_missing`, `master_password_file_insecure`, `master_login_failed` | Optional IMAP method only. | Fix the master-user credential/setup. |

Per-message failures use `status: "failed"` with the same `error_kind` on the item.

---

## 5. Worked example — a supplier thread into a colleague's INBOX

Scenario: the owner of the configured `work` account has five supplier messages in `INBOX`. A
colleague needs to read them as if they had been Cc'd. No real message content is shown.

### Step 1: find the source UIDs

Use `search_emails` on `work` / `INBOX` with the supplier address and subject, or any other filter.
Note the five UIDs. (`search` on `deliver_copy_to_mailbox` can do this too; `emailIds` is used here to
make "exactly five" explicit.)

### Step 2: dry run

```json
{
  "sourceAccount": "work",
  "sourceMailbox": "INBOX",
  "emailIds": ["101", "102", "103", "104", "105"],
  "destAddress": "colleague@example.com",
  "destMailbox": "INBOX",
  "markUnread": true,
  "confirm": false,
  "method": "doveadm"
}
```

The response starts with:

```text
Dry run: 5 would be copied to colleague@example.com INBOX, 0 already present. Nothing was written.
Call again with confirm=true to copy.
```

and the JSON body lists five results with `"status": "would_copy"`, `"method": "doveadm"` and
`"dest_uid": null`. Nothing was written; the dry run also proved the SSH, sudo and destination checks.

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
  "confirm": true,
  "method": "doveadm"
}
```

The response starts with `Copied 5/5 (0 already present, 0 failed).` and each result has
`"status": "copied"` plus a `dest_uid`. Running the same call again reports `duplicate_skipped` for all
five and copies nothing.

If one message in the batch cannot be copied, the other four still are; the failed entry carries an
`error_kind` and the tool returns `isError: true`.

---

## 6. Optional: master-user IMAP method

Use this only when the server does not offer the doveadm-over-SSH path. It needs a Dovecot master user
and a password file. The tool logs in as `<destAddress><separator><username>` and APPENDs the raw
message, keeping INTERNALDATE and filtering flags.

```toml
[mailbox_delivery]
allowed_domains = ["example.com"]
max_messages = 50
default_method = "imap_master"

[mailbox_delivery.master_user]
enabled = true
username = "mcp-deliver"
password_file = "~/.config/email-mcp/master-user.pass"   # env EMAIL_MCP_MASTER_PASSWORD wins
separator = "*"
# [mailbox_delivery.master_user.imap]
# host = "mail.example.com"
# port = 993
# tls = true
# starttls = false
# verify_ssl = true
```

The password is resolved at call time: `EMAIL_MCP_MASTER_PASSWORD` first, otherwise the first line of
`password_file`. A missing password is `master_password_missing`; a password file with group/other
permission bits is `master_password_file_insecure`. The password is never stored in `AppConfig`, never
logged and never returned.

The login must use TLS (`tls = true`) or mandatory STARTTLS (`tls = false`, `starttls = true`).
A plaintext login is refused with `master_insecure_transport` unless `allow_insecure_auth = true`
and the host is loopback/private; that flag exists only for the disposable test server. Setting
`starttls = true` makes STARTTLS mandatory (ImapFlow `doSTARTTLS`), so the login fails before the
password is sent if the server does not offer it.

### Server setup

The server needs a master passdb pointing at `/etc/dovecot/vmail/master-users`, with `master = yes`,
and `auth_master_user_separator = *`:

```conf
auth_master_user_separator = *

passdb {
  driver = passwd-file
  master = yes
  result_success = continue
  args = username_format=%u /etc/dovecot/vmail/master-users
}
```

`result_success = continue` makes Dovecot confirm that the target user exists in the normal passdb.

Create the user:

```bash
doveadm pw -s SHA512-CRYPT
# {SHA512-CRYPT}$6$...
```

Add one line to `/etc/dovecot/vmail/master-users`:

```text
mcp-deliver:{SHA512-CRYPT}$6$...
```

The auth process runs as the unprivileged `dovecot` user, so it needs group read:

```bash
sudo chown root:dovecot /etc/dovecot/vmail/master-users
sudo chmod 640 /etc/dovecot/vmail/master-users
sudo doveadm reload
```

Test a login:

```bash
openssl s_client -connect mail.example.com:993 -crlf
```

At the IMAP greeting:

```text
a LOGIN "someone@example.com*mcp-deliver" "<password>"
a OK [CAPABILITY ...] Logged in
b LOGOUT
```

Rotate by replacing the line, reloading Dovecot, updating the password file or environment, and
testing that the old password fails. Remove the line (and reload) to disable the method.

---

## 7. Audit log

On a real write (`confirm: true`, either method), the tool writes one local audit line **per message**
to:

```text
~/.local/share/email-mcp/audit.log
```

Each line records the operation, source account, source mailbox, source UID, Message-ID,
destination address, destination mailbox, status and destination UID. It does **not** record the
subject, body, attachments, SSH key or any password. A dry run writes one summary line with
`dry_run: true` and the count. Audit failure is reported as an `audit_log_skipped` warning and never
fails the copy.

---

## 8. Security notes

- **The doveadm rule is root-equivalent.** It lets `itdept` run any `doveadm` command as root, and
  `doveadm -c`/`-o` can load code as root. It can read or change every mailbox on the server. Use the
  optional wrapper from section 3.3 if you need a tighter sudo surface. Protect the SSH private key;
  use key-only login and no password.
- **The optional master user is also server-wide.** Its password authenticates as any user on the
  server. Keep it in a mode-600 file or the environment, use a dedicated account, and rotate it.
- **The domain allowlist is the app-level guard.** `allowed_domains` is exact and required; there is no
  subdomain wildcard. It limits where this tool will deliver, not what the credential can do if it
  leaks.
- **Dry run first.** `confirm: false` is the default. It validates the addresses, performs the SSH,
  source and destination checks, and writes nothing.
- **No mailbox creation.** The destination must already exist. The tool will not create folders in
  another user's account.
- **Read-only mode wins.** With `settings.read_only = true` the tool is not registered at all.
- **Audit.** Keep `~/.local/share/email-mcp/audit.log` on a machine only the operator can read.

---

## 9. Follow-up: `doveadm save` (not built)

A future extension could use `doveadm save` to create messages without a source mailbox. It is not
built because it would send message bytes over SSH, which this version deliberately avoids. Only the
SSH control leg carries commands; the source is read read-only over IMAP and Dovecot copies
server-side. Revisit it only
if a caller needs to inject a message that is not already in a mailbox on the server.

---

## 10. Run the Dovecot integration tests

The tests use a disposable container on the remote Docker host. It exposes IMAP on `31143` and SSH on
`31022`, uses fake users and a disposable ed25519 key generated by the script, and is **test-only**.

```bash
scripts/dovecot-test-server.sh up
EMAIL_MCP_DOVECOT_TEST_HOST=<docker-host> pnpm test:integration:dovecot
scripts/dovecot-test-server.sh status
scripts/dovecot-test-server.sh down
```

The tests skip themselves when `EMAIL_MCP_DOVECOT_TEST_HOST` is unset. Optional overrides:

```bash
EMAIL_MCP_DOVECOT_TEST_PORT=31143
EMAIL_MCP_DOVECOT_TEST_SSH_PORT=31022
EMAIL_MCP_DOVECOT_TEST_SSH_KEY=test/dovecot/.keys/id_ed25519
```

JUnit and JSON output land in `reports/dovecot-results.xml` and `reports/dovecot-results.json`.

The container publishes only `<docker-host>:31143` and `<docker-host>:31022`. The image is Debian
bookworm with Dovecot 2.3.19: the official `dovecot/dovecot:2.3.21` image is bullseye-based and its
security archive no longer serves the `openssh-server` and `sudo` packages apt needs. The doveadm
behaviour the tests rely on is the 2.3 series behaviour. `itdept` has the raw root-equivalent rule;
`wrapped` has only the optional wrapper rule; `nosudo` has the same key and no rule (the negative
control).
