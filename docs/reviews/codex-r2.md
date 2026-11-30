Found **1 HIGH and 3 MEDIUM findings**, reproduced locally without edits or server connections.

1. **HIGH — Source identity fix remains incomplete.** [doveadm-delivery.ts:698](/Users/david/code/email-mcp-worktrees/deliver-core/src/routing/doveadm-delivery.ts:698)  
   COPY still uses `'header', 'Message-ID', messageId`, a case-insensitive substring predicate. After the exact source check, recreate the source mailbox and reuse its UID for `<job@example.com>` instead of `<Job@example.com>`. COPY delivers the replacement while reporting and auditing the original identity. UIDVALIDITY is not bound to COPY.  
   **Fix:** fetch and verify an immutable Dovecot message GUID, then constrain COPY itself to that identity and mailbox generation. Confidence: 9/10.

2. **MEDIUM — `INBOX` case aliases bypass the destination mutex.** [doveadm-delivery.ts:419](/Users/david/code/email-mcp-worktrees/deliver-core/src/routing/doveadm-delivery.ts:419)  
   The key preserves `${destMailbox}` verbatim. Concurrent `imap_master` calls targeting `INBOX` and `inbox` acquire different locks, although installed ImapFlow normalizes both to `INBOX`. Both calls missed dedup and appended, producing UIDs 900 and 901.  
   **Fix:** canonicalize the case-insensitive INBOX name before constructing the shared key; preserve case for other mailbox names. Confidence: 10/10.

3. **MEDIUM — Failed exact-match verification permits duplicate delivery.** [doveadm-delivery.ts:584](/Users/david/code/email-mcp-worktrees/deliver-core/src/routing/doveadm-delivery.ts:584), [mailbox-delivery.ts:371](/Users/david/code/email-mcp-worktrees/deliver-core/src/routing/mailbox-delivery.ts:371)  
   A nonzero candidate FETCH returns `acc`; the IMAP equivalent catches and ignores every exception. If SEARCH finds an existing exact duplicate but its FETCH temporarily fails, verification becomes an empty dedup result and COPY/APPEND proceeds. Both paths reproduced duplicate creation.  
   **Fix:** treat verification failures as inconclusive and fail before writing. Skip only candidates confirmed to have disappeared. Confidence: 10/10.

4. **MEDIUM — Lost COPY acknowledgement produces a false `not_attempted` audit.** [doveadm-delivery.ts:823](/Users/david/code/email-mcp-worktrees/deliver-core/src/routing/doveadm-delivery.ts:823)  
   The catch always constructs `notAttempted(item)`. If remote COPY completes but SSH disconnects before returning its exit status, the message exists while its result and audit say an earlier failure prevented processing.  
   **Fix:** track whether COPY was attempted; report the current item with the actual transport error and an explicit unknown delivery outcome. Reserve `not_attempted` for untouched trailing items. Confidence: 10/10.

Round-1 HIGH/MEDIUM verification:

| Prior finding | Result |
|---|---|
| Codex #1: source identity | Incomplete; finding 1 |
| Codex #2: mandatory STARTTLS | Fixed |
| Codex #3 / Claude #2: lost results/audit | Acknowledged copies retained; finding 4 covers lost acknowledgement |
| Codex #4: concurrent delivery | Incomplete; finding 2 |
| Codex #5: case-sensitive dedup | Case comparison fixed; finding 3 is a new failure path |
| Claude #1: sudo risk documentation | Fixed |
| Claude #3: harmless sudo warnings | Fixed |
| Claude #4: leading `-` / `--` handling | Fixed |
| Claude #5: disabled configuration | Fixed |

Typecheck, diff whitespace check, and shell syntax check passed. Mutex throw stress completed; wrapper validation rejected 659 malformed/option-bearing shapes without invoking doveadm. Target sudo environment behavior and live integration were not executed. Worktree remains clean.

REVIEW-COMPLETE
