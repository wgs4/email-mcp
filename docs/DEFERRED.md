# Deferred work

Items found in review that are deliberately not part of this change.

## `deliver_copy_to_mailbox` — repair a missing `\Seen` removal on a duplicate rerun

Review round 1, LOW 7: if a first write copies a message but the `\Seen` removal step fails
(`unread_flag_failed` warning), a rerun finds the existing copy as `duplicate_skipped` and currently
does not retry the flag removal. Repairing it needs a per-destination record of "this copy was
delivered unread but the flag step failed", which is more state than this round justifies. The
first-run warning is honest today; a follow-up can make the duplicate path re-apply the removal when
the prior run recorded it as missing.

## `doveadm save` / message injection

Documented already as a follow-up in `docs/deliver-copy-to-mailbox.md`: sending message bytes over
SSH is deliberately out of scope. The current tool only copies messages that already exist on the
server.
