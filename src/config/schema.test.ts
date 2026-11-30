import {
  AccountConfigSchema,
  AppConfigFileSchema,
  DoveadmConfigSchema,
  ImapConfigSchema,
  MailboxDeliveryConfigSchema,
  MaildirConfigSchema,
  MasterUserConfigSchema,
  SettingsSchema,
  SmtpConfigSchema,
} from './schema.js';

const validImap = { host: 'imap.example.com' };
const validSmtp = { host: 'smtp.example.com' };

function validAccount(overrides = {}) {
  return {
    name: 'test',
    email: 'user@example.com',
    password: 'secret',
    imap: validImap,
    smtp: validSmtp,
    ...overrides,
  };
}

describe('ImapConfigSchema', () => {
  it('applies default port of 993', () => {
    const result = ImapConfigSchema.parse({ host: 'imap.example.com' });
    expect(result.port).toBe(993);
  });

  it('rejects port 0', () => {
    expect(() => ImapConfigSchema.parse({ host: 'imap.example.com', port: 0 })).toThrow();
  });

  it('rejects port 65536', () => {
    expect(() => ImapConfigSchema.parse({ host: 'imap.example.com', port: 65536 })).toThrow();
  });

  it('accepts valid port', () => {
    const result = ImapConfigSchema.parse({ host: 'imap.example.com', port: 143 });
    expect(result.port).toBe(143);
  });
});

describe('SmtpConfigSchema', () => {
  it('applies default port of 465', () => {
    const result = SmtpConfigSchema.parse({ host: 'smtp.example.com' });
    expect(result.port).toBe(465);
  });

  it('rejects port 0', () => {
    expect(() => SmtpConfigSchema.parse({ host: 'smtp.example.com', port: 0 })).toThrow();
  });

  it('rejects port 65536', () => {
    expect(() => SmtpConfigSchema.parse({ host: 'smtp.example.com', port: 65536 })).toThrow();
  });

  it('applies pool defaults', () => {
    const result = SmtpConfigSchema.parse({ host: 'smtp.example.com' });
    expect(result.pool).toEqual({
      enabled: true,
      max_connections: 1,
      max_messages: 100,
    });
  });
});

describe('AccountConfigSchema', () => {
  it('accepts valid minimal config with password', () => {
    const result = AccountConfigSchema.parse(validAccount());
    expect(result.name).toBe('test');
    expect(result.email).toBe('user@example.com');
  });

  it('accepts valid config with oauth2 instead of password', () => {
    const result = AccountConfigSchema.parse(
      validAccount({
        password: undefined,
        oauth2: {
          provider: 'google',
          client_id: 'id',
          client_secret: 'secret',
          refresh_token: 'token',
        },
      }),
    );
    expect(result.oauth2?.provider).toBe('google');
  });

  it('rejects when neither password nor oauth2 provided', () => {
    expect(() => AccountConfigSchema.parse(validAccount({ password: undefined }))).toThrow(
      'password or oauth2',
    );
  });

  it('rejects missing name', () => {
    expect(() => AccountConfigSchema.parse(validAccount({ name: '' }))).toThrow();
  });

  it('rejects invalid email format', () => {
    expect(() => AccountConfigSchema.parse(validAccount({ email: 'not-an-email' }))).toThrow();
  });

  it('rejects missing imap', () => {
    expect(() => AccountConfigSchema.parse({ ...validAccount(), imap: undefined })).toThrow();
  });

  it('rejects missing smtp', () => {
    expect(() => AccountConfigSchema.parse({ ...validAccount(), smtp: undefined })).toThrow();
  });
});

describe('SettingsSchema', () => {
  it('applies default rate_limit of 10', () => {
    const result = SettingsSchema.parse({});
    expect(result.rate_limit).toBe(10);
  });

  it('applies default read_only of false', () => {
    const result = SettingsSchema.parse({});
    expect(result.read_only).toBe(false);
  });

  it('accepts custom values', () => {
    const result = SettingsSchema.parse({ rate_limit: 5, read_only: true });
    expect(result.rate_limit).toBe(5);
    expect(result.read_only).toBe(true);
  });
});

describe('AppConfigFileSchema', () => {
  it('accepts valid config with one account', () => {
    const result = AppConfigFileSchema.parse({ accounts: [validAccount()] });
    expect(result.accounts).toHaveLength(1);
  });

  it('requires at least one account', () => {
    expect(() => AppConfigFileSchema.parse({ accounts: [] })).toThrow('At least one account');
  });

  it('applies settings defaults when not provided', () => {
    const result = AppConfigFileSchema.parse({ accounts: [validAccount()] });
    expect(result.settings.rate_limit).toBe(10);
    expect(result.settings.read_only).toBe(false);
  });

  it('rejects accounts with invalid email', () => {
    expect(() =>
      AppConfigFileSchema.parse({ accounts: [validAccount({ email: 'bad' })] }),
    ).toThrow();
  });

  it('accepts an optional [database] section with a url', () => {
    const result = AppConfigFileSchema.parse({
      accounts: [validAccount()],
      database: { url: 'postgresql://email_mcp:pw@192.168.1.200:5433/email_mcp' },
    });
    expect(result.database?.url).toBe('postgresql://email_mcp:pw@192.168.1.200:5433/email_mcp');
  });

  it('omits database when the section is absent', () => {
    const result = AppConfigFileSchema.parse({ accounts: [validAccount()] });
    expect(result.database).toBeUndefined();
  });

  it('rejects a [database] section with an empty url', () => {
    expect(() =>
      AppConfigFileSchema.parse({ accounts: [validAccount()], database: { url: '' } }),
    ).toThrow();
  });
});

