// GmailEmailProvider — Gmail API email provider
import { randomBytes } from 'node:crypto';
import type {
  EmailAddress,
  EmailAttachment,
  EmailMessage,
  EmailThread,
  ComposeMessage,
  SendResult,
  DraftResult,
  DraftSnapshot,
  ListOptions,
  ReplyOptions,
  DownloadedAttachment,
  OutboundAttachment,
  DraftReplyStatus,
  EmailError,
} from '@usejunior/email-core';
import { AttachmentNotFoundError, MessageNotFoundError, ProviderError, truncateBody, fitBodyHtml, BODY_SIZE_LIMIT, htmlToMarkdown } from '@usejunior/email-core';
import { getErrorStatus, gmailProviderError, isMissingOrInvalidIdError } from './errors.js';

// Gmail label mapping
const FOLDER_TO_LABEL: Record<string, string> = {
  inbox: 'INBOX',
  sent: 'SENT',
  trash: 'TRASH',
  junk: 'SPAM',
  spam: 'SPAM',
  drafts: 'DRAFT',
  starred: 'STARRED',
  important: 'IMPORTANT',
};

// Matches Microsoft's SUBJECT_MAX_LENGTH — keeps cross-provider behaviour consistent.
const SUBJECT_MAX_LENGTH = 255;
const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024;
const DRAFT_ORIGIN_HEADER = 'X-Agent-Draft-Origin';
type DraftOrigin = 'reply' | 'non_reply';

function attachmentSizeError(attachments: OutboundAttachment[] | undefined): EmailError | undefined {
  const oversized = attachments?.find(att => att.content.length > MAX_ATTACHMENT_SIZE);
  if (!oversized) return undefined;
  return {
    code: 'ATTACHMENT_TOO_LARGE',
    message: `Attachment "${oversized.filename}" is ${oversized.content.length} bytes; maximum size is 25 MB per attachment.`,
    provider: 'gmail',
    recoverable: false,
  };
}

export interface GmailApiClient {
  listSendAs?(): Promise<Array<{ sendAsEmail: string; verificationStatus?: string; isPrimary?: boolean }>>;
  listMessages(opts: { labelIds?: string[]; maxResults?: number; q?: string }): Promise<{ messages?: Array<{ id: string; threadId: string }>; resultSizeEstimate?: number }>;
  getMessage(id: string): Promise<GmailMessage>;
  getDraft(draftId: string): Promise<{ id: string; message: GmailMessage }>;
  getAttachment(messageId: string, attachmentId: string): Promise<{ data?: string; size?: number }>;
  /** Base64url RFC 822 bytes (`messages.get` with `format=raw`). Optional for older clients. */
  getRawMessage?(id: string): Promise<string>;
  /**
   * Send a raw RFC 2822 message. Optional `threadId` routes the send into
   * an existing thread (used by reply flows). Existing implementations can
   * ignore the second parameter — it is additive and optional.
   */
  sendMessage(raw: string, threadId?: string): Promise<{ id: string; threadId: string }>;
  modifyMessage(id: string, opts: { addLabelIds?: string[]; removeLabelIds?: string[] }): Promise<void>;
  getThread(threadId: string): Promise<{ id: string; messages: GmailMessage[] }>;
  /**
   * Create a draft from a raw RFC 2822 message. Optional `threadId` routes
   * the draft into an existing thread (used by reply-draft flows).
   */
  createDraft(raw: string, threadId?: string): Promise<{ id: string; message: { id: string; threadId: string } }>;
  sendDraft(draftId: string): Promise<{ id: string; message: { id: string; threadId: string } }>;
  /**
   * Update an existing draft by full replacement with a raw RFC 2822
   * message. Optional `threadId` preserves the draft's thread association
   * across the replace. Method is itself optional so older concrete client
   * implementations keep type-checking; `GmailEmailProvider.updateDraft`
   * falls back to a structured NOT_SUPPORTED error when this is missing.
   */
  updateDraft?(draftId: string, raw: string, threadId?: string): Promise<{ id: string; message: { id: string; threadId: string } }>;
  /**
   * One page of `drafts.list`. Used to map a draft's message id back to its
   * draft id. Optional so older concrete clients keep type-checking; without
   * it only draft ids resolve.
   */
  listDrafts?(opts?: { maxResults?: number; pageToken?: string }): Promise<{ drafts: Array<{ id: string; messageId?: string }>; nextPageToken?: string }>;
  /**
   * Permanently delete a draft (`drafts.delete`, authorized by
   * `gmail.compose`). Gmail has no trash for drafts. Optional so older
   * concrete clients keep type-checking; `deleteMessage` reports
   * NOT_SUPPORTED when it is missing.
   */
  deleteDraft?(draftId: string): Promise<void>;
}

interface GmailMessagePart {
  mimeType?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  parts?: GmailMessagePart[];
}

export interface GmailMessage {
  id: string;
  historyId?: string;
  threadId: string;
  labelIds?: string[];
  payload?: {
    headers?: Array<{ name: string; value: string }>;
    body?: { data?: string };
    mimeType?: string;
    parts?: GmailMessagePart[];
  };
  internalDate?: string;
}

export class GmailEmailProvider {
  private client: GmailApiClient;

  constructor(client: GmailApiClient) {
    this.client = client;
  }

  async listMessages(opts: ListOptions): Promise<EmailMessage[]> {
    const folder = opts.folder ?? 'inbox';
    const label = FOLDER_TO_LABEL[folder] ?? folder.toUpperCase();
    const limit = opts.limit ?? 25;
    const offset = opts.offset ?? 0;

    const response = await this.client.listMessages({
      labelIds: [label],
      maxResults: offset + limit,
    });

    if (!response.messages?.length) return [];

    const page = response.messages.slice(offset);
    const messages = await Promise.all(
      page.map(m => this.client.getMessage(m.id)),
    );

    return messages.map(m => mapGmailMessage(m));
  }

  async getMessage(id: string): Promise<EmailMessage> {
    const msg = await this.client.getMessage(id);
    return mapGmailMessage(msg);
  }

  async getDraft(draftId: string): Promise<EmailMessage> {
    const draft = await this.findDraft(draftId);
    if (!draft) throw new MessageNotFoundError(`Gmail message ${draftId} is not a draft`);
    return mapGmailMessage(draft.message);
  }

