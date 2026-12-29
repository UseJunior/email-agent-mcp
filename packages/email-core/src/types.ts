// Core types for email-agent-mcp

export interface EmailAddress {
  email: string;
  name?: string;
}

export interface EmailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId?: string;
  isInline: boolean;
}

export interface EmailMessage {
  id: string;
  subject: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  receivedAt: string;
  isRead: boolean;
  hasAttachments: boolean;
  body?: string;
  bodyHtml?: string;
  /**
   * Provider-identified authored region of an HTML reply body, excluding the
   * provider-assembled quoted thread. Providers leave this unset unless they
   * can identify the reply boundary unambiguously.
   */
  authoredBodyHtml?: string;
  snippet?: string;
  folder?: string;
  labels?: string[];
  threadId?: string;
  conversationId?: string;
  messageId?: string; // RFC Message-ID header
  inReplyTo?: string; // RFC In-Reply-To header
  references?: string[]; // RFC References header
  attachments?: EmailAttachment[];
  headers?: Record<string, string>;
  mailbox?: string;
  isFlagged?: boolean;
  /**
   * True when the message is an unsent draft. Graph reports `isDraft` directly;
   * Gmail reports it via the `DRAFT` label. Optional on the domain type because a
   * provider may not report it, but read actions always project it to a concrete
   * boolean — see `getEmailDraftStatus` in `actions/search.ts`.
   */
  isDraft?: boolean;
}

export interface EmailThread {
  id: string;
  subject: string;
  messages: EmailMessage[];
  messageCount: number;
  isTruncated?: boolean;
}

export interface ComposeMessage {
  from?: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject: string;
  body: string;
  bodyHtml?: string;
  attachments?: OutboundAttachment[];
  trackingId?: string;
  /**
   * RFC 2822 `In-Reply-To` header — the Message-ID of the message this is
   * replying to. Providers that construct MIME themselves (Gmail) use this
   * to emit the header; Graph handles threading server-side via
   * `createReplyAll` and ignores this field.
   */
  inReplyTo?: string;
  /**
   * RFC 2822 `References` header list — the thread's Message-ID history.
   * Same provider semantics as `inReplyTo`.
   */
  references?: string[];
  /**
   * Provider-specific thread handle (Gmail `threadId`, Graph
   * `conversationId`). When set, providers route the send/create to the
   * matching thread. Graph ignores this (threading is server-side).
   */
  threadId?: string;
}

export interface OutboundAttachment {
  contentId?: string;
  isInline?: boolean;
  filename: string;
  content: Buffer;
  mimeType: string;
}

/** One rendering of an authored body, with the renderer's own wrapper identified. */
export interface BodyHtmlRendering {
  bodyHtml: string;
  /** See `ReplyOptions.bodyHtmlWrapperOpen`. */
  wrapperOpen?: string;
}

export interface SendResult {
  success: boolean;
  messageId?: string;
  error?: EmailError;
  /**
   * Set when the provider used one of `ReplyOptions.bodyHtmlFallbacks` in
   * place of `bodyHtml`: the index of the one it used.
   */
  bodyHtmlFallbackUsed?: number;
}

export interface ScheduledSendResult extends SendResult {
  scheduledSendAt?: string;
  /** Optional internal evidence; actions preserve the existing wire projection. */
  workflow?: ScheduledSendWorkflow;
}

export type ScheduledPreparationPhase = 'preparing' | 'draft_created' | 'attachments_ready' | 'deferred_property_set';

/** A preparation rejection never dispatched mail. A dispatch timeout is unknown,
 * even if a subsequent observation still finds the draft. IDs are observations,
 * not a promise that a remote item still exists. */
