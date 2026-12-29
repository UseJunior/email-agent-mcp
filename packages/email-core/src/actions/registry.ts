// Action registry — single source of truth for all email actions
import { z } from 'zod';
import type { EmailProvider } from '../providers/provider.js';
import type { SendLedger } from '../security/send-ledger.js';
import type { AllowlistInput } from '../security/allowlist-policy.js';
import type { FontDefaults } from '../content/font.js';
import { listAttachmentsAction, downloadAttachmentAction, downloadMessageAction } from './attachments.js';
import { getThreadAction } from './conversation.js';
import { createDraftAction, sendDraftAction, updateDraftAction } from './draft.js';
import { listFoldersAction, createFolderAction, deleteFolderAction } from './folders.js';
import { labelEmailAction, flagEmailAction, markReadAction, deleteEmailAction } from './label.js';
import { listEmailsAction } from './list.js';
import { moveToFolderAction } from './move.js';
import { readEmailAction } from './read.js';
import { replyToEmailAction } from './reply.js';
import { listInboxRulesAction, createInboxRuleAction, deleteInboxRuleAction } from './rules.js';
import { cancelScheduledSendAction, listScheduledSendsAction } from './scheduling.js';
import { searchEmailsAction } from './search.js';
import { sendEmailAction } from './send.js';

export interface ActionContext {
  provider: EmailProvider;
  mailboxName?: string;
  allMailboxes?: MailboxEntry[];
  sendAllowlist?: AllowlistInput;
  receiveAllowlist?: AllowlistInput;
  safeDir?: string;
  /**
   * Extra absolute roots that caller-supplied `body_file` / attachment paths
   * may also resolve within, beyond `safeDir` (see AGENT_EMAIL_ALLOWED_DIRS).
   * `save_to` destinations for downloaded files resolve under the same roots.
   */
  allowedDirs?: readonly string[];
  deleteEnabled?: boolean;
  hardDeleteAllowed?: boolean;
  /**
   * The operator's default font for rendered markdown bodies (see
   * AGENT_EMAIL_DEFAULT_FONT_FAMILY / AGENT_EMAIL_DEFAULT_FONT_SIZE and
   * `parseFontDefaults`). Absent means the built-in default applies.
   */
  defaultFont?: FontDefaults;
  rateLimiter?: ReservationRateLimiter | RateLimiter;
  /**
   * Duplicate-delivery guard. Optional only so tests can inject an isolated
   * ledger — when absent the delivery actions fall back to the process default
   * rather than skipping the check, because a guard an embedder has to wire is
   * a guard that is off (see `rateLimiter` above, which no shipped adapter
   * constructs).
   */
  sendLedger?: SendLedger;
}

export interface MailboxEntry {
  name: string;
  emailAddress?: string;
  provider: EmailProvider;
  providerType: string;
  isDefault: boolean;
  status: 'connected' | 'disconnected' | 'error';
}

export interface AllowlistConfig {
  entries: string[]; // e.g., ["*@example.com", "alice@test.com", "*"]
}

/** @deprecated Inject ReservationRateLimiter for atomic capacity accounting. */
export interface RateLimiter {
  checkLimit(action: string): { allowed: boolean; retryAfter?: number };
  recordUsage(action: string): void;
}

export interface RateReservation {
  /** First terminal call wins. Only use release before dispatch or on proven rejection. */
  release(): void;
  consume(): void;
}

export type RateReservationResult =
  | { allowed: true; lease: RateReservation }
  | { allowed: false; retryAfter?: number };

export interface ReservationRateLimiter {
  tryReserve(action: string): RateReservationResult;
}

export interface EmailAction<TInput = unknown, TOutput = unknown> {
  name: string;
  description: string;
  input: z.ZodType<TInput>;
  output: z.ZodType<TOutput>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  run: (ctx: ActionContext, input: TInput) => Promise<TOutput>;
}

// Canonical, explicit list of every email action defined in this package.
// Deliberately NOT side-effect registration (a previous mutable
// `registerAction()` mechanism was never called, leaving this array
// permanently empty — see issue #174): an explicit list is ordering-safe,
// tree-shake-safe, and testable. Adding a new action module means adding it
// here; `registry.test.ts` enforces that the list stays complete and
// duplicate-free.
export const EMAIL_ACTIONS: readonly EmailAction<any, any>[] = [
  // Read / list / search
  listEmailsAction,
  readEmailAction,
  searchEmailsAction,
  getThreadAction,
  // Compose / send
  sendEmailAction,
  replyToEmailAction,
  createDraftAction,
  sendDraftAction,
  updateDraftAction,
  cancelScheduledSendAction,
  listScheduledSendsAction,
  // Attachments
  listAttachmentsAction,
  downloadAttachmentAction,
  downloadMessageAction,
  // Triage
  labelEmailAction,
  flagEmailAction,
  markReadAction,
  deleteEmailAction,
  moveToFolderAction,
  // Folders
  listFoldersAction,
  createFolderAction,
  deleteFolderAction,
  // Inbox rules
  listInboxRulesAction,
  createInboxRuleAction,
  deleteInboxRuleAction,
];
