# PRD v2 amendment: doveadm over SSH is the PRIMARY method (David, 2026-11-30 13:15 CST)

This amends `docs/PRD-deliver-copy-to-mailbox.md`. Where they disagree, THIS file wins.

## A. Why
David does not want a Dovecot master user. Delivery runs on the mail server itself with `doveadm`,
reached over SSH, allowed by ONE narrow sudoers rule David adds himself:

```
itdept ALL=(root) NOPASSWD: /usr/bin/doveadm
```

The master-user IMAP method stays as an OPTIONAL second method (`method: "imap_master"`), off unless
configured. Nothing in the doveadm path depends on it.

## B. Config (replaces the top-level `[master_user]` section)

```toml
[mailbox_delivery]
allowed_domains = ["wgsusa.com", "allpedal.com", "warehousespeakers.com"]  # REQUIRED, non-empty
max_messages = 50                     # cap per call (1..500)
default_method = "doveadm"            # "doveadm" | "imap_master"

[mailbox_delivery.doveadm]
enabled = true
ssh_host = "mailserver"               # ssh_config alias or user@host (same regex as maildir.ssh_host)
ssh_port = 23500                      # optional; omit to use ssh_config / 22
doveadm_path = "/usr/bin/doveadm"     # must be absolute, must match the sudoers rule
connect_timeout_seconds = 10
command_timeout_seconds = 60
# Dovecot login name of each SOURCE account, when it differs from the account's `username`.
# source_users = { "wgs-usa" = "david@example.com" }

[mailbox_delivery.master_user]        # optional second method
enabled = false
username = "mcp-deliver"
password_file = "~/.config/email-mcp/master-user.pass"   # env EMAIL_MCP_MASTER_PASSWORD wins
separator = "*"
# [mailbox_delivery.master_user.imap]  host/port/tls/starttls/verify_ssl — default: source account's imap
```

Camel type on `AppConfig.mailboxDelivery`: `{ allowedDomains, maxMessages, defaultMethod,
doveadm?: { enabled, sshHost, sshPort?, doveadmPath, connectTimeoutSeconds, commandTimeoutSeconds,
sourceUsers: Record<string,string> }, masterUser?: { ...as before minus allowedDomains/maxMessages } }`.
The tool registers when `!readOnly` and at least one method is enabled. `default_method` must name an
enabled method (zod refine).

## C. Tool input change
Add `method?: "doveadm" | "imap_master"` (default `mailbox_delivery.default_method`). A method that
is not enabled → `method_not_enabled`. Everything else in PRD section 4 stays (dry run by default,
`confirm`, `markUnread` default true, `emailIds` XOR `search`, allowlist, max_messages, per-message
results, audit lines, output shape; add `"method"` to the JSON result).

## D. doveadm method — behaviour
Source UIDs are resolved and FETCHED read-only over IMAP from the configured source account exactly as
in v1 (envelope, Message-ID, flags, size). Then, for the call, all doveadm commands go over SSH:

Remote command shape (the ONLY shapes allowed; every argument single-quoted with the existing
`shQuote` from `src/services/maildir/remote.ts`; refuse NUL/CR/LF):
```
LC_ALL=C sudo -n '<doveadm_path>' <subcommand> <args...>
```
Subcommands used, nothing else:
1. Source check: `fetch -u '<srcUser>' 'hdr.message-id' mailbox '<srcMailbox>' uid '<uid>'` → the
   Message-ID must equal the IMAP one (normalise: trim, compare case-sensitively inside `<>`).
   Mismatch or empty → item `failed`, kind `source_mismatch` (the source account is probably not on
   this server, or `source_users` is wrong).
2. Dedup: `search -u '<dest>' mailbox '<destMailbox>' header 'Message-ID' '<msgid>'` → any line →
   `already_present` / `duplicate_skipped` (with that uid as `dest_uid`).
3. Copy (confirm only): `copy -u '<dest>' '<destMailbox>' user '<srcUser>' mailbox '<srcMailbox>' uid '<uid>'`
   — server-side copy: raw bytes, flags and INTERNALDATE are kept by Dovecot.
4. Find the new uid: repeat step 2's search; take the highest uid → `dest_uid`.
5. Unread (confirm + markUnread): `flags remove -u '<dest>' '\Seen' mailbox '<destMailbox>' uid '<dest_uid>'`.
   Always also remove `\Deleted` if the source had it (never copy a deleted-looking message).
   With `markUnread=false` keep flags as copied.
