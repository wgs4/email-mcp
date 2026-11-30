import type { AppConfig } from '../types/index.js';
import registerAllTools from './register.js';

// Mock ALL tool registration imports
vi.mock('./accounts.tool.js', () => ({ default: vi.fn() }));
vi.mock('./analytics.tool.js', () => ({ default: vi.fn() }));
vi.mock('./attachments.tool.js', () => ({ default: vi.fn() }));
vi.mock('./bulk.tool.js', () => ({ default: vi.fn() }));
vi.mock('./calendar.tool.js', () => ({ default: vi.fn() }));
vi.mock('./contacts.tool.js', () => ({ default: vi.fn() }));
vi.mock('./cross-account-copy.tool.js', () => ({ default: vi.fn() }));
vi.mock('./cross-account-move.tool.js', () => ({ default: vi.fn() }));
vi.mock('./deliver-copy.tool.js', () => ({ default: vi.fn() }));
vi.mock('./drafts.tool.js', () => ({ default: vi.fn() }));
vi.mock('./emails.tool.js', () => ({ default: vi.fn() }));
vi.mock('./export.tool.js', () => ({ default: vi.fn() }));
vi.mock('./folders.tool.js', () => ({ default: vi.fn() }));
vi.mock('./health.tool.js', () => ({ default: vi.fn() }));
vi.mock('./label.tool.js', () => ({ default: vi.fn() }));
vi.mock('./locate.tool.js', () => ({ default: vi.fn() }));
vi.mock('./mailboxes.tool.js', () => ({ default: vi.fn() }));
vi.mock('./maildir.tool.js', () => ({ default: vi.fn() }));
vi.mock('./manage.tool.js', () => ({ default: vi.fn() }));
vi.mock('./saved-searches.tool.js', () => ({ default: vi.fn() }));
vi.mock('./scheduler.tool.js', () => ({ default: vi.fn() }));
vi.mock('./send.tool.js', () => ({ default: vi.fn() }));
vi.mock('./templates.tool.js', () => ({
  registerTemplateReadTools: vi.fn(),
  registerTemplateWriteTools: vi.fn(),
}));
vi.mock('./thread.tool.js', () => ({ default: vi.fn() }));
vi.mock('./watcher.tool.js', () => ({ default: vi.fn() }));

import registerAccountsTools from './accounts.tool.js';
import registerBulkTools from './bulk.tool.js';
import registerCrossAccountCopyTool from './cross-account-copy.tool.js';
import registerCrossAccountMoveTool from './cross-account-move.tool.js';
import registerDeliverCopyTool from './deliver-copy.tool.js';
import registerDraftTools from './drafts.tool.js';
import registerEmailsTools from './emails.tool.js';
import registerFolderTools from './folders.tool.js';
import registerLabelTools from './label.tool.js';
import registerMaildirTools from './maildir.tool.js';
import registerManageTools from './manage.tool.js';
import registerSchedulerTools from './scheduler.tool.js';
import registerSendTools from './send.tool.js';
import { registerTemplateWriteTools } from './templates.tool.js';

function createConfig(
  readOnly: boolean,
  mailboxDelivery?: AppConfig['mailboxDelivery'],
): AppConfig {
  return {
    settings: {
      rateLimit: 10,
      readOnly,
      watcher: { enabled: false, folders: ['INBOX'], idleTimeout: 1740 },
      hooks: {
        onNewEmail: 'notify',
        preset: 'priority-focus',
        autoLabel: false,
        autoFlag: false,
        batchDelay: 5,
        rules: [],
        alerts: {
          desktop: false,
          sound: false,
          urgencyThreshold: 'high',
          webhookUrl: '',
          webhookEvents: ['urgent', 'high'],
        },
      },
    },
    accounts: [],
    searches: [],
    mailboxDelivery,
  };
}

