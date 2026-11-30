/**
 * Tool registration — single wiring point.
 *
 * Registers all MCP tools with the server instance.
 * In read-only mode, write tools are not registered at all.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type ConnectionManager from '../connections/manager.js';
import type CalendarService from '../services/calendar.service.js';
import type HooksService from '../services/hooks.service.js';
import type ImapService from '../services/imap.service.js';
import type LocalCalendarService from '../services/local-calendar.service.js';
import MaildirService from '../services/maildir/maildir.service.js';
import type RemindersService from '../services/reminders.service.js';
import type SchedulerService from '../services/scheduler.service.js';
import type { SearchPresetRegistry } from '../services/search-presets.js';
import type SmtpService from '../services/smtp.service.js';
import type TemplateService from '../services/template.service.js';
import type WatcherService from '../services/watcher.service.js';
import type { AppConfig } from '../types/index.js';
import registerAccountsTools from './accounts.tool.js';
import registerAnalyticsTools from './analytics.tool.js';
import registerAttachmentTools from './attachments.tool.js';
import registerBulkTools from './bulk.tool.js';
import registerCalendarTools from './calendar.tool.js';
import registerContactsTools from './contacts.tool.js';
import registerCrossAccountCopyTool from './cross-account-copy.tool.js';
import registerCrossAccountMoveTool from './cross-account-move.tool.js';
import registerDeliverCopyTool from './deliver-copy.tool.js';
import registerDraftTools from './drafts.tool.js';
import registerEmailsTools from './emails.tool.js';
import registerExportTools from './export.tool.js';
import registerFolderTools from './folders.tool.js';
import registerHealthTools from './health.tool.js';
import registerLabelTools from './label.tool.js';
import registerLocateTools from './locate.tool.js';
import registerMailboxesTools from './mailboxes.tool.js';
import registerMaildirTools from './maildir.tool.js';
import registerManageTools from './manage.tool.js';
import registerSavedSearchesTools from './saved-searches.tool.js';
import registerSchedulerTools from './scheduler.tool.js';
import registerSendTools from './send.tool.js';
import { registerTemplateReadTools, registerTemplateWriteTools } from './templates.tool.js';
import registerThreadTools from './thread.tool.js';
import registerWatcherTools from './watcher.tool.js';

export default function registerAllTools(
  server: McpServer,
  connections: ConnectionManager,
  imapService: ImapService,
  smtpService: SmtpService,
  config: AppConfig,
  templateService: TemplateService,
  calendarService: CalendarService,
  localCalendarService: LocalCalendarService,
  remindersService: RemindersService,
  schedulerService: SchedulerService,
  watcherService: WatcherService,
  hooksService: HooksService,
  searchPresetRegistry: SearchPresetRegistry,
): void {
  const { readOnly } = config.settings;

  // Read tools — always registered
  registerAccountsTools(server, connections);
  registerMailboxesTools(server, imapService);
  registerEmailsTools(server, imapService, connections);
  registerAttachmentTools(server, imapService, connections);
  registerExportTools(server, imapService, connections);
  registerContactsTools(server, imapService);
  registerThreadTools(server, imapService);
  registerTemplateReadTools(server, templateService);
  registerCalendarTools(
    server,
    imapService,
    calendarService,
    localCalendarService,
    remindersService,
  );
  registerAnalyticsTools(server, imapService);
  registerHealthTools(server, connections, imapService);
  registerLocateTools(server, imapService);
  registerWatcherTools(server, watcherService, hooksService, searchPresetRegistry);
  registerSavedSearchesTools(server, imapService, connections, searchPresetRegistry);

  // Raw Maildir search — off unless `[maildir] enabled = true`. Read-only on
  // the mail server (it only writes local files in maildir_save_attachment,
  // like save_attachment), so it is also available in read-only mode.
  if (config.maildir?.enabled) {
    registerMaildirTools(server, new MaildirService(config.maildir));
  }

  // Write tools — skipped in read-only mode
  if (!readOnly) {
    registerSendTools(server, smtpService, imapService);
    registerManageTools(server, imapService);
    registerLabelTools(server, imapService);
    registerBulkTools(server, imapService);
    registerDraftTools(server, imapService, smtpService);
    registerCrossAccountMoveTool(server, connections, config);
    registerCrossAccountCopyTool(server, connections, config);
    // Mailbox delivery can write into ANY allowlisted mailbox, so it is
    // additionally gated on at least one [mailbox_delivery] method being enabled.
    if (
      config.mailboxDelivery?.doveadm?.enabled === true ||
      config.mailboxDelivery?.masterUser?.enabled === true
    ) {
      registerDeliverCopyTool(server, connections, config);
    }
    registerFolderTools(server, imapService);
    registerTemplateWriteTools(server, templateService, imapService, smtpService);
    registerSchedulerTools(server, schedulerService);
  }
}
