#!/bin/sh
# Optional hardening wrapper for the email-mcp doveadm delivery path.
#
# Install root-owned at /usr/local/sbin/email-mcp-doveadm, then use the sudoers
# line:
#   itdept ALL=(root) NOPASSWD: /usr/local/sbin/email-mcp-doveadm
# and set `doveadm_path = "/usr/local/sbin/email-mcp-doveadm"` in config.
#
# It accepts ONLY the five subcommand shapes email-mcp builds, refuses every
# argument that starts with "-" except the `-u` option and the `--`
# end-of-options marker in their expected positions, and then execs the real
# doveadm. This stops the caller from passing `-c`/`-o` (which can load code as
# root).
set -eu

refuse() {
  echo "email-mcp-doveadm-wrapper: refused: $1" >&2
  exit 64
}

check_value() {
  # $1 = value, $2 = label
  case "$1" in
    '' | -*)
      refuse "invalid $2"
      ;;
  esac
}

ALLOWLIST=/etc/email-mcp-doveadm.domains

check_user() {
  value=$1
  case "$value" in
    '' | -*)
      refuse "invalid user"
      ;;
    *'*'* | *'?'* | *'%'*)
      refuse "wildcard user"
      ;;
  esac
  if [ -e "$ALLOWLIST" ]; then
    [ -r "$ALLOWLIST" ] || refuse "domain allowlist is not readable"
    case "$value" in
      *@*@*)
        refuse "invalid user"
        ;;
      *@*)
        ;;
      *)
        refuse "user must be local@domain when the domain allowlist is active"
        ;;
    esac
    user_local=${value%@*}
    user_domain=${value##*@}
    [ -n "$user_local" ] && [ -n "$user_domain" ] || refuse "invalid user"
    found=0
    while IFS= read -r allowed || [ -n "$allowed" ]; do
      [ -z "$allowed" ] && continue
      if [ "$allowed" = "$user_domain" ]; then
        found=1
        break
      fi
    done <"$ALLOWLIST"
    [ "$found" -eq 1 ] || refuse "domain not allowed: $user_domain"
  fi
}

check_mailbox() {
  case "$1" in
    '' | -*)
      refuse "invalid mailbox"
      ;;
    *'*'* | *'?'*)
      refuse "wildcard mailbox"
      ;;
  esac
}

check_uid() {
  case "$1" in
    '' | *[!0-9]*)
      refuse "invalid uid"
      ;;
  esac
}

check_guid() {
  # Dovecot GUIDs include hostnames/dots/commas/'=' on maildir, plus pure hex.
  [ "${#1}" -le 255 ] || refuse "invalid message GUID"
  case "$1" in
    '' | -* | *[!A-Za-z0-9._,=:+-]*)
      refuse "invalid message GUID"
      ;;
  esac
}

# Global: no option-shaped argument except the literals this tool sends.
for arg in "$@"; do
  case "$arg" in
    -u | --) ;;
    -*) refuse "option-like argument '$arg'" ;;
  esac
done

[ "$#" -ge 1 ] || refuse "missing subcommand"

case "$1" in
  fetch)
    if [ "$#" -eq 9 ] &&
      [ "$2" = "-u" ] &&
      [ "$4" = "--" ] &&
      [ "$6" = "mailbox" ] &&
      [ "$8" = "uid" ]; then
      case "$5" in
        hdr.message-id | "guid hdr.message-id") ;;
        *) refuse "unsupported fetch fields" ;;
      esac
      check_user "$3"
      check_mailbox "$7"
      check_uid "$9"
    else
      refuse "unsupported fetch shape"
    fi
    ;;
  search)
    if [ "$#" -eq 9 ] &&
      [ "$2" = "-u" ] &&
      [ "$4" = "--" ] &&
      [ "$5" = "mailbox" ] &&
      [ "$7" = "header" ] &&
      [ "$8" = "Message-ID" ]; then
      check_user "$3"
      check_mailbox "$6"
      check_value "$9" "Message-ID"
    else
      refuse "unsupported search shape"
    fi
    ;;
  copy)
    if [ "$#" -eq 13 ] &&
      [ "$2" = "-u" ] &&
      [ "$4" = "--" ] &&
      [ "$6" = "user" ] &&
      [ "$8" = "mailbox" ] &&
      [ "${10}" = "uid" ] &&
      [ "${12}" = "guid" ]; then
      check_user "$3"
      check_mailbox "$5"
      check_user "$7"
      check_mailbox "$9"
      check_uid "${11}"
      check_guid "${13}"
    else
      refuse "unsupported copy shape"
    fi
    ;;
  flags)
    if [ "$#" -eq 10 ] &&
      [ "$2" = "remove" ] &&
      [ "$3" = "-u" ] &&
      [ "$5" = "--" ] &&
      [ "$7" = "mailbox" ] &&
      [ "$9" = "uid" ]; then
      check_user "$4"
      check_value "$6" "flag"
      check_mailbox "$8"
      check_uid "${10}"
    else
      refuse "unsupported flags shape"
    fi
    ;;
  mailbox)
    if [ "$#" -eq 7 ] &&
      [ "$2" = "status" ] &&
      [ "$3" = "-u" ] &&
      [ "$5" = "--" ] &&
      [ "$6" = "messages" ]; then
      check_user "$4"
      check_mailbox "$7"
    else
      refuse "unsupported mailbox shape"
    fi
    ;;
  *)
    refuse "unsupported subcommand '$1'"
    ;;
esac

exec /usr/bin/doveadm "$@"