describe('registerAllTools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers all tools when readOnly is false', () => {
    registerAllTools(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      createConfig(false),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    // Read tools should always be registered
    expect(registerAccountsTools).toHaveBeenCalled();
    expect(registerEmailsTools).toHaveBeenCalled();
    // Write tools should be registered when NOT read-only
    expect(registerSendTools).toHaveBeenCalled();
    expect(registerManageTools).toHaveBeenCalled();
    expect(registerLabelTools).toHaveBeenCalled();
    expect(registerBulkTools).toHaveBeenCalled();
    expect(registerDraftTools).toHaveBeenCalled();
    expect(registerCrossAccountMoveTool).toHaveBeenCalled();
    expect(registerCrossAccountCopyTool).toHaveBeenCalled();
    expect(registerFolderTools).toHaveBeenCalled();
    expect(registerTemplateWriteTools).toHaveBeenCalled();
    expect(registerSchedulerTools).toHaveBeenCalled();
  });

  it('skips write tools when readOnly is true', () => {
    registerAllTools(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      createConfig(true),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    // Read tools should still be registered
    expect(registerAccountsTools).toHaveBeenCalled();
    expect(registerEmailsTools).toHaveBeenCalled();
    // Write tools should NOT be registered
    expect(registerSendTools).not.toHaveBeenCalled();
    expect(registerManageTools).not.toHaveBeenCalled();
    expect(registerLabelTools).not.toHaveBeenCalled();
    expect(registerBulkTools).not.toHaveBeenCalled();
    expect(registerDraftTools).not.toHaveBeenCalled();
    expect(registerCrossAccountMoveTool).not.toHaveBeenCalled();
    expect(registerCrossAccountCopyTool).not.toHaveBeenCalled();
    expect(registerFolderTools).not.toHaveBeenCalled();
    expect(registerTemplateWriteTools).not.toHaveBeenCalled();
    expect(registerSchedulerTools).not.toHaveBeenCalled();
  });

  it('registers deliver_copy_to_mailbox when any method is enabled and not read-only', () => {
    const call = (cfg: AppConfig) =>
      registerAllTools(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        cfg,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
    const doveadm = {
      enabled: true,
      sshHost: 'mailserver',
      doveadmPath: '/usr/bin/doveadm',
      connectTimeoutSeconds: 10,
      commandTimeoutSeconds: 60,
      sourceUsers: {},
    };
    const enabled = {
      allowedDomains: ['example.com'],
      maxMessages: 50,
      defaultMethod: 'doveadm' as const,
      doveadm,
    };

    call(createConfig(false));
    expect(registerDeliverCopyTool).not.toHaveBeenCalled();

    call(createConfig(false, { ...enabled, doveadm: { ...doveadm, enabled: false } }));
    expect(registerDeliverCopyTool).not.toHaveBeenCalled();

    call(createConfig(false, enabled));
    expect(registerDeliverCopyTool).toHaveBeenCalledTimes(1);

    // The optional imap_master method is enough on its own.
    call(
      createConfig(false, {
        allowedDomains: ['example.com'],
        maxMessages: 50,
        defaultMethod: 'imap_master',
        masterUser: {
          enabled: true,
          username: 'mcpmaster',
          separator: '*',
          allowInsecureAuth: true,
        },
      }),
    );
    expect(registerDeliverCopyTool).toHaveBeenCalledTimes(2);

    // read_only wins even when a method is enabled.
    call(createConfig(true, enabled));
    expect(registerDeliverCopyTool).toHaveBeenCalledTimes(2);
  });

  it('registers maildir tools only when [maildir] enabled = true', () => {
    const args = (cfg: AppConfig) =>
      registerAllTools(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        cfg,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
    args(createConfig(false));
    expect(registerMaildirTools).not.toHaveBeenCalled();
    args({ ...createConfig(true), maildir: { enabled: false } as AppConfig['maildir'] });
    expect(registerMaildirTools).not.toHaveBeenCalled();
    args({
      ...createConfig(true),
      maildir: {
        enabled: true,
        sshHost: 'mailserver',
        root: '/var/vmail',
        sudoUser: 'vmail',
        allowedDomains: [],
        excludedDomains: [],
        allowedUsers: [],
        excludedUsers: [],
        connectTimeoutSeconds: 10,
        defaultTimeoutSeconds: 300,
        maxTimeoutSeconds: 900,
        maxResults: 2000,
        maxOutputBytes: 16_777_216,
        maxMessageBytes: 67_108_864,
        maxBodyChars: 20000,
        concurrency: 3,
      },
    });
    // Read-only on the server: registered even in read_only mode.
    expect(registerMaildirTools).toHaveBeenCalledTimes(1);
  });
});
