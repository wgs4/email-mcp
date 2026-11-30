#!/bin/sh
# Test-only entrypoint: sshd daemonizes, Dovecot stays in the foreground.
set -eu

mkdir -p /run/sshd
chmod 0755 /run/sshd
ssh-keygen -A >/dev/null 2>&1

/usr/sbin/sshd -D -e &
exec /usr/sbin/dovecot -F
