import {
  assertRemoteOk,
  assertSafeArg,
  buildRemoteCommand,
  buildSshArgs,
  MaildirRemoteError,
  REMOTE_TOOLS,
  shQuote,
} from './remote.js';

const ok = { stdout: Buffer.alloc(0), stderr: '', exitCode: 0, timedOut: false, truncated: false };

describe('shQuote', () => {
  it('wraps plain text in single quotes', () => {
    expect(shQuote('abc')).toBe("'abc'");
  });

  it('escapes embedded single quotes', () => {
    expect(shQuote("it's")).toBe("'it'\\''s'");
  });

  it('neutralises every shell metacharacter', () => {
    const nasty = '$(touch /tmp/x); `id` | rm -rf / && echo $HOME > f < g * ? ~ # !';
    const q = shQuote(nasty);
    expect(q.startsWith("'")).toBe(true);
    expect(q.endsWith("'")).toBe(true);
    // Only quote characters may break the quoting, and there are none.
    expect(q.slice(1, -1)).toBe(nasty);
  });

  it.each(['a\nb', 'a\rb', 'a\u0000b'])('refuses control characters (%j)', (arg) => {
    expect(() => shQuote(arg)).toThrow(MaildirRemoteError);
    expect(() => assertSafeArg(arg)).toThrow(/NUL, CR or LF/);
  });
});

describe('buildRemoteCommand', () => {
  it('builds the only allowed shape', () => {
    expect(
      buildRemoteCommand('vmail', 'maildir-raw-read', [
        'read',
        'a@b.com',
        '2',
        'd/u/Maildir/cur/m',
      ]),
    ).toBe(
      "LC_ALL=C sudo -n -u 'vmail' '/usr/local/libexec/maildir-raw-read' 'read' 'a@b.com' '2' 'd/u/Maildir/cur/m'",
    );
    expect(buildRemoteCommand('vmail', 'maildir-index-sweep', ['--fts', 'headers'])).toBe(
      "LC_ALL=C sudo -n -u 'vmail' '/usr/local/libexec/maildir-index-sweep' '--fts' 'headers'",
    );
  });

  it('allows only the two fixed helpers', () => {
    expect([...REMOTE_TOOLS]).toEqual(['maildir-raw-read', 'maildir-index-sweep']);
    for (const tool of ['find', 'grep', 'head', 'rm', 'cat'] as const) {
      expect(() => buildRemoteCommand('vmail', tool as never, [])).toThrow(/not allowed/);
    }
  });

  it('refuses a strange sudo user', () => {
    expect(() => buildRemoteCommand('root; id', 'maildir-raw-read', [])).toThrow(/sudo user/);
  });

  it('keeps an injection attempt inside one quoted argument', () => {
    const cmd = buildRemoteCommand('vmail', 'maildir-raw-read', ["x'; touch /tmp/pwn; echo '"]);
    expect(cmd).toBe(
      "LC_ALL=C sudo -n -u 'vmail' '/usr/local/libexec/maildir-raw-read' 'x'\\''; touch /tmp/pwn; echo '\\'''",
    );
  });
});

describe('buildSshArgs', () => {
  const cfg = { sshHost: 'mailserver', connectTimeoutSeconds: 10 };

  it('uses BatchMode, no TTY, and -- before the host', () => {
    const args = buildSshArgs(cfg, 'CMD');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('-T');
    expect(args.slice(-3)).toEqual(['--', 'mailserver', 'CMD']);
  });

  it.each(['-oProxyCommand=id', 'host name', 'a;b', ''])('refuses host %j', (host) => {
    expect(() => buildSshArgs({ ...cfg, sshHost: host }, 'x')).toThrow(/ssh_host/);
  });
});

describe('assertRemoteOk', () => {
  it('passes a normal result', () => {
    expect(() => assertRemoteOk(ok)).not.toThrow();
  });

  it('flags ssh failures (exit 255)', () => {
    expect(() =>
      assertRemoteOk({ ...ok, exitCode: 255, stderr: 'ssh: connect to host x: refused' }),
    ).toThrow(/SSH to the mail server failed/);
  });

  it('flags sudo refusals', () => {
    expect(() =>
      assertRemoteOk({ ...ok, exitCode: 1, stderr: 'sudo: a password is required\n' }),
    ).toThrow(/refused the sudo command/);
  });

  it('lets a timed-out result through for partial reporting', () => {
    expect(() => assertRemoteOk({ ...ok, exitCode: null, timedOut: true })).not.toThrow();
  });
});