describe('MaildirConfigSchema', () => {
  it('is disabled by default with safe defaults', () => {
    const c = MaildirConfigSchema.parse({});
    expect(c).toMatchObject({
      enabled: false,
      ssh_host: 'mailserver',
      root: '/var/vmail',
      sudo_user: 'vmail',
      allowed_domains: [],
      excluded_users: [],
      default_timeout_seconds: 300,
      concurrency: 3,
    });
  });

  it('is optional in the app config', () => {
    const r = AppConfigFileSchema.parse({ accounts: [validAccount()] });
    expect(r.maildir).toBeUndefined();
  });

  it.each([
    ['ssh_host as an ssh option', { ssh_host: '-oProxyCommand=id' }],
    ['ssh_host with a space', { ssh_host: 'mail server' }],
    ['relative root', { root: 'var/vmail' }],
    ['root with ..', { root: '/var/../etc' }],
    ['root with a quote', { root: "/var/vmail'" }],
    ['sudo_user with shell chars', { sudo_user: 'vmail;id' }],
    ['bad domain', { allowed_domains: ['../x'] }],
    ['user without domain', { excluded_users: ['justin'] }],
    ['concurrency too high', { concurrency: 50 }],
  ])('rejects %s', (_label, input) => {
    expect(() => MaildirConfigSchema.parse(input)).toThrow();
  });

  it('lower-cases domains and users', () => {
    const c = MaildirConfigSchema.parse({
      allowed_domains: ['WGSUSA.com'],
      excluded_users: ['Bart@WGSUSA.com'],
    });
    expect(c.allowed_domains).toEqual(['wgsusa.com']);
    expect(c.excluded_users).toEqual(['bart@wgsusa.com']);
  });
});

describe('DoveadmConfigSchema', () => {
  it('is disabled with safe defaults', () => {
    const c = DoveadmConfigSchema.parse({});
    expect(c).toMatchObject({
      enabled: false,
      ssh_host: 'mailserver',
      doveadm_path: '/usr/bin/doveadm',
      connect_timeout_seconds: 10,
      command_timeout_seconds: 60,
      source_users: {},
    });
  });

  it('accepts ssh_port, identity_file and source_users', () => {
    const c = DoveadmConfigSchema.parse({
      enabled: true,
      ssh_host: 'itdept@192.168.1.196',
      ssh_port: 23500,
      doveadm_path: '/usr/bin/doveadm',
      identity_file: '~/.ssh/id_ed25519',
      source_users: { 'wgs-usa': 'david@example.com' },
    });
    expect(c.ssh_port).toBe(23500);
    expect(c.identity_file).toBe('~/.ssh/id_ed25519');
    expect(c.source_users).toEqual({ 'wgs-usa': 'david@example.com' });
  });

  it.each([
    ['ssh_host as an ssh option', { ssh_host: '-oProxyCommand=id' }],
    ['relative doveadm_path', { doveadm_path: 'doveadm' }],
    ['doveadm_path with ..', { doveadm_path: '/usr/../bin/doveadm' }],
    ['port 0', { ssh_port: 0 }],
    ['port 65536', { ssh_port: 65536 }],
    ['relative identity_file', { identity_file: '.ssh/id_ed25519' }],
  ])('rejects %s', (_label, input) => {
    expect(() => DoveadmConfigSchema.parse(input)).toThrow();
  });
});

