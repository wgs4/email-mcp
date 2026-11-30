# Test-only Dovecot 2.3 server for the email-mcp integration tests.
# Never use this image or its password files anywhere near a real mail server.
FROM dovecot/dovecot:2.3.21

# The official image already provides the vmail user and group at uid/gid 1000.
# Re-create it defensively in case a future image tag drops it.
RUN getent group vmail >/dev/null || groupadd --gid 1000 vmail; \
    getent passwd vmail >/dev/null || useradd --uid 1000 --gid 1000 --home-dir /var/vmail --shell /usr/sbin/nologin vmail; \
    install -d -o vmail -g vmail -m 0700 /var/vmail

COPY dovecot.conf /etc/dovecot/dovecot.conf
COPY users master-users /etc/dovecot/

# The auth process runs as the unprivileged dovecot user, so the files are
# root-owned but group-readable by dovecot (the same layout as production).
RUN chown root:dovecot /etc/dovecot/users /etc/dovecot/master-users \
    && chmod 0640 /etc/dovecot/users /etc/dovecot/master-users

EXPOSE 143

# Keep the base image entrypoint (tini -- dovecot -F).