  async getDraftSnapshot(id: string): Promise<DraftSnapshot> {
    const resource = await this.findDraft(id);
    if (!resource) throw new ProviderError('NOT_A_DRAFT', `Gmail message ${id} is not a draft`, 'gmail', false);
    return {
      draftId: resource.id,
      messageId: resource.message.id,
      message: mapGmailMessage(resource.message),
      revision: resource.message.historyId,
      lifecycle: resource.message.labelIds?.includes('DRAFT') ? 'editable' : 'indeterminate',
      origin: this.draftOrigin(resource.message),
    };
  }

  /**
   * Fetch a draft by its draft id (`r…`) or by the id of its message, which
   * is what `list_emails(folder: "drafts")`, `read_email`, and `get_thread`
   * report. Returns undefined when the id names a message that is not a
   * draft; throws MessageNotFoundError when it names nothing.
   */
  private async findDraft(id: string): Promise<{ id: string; message: GmailMessage } | undefined> {
    try {
      return await this.client.getDraft(id);
    } catch (err) {
      if (!isMissingOrInvalidIdError(err)) throw err;
      // Without drafts.list only draft ids resolve, so a miss is final.
      if (!this.client.listDrafts) throw new MessageNotFoundError(`Gmail draft ${id} not found`);
    }

    let message: GmailMessage;
    try {
      message = await this.client.getMessage(id);
    } catch (err) {
      if (isMissingOrInvalidIdError(err)) throw new MessageNotFoundError(`Gmail message ${id} not found`);
      throw err;
    }
    if (!message.labelIds?.includes('DRAFT')) return undefined;

    let pageToken: string | undefined;
    do {
      const page = await this.client.listDrafts!({ maxResults: 500, pageToken });
      const match = page.drafts.find(draft => draft.messageId === message.id);
      // Re-read the actual draft resource: list/message observations can be
      // stale, and drafts.update changes the backing message identity.
      if (match) {
        try {
          return await this.client.getDraft(match.id);
        } catch (err) {
          if (isMissingOrInvalidIdError(err)) throw new MessageNotFoundError(`Gmail draft ${match.id} not found`);
          throw err;
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    // DRAFT-labelled but absent from drafts.list: it was sent or deleted
    // between the two reads.
    throw new MessageNotFoundError(`No Gmail draft found for message ${id}`);
  }

  async searchMessages(query: string, _folder?: string, limit?: number, offset?: number): Promise<EmailMessage[]> {
    const response = await this.client.listMessages({ q: query, maxResults: (offset ?? 0) + (limit ?? 50) });
    if (!response.messages?.length) return [];

    const page = response.messages.slice(offset ?? 0);
    const messages = await Promise.all(
      page.map(m => this.client.getMessage(m.id)),
    );
    return messages.map(m => mapGmailMessage(m));
  }

  async getThread(messageId: string): Promise<EmailThread> {
    const msg = await this.client.getMessage(messageId);
    const thread = await this.client.getThread(msg.threadId);

    return {
      id: thread.id,
      subject: getHeader(thread.messages[0]!, 'Subject') ?? '',
      messages: thread.messages.map(m => mapGmailMessage(m)),
      messageCount: thread.messages.length,
      isTruncated: thread.messages.length >= 100,
    };
  }

  async listAttachments(messageId: string): Promise<EmailAttachment[]> {
    const message = await this.getMessage(messageId);
    return message.attachments ?? [];
  }

  async downloadAttachment(messageId: string, attachmentId: string): Promise<DownloadedAttachment> {
    // Gmail's getAttachment endpoint returns only base64 bytes — it doesn't
    // include filename/mimeType. Pull metadata from the message payload
    // alongside the bytes so the action layer gets a self-contained result.
    let message: GmailMessage;
    try {
      message = await this.client.getMessage(messageId);
    } catch (err) {
      if (isNotFoundError(err)) {
        throw new AttachmentNotFoundError(`Gmail message ${messageId} not found`);
      }
      throw err;
    }
    let meta = findAttachmentMetadata(message.payload?.parts, attachmentId);

    let content: Buffer;
    if (attachmentId.startsWith('part:')) {
      const part = findPartByPath(message.payload?.parts, attachmentId.slice('part:'.length));
      if (!part?.body?.data) {
        throw new AttachmentNotFoundError(`Gmail attachment ${attachmentId} is missing inline body data`);
      }
      content = Buffer.from(part.body.data, 'base64url');
    } else {
      let attachment: { data?: string; size?: number };
      try {
        attachment = await this.client.getAttachment(messageId, attachmentId);
      } catch (err) {
        if (isNotFoundError(err)) {
          throw new AttachmentNotFoundError(`Gmail attachment ${attachmentId} not found on message ${messageId}`);
        }
        throw err;
      }
      if (!attachment.data) {
        throw new AttachmentNotFoundError(`Gmail attachment ${attachmentId} returned no data`);
      }
      content = Buffer.from(attachment.data, 'base64url');
      // Gmail mints a fresh body.attachmentId on every messages.get, so the id
      // a caller got from list_attachments usually no longer appears in the
      // payload fetched above. Fall back to the one attachment part whose
      // declared size matches the bytes; ambiguous matches stay unresolved.
      meta ??= findAttachmentMetadataBySize(message.payload?.parts, attachment.size ?? content.length);
    }

    return {
      content,
      filename: meta?.filename || attachmentId,
      mimeType: meta?.mimeType ?? 'application/octet-stream',
      size: content.length,
    };
  }

  async getRawMessage(messageId: string): Promise<Buffer> {
    if (typeof this.client.getRawMessage !== 'function') {
      throw new Error('Gmail client does not support raw message export');
    }
    try {
      return Buffer.from(await this.client.getRawMessage(messageId), 'base64url');
    } catch (err) {
      if (isNotFoundError(err)) {
        throw new MessageNotFoundError(`Gmail message ${messageId} not found`);
      }
      throw err;
    }
  }

  async sendMessage(msg: ComposeMessage): Promise<SendResult> {
    const sizeError = attachmentSizeError(msg.attachments);
    if (sizeError) return { success: false, error: sizeError };
    const raw = buildRawMessage(msg);
    try {
      const result = await this.client.sendMessage(raw, msg.threadId);
      return { success: true, messageId: result.id };
    } catch (err) {
      throw gmailProviderError(err, 'delivery');
    }
  }

  async replyToMessage(messageId: string, body: string, opts?: ReplyOptions): Promise<SendResult> {
    const sizeError = attachmentSizeError(opts?.attachments);
    if (sizeError) return { success: false, error: sizeError };
    // Default reply-all: cc every other thread participant (matches Microsoft's
    // createReplyAll semantics). When opts.replyAll is explicitly false, reply
    // only to the original sender. Caller-supplied opts.cc/bcc layer on top
    // either way. No self-exclusion — an agent that replies to its own sent
    // mail may cc itself; documented caveat.
    let original: EmailMessage;
    let raw: string;
    try {
      original = await this.getMessage(messageId);
      // No action-layer send path supplies opts.to today; if one ever does, its
      // allowlist collection must cover those addresses (issue #164).
      const { to: replyTo, cc: replyCc } = resolveReplyRecipients(original, opts);
      const subject = prefixReSubject(original.subject);
      const references = buildReferences(original.references, original.messageId);
      raw = buildRawMessage(
        {
          to: replyTo,
          cc: replyCc.length > 0 ? replyCc : undefined,
          bcc: opts?.bcc,
          subject,
          body,
          bodyHtml: opts?.bodyHtml,
          attachments: opts?.attachments,
        },
        {
          inReplyTo: original.messageId,
          references,
        },
      );
    } catch (err) {
      // Fetching the original and constructing MIME are pre-dispatch work.
      // Preserve their terminal/read failure classification rather than
      // claiming the reply might have been delivered.
      throw gmailProviderError(err, 'idempotent-read');
    }

    try {
      const result = await this.client.sendMessage(raw, original.threadId);
      return { success: true, messageId: result.id };
    } catch (err) {
      throw gmailProviderError(err, 'delivery');
    }
  }

  private async validateDraftFrom(from?: EmailAddress): Promise<void> {
    if (!from) return;
    if (!this.client.listSendAs) throw new ProviderError('FROM_NOT_ALLOWED', 'Client cannot verify send-as aliases', 'gmail', false);
    let aliases;
    try {
      aliases = await this.client.listSendAs();
    } catch {
      throw new ProviderError('FROM_NOT_ALLOWED', 'Cannot verify Gmail send-as aliases', 'gmail', false);
    }
    if (!aliases.some(a => (a.isPrimary === true || a.verificationStatus === 'accepted') && a.sendAsEmail.toLowerCase() === from.email.toLowerCase())) {
      throw new ProviderError('FROM_NOT_ALLOWED', 'From must be a verified Gmail send-as address', 'gmail', false);
    }
  }

  async createDraft(msg: ComposeMessage): Promise<DraftResult> {
    await this.validateDraftFrom(msg.from);
    const sizeError = attachmentSizeError(msg.attachments);
    if (sizeError) return { success: false, error: sizeError };
    const raw = buildRawMessage(msg, { draftOrigin: 'non_reply' });
    const result = await this.client.createDraft(raw, msg.threadId);
    return { success: true, draftId: result.id };
  }

  async sendDraft(draftId: string): Promise<SendResult> {
    try {
      const result = await this.client.sendDraft(draftId);
      return { success: true, messageId: result.message.id };
    } catch (err) {
      throw gmailProviderError(err, 'delivery');
    }
  }

  async createForwardDraft(messageId: string, body: string, opts?: ReplyOptions): Promise<DraftResult> {
    try {
      await this.validateDraftFrom(opts?.from);
      const original = await this.getMessage(messageId);
      const attachments: OutboundAttachment[] = [];
      for (const att of original.attachments ?? []) {
        const downloaded = await this.downloadAttachment(original.id, att.id);
        attachments.push({ ...downloaded, filename: att.filename || downloaded.filename, mimeType: att.mimeType || downloaded.mimeType, contentId: att.contentId, isInline: att.isInline });
      }
      attachments.push(...(opts?.attachments ?? []));
      const sizeError = attachmentSizeError(attachments);
      if (sizeError) return { success: false, error: sizeError };
      const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
      const originalText = `---------- Forwarded message ----------\nFrom: ${original.from.email}\nDate: ${original.receivedAt}\nSubject: ${original.subject}\nTo: ${original.to.map(a => a.email).join(', ')}\n\n${original.body ?? (original.bodyHtml ? htmlToMarkdown(original.bodyHtml) : '')}`;
      const originalHtml = original.bodyHtml?.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? original.bodyHtml;
      const forwardedHtml = `<hr><div>${escape(originalText.split('\n\n')[0] ?? '').replace(/\n/g, '<br>')}</div>${originalHtml ?? `<pre>${escape(original.body ?? '')}</pre>`}`;
      // The size is only known with the forwarded message added: a less-styled
      // rendering of the same body is used when the preferred one would not fit.
      const fitted = opts?.bodyHtml !== undefined
        ? fitBodyHtml({ bodyHtml: opts.bodyHtml }, opts.bodyHtmlFallbacks, authored => `${authored.bodyHtml}${forwardedHtml}`, BODY_SIZE_LIMIT)
        : undefined;
      const raw = buildRawMessage({ from: opts?.from, to: opts?.to ?? [], cc: opts?.cc, bcc: opts?.bcc,
        subject: opts?.subject ?? (/^(fw|fwd):/i.test(original.subject) ? original.subject : `FW: ${original.subject}`),
        body: truncateBody(`${body}\n\n${originalText}`, BODY_SIZE_LIMIT), bodyHtml: fitted ? truncateBody(fitted.html, BODY_SIZE_LIMIT) : undefined, attachments }, { draftOrigin: 'reply' });
      // A forward starts a fresh conversation, without In-Reply-To/References.
      const result = await this.client.createDraft(raw);
      return { success: true, draftId: result.id, ...(fitted?.fallbackUsed !== undefined ? { bodyHtmlFallbackUsed: fitted.fallbackUsed } : {}) };
    } catch (err) {
      return { success: false, error: { code: err instanceof ProviderError ? err.code : 'DRAFT_FAILED', message: err instanceof Error ? err.message : 'Forward draft failed', recoverable: false } };
    }
  }
  async createReplyDraft(messageId: string, body: string, opts?: ReplyOptions): Promise<DraftResult> {
    const sizeError = attachmentSizeError(opts?.attachments);
    if (sizeError) return { success: false, error: sizeError };
    try {
      await this.validateDraftFrom(opts?.from);
      const original = await this.getMessage(messageId);
      // Drafts stay allowlist-exempt; send_draft re-reads the stored draft's
      // recipients and gates them there (issue #164).
      const { to: replyTo, cc: replyCc } = resolveReplyRecipients(original, opts);
      const subject = opts?.subject ?? prefixReSubject(original.subject);
      const references = buildReferences(original.references, original.messageId);

      const raw = buildRawMessage(
        {
          from: opts?.from,
          to: replyTo,
          cc: replyCc.length > 0 ? replyCc : undefined,
          bcc: opts?.bcc,
          subject,
          body,
          bodyHtml: opts?.bodyHtml,
          attachments: opts?.attachments,
        },
        {
          inReplyTo: original.messageId,
          references,
          draftOrigin: 'reply',
        },
      );

      const result = await this.client.createDraft(raw, opts?.subject !== undefined && opts.subject.replace(/^re:\s*/i, '').toLowerCase() !== original.subject.replace(/^re:\s*/i, '').toLowerCase() ? undefined : original.threadId);
      return { success: true, draftId: result.id };
    } catch (err) {
      return {
        success: false,
        error: {
          code: err instanceof ProviderError ? err.code : 'DRAFT_FAILED',
          message: err instanceof Error ? err.message : String(err),
          recoverable: false,
        },
      };
    }
  }

  async updateDraft(draftId: string, msg: Partial<ComposeMessage>): Promise<DraftResult> {
    // Older downstream clients haven't adopted the new interface method yet.
    // Return the same NOT_SUPPORTED shape they saw before this PR landed so
    // those callers get a clean, backward-compatible error.
    if (!this.client.updateDraft) {
      return {
        success: false,
        error: { code: 'NOT_SUPPORTED', message: 'Draft updates are not yet supported for Gmail', recoverable: false },
      };
    }

    let survivingDraftId: string | undefined;
    try {
      await this.validateDraftFrom(msg.from);
      // Gmail's drafts.update is a full replacement, not a PATCH. Fetch the
      // current draft, merge the partial over it, and re-upload. Preserve
      // threading headers from the original draft so edits don't silently
      // lose thread association.
      const draftResource = await this.findDraft(draftId);
      if (!draftResource) {
        return {
          success: false,
          error: { code: 'NOT_A_DRAFT', message: `Gmail message ${draftId} is not a draft`, recoverable: false },
        };
      }
      const current = mapGmailMessage(draftResource.message);
      survivingDraftId = draftResource.id;
      if (current.isDraft !== true) {
        return { success: false, draftId: survivingDraftId, error: { code: 'NOT_A_DRAFT', message: 'Message is no longer a draft', recoverable: false } };
      }
      const draftOrigin = getRecognizedDraftOrigin(
        getHeader(draftResource.message, DRAFT_ORIGIN_HEADER),
      );

      // Attachments: drafts.update is a full replacement, so an omitted
      // `attachments` field must be rehydrated from the existing draft or it
      // would be silently dropped. When the caller supplies `attachments`
      // (possibly an empty array), that set replaces the existing one.
      let attachments: OutboundAttachment[] | undefined;
      if (msg.attachments !== undefined) {
        attachments = msg.attachments;
      } else if (current.attachments && current.attachments.length > 0) {
        // MIME serialization supports inline Content-ID parts. Preserve their
        // disposition, IDs and metadata so recipient-only edits keep CID images.
        attachments = [];
        for (const att of current.attachments) {
          // Gmail attachment bytes are keyed by the backing message id, not
          // the draft id — use current.id (the resolved message).
          const dl = await this.downloadAttachment(current.id, att.id);
          attachments.push({ filename: att.filename || dl.filename, content: dl.content, mimeType: att.mimeType || dl.mimeType, contentId: att.contentId, isInline: att.isInline });
        }
      }

      const merged: ComposeMessage = {
        from: msg.from ?? (current.from.email ? current.from : undefined),
        to: msg.to ?? current.to,
        cc: msg.cc ?? current.cc,
        // Preserve the draft's existing bcc on a partial update: providers now
        // read bcc back on the sender's own copy (issue #102), so falling back to
        // current.bcc (like cc) keeps a bcc from being silently dropped.
        bcc: msg.bcc ?? current.bcc,
        subject: msg.subject ?? current.subject,
        body: msg.body ?? current.body ?? '',
        bodyHtml: msg.bodyHtml ?? current.bodyHtml,
        attachments,
      };

      const sizeError = attachmentSizeError(attachments);
      if (sizeError) return { success: false, draftId: survivingDraftId, error: sizeError };

      const raw = buildRawMessage(merged, {
        inReplyTo: current.inReplyTo,
        references: current.references,
        draftOrigin,
      });

      const result = await this.client.updateDraft(draftResource.id, raw, current.threadId);
      return { success: true, draftId: result.id };
    } catch (err) {
      return {
        success: false,
        draftId: survivingDraftId,
        error: {
          code: err instanceof ProviderError ? err.code : 'UPDATE_DRAFT_FAILED',
          message: err instanceof Error ? err.message : String(err),
          recoverable: false,
        },
      };
    }
  }

  async getDraftReplyStatus(draftId: string): Promise<DraftReplyStatus> {
    const draftResource = await this.findDraft(draftId);
    if (!draftResource) return 'indeterminate';
    if (!draftResource.message.labelIds?.includes('DRAFT')) return 'indeterminate';
    return this.draftOrigin(draftResource.message);
  }

  private draftOrigin(message: GmailMessage): DraftReplyStatus {
    const draft = mapGmailMessage(message);
    // Duplicate stamps are ambiguous: a draft carrying two conflicting origin
    // headers gives no basis to pick one, and taking the first match would make
    // the answer depend on header ordering. Only a single, unanimous stamp is
    // authoritative; anything else falls through to indeterminate, which
    // refuses the edit.
    const originStamps = getHeaders(message, DRAFT_ORIGIN_HEADER);
    if (originStamps.length > 0) {
      const recognized = originStamps.map(getRecognizedDraftOrigin);
      const unanimous = recognized.every(value => value !== undefined && value === recognized[0]);
      return unanimous ? recognized[0]! : 'indeterminate';
    }

    return draft.inReplyTo && draft.inReplyTo.trim().length > 0 ? 'reply' : 'indeterminate';
  }

  /**
   * Delete a draft, by draft id or by its message id. Drafts are the only
   * thing the default `gmail.readonly` + `gmail.compose` grant can delete
   * (`drafts.delete`); trashing or deleting sent or received mail needs
   * `gmail.modify`, which Agent Email does not request. Gmail has no trash for
   * drafts, so the delete is permanent whatever `hard` says.
   */
  async deleteMessage(messageId: string, _hard?: boolean): Promise<void> {
    if (!this.client.deleteDraft) {
      throw new ProviderError('NOT_SUPPORTED', 'Gmail client does not support draft deletion', 'gmail', false);
    }

    let draft: { id: string; message: GmailMessage } | undefined;
    try {
      draft = await this.findDraft(messageId);
    } catch (err) {
      if (err instanceof MessageNotFoundError) throw err;
      throw gmailProviderError(err, 'idempotent-read');
    }
    if (!draft) {
      throw new ProviderError(
        'NOT_SUPPORTED',
        'Only drafts can be deleted with the current Gmail scopes (gmail.readonly + gmail.compose). Trashing or deleting sent or received mail requires gmail.modify, which Agent Email does not request.',
        'gmail',
        false,
      );
    }

    try {
      await this.client.deleteDraft(draft.id);
    } catch (err) {
      // The draft resolved a moment ago, so a 404 here means it is already
      // gone — typically because googleapis retried a DELETE whose first
      // attempt succeeded but returned 5xx. The caller's goal is met.
      if (getErrorStatus(err) === 404) return;
      throw gmailProviderError(err, 'idempotent-write');
    }
  }

  // NemoClaw egress domains
  static get egressDomains(): string[] {
    return ['gmail.googleapis.com', 'oauth2.googleapis.com', 'pubsub.googleapis.com'];
  }
}

function getHeader(msg: GmailMessage, name: string): string | undefined {
  return msg.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value;
}

function getHeaders(msg: GmailMessage, name: string): string[] {
  return (msg.payload?.headers ?? [])
    .filter(h => h.name.toLowerCase() === name.toLowerCase())
    .map(h => h.value);
}

function getRecognizedDraftOrigin(value: string | undefined): DraftOrigin | undefined {
  if (value === 'reply' || value === 'non_reply') return value;
  return undefined;
}

function getPartHeader(part: GmailMessagePart, name: string): string | undefined {
  return part.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value;
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf-8');
}

function stripAngleBrackets(value: string): string {
  const match = value.trim().match(/^<(.+)>$/);
  return match ? match[1]! : value.trim();
}

function collectPayloadContent(msg: GmailMessage): {
  body?: string;
  bodyHtml?: string;
  attachments: EmailAttachment[];
} {
  let body =
    msg.payload?.body?.data && msg.payload.mimeType !== 'text/html'
      ? decodeBase64Url(msg.payload.body.data)
      : undefined;
  let bodyHtml =
    msg.payload?.body?.data && msg.payload.mimeType === 'text/html'
      ? decodeBase64Url(msg.payload.body.data)
      : undefined;
  const attachments: EmailAttachment[] = [];

  const visitPart = (part: GmailMessagePart, path: string): void => {
    const contentId = getPartHeader(part, 'Content-ID');
    const contentDisposition = getPartHeader(part, 'Content-Disposition')?.toLowerCase();
    const hasAttachmentIdentity = Boolean(part.filename) || Boolean(part.body?.attachmentId);
    const isInline = Boolean(contentId) || Boolean(contentDisposition?.includes('inline'));

    if (!hasAttachmentIdentity && !isInline) {
      if (!body && part.mimeType === 'text/plain' && part.body?.data) {
        body = decodeBase64Url(part.body.data);
      } else if (!bodyHtml && part.mimeType === 'text/html' && part.body?.data) {
        bodyHtml = decodeBase64Url(part.body.data);
      }
    } else if (part.body?.attachmentId || part.body?.data) {
      const attachmentId = part.body?.attachmentId ?? `part:${path}`;
      const decodedSize = part.body?.data ? Buffer.from(part.body.data, 'base64url').byteLength : 0;
      attachments.push({
        id: attachmentId,
        filename: part.filename || stripAngleBrackets(contentId ?? '') || `attachment-${path.replace(/\./g, '-')}`,
        mimeType: part.mimeType ?? 'application/octet-stream',
        size: part.body?.size ?? decodedSize,
        contentId: contentId ? stripAngleBrackets(contentId) : undefined,
        isInline,
      });
    }

    for (const [index, child] of (part.parts ?? []).entries()) {
      visitPart(child, `${path}.${index}`);
    }
  };

  for (const [index, part] of (msg.payload?.parts ?? []).entries()) {
    visitPart(part, String(index));
  }

  return { body, bodyHtml, attachments };
}

function mapGmailMessage(msg: GmailMessage): EmailMessage {
  const from = parseEmailAddress(getHeader(msg, 'From') ?? '');
  const to = parseAddressList(getHeader(msg, 'To')) ?? [];
  const cc = parseAddressList(getHeader(msg, 'Cc'));
  // A Bcc header only survives on the sender's own copy of a message; recipients'
  // copies have it stripped. Surface it when present for full recipient topology
  // on read_email (issue #102).
  const bcc = parseAddressList(getHeader(msg, 'Bcc'));
  const subject = getHeader(msg, 'Subject') ?? '';
  const date = getHeader(msg, 'Date') ?? new Date(parseInt(msg.internalDate ?? '0', 10)).toISOString();

  // RFC 2822 threading headers — needed for reply threading on outgoing mail.
  const messageId = getHeader(msg, 'Message-ID') ?? getHeader(msg, 'Message-Id');
  const inReplyTo = getHeader(msg, 'In-Reply-To');
  const referencesRaw = getHeader(msg, 'References');
  const references = referencesRaw
    ? referencesRaw.split(/\s+/).filter(r => r.length > 0)
    : undefined;

  const { body, bodyHtml, attachments } = collectPayloadContent(msg);

  const labels = msg.labelIds ?? [];

  return {
    id: msg.id,
    subject,
    from,
    to,
    cc,
    bcc,
    receivedAt: date,
    isRead: !labels.includes('UNREAD'),
    hasAttachments: attachments.length > 0,
    body,
    bodyHtml,
    threadId: msg.threadId,
    messageId,
    inReplyTo,
    references,
    labels,
    // Gmail's DRAFT label is the only marker that a message was never sent. Check
    // it before INBOX/SENT: a draft reply carries neither of those, so without an
    // explicit branch a draft reported no folder at all.
    isDraft: labels.includes('DRAFT'),
    folder: labels.includes('DRAFT')
      ? 'drafts'
      : labels.includes('INBOX') ? 'inbox' : labels.includes('SENT') ? 'sent' : undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

function findPartByPath(parts: GmailMessagePart[] | undefined, path: string): GmailMessagePart | null {
  if (!parts) return null;
  const indices = path.split('.').map(segment => Number.parseInt(segment, 10));
  let current: GmailMessagePart | undefined;
  let currentParts = parts;
  for (const index of indices) {
    current = currentParts[index];
    if (!current) return null;
    currentParts = current.parts ?? [];
  }
  return current ?? null;
}

// Walk the part tree looking for an attachment by id (either body.attachmentId
// for non-inline parts, or `part:<index-path>` for inline parts whose data is
// already in the message payload). Returns filename + mimeType when found.
//
// Filename fallback mirrors collectPayloadContent: real filename → stripped
// Content-ID → synthetic `attachment-<path>`. Without this, CID-only inline
// parts (common for HTML emails) regress from a meaningful name like
// `image002` to empty-string after the contract reshape.
function findAttachmentMetadata(
  parts: GmailMessagePart[] | undefined,
  attachmentId: string,
): { filename: string; mimeType: string } | null {
  if (!parts) return null;
  if (attachmentId.startsWith('part:')) {
    const path = attachmentId.slice('part:'.length);
    const part = findPartByPath(parts, path);
    if (!part) return null;
    return {
      filename: deriveAttachmentFilename(part, path),
      mimeType: part.mimeType ?? 'application/octet-stream',
    };
  }
  const find = (
    list: GmailMessagePart[],
    pathPrefix: string,
  ): { part: GmailMessagePart; path: string } | null => {
    for (const [index, p] of list.entries()) {
      const path = pathPrefix === '' ? String(index) : `${pathPrefix}.${index}`;
      if (p.body?.attachmentId === attachmentId) return { part: p, path };
      if (p.parts) {
        const hit = find(p.parts, path);
        if (hit) return hit;
      }
    }
    return null;
  };
  const found = find(parts, '');
  if (!found) return null;
  return {
    filename: deriveAttachmentFilename(found.part, found.path),
    mimeType: found.part.mimeType ?? 'application/octet-stream',
  };
}

function findAttachmentMetadataBySize(
  parts: GmailMessagePart[] | undefined,
  size: number,
): { filename: string; mimeType: string } | null {
  const matches: Array<{ part: GmailMessagePart; path: string }> = [];
  const walk = (list: GmailMessagePart[], pathPrefix: string): void => {
    for (const [index, p] of list.entries()) {
      const path = pathPrefix === '' ? String(index) : `${pathPrefix}.${index}`;
      if (p.body?.attachmentId && p.body.size === size) matches.push({ part: p, path });
      if (p.parts) walk(p.parts, path);
    }
  };
  walk(parts ?? [], '');
  if (matches.length !== 1) return null;
  const [{ part, path }] = matches as [{ part: GmailMessagePart; path: string }];
  return {
    filename: deriveAttachmentFilename(part, path),
    mimeType: part.mimeType ?? 'application/octet-stream',
  };
}

function deriveAttachmentFilename(part: GmailMessagePart, path: string): string {
  if (part.filename) return part.filename;
  const contentId = getPartHeader(part, 'Content-ID');
  const stripped = contentId ? stripAngleBrackets(contentId) : '';
  if (stripped) return stripped;
  return `attachment-${path.replace(/\./g, '-')}`;
}

function isNotFoundError(err: unknown): boolean {
  const record = err as { code?: unknown; response?: { status?: unknown } } | null;
  if (!record || typeof record !== 'object') return false;
  if (record.code === 404) return true;
  if (record.response && typeof record.response === 'object' && record.response.status === 404) return true;
  return false;
}

/**
 * Split an RFC 5322 address-list header into individual mailbox tokens on the
 * commas that separate addresses, ignoring commas inside a quoted display name.
 * A plain `.split(',')` corrupts last-name-first display names such as
 * `"Doe, Jane" <jane@x>` into bogus entries (`"Doe` / `Jane" <jane@x>`).
 * Returns `undefined` when the header is absent/empty so callers can leave the
 * field unset; otherwise an array of parsed addresses (empty if none valid).
 */
function parseAddressList(header: string | undefined): { email: string; name?: string }[] | undefined {
  if (!header) return undefined;
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (ch === '\\' && inQuotes) {
      // Preserve an escaped character (e.g. `\"`) verbatim inside a quoted name.
      current += ch + (header[i + 1] ?? '');
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      tokens.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  tokens.push(current);
  return tokens.map(t => parseEmailAddress(t.trim())).filter(a => a.email);
}

function parseEmailAddress(raw: string): { email: string; name?: string } {
  const match = raw.match(/(?:"?([^"]*)"?\s)?<?([^>]+@[^>]+)>?/);
  if (match) {
    return { email: match[2]!, name: match[1] || undefined };
  }
  return { email: raw.trim() };
}

// ---------------------------------------------------------------------------
// RFC 2822 / MIME helpers
// ---------------------------------------------------------------------------

/**
 * Strip CR/LF from header values to block header injection via user-controlled
 * subjects or names, and truncate Subject-length inputs to the Microsoft
 * SUBJECT_MAX_LENGTH so cross-provider behaviour is consistent.
 */
function escapeHeader(value: string): string {
  let out = value.replace(/[\r\n]+/g, ' ').slice(0, SUBJECT_MAX_LENGTH);
  // Don't leave a lone high surrogate where truncation split a pair.
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/**
 * Max UTF-8 bytes per `=?UTF-8?B?...?=` word: 52 base64 chars + 12 overhead
 * = 64 chars. Kept well under the 75-char word limit so that a first line of
 * `Subject: ` + word (73) and folded continuation lines stay within RFC 2047
 * §2's 76-char line limit.
 */
const ENCODED_WORD_MAX_BYTES = 39;

/**
 * RFC 2047-encode a header value containing non-ASCII characters as one or
 * more `=?UTF-8?B?...?=` encoded-words, folded with CRLF + space. Words are
 * split on code-point boundaries so multibyte characters are never split.
 * Pure printable-ASCII values are returned unchanged unless `force` is set
 * (used for display names, whose specials would otherwise need quoting). Callers must strip
 * CR/LF first; the output itself contains only base64 and the fold.
 */
function encodeHeaderWords(value: string, force = false): string {
  if (!force && /^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk: Buffer[] = [];
  let size = 0;
  const flush = (): void => {
    if (chunk.length === 0) return;
    words.push(`=?UTF-8?B?${Buffer.concat(chunk).toString('base64')}?=`);
    chunk = [];
    size = 0;
  };
  for (const ch of value) {
    const bytes = Buffer.from(ch, 'utf-8');
    if (size + bytes.length > ENCODED_WORD_MAX_BYTES) flush();
    chunk.push(bytes);
    size += bytes.length;
  }
  flush();
  return words.join(`${CRLF} `);
}

/** Sanitize and RFC 2047-encode a Subject value. */
function encodeSubject(value: string): string {
  return encodeHeaderWords(escapeHeader(value));
}

/**
 * Format a list of email addresses as a comma-joined RFC 2822 `To`/`Cc`
 * header value. Names containing characters that need quoting are wrapped
 * in double quotes; embedded CR/LF are stripped to prevent header injection.
 */
function formatAddressList(addrs: EmailAddress[]): string {
  const isAscii = (v: string): boolean => /^[\x20-\x7e]*$/.test(v);
  const entries = addrs.map(a => ({
    email: a.email.replace(/[\r\n]+/g, ''),
    name: a.name ? a.name.replace(/[\r\n"]+/g, '') : '',
  }));
  // Pure-ASCII lists keep the historical single-line quoted form.
  if (entries.every(e => isAscii(e.name))) {
    return entries.map(e => (e.name ? `"${e.name}" <${e.email}>` : e.email)).join(', ');
  }
  // The field contains encoded-words, so RFC 2047 §2 caps every physical
  // line at 76 chars. Encode every display name (encoded-words are never
  // quoted and fold safely), fold before each angle-addr, and put each
  // address on its own line.
  return entries
    .map(e => (e.name ? `${encodeHeaderWords(e.name, true)}${CRLF} <${e.email}>` : e.email))
    .join(`,${CRLF} `);
}

/**
 * Generate a unique MIME multipart boundary that does not collide with the
 * content. Retries once on collision; throws on the second (astronomically
 * unlikely) failure.
 */
function generateBoundary(content: string): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    const candidate = `=_Part_${randomBytes(12).toString('hex')}`;
    if (!content.includes(candidate)) return candidate;
  }
  throw new Error('Failed to generate non-colliding MIME boundary');
}

interface BuildRawOptions {
  inReplyTo?: string;
  references?: string[];
  draftOrigin?: DraftOrigin;
}

const CRLF = '\r\n';

/**
 * Encode text as quoted-printable (RFC 2045) with CRLF line endings and
 * 76-char soft line wrapping. Replaces the previous `7bit` labelling, which
 * was incorrect for UTF-8 bodies, and normalizes embedded `\n` to canonical
 * CRLF inside the part.
 */
function encodeQuotedPrintable(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const outLines: string[] = [];

  for (const line of normalized.split('\n')) {
    const bytes = Buffer.from(line, 'utf-8');
    const tokens: string[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const isLast = i === bytes.length - 1;
      if (b === 0x20 || b === 0x09) {
        // Space/tab: literal, except a trailing one must be encoded so it
        // survives transport whitespace stripping.
        tokens.push(isLast ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b));
      } else if (b >= 0x21 && b <= 0x7e && b !== 0x3d) {
        tokens.push(String.fromCharCode(b));
      } else {
        tokens.push(`=${b.toString(16).toUpperCase().padStart(2, '0')}`);
      }
    }
    // Soft-wrap so no line (including the trailing '=') exceeds 76 chars.
    // Tokens are atomic (1 char or a 3-char '=XX') and never split.
    let current = '';
    for (const tok of tokens) {
      if (current.length + tok.length > 75) {
        outLines.push(current + '=');
        current = '';
      }
      current += tok;
    }
    outLines.push(current);
  }

  return outLines.join(CRLF);
}

/** Wrap a base64 string at 76 chars per line with CRLF endings (RFC 2045). */
function wrapBase64(b64: string): string {
  const out: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    out.push(b64.slice(i, i + 76));
  }
  return out.join(CRLF);
}

/** A fully serialized MIME part: headers, blank line, encoded body. */
type MimePart = string;

function serializeTextPart(content: string, contentType: 'text/plain' | 'text/html'): MimePart {
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    'Content-Transfer-Encoding: quoted-printable',
    '',
    encodeQuotedPrintable(content),
  ].join(CRLF);
}

function serializeAttachmentPart(att: OutboundAttachment): MimePart {
  const name = att.filename.replace(/[\r\n"\\]+/g, '_') || 'attachment';
  const mimeType = att.mimeType.replace(/[\r\n";]+/g, '') || 'application/octet-stream';
  return [
    `Content-Type: ${mimeType}; name="${name}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: ${att.isInline ? 'inline' : 'attachment'}; filename="${name}"`,
    ...(att.contentId ? [`Content-ID: <${att.contentId.replace(/[<>\r\n]/g, '')}>`] : []),
    '',
    wrapBase64(att.content.toString('base64')),
  ].join(CRLF);
}

/** Join MIME parts under a fresh boundary, returning the Content-Type value and body. */
function serializeMultipart(
  subtype: 'alternative' | 'mixed',
  parts: MimePart[],
): { contentType: string; body: string } {
  const boundary = generateBoundary(parts.join(CRLF));
  const sections: string[] = [];
  for (const part of parts) {
    sections.push(`--${boundary}`);
    sections.push(part);
  }
  sections.push(`--${boundary}--`);
  return {
    contentType: `multipart/${subtype}; boundary="${boundary}"`,
    body: sections.join(CRLF),
  };
}

/** A nested multipart rendered as a single MIME part (carries its own Content-Type header). */
function multipartAsPart(subtype: 'alternative' | 'mixed', parts: MimePart[]): MimePart {
  const { contentType, body } = serializeMultipart(subtype, parts);
  return [`Content-Type: ${contentType}`, '', body].join(CRLF);
}

/**
 * Assemble a raw RFC 2822 message with CRLF line endings, base64url-encoded
 * for Gmail's `drafts.create` / `messages.send` APIs.
 *
 * - With attachments: `multipart/mixed` whose first part is the body (a
 *   nested `multipart/alternative` when bodyHtml is set, else a single
 *   text part), followed by one `fileAttachment`-style part per attachment.
 * - Without attachments: `multipart/alternative` when bodyHtml is set, else
 *   a single quoted-printable `text/plain` message.
 * - Text parts use quoted-printable so UTF-8 survives transport.
 * - Populates `Cc`, `Bcc`, `In-Reply-To`, `References` when present and
 *   sanitizes all header values to prevent CR/LF injection.
 */
function buildRawMessage(msg: ComposeMessage, opts: BuildRawOptions = {}): string {
  const headers: string[] = [];
  if (msg.from) headers.push(`From: ${formatAddressList([msg.from])}`);
  headers.push('MIME-Version: 1.0');
  // A reply whose only original recipient moved to Bcc has no To line; an
  // empty `To:` header is malformed, so omit it.
  if (msg.to.length > 0) headers.push(`To: ${formatAddressList(msg.to)}`);
  if (msg.cc && msg.cc.length > 0) headers.push(`Cc: ${formatAddressList(msg.cc)}`);
  if (msg.bcc && msg.bcc.length > 0) headers.push(`Bcc: ${formatAddressList(msg.bcc)}`);
  headers.push(`Subject: ${encodeSubject(msg.subject)}`);
  if (opts.draftOrigin) headers.push(`${DRAFT_ORIGIN_HEADER}: ${opts.draftOrigin}`);
  if (opts.inReplyTo) headers.push(`In-Reply-To: ${escapeHeader(opts.inReplyTo)}`);
  if (opts.references && opts.references.length > 0) {
    headers.push(`References: ${opts.references.map(r => r.replace(/[\r\n]+/g, '')).join(' ')}`);
  }

  const hasHtml = msg.bodyHtml !== undefined;
  const attachments = msg.attachments ?? [];

  let body: string;

  if (attachments.length > 0) {
    const bodyPart: MimePart = hasHtml
      ? multipartAsPart('alternative', [
        serializeTextPart(msg.body, 'text/plain'),
        serializeTextPart(msg.bodyHtml!, 'text/html'),
      ])
      : serializeTextPart(msg.body, 'text/plain');
    const mixed = serializeMultipart('mixed', [bodyPart, ...attachments.map(serializeAttachmentPart)]);
    headers.push(`Content-Type: ${mixed.contentType}`);
    body = mixed.body;
  } else if (hasHtml) {
    const alt = serializeMultipart('alternative', [
      serializeTextPart(msg.body, 'text/plain'),
      serializeTextPart(msg.bodyHtml!, 'text/html'),
    ]);
    headers.push(`Content-Type: ${alt.contentType}`);
    body = alt.body;
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push('Content-Transfer-Encoding: quoted-printable');
    body = encodeQuotedPrintable(msg.body);
  }

  const message = [...headers, '', body].join(CRLF);
  return Buffer.from(message, 'utf-8').toString('base64url');
}

/**
 * Merge the "to" and "cc" of an original message into a single cc list for
 * reply-all, preserving order and de-duplicating by email address. Returns
 * a new array; inputs are not mutated.
 */
/**
 * Resolve a reply's To and Cc from the parent message plus caller options.
 * Shared by `replyToMessage` and `createReplyDraft` so the send and draft paths
 * cannot drift apart.
 *
 * Default reply-all: cc every other thread participant (matches Microsoft's
 * createReplyAll semantics). When `replyAll` is explicitly false, reply only to
 * the original sender. Caller-supplied cc layers on top either way. No
 * self-exclusion — an agent that replies to its own sent mail may cc itself;
 * documented caveat.
 *
 * An explicit `to` replaces the original sender on the To line rather than
 * merging with it (issue #164). Under reply-all the displaced sender is moved
 * to Cc so nobody silently falls off the thread, and anyone now addressed on To
 * is dropped from Cc so they are not listed twice. Under `replyAll: false`
 * there is nothing to preserve — narrowing to an explicit recipient set is the
 * point. With `to` absent or empty, both the To and the Cc are computed exactly
 * as they were before the option existed.
 *
 * Anyone on `opts.bcc` is removed from the resulting To and Cc, so a thread
 * participant can be moved to Bcc ("moving you to bcc") without restating the
 * rest of the audience (issue #214). Bcc wins over a derived visible line.
 */
function resolveReplyRecipients(
  original: EmailMessage,
  opts?: ReplyOptions,
): { to: EmailAddress[]; cc: EmailAddress[] } {
  const hidden = new Set((opts?.bcc ?? []).map(a => a.email.toLowerCase()));
  const visible = (list: EmailAddress[]): EmailAddress[] =>
    list.filter(a => !hidden.has(a.email.toLowerCase()));
  const { to, cc } = resolveVisibleReplyRecipients(original, opts);
  return { to: visible(to), cc: visible(cc) };
}

function resolveVisibleReplyRecipients(
  original: EmailMessage,
  opts?: ReplyOptions,
): { to: EmailAddress[]; cc: EmailAddress[] } {
  const hasExplicitTo = Boolean(opts?.to && opts.to.length > 0);
  const to = hasExplicitTo ? opts!.to! : [original.from];

  if (opts?.replyAll === false) {
    return { to, cc: opts?.cc ?? [] };
  }

  if (!hasExplicitTo) {
    return { to, cc: mergeAddressLists(original.to, original.cc, opts?.cc) };
  }

  const addressed = new Set(to.map(a => a.email.toLowerCase()));
  const cc = mergeAddressLists([original.from], original.to, original.cc, opts?.cc)
    .filter(a => !addressed.has(a.email.toLowerCase()));
  return { to, cc };
}

function mergeAddressLists(
  ...lists: Array<EmailAddress[] | undefined>
): EmailAddress[] {
  const seen = new Set<string>();
  const out: EmailAddress[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const addr of list) {
      const key = addr.email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(addr);
    }
  }
  return out;
}

/**
 * Add a `Re: ` prefix to a subject unless one already exists. Case-insensitive
 * match — `RE:`, `re:`, and `Re:` all count as already prefixed.
 */
function prefixReSubject(subject: string): string {
  if (/^re:\s*/i.test(subject)) return subject;
  return `Re: ${subject}`;
}

/**
 * Build the `References` header list for a reply: the original message's
 * existing references followed by its own Message-ID. Filters undefined
 * entries so missing Message-IDs don't produce empty fields.
 */
function buildReferences(existing: string[] | undefined, messageId: string | undefined): string[] {
  const refs: string[] = [];
  if (existing) refs.push(...existing);
  if (messageId) refs.push(messageId);
  return refs;
}