Messages with NO Message-ID → item `failed`, kind `no_message_id` (doveadm path cannot dedup or find
the copy). The destination mailbox must exist: before the loop run
`mailbox status -u '<dest>' messages '<destMailbox>'`; non-zero exit → `dest_mailbox_not_found`
(call-level, nothing written). Unknown dest user (doveadm exit 67 / "User doesn't exist") →
`dest_user_not_found` (call-level).
Dry run: steps 1, 2 and the mailbox check only — zero `copy` / `flags` commands.

Errors: stderr `sudo: ...` → call-level `sudo_denied` with a hint to add the sudoers rule; ssh exit 255
→ `ssh_failed`. Timeouts per command. Error text is truncated to the first line (max 300 chars).
Never pass message bytes over SSH (no `doveadm save` in this version — follow-up).

Code: `src/routing/doveadm-delivery.ts` (transport + per-message loop) with a `DoveadmRunner`
interface `{ run(subcommand: DoveadmSubcommand, args: string[], opts): Promise<RemoteRunResult> }`
(mockable), real `SshDoveadmRunner` reusing `shQuote`/`assertSafeArg`/`firstLine` from
`src/services/maildir/remote.ts` and the same spawn safety (BatchMode, no stdin, argv array, `-p` only
when `ssh_port` is set, timeouts, output cap 1 MiB). `MailboxDeliverer.deliver()` picks the method.
`DoveadmSubcommand` = `'fetch' | 'search' | 'copy' | 'flags' | 'mailbox'` (closed list, checked).
Add the args `-u` value, mailbox names and Message-IDs through `assertSafeArg`; Message-ID must also
match `^<[^<>\s]{1,995}>$`.

## E. Tests
- Unit: command-line builder (exact strings, quoting of `'`, refusal of CR/LF, closed subcommand list,
  `-p` handling), every status path with a mocked runner, dry run issues no copy/flags, sudo_denied,
  ssh_failed, source_mismatch, dest_user_not_found, dest_mailbox_not_found, method_not_enabled,
  password never in output (imap_master path).
- Docker test server (`email-mcp-test-dovecot` on the Docker host): ADD `openssh-server` + `sudo`, a user
  `itdept` with an SSH key and the EXACT sudoers line above in `/etc/sudoers.d/email-mcp-doveadm`
  (mode 0440, checked with `visudo -cf`). sshd published ONLY on `<docker-host>:31022`. The test SSH
  key pair is generated by `scripts/dovecot-test-server.sh up` into `test/dovecot/.keys/` (gitignored,
  never committed); the public key is baked into the image at build or copied in with `docker cp`.
  Integration tests use env `EMAIL_MCP_DOVECOT_TEST_SSH_PORT` (default 31022) and
  `EMAIL_MCP_DOVECOT_TEST_SSH_KEY` (path) — the runner must accept an identity file option for tests
  (`identity_file` optional config key, absolute path, passed as `-i` with `-o IdentitiesOnly=yes`), and
  `-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null` ONLY via an explicit test-only option
  (`ssh_options_test_only` NOT in user config — inject through the runner constructor in tests).
- Integration cases for doveadm: dry run writes nothing; confirm copies; bob's copy raw bytes ===
  alice's; INTERNALDATE equal; unread; rerun duplicate_skipped; search mode; non-allowlisted domain
  refused; missing dest mailbox; unknown dest user; a user `nosudo` whose sudoers rule is absent →
  `sudo_denied` (optional if cheap). Keep the imap_master integration cases too (method
  `imap_master`).

## F. Docs
`docs/deliver-copy-to-mailbox.md` leads with the doveadm method. Section "Server setup (one time, by
David)":
```
ssh -p 23500 itdept@192.168.1.147
sudo visudo -f /etc/sudoers.d/email-mcp-doveadm
#   add exactly this line, save, exit:
itdept ALL=(root) NOPASSWD: /usr/bin/doveadm
sudo chmod 0440 /etc/sudoers.d/email-mcp-doveadm
sudo visudo -cf /etc/sudoers.d/email-mcp-doveadm      # must print "parsed OK"
sudo -n /usr/bin/doveadm user '*' | head -3              # test, no password prompt
```
Plus: `which doveadm` must print `/usr/bin/doveadm`; how to remove the rule; risk note (this rule lets
itdept run any doveadm command as root — read/change any mailbox; protect itdept's SSH key);
the email-mcp config block; a worked example (dry run, then confirm; no real email content). Master
user setup moves to an "Optional: master-user IMAP method" section. README and config.example.toml
follow the new `[mailbox_delivery]` shape. CHANGELOG mentions both methods.
