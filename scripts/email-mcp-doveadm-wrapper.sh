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
      [ "$5" = "hdr.message-id" ] &&
      [ "$6" = "mailbox" ] &&
      [ "$8" = "uid" ]; then
      check_value "$3" "user"
      check_value "$7" "mailbox"
      check_value "$9" "uid"
    elif [ "$#" -eq 12 ] &&
      [ "$2" = "-u" ] &&
      [ "$4" = "--" ] &&
      [ "$5" = "hdr.message-id" ] &&
      [ "$6" = "mailbox" ] &&
      [ "$8" = "uid" ] &&
      [ "${10}" = "header" ] &&
      [ "${11}" = "Message-ID" ]; then
      check_value "$3" "user"
      check_value "$7" "mailbox"
      check_value "$9" "uid"
      check_value "${12}" "Message-ID"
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
      check_value "$3" "user"
      check_value "$6" "mailbox"
      check_value "$9" "Message-ID"
    else
      refuse "unsupported search shape"
    fi
    ;;
  copy)
    if [ "$#" -eq 14 ] &&
      [ "$2" = "-u" ] &&
      [ "$4" = "--" ] &&
      [ "$6" = "user" ] &&
      [ "$8" = "mailbox" ] &&
      [ "${10}" = "uid" ] &&
      [ "${12}" = "header" ] &&
      [ "${13}" = "Message-ID" ]; then
      check_value "$3" "destination user"
      check_value "$5" "destination mailbox"
      check_value "$7" "source user"
      check_value "$9" "source mailbox"
      check_value "${11}" "source uid"
      check_value "${14}" "Message-ID"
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
      check_value "$4" "destination user"
      check_value "$6" "flag"
      check_value "$8" "destination mailbox"
      check_value "${10}" "destination uid"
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
      check_value "$4" "destination user"
      check_value "$7" "destination mailbox"
    else
      refuse "unsupported mailbox shape"
    fi
    ;;
  *)
    refuse "unsupported subcommand '$1'"
    ;;
esac

exec /usr/bin/doveadm "$@"