export type ScheduledSendWorkflow =
  | { phase: ScheduledPreparationPhase; draftId?: string; messageId?: string }
  | { phase: 'dispatching'; draftId: string; messageId: string }
  | { phase: 'terminal'; outcome: 'rejected'; lastPhase: ScheduledPreparationPhase; draftId?: string; messageId?: string }
  | { phase: 'terminal'; outcome: 'accepted' | 'rejected' | 'unknown'; lastPhase: 'dispatching'; draftId: string; messageId: string };

export interface ScheduledSend {
  messageId: string;
  subject: string;
  to: EmailAddress[];
  scheduledSendAt: string;
}

/** Internal provider observation, never projected into tool wire schemas. */
export interface DraftSnapshot {
  draftId: string;
  messageId: string;
  message: EmailMessage;
  revision?: string;
  lifecycle: 'editable' | 'deferred' | 'indeterminate';
  origin: 'reply' | 'non_reply' | 'indeterminate';
  /** Raw scheduling observation for scheduling transition ownership (group 9). */
  scheduledSendAt?: string;
}

export interface DraftResult {
  success: boolean;
  draftId?: string;
  error?: EmailError;
  /**
   * Set when the provider used one of `ReplyOptions.bodyHtmlFallbacks` in
   * place of `bodyHtml`: the index of the one it used.
   */
  bodyHtmlFallbackUsed?: number;
}

export interface EmailError {
  code: string;
  message: string;
  provider?: string;
  recoverable: boolean;
  retryAfter?: number;
}

export interface ListOptions {
  mailbox?: string;
  folder?: string;
  unread?: boolean;
  limit?: number;
  offset?: number;
  from?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface ReplyOptions {
  subject?: string;
  from?: EmailAddress;
  /**
   * Explicit To recipients for the reply. When set, this **replaces** the
   * provider-derived To (Graph's auto-populated recipients on Microsoft, the
   * original sender on Gmail) rather than merging into it — unlike `cc`, which
   * merges with the thread's. Replacing is deliberate: it is what makes
   * redirecting a thread to a different recipient expressible, and it matches
   * what `to` means on every other compose surface in this API. When unset,
   * providers keep their existing derived-recipient behavior byte-for-byte.
   *
   * Security note: action-layer *send* paths must include these addresses in
   * their allowlist collection before passing them through. Today only the
   * draft path supplies `to`, and drafts are gated at `send_draft` time by
   * re-reading the stored draft's own recipients.
   */
  to?: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  attachments?: OutboundAttachment[];
  /**
   * Pre-rendered HTML body. When set, providers send with HTML content-type
   * and use this instead of the plain `body` argument. When unset, providers
   * send with plain-text content-type.
   */
  bodyHtml?: string;
  /**
   * The opening tag of the outer `<div>` the body renderer put around
   * `bodyHtml` to carry the body font; the matching close is the final
   * `</div>`. A provider that has to take the authored HTML apart before
   * merging it uses this to tell that wrapper from the author's own markup.
   * Unset when the body has no font: such a body is exactly what it was before
   * fonts existed, and is to be handled exactly as it was.
   */
  bodyHtmlWrapperOpen?: string;
  /**
   * Smaller renderings of the same `bodyHtml`, most preferred first: the same
   * content with less optional styling. A provider that adds content of its
   * own (a quoted thread, a forwarded message) before applying a size limit
   * uses `bodyHtml` when the assembled HTML fits; otherwise the first of these
   * whose assembled HTML fits, reporting its index as `bodyHtmlFallbackUsed`.
   * When none fits it uses the last one, also reported, with its usual
   * oversize handling, so that what gets cut does not depend on the styling.
   * A provider that adds nothing may ignore this. See `fitBodyHtml`.
   */
  bodyHtmlFallbacks?: BodyHtmlRendering[];
  /**
   * When false, reply only to the original sender. When true or omitted,
   * include the original thread's To/Cc recipients (reply-all). Providers
   * branch on the explicit `false` value; `undefined` preserves the
   * historical reply-all default.
   */
  replyAll?: boolean;
}

export interface Subscription {
  id: string;
  resource: string;
  expiresAt: string;
}
