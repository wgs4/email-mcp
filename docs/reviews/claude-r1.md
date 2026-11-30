# Claude (Opus high) review round 1 — summary of findings
HIGH 1: docs understate the sudoers risk. `NOPASSWD: /usr/bin/doveadm` allows `-c`/`-o` (e.g. `-o mail_plugin_dir=... -o mail_plugins=...`) → root-equivalent on the mail host. Say so; offer a root-owned wrapper as a tighter option.
MEDIUM 2: a throw after copy (timeout/ssh/sudo line) loses the audit line and all results (results: []).
MEDIUM 3: any `sudo:` stderr line (e.g. "unable to resolve host") is treated as sudo_denied, even on exit 0.
MEDIUM 4: mailbox names starting with `-` reach doveadm as bare args; add refusal + `--`.
MEDIUM 5: `doveadm.enabled=false` (kill switch) fails config parse → server does not start; `master_user.username` required even when disabled.
LOW 6: copy that cannot be found afterwards is still `copied`. LOW 7: rerun does not repair a missing unread-flag step.
LOW 8: invalid email ids not audited on real write. LOW 9: tool description says master-user; README "no message bytes cross the network"; ssh_host default in config table.
Checked fine: quoting/injection, dry-run writes nothing, secrets, allowlist exact match, read_only gate, test-server hygiene.
