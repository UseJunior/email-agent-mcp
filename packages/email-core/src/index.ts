// @usejunior/email-core — Actions, content engine, security, and provider interfaces
export { EMAIL_ACTIONS } from './actions/registry.js';
export type { EmailAction, AllowlistConfig, RateLimiter, ReservationRateLimiter, RateReservation, RateReservationResult } from './actions/registry.js';
export { adaptLegacyRateLimiter } from './security/rate-reservation.js';
export {
  EMAIL_SCOPE_PROFILES,
  EMAIL_SCOPE_PROFILE_ENV,
  filterActionsForProfile,
  getEmailScopeProfile,
  isActionAllowedForProfile,
  profileBlockedActionError,
} from './scope-profile.js';
export type { EmailScopeProfile } from './scope-profile.js';
export { runScheduledWorkflow } from './scheduled-workflow.js';
export type {
  EmailAddress,
  EmailMessage,
  EmailThread,
  EmailAttachment,
  ComposeMessage,
  OutboundAttachment,
  SendResult,
  ScheduledSend,
  ScheduledSendResult,
  ScheduledSendWorkflow,
  ScheduledPreparationPhase,
  DraftResult,
  DraftSnapshot,
  EmailError,
  ListOptions,
  ReplyOptions,
  BodyHtmlRendering,
} from './types.js';
export type {
  EmailReader,
  EmailSender,
  EmailScheduledSender,
  EmailSubscriber,
  EmailCategorizer,
  EmailAttachmentHandler,
  EmailRawMessageReader,
  EmailFolder,
  EmailFolderManager,
  InboxRule,
  CreateInboxRule,
  EmailRuleManager,
  DownloadedAttachment,
  EmailProvider,
  AuthManager,
  DraftReplyStatus,
} from './providers/provider.js';
export { ProviderError, AttachmentNotSupportedError, AttachmentNotFoundError, MessageNotFoundError } from './providers/provider.js';
export {
  isProviderError,
  normalizeProviderError,
  classifyHttpStatus,
  classifyTransportError,
  parseRetryAfter,
  isRetryable,
  withRetry,
  withAuthenticatedRetry,
  withAutoRefresh,
  SEND_STATUS_UNKNOWN,
} from './providers/provider.js';
export type { OperationKind, DispatchStage, ClassifiedFailure, AuthErrorClassification } from './providers/provider.js';
export {
  isAllowedSender,
  loadReceiveAllowlist,
  getReceiveAllowlistPath,
  checkDeletePolicy,
  getDeletePolicyFromEnv,
} from './security/receive-allowlist.js';
export type { DeletePolicy } from './security/receive-allowlist.js';
export {
  isAllowedRecipient,
  loadSendAllowlist,
  getSendAllowlistPath,
  checkSendAllowlist,
  SendRateLimiter,
} from './security/send-allowlist.js';
export { WatchedAllowlist } from './security/watched-allowlist.js';
export type { AllowlistLifecycle } from './security/watched-allowlist.js';
export { loadAllowlistPolicy, asAllowlistPolicy } from './security/allowlist-policy.js';
export type { AllowlistPolicy, AllowlistInput } from './security/allowlist-policy.js';
export {
  SendLedger,
  computeSendFingerprint,
  duplicateSendError,
  getDefaultSendLedger,
  resetDefaultSendLedger,
  resolveDuplicateSendWindowMs,
  isDeliveryProvenUnsent,
  DELIVERY_PROVEN_UNSENT_CODES,
  DEFAULT_DUPLICATE_SEND_WINDOW_MS,
  MAX_SEND_LEDGER_ENTRIES,
  DUPLICATE_SEND_WINDOW_ENV,
  DUPLICATE_SEND_IN_FLIGHT,
  DUPLICATE_SEND_BLOCKED,
  DUPLICATE_SEND_UNRESOLVED,
} from './security/send-ledger.js';
export type {
  SendAttempt,
  SendAttemptState,
  SendLeaseState,
  SendClaim,
  SendOutcome,
  ClaimResult,
  SendFingerprintInput,
  SendLedgerOptions,
} from './security/send-ledger.js';
export { recordActionMetric, getMetrics, resetMetrics } from './metrics.js';
export { htmlToMarkdown, transformEmailContent } from './content/sanitize.js';
export { readEmailAction, READ_HTML_BODY_LIMIT } from './actions/read.js';
export { sendEmailAction } from './actions/send.js';
export {
  EmailDraftStatusSchema,
  EmailThreadFieldsSchema,
  getEmailDraftStatus,
  getEmailThreadFields,
  SearchEmailThreadFieldsSchema,
  getSearchEmailThreadFields,
} from './actions/search.js';
export { replyToEmailAction } from './actions/reply.js';
export { createDraftAction, sendDraftAction, updateDraftAction } from './actions/draft.js';
export {
  cancelScheduledSendAction,
  listScheduledSendsAction,
  ScheduledSendAtSchema,
  validateScheduledSendAt,
} from './actions/scheduling.js';
export { getThreadAction } from './actions/conversation.js';
export { listAttachmentsAction, downloadAttachmentAction, downloadMessageAction } from './actions/attachments.js';
export { labelEmailAction, flagEmailAction, markReadAction, deleteEmailAction } from './actions/label.js';
export { moveToFolderAction } from './actions/move.js';
export {
  listFoldersAction, // list_folders
  createFolderAction, // create_folder
  deleteFolderAction, // delete_folder
} from './actions/folders.js';
export {
  listInboxRulesAction, // list_inbox_rules
  createInboxRuleAction, // create_inbox_rule
  deleteInboxRuleAction, // delete_inbox_rule
} from './actions/rules.js';
export { parseFrontmatter } from './content/frontmatter.js';
export type { FrontmatterFields } from './content/frontmatter.js';
export { resolveBodyFile, truncateBody, fitBodyHtml, BODY_SIZE_LIMIT } from './content/body-loader.js';
export { parseAllowedDirs, ALLOWED_DIRS_ENV } from './content/safe-path.js';
export type { PathSandbox, PathSandboxInput } from './content/safe-path.js';
export {
  parseFontDefaults,
  resolveFont,
  normalizeFontFamily,
  normalizeFontSize,
  DEFAULT_FONT_FAMILY_ENV,
  DEFAULT_FONT_SIZE_ENV,
  BUILT_IN_FONT_FAMILY,
  BUILT_IN_FONT_SIZE,
} from './content/font.js';
export type { EmailFont, FontDefaults } from './content/font.js';
export {
  checkMailboxRequired,
  resolveComposeFields,
  validateRequiredFields,
  checkRateLimit,
  handleProviderError,
} from './actions/compose-helpers.js';
export { isPlausibleMessageId, checkReplyThreading } from './security/reply-validation.js';