describe('MailboxDeliveryConfigSchema', () => {
  const minimal = { allowed_domains: ['example.com'], doveadm: { enabled: true } };

  it('defaults max_messages and default_method to doveadm', () => {
    const c = MailboxDeliveryConfigSchema.parse(minimal);
    expect(c.max_messages).toBe(50);
    expect(c.default_method).toBe('doveadm');
    expect(c.doveadm?.enabled).toBe(true);
  });

  it('is optional in the app config', () => {
    const r = AppConfigFileSchema.parse({ accounts: [validAccount()] });
    expect(r.mailbox_delivery).toBeUndefined();
  });

  it('accepts a full section with both methods and an optional imap block', () => {
    const c = MailboxDeliveryConfigSchema.parse({
      allowed_domains: ['WGSUSA.com'],
      max_messages: 25,
      default_method: 'imap_master',
      doveadm: { enabled: true, ssh_port: 23500 },
      master_user: {
        enabled: true,
        username: 'mcp-deliver',
        password_file: '~/.config/email-mcp/master-user.pass',
        separator: '*',
        imap: { host: 'mail.example.com', port: 143, tls: false, starttls: true },
      },
    });
    expect(c.allowed_domains).toEqual(['wgsusa.com']);
    expect(c.max_messages).toBe(25);
    expect(c.default_method).toBe('imap_master');
    expect(c.master_user?.imap).toMatchObject({ host: 'mail.example.com', port: 143 });
  });

  it('requires a non-empty allowlist', () => {
    expect(() =>
      MailboxDeliveryConfigSchema.parse({ allowed_domains: [], doveadm: { enabled: true } }),
    ).toThrow(/allowed_domains/);
  });

  it('parses when every method is disabled (kill switch), even without an allowlist', () => {
    const c = MailboxDeliveryConfigSchema.parse({
      default_method: 'doveadm',
      doveadm: { enabled: false },
      master_user: { enabled: false },
    });
    expect(c.doveadm?.enabled).toBe(false);
    expect(c.master_user?.enabled).toBe(false);
    expect(c.allowed_domains).toEqual([]);
  });

  it('requires default_method to name an enabled method', () => {
    expect(() =>
      MailboxDeliveryConfigSchema.parse({
        allowed_domains: ['example.com'],
        default_method: 'imap_master',
        doveadm: { enabled: true },
        master_user: { enabled: false, username: 'mcp' },
      }),
    ).toThrow(/default_method/);

    expect(() =>
      MailboxDeliveryConfigSchema.parse({
        allowed_domains: ['example.com'],
        default_method: 'doveadm',
        doveadm: { enabled: false },
        master_user: { enabled: true, username: 'mcp' },
      }),
    ).toThrow(/default_method/);
  });

  it('rejects a bad domain and max_messages outside 1..500', () => {
    expect(() =>
      MailboxDeliveryConfigSchema.parse({
        allowed_domains: ['../x'],
        doveadm: { enabled: true },
      }),
    ).toThrow();
    expect(() =>
      MailboxDeliveryConfigSchema.parse({
        ...minimal,
        allowed_domains: ['x.com'],
        max_messages: 0,
      }),
    ).toThrow();
    expect(() =>
      MailboxDeliveryConfigSchema.parse({
        ...minimal,
        allowed_domains: ['x.com'],
        max_messages: 501,
      }),
    ).toThrow();
  });
});

describe('MasterUserConfigSchema (nested)', () => {
  it('defaults enabled false and separator *', () => {
    const c = MasterUserConfigSchema.parse({ username: 'mcp-deliver' });
    expect(c.enabled).toBe(false);
    expect(c.separator).toBe('*');
    expect(c.allow_insecure_auth).toBe(false);
  });

  it('does not require username while disabled', () => {
    expect(MasterUserConfigSchema.parse({ enabled: false }).enabled).toBe(false);
  });

  it('requires username when enabled', () => {
    expect(() => MasterUserConfigSchema.parse({ enabled: true })).toThrow(/username/);
  });

  it.each([
    ['plaintext with no opt-in', { tls: false, starttls: false }, false, 'public.example.com'],
    [
      'plaintext public host with opt-in',
      { tls: false, starttls: false },
      true,
      'mail.example.com',
    ],
  ])('rejects %s', (_label, imap, allow, host) => {
    expect(() =>
      MasterUserConfigSchema.parse({
        enabled: true,
        username: 'mcp',
        allow_insecure_auth: allow,
        imap: { host, port: 143, ...imap },
      }),
    ).toThrow(/master_insecure_transport/);
  });

  it('allows plaintext only with the opt-in on a private/loopback host', () => {
    for (const host of ['127.0.0.1', 'localhost', '192.168.1.196', '10.0.0.5']) {
      const c = MasterUserConfigSchema.parse({
        enabled: true,
        username: 'mcp',
        allow_insecure_auth: true,
        imap: { host, port: 143, tls: false, starttls: false },
      });
      expect(c.imap?.host).toBe(host);
    }
  });

  it.each([
    ['empty username', { username: '' }],
    ['username with a space', { username: 'mcp deliver' }],
    ['username with a slash', { username: 'mcp/deliver' }],
    ['username starting with -', { username: '-mcp' }],
  ])('rejects %s', (_label, input) => {
    expect(() => MasterUserConfigSchema.parse(input)).toThrow();
  });

  it.each([
    ['empty separator', { username: 'mcp', separator: '' }],
    ['two-char separator', { username: 'mcp', separator: '**' }],
    ['alphanumeric separator', { username: 'mcp', separator: 'a' }],
    ['digit separator', { username: 'mcp', separator: '1' }],
    ['@ separator', { username: 'mcp', separator: '@' }],
  ])('rejects %s', (_label, input) => {
    expect(() => MasterUserConfigSchema.parse(input)).toThrow();
  });
});
