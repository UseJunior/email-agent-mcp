// Draft actions — create_draft, send_draft, update_draft
import { z } from 'zod';
import { readDraftSnapshot, assertDraftMutationEligible } from './draft-eligibility.js';
import type { EmailAction } from './registry.js';
import type { SendOutcome } from '../security/send-ledger.js';
import { checkSendAllowlist } from '../security/send-allowlist.js';
import { checkReplyThreading } from '../security/reply-validation.js';
import { truncateBody, BODY_SIZE_LIMIT } from '../content/body-loader.js';
import { renderEmailBody } from '../content/body-renderer.js';
import { isProviderError, MessageNotFoundError, withRetry } from '../providers/provider.js';
import {
  ScheduledSendAtSchema,
  scheduledSendNotSupportedError,
  validateScheduledSendAt,
} from './scheduling.js';
import {
  checkMailboxRequired,
  resolveComposeFields,
  validateRequiredFields,
  handleProviderError,
  parseRecipients,
  checkBccOverlap,
  bccVisibleWarning,
  buildDraftPreview,
  resolveAttachments,
  AttachmentInputSchema,
  DraftPreviewSchema,
  PreviewErrorSchema,
  pathSandbox,
  claimDelivery,
  settleClaimFromThrow,
  AllowDuplicateSchema,
  ListStyleSchema,
  FontFamilySchema,
  FontSizeSchema,
  resolveComposeFont,
  ActionWarningSchema,
  outlookNestedListWarning,
  collectWarnings,
  fontOmissionWarning,
  fontFallbackHtml,
} from './compose-helpers.js';
import type { ActionWarning } from './compose-helpers.js';

// --- Shared schemas ---

const DraftOutput = z.object({
  success: z.boolean(),
  draftId: z.string().optional(),
  preview: DraftPreviewSchema.optional(),
  previewError: PreviewErrorSchema.optional(),
  warnings: z.array(ActionWarningSchema).optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean(),
    retryAfter: z.number().optional(),
    availableMailboxes: z.array(z.string()).optional(),
    defaultMailbox: z.string().optional(),
  }).optional(),
});

// --- create_draft ---

const CreateDraftInput = z.object({
  from: z.email().optional().describe("Mailbox primary address or verified send-as alias. Fails closed if the provider cannot verify it."),
  to: z.string().or(z.array(z.string())).optional()
    .describe('Recipient address(es). Required for a new draft; optional with reply_to set, where recipients are derived from the parent message. When supplied alongside reply_to it replaces the provider-derived To rather than adding to it, so the draft is addressed to exactly these recipients. Under reply_all, thread participants displaced from the To line move to Cc rather than being dropped; pass reply_all=false to address the reply to these recipients alone.'),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional()
    .describe('Bcc recipient address(es). With reply_to set, these are added to the reply and removed from the provider-derived To/Cc, so a thread participant can be moved to Bcc. An address may not appear on both bcc and to/cc. The send allowlist applies to bcc at send_draft time.'),
  subject: z.string().optional(),
  body: z.string().optional(),
  body_file: z.string().optional()
    .describe('Path to a .md/.html/.txt file to use as the body. Sandboxed like attachment paths: relative paths resolve against the working directory only; files in an AGENT_EMAIL_ALLOWED_DIRS root must be given as an ABSOLUTE path (a leading ~ is not expanded here).'),
  forward_of: z.string().optional().describe("Message to forward, retaining original content and attachments. Requires explicit to recipients. Mutually exclusive with reply_to."),
  reply_to: z.string().optional(),
  reply_all: z.boolean().optional().default(true)
    .describe('Only relevant when reply_to is set. When false, the draft replies only to the original sender. Default true preserves reply-all behavior (cc the original thread).'),
  include_quoted: z.boolean().optional().default(false)
    .describe('Include provider-assembled quoted history in preview.bodyHtml. This affects only the preview, never the stored or sent body.'),
  mailbox: z.string().optional(),
  format: z.enum(['markdown', 'html', 'text']).optional()
    .describe("Body format. 'markdown' (default) renders via GFM with line-break preservation; 'html' is passthrough; 'text' sends as plain text."),
  force_black: z.boolean().optional()
    .describe('Wrap rendered HTML in a force-black div so Outlook dark mode does not hide the text. Default true.'),
  list_style: ListStyleSchema.optional(),
  font_family: FontFamilySchema.optional(),
  font_size: FontSizeSchema.optional(),
  attachments: z.array(AttachmentInputSchema).optional()
    .describe('Files to attach, maximum 25 MB per file. Each entry takes a sandboxed `path` or inline `base64`.'),
});

export const createDraftAction: EmailAction<
  z.infer<typeof CreateDraftInput>,
  z.infer<typeof DraftOutput>
> = {
  name: 'create_draft',
  description: 'Create an email draft with to/cc/bcc recipients and an optional verified from address. Supports body_file with YAML frontmatter (to, cc, bcc, subject, reply_to, forward_of, format, force_black, list_style, font_family, font_size). A markdown body is given the operator\'s default font unless font_family/font_size say otherwise. Use forward_of for a forward retaining the original content and attachments, or reply_to for threaded reply drafts, where to and subject are derived from the parent message and may be omitted; pass reply_all=false with reply_to to draft a sender-only reply. For numbered items with lettered sub-paragraphs that someone will edit in Outlook, pass list_style: \'outlook\' so indenting a sub-paragraph does not renumber the list.',
  input: CreateDraftInput,
  output: DraftOutput,
  annotations: { readOnlyHint: false, destructiveHint: false },
  run: async (ctx, input) => {
    // Check mailbox requirement
    const mailboxError = checkMailboxRequired(input.mailbox, ctx.allMailboxes);
    if (mailboxError) {
      return { success: false, error: mailboxError };
    }

    // Resolve body and frontmatter
    const fields = await resolveComposeFields(input, pathSandbox(ctx));
    if (fields.error) {
      return { success: false, error: fields.error };
    }

    const { to, cc, bcc, subject, replyTo, forwardOf, format, forceBlack, listStyle } = fields;
    if (replyTo && forwardOf) return { success: false, error: { code: 'INVALID_INPUT', message: 'forward_of and reply_to are mutually exclusive', recoverable: false } };
    let { body } = fields;

    const resolvedFont = resolveComposeFont(ctx, fields);
    if ('error' in resolvedFont) {
      return { success: false, error: resolvedFont.error };
    }
    const { font } = resolvedFont;

    // Resolve attachments (sandboxed path reads + validation)
    const attResult = await resolveAttachments(input.attachments, pathSandbox(ctx));
    if (attResult.error) {
      return { success: false, error: attResult.error };
    }
    const attachments = attResult.files!;

    // Validate required fields. A reply draft derives both its recipients and
    // its subject from the parent message, so neither is required there
    // (issue #192) — an explicitly supplied `to` stays available as an override.
    if (!replyTo && !forwardOf) {
      const requiredError = validateRequiredFields(to, subject);
      if (requiredError) {
        return { success: false, error: requiredError };
      }
    }

    if (forwardOf && (!to || to.length === 0)) return { success: false, error: { code: 'NO_RECIPIENTS', message: 'Forward drafts require explicit to recipients', recoverable: false } };
    const recipients = to === undefined ? undefined : (Array.isArray(to) ? to : [to]);

    // Parse name-address strings into {name, email} once before any provider call.
    const parsed = parseRecipients({ to: recipients, cc, bcc });
    if ('error' in parsed) {
      return { success: false, error: parsed.error };
    }
    const bccError = checkBccOverlap(parsed);
    if (bccError) {
      return { success: false, error: bccError };
    }
    const parsedBcc = parsed.bcc.length > 0 ? parsed.bcc : undefined;

    // Drafts bypass allowlist — enforcement happens at send_draft time

    // Re: threading guardrail
    const threadingError = forwardOf ? undefined : checkReplyThreading(subject ?? '', replyTo);
    if (threadingError) {
      return { success: false, error: threadingError };
    }

    // Render body: markdown → HTML by default
    const rendered = renderEmailBody(body, {
      format, forceBlack, listStyle, font, maxBytes: BODY_SIZE_LIMIT, fallbacks: Boolean(replyTo || forwardOf),
    });
    let outBody = rendered.body;
    let outBodyHtml = rendered.bodyHtml;

    if (Buffer.byteLength(outBody, 'utf-8') > BODY_SIZE_LIMIT) {
      outBody = truncateBody(outBody);
    }
    if (outBodyHtml !== undefined && Buffer.byteLength(outBodyHtml, 'utf-8') > BODY_SIZE_LIMIT) {
      outBodyHtml = truncateBody(outBodyHtml);
    }
    body = outBody;
    // Outlook reorders content after a nested list inside an <li> (issue #227).
    const listWarning = outlookNestedListWarning(outBodyHtml, format, listStyle);
    const fontWarning = fontOmissionWarning(rendered);

    // Provider-created reply/forward drafts retain original content.
    if (replyTo || forwardOf) {
      const createThreadDraft = forwardOf ? ctx.provider.createForwardDraft : ctx.provider.createReplyDraft;
      if (!createThreadDraft) {
        return {
          success: false,
          error: { code: 'NOT_SUPPORTED', message: 'This draft operation is not supported by this email provider', recoverable: false },
        };
      }
      try {
        const result = await createThreadDraft.call(ctx.provider, (forwardOf ?? replyTo)!, body, {
          subject,
          // Forward an explicitly supplied `to` — providers treat it as a
          // replacement for the derived To, not a merge (issue #164). Omit it
          // when the caller supplied none so the provider derives recipients
          // from the parent message under `reply_all` (issue #192).
          from: input.from ? { email: input.from } : undefined,
          to: parsed.to.length > 0 ? parsed.to : undefined,
          cc: parsed.cc,
          // Providers also strip these addresses from the derived To/Cc, so
          // "moving you to bcc" on a reply-all works without restating `to`.
          bcc: parsedBcc,
          bodyHtml: outBodyHtml,
          // The provider adds the quoted or forwarded content and only then
          // knows the final size: it falls back to less font before less content.
          bodyHtmlFallbacks: fontFallbackHtml(rendered, outBodyHtml),
          attachments: attachments.length > 0 ? attachments : undefined,
          replyAll: input.reply_all,
        });
        const previewResult = result.success && result.draftId
          ? await buildDraftPreview(ctx.provider, result.draftId, {
            authoredOnly: !input.include_quoted,
          })
          : {};
        const warnings = collectWarnings(
          listWarning,
          fontOmissionWarning(rendered, result.bodyHtmlFallbackUsed),
          bccVisibleWarning(previewResult.preview),
        );
        return {
          success: result.success,
          draftId: result.draftId,
          ...previewResult,
          ...(warnings ? { warnings } : {}),
          error: result.error ? { code: result.error.code, message: result.error.message, recoverable: result.error.recoverable } : undefined,
        };
      } catch (err) {
        return handleProviderError(err, 'DRAFT_FAILED');
      }
    }

    // Standard draft path
    try {
      const result = await ctx.provider.createDraft({
        from: input.from ? { email: input.from } : undefined,
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsedBcc,
        subject: subject!,
        body,
        bodyHtml: outBodyHtml,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
      const previewResult = result.success && result.draftId
        ? await buildDraftPreview(ctx.provider, result.draftId, {
          authoredOnly: !input.include_quoted,
        })
        : {};
      const warnings = collectWarnings(listWarning, fontWarning, bccVisibleWarning(previewResult.preview));
      return {
        success: result.success,
        draftId: result.draftId,
        ...previewResult,
        ...(warnings ? { warnings } : {}),
        error: result.error ? { code: result.error.code, message: result.error.message, recoverable: result.error.recoverable } : undefined,
      };
    } catch (err) {
      return handleProviderError(err, 'DRAFT_FAILED');
    }
  },
};

// --- send_draft ---

const SendDraftInput = z.object({
  draft_id: z.string(),
  mailbox: z.string().optional(),
  scheduled_send_at: ScheduledSendAtSchema.optional(),
  allow_duplicate: AllowDuplicateSchema.optional(),
});

const SendDraftOutput = z.object({
  success: z.boolean(),
  messageId: z.string().optional(),
  scheduledSendAt: z.string().optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean(),
    retryAfter: z.number().optional(),
    availableMailboxes: z.array(z.string()).optional(),
    defaultMailbox: z.string().optional(),
  }).optional(),
});

export const sendDraftAction: EmailAction<
  z.infer<typeof SendDraftInput>,
  z.infer<typeof SendDraftOutput>
> = {
  name: 'send_draft',
  description: 'Send a previously created draft. Enforces send allowlist before sending. Rate-limited. If a send fails with SEND_STATUS_UNKNOWN, the message may already have been delivered; do not resend without checking Sent Items. Sending the same draft id twice within the duplicate window is refused with a DUPLICATE_SEND_* code instead of delivering twice; pass allow_duplicate: true only when a human has decided to send it again.',
  input: SendDraftInput,
  output: SendDraftOutput,
  annotations: { readOnlyHint: false, destructiveHint: false },
  run: async (ctx, input) => {
    // Check mailbox requirement
    const mailboxError = checkMailboxRequired(input.mailbox, ctx.allMailboxes);
    if (mailboxError) {
      return { success: false, error: mailboxError };
    }

    let scheduledSendAt: string | undefined;
    if (input.scheduled_send_at !== undefined) {
      const validated = validateScheduledSendAt(input.scheduled_send_at);
      if ('error' in validated) return { success: false, error: validated.error };
      scheduledSendAt = validated.value;
      // Providers without a server-held scheduling capability must fail before
      // even reading the draft. This keeps unsupported providers zero-call.
      if (!ctx.provider.scheduleDraft) return scheduledSendNotSupportedError();
    }

    // Reserve this delivery before ANY other work — see claimDelivery.
    //
    // A draft id IS the fingerprint here: the same draft sent twice is the same
    // message twice. The claim goes ahead of the draft lookup deliberately,
    // because a provider that consumed the draft on the first send makes the
    // second lookup fail — and "cannot verify draft recipients" is a
    // misleading answer to "did this already go out?". Every bail-out between
    // here and dispatch releases the claim, so nothing that provably did not
    // send can block the corrected call.
    const claimed = claimDelivery(
      ctx,
      'send_draft',
      { draftId: input.draft_id, scheduledSendAt },
      input.allow_duplicate,
    );
    if ('duplicate' in claimed) return claimed.duplicate;
    const { claim } = claimed;
    const claims = [claim];
    const release = () => claims.forEach(lease => lease.release());
    const settle = (outcome: SendOutcome) => claims.forEach(lease => lease.settle(outcome));

    // Fetch draft to check recipients against allowlist (fail closed)
    let snapshot;
    let draftMessage;
    try {
      snapshot = await withRetry(
        () => readDraftSnapshot(ctx.provider, input.draft_id),
        { operation: 'idempotent-read' },
      );
      assertDraftMutationEligible(snapshot);
      draftMessage = snapshot.message;
    } catch (err) {
      release();
      if (isProviderError(err) && ['DRAFT_DEFERRED', 'NOT_A_DRAFT'].includes(err.code)) {
        return handleProviderError(err, 'DRAFT_LOOKUP_FAILED');
      }
      return {
        success: false,
        error: {
          code: 'DRAFT_LOOKUP_FAILED',
          message: `Cannot verify draft recipients before sending: ${err instanceof Error ? err.message : String(err)}`,
          recoverable: isProviderError(err) ? err.recoverable : false,
        },
      };
    }

    // Gmail accepts both a message id and a canonical draft id. Keep the input
    // guard above for consumed-id replays, and serialize aliases on the canonical
    // identity too. No await separates this claim from the dispatch below.
    if (snapshot.draftId !== input.draft_id) {
      const canonical = claimDelivery(
        ctx, 'send_draft', { draftId: snapshot.draftId, scheduledSendAt }, input.allow_duplicate, false,
      );
      if ('duplicate' in canonical) {
        release();
        return canonical.duplicate;
      }
      claims.push(canonical.claim);
    }

    // All effective recipients — to, cc, AND bcc — must be gated. Providers now
    // surface bcc on the sender's own copy (issue #102), so a bcc recipient that
    // wasn't checked would be a silent allowlist bypass. Fail closed on every one.
    const recipients = [
      ...(draftMessage.to?.map(a => a.email) ?? []),
      ...(draftMessage.cc?.map(a => a.email) ?? []),
      ...(draftMessage.bcc?.map(a => a.email) ?? []),
    ];
    if (recipients.length === 0) {
      release();
      return {
        success: false,
        error: { code: 'NO_RECIPIENTS', message: 'Draft has no recipients', recoverable: false },
      };
    }

    const allowlistError = checkSendAllowlist(recipients, ctx.sendAllowlist);
    if (allowlistError) {
      release();
      return {
        success: false,
        error: { code: 'ALLOWLIST_BLOCKED', message: allowlistError, recoverable: false },
      };
    }

    try {
      claims.forEach(lease => lease.markDispatched());
      if (scheduledSendAt !== undefined) {
        // Capability presence was checked before draft lookup above.
        const result = await ctx.provider.scheduleDraft!(snapshot.draftId, scheduledSendAt);
        settle({
          success: result.success,
          ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
          ...(result.error?.code !== undefined ? { errorCode: result.error.code } : {}),
        });
        return {
          success: result.success,
          messageId: result.messageId ?? snapshot.messageId,
          scheduledSendAt: result.scheduledSendAt,
          error: result.error ? {
            code: result.error.code,
            message: result.error.message,
            recoverable: result.error.recoverable,
            ...(typeof result.error.retryAfter === 'number' ? { retryAfter: result.error.retryAfter } : {}),
          } : undefined,
        };
      }

      // Exactly one provider attempt — sending a draft delivers mail through
      // a non-idempotent provider endpoint. Whether a provider rejects a
      // second send of an already-consumed draft is undocumented, so do not
      // rely on it: an automatic retry after an ambiguous failure could
      // deliver duplicates. Fail fast instead.
      const result = await ctx.provider.sendDraft(snapshot.draftId);

      settle({
        success: result.success,
        ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
        ...(result.error?.code !== undefined ? { errorCode: result.error.code } : {}),
      });

      return {
        success: result.success,
        messageId: result.messageId,
        error: result.error ? {
          code: result.error.code,
          message: result.error.message,
          recoverable: result.error.recoverable,
          ...(typeof result.error.retryAfter === 'number' ? { retryAfter: result.error.retryAfter } : {}),
        } : undefined,
      };
    } catch (err) {
      claims.forEach(lease => settleClaimFromThrow(lease, err));
      const unknownCode = scheduledSendAt === undefined ? 'SEND_STATUS_UNKNOWN' : 'SCHEDULE_SEND_STATUS_UNKNOWN';
      const handled = handleProviderError(err, unknownCode);
      return { ...handled, messageId: snapshot.messageId, ...(scheduledSendAt ? { scheduledSendAt } : {}) };
    }
  },
};

// --- update_draft ---

const UpdateDraftInput = z.object({
  draft_id: z.string()
    .describe('Draft to update. On Gmail either the draft id (r…) or the id of the draft\'s message, as list_emails(folder: "drafts") reports it.'),
  from: z.email().optional().describe("Mailbox primary address or verified send-as alias. Fails closed if the provider cannot verify it."),
  to: z.string().or(z.array(z.string())).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional()
    .describe('Bcc recipient address(es). Replaces the draft\'s Bcc line; pass [] to clear it, omit to keep it. An address may not appear on both bcc and to/cc. The send allowlist applies to bcc at send_draft time.'),
  subject: z.string().optional(),
  body: z.string().optional(),
  body_file: z.string().optional()
    .describe('Path to a .md/.html/.txt file to use as the body. Sandboxed like attachment paths: relative paths resolve against the working directory only; files in an AGENT_EMAIL_ALLOWED_DIRS root must be given as an ABSOLUTE path (a leading ~ is not expanded here).'),
  replace_body: z.boolean().optional()
    .describe('Required as true to replace the body of a non-reply draft wholesale. Reply draft bodies cannot be edited; create a new draft instead.'),
  include_quoted: z.boolean().optional().default(false)
    .describe('Include provider-assembled quoted history in preview.bodyHtml. This affects only the preview, never the stored or sent body.'),
  mailbox: z.string().optional(),
  format: z.enum(['markdown', 'html', 'text']).optional()
    .describe("Body format. 'markdown' (default) renders via GFM with line-break preservation; 'html' is passthrough; 'text' sends as plain text."),
  force_black: z.boolean().optional()
    .describe('Wrap rendered HTML in a force-black div so Outlook dark mode does not hide the text. Default true.'),
  list_style: ListStyleSchema.optional(),
  font_family: FontFamilySchema.optional(),
  font_size: FontSizeSchema.optional(),
  attachments: z.array(AttachmentInputSchema).optional()
    .describe('Files to attach, maximum 25 MB per file. Omit to preserve the draft\'s existing attachments; provide an array (possibly empty) to replace them entirely.'),
});

export const updateDraftAction: EmailAction<
  z.infer<typeof UpdateDraftInput>,
  z.infer<typeof DraftOutput>
> = {
  name: 'update_draft',
  description: 'Update a draft email. Body edits are refused for reply drafts; non-reply body edits require replace_body=true and replace the body wholesale. font_family and font_size apply only when the call replaces the body; the stored body is not re-rendered to change its font. Subject, recipients (to/cc/bcc), and attachments remain editable. Allowlist is enforced at send_draft time, not here.',
  input: UpdateDraftInput,
  output: DraftOutput,
  annotations: { readOnlyHint: false, destructiveHint: false },
  run: async (ctx, input) => {
    // Check mailbox requirement
    const mailboxError = checkMailboxRequired(input.mailbox, ctx.allMailboxes);
    if (mailboxError) {
      return { success: false, error: mailboxError };
    }

    // Check provider supports updateDraft
    if (!ctx.provider.updateDraft) {
      return {
        success: false,
        error: { code: 'NOT_SUPPORTED', message: 'Draft updates are not supported by this email provider', recoverable: false },
      };
    }

    // Resolve body from file if provided (body is optional for updates)
    const fields = await resolveComposeFields(input, pathSandbox(ctx), { bodyOptional: true });
    if (fields.error) {
      return { success: false, error: fields.error };
    }

    const { to, cc, bcc, subject, format, forceBlack, listStyle } = fields;
    let { body } = fields;

    // Checked on every call, used only when the body is replaced: a draft's
    // stored HTML is never re-rendered just to change its font.
    const resolvedFont = resolveComposeFont(ctx, fields);
    if ('error' in resolvedFont) {
      return { success: false, error: resolvedFont.error };
    }
    const { font } = resolvedFont;
    const hasBodyEdit = input.body !== undefined || input.body_file !== undefined;

    // Lifecycle eligibility applies to every mutation. Origin is independent:
    // unknown origin permits recipient/attachment edits, but never body edits.
    let isReplyDraft = false;
    let statusError: { code: string; message: string; recoverable: boolean } | undefined;
    let canonicalDraftId = input.draft_id;
    try {
      const snapshot = await readDraftSnapshot(ctx.provider, input.draft_id, hasBodyEdit || subject !== undefined, hasBodyEdit);
      assertDraftMutationEligible(snapshot, hasBodyEdit);
      canonicalDraftId = snapshot.draftId;
      isReplyDraft = snapshot.origin !== 'non_reply';
    } catch (err) {
      // Fail closed. An unavailable or failed determination must never make a
      // destructive body replacement look safe. But report why honestly: a
      // missing draft is not a reply draft, and a transient lookup failure is
      // neither.
      isReplyDraft = true;
      statusError = isProviderError(err) && ['DRAFT_DEFERRED', 'NOT_A_DRAFT', 'REPLY_DRAFT_BODY_IMMUTABLE'].includes(err.code)
        ? { code: err.code, message: err.message, recoverable: err.recoverable }
        : draftStatusError(err, input.draft_id);
    }
    if (statusError) {
      return { success: false, error: statusError };
    }

    if (hasBodyEdit && input.replace_body !== true) {
      return {
        success: false,
        error: {
          code: 'DRAFT_BODY_REPLACE_CONFIRMATION_REQUIRED',
          message: 'Replacing a non-reply draft body is destructive. Pass replace_body: true to replace it wholesale.',
          recoverable: true,
        },
      };
    }

    // Drafts bypass allowlist — enforcement happens at send_draft time

    // Build partial update — parse name-address strings only for fields the caller actually provided.
    const partial: Partial<import('../types.js').ComposeMessage> = {};
    if (input.from !== undefined) partial.from = { email: input.from };
    if (to !== undefined || cc !== undefined || bcc !== undefined) {
      const parsed = parseRecipients({
        to: to !== undefined ? (Array.isArray(to) ? to : [to]) : undefined,
        cc,
        bcc,
      });
      if ('error' in parsed) {
        return { success: false, error: parsed.error };
      }
      const bccError = checkBccOverlap(parsed);
      if (bccError) {
        return { success: false, error: bccError };
      }
      if (to !== undefined) partial.to = parsed.to;
      if (cc !== undefined) partial.cc = parsed.cc;
      if (bcc !== undefined) partial.bcc = parsed.bcc;
    }
    if (subject) partial.subject = subject;

    // Attachments: omitted → preserve existing (handled provider-side);
    // provided → replace entirely (an empty array removes all).
    if (input.attachments !== undefined) {
      const attResult = await resolveAttachments(input.attachments, pathSandbox(ctx));
      if (attResult.error) {
        return { success: false, error: attResult.error };
      }
      partial.attachments = attResult.files!;
    }

    let listWarning: ActionWarning | undefined;
    let fontWarning: ActionWarning | undefined;
    if (hasBodyEdit) {
      const rendered = renderEmailBody(body, { format, forceBlack, listStyle, font, maxBytes: BODY_SIZE_LIMIT });
      let outBody = rendered.body;
      let outBodyHtml = rendered.bodyHtml;
      if (Buffer.byteLength(outBody, 'utf-8') > BODY_SIZE_LIMIT) {
        outBody = truncateBody(outBody);
      }
      if (outBodyHtml !== undefined && Buffer.byteLength(outBodyHtml, 'utf-8') > BODY_SIZE_LIMIT) {
        outBodyHtml = truncateBody(outBodyHtml);
      }
      listWarning = outlookNestedListWarning(outBodyHtml, format, listStyle);
      fontWarning = fontOmissionWarning(rendered);
      body = outBody;
      partial.body = body;
      if (outBodyHtml !== undefined) partial.bodyHtml = outBodyHtml;
    }

    try {
      const result = await ctx.provider.updateDraft(canonicalDraftId, partial);
      // Read the persisted draft back for the preview. Providers whose draft
      // resources have distinct identifiers (Gmail) use their draft-specific
      // read path through buildDraftPreview.
      const previewResult = result.success && result.draftId
        ? await buildDraftPreview(ctx.provider, result.draftId, {
          authoredOnly: !input.include_quoted,
        })
        : {};
      const warnings: ActionWarning[] = [];
      if (listWarning) warnings.push(listWarning);
      if (fontWarning) warnings.push(fontWarning);
      if (result.success && subject !== undefined && isReplyDraft) {
        warnings.push({
          code: 'REPLY_SUBJECT_THREADING_WARNING',
          message: 'Changing a reply draft subject may break threading in clients that group messages by subject.',
        });
      }
      // The caller may set bcc without restating the draft's To/Cc, so the
      // overlap check above cannot see the persisted lines — check the read-back.
      const bccWarning = bccVisibleWarning(previewResult.preview);
      if (bccWarning) warnings.push(bccWarning);
      return {
        success: result.success,
        draftId: result.draftId,
        ...previewResult,
        ...(warnings.length > 0 ? { warnings } : {}),
        error: result.error ? { code: result.error.code, message: result.error.message, recoverable: result.error.recoverable } : undefined,
      };
    } catch (err) {
      return { ...handleProviderError(err, 'UPDATE_DRAFT_FAILED'), draftId: canonicalDraftId };
    }
  },
};

/**
 * Map a failed reply-status lookup to the error update_draft returns for a
 * body edit. Not-found keeps its own code so the caller stops retrying a dead
 * id; anything else is DRAFT_STATUS_UNAVAILABLE rather than a misleading
 * REPLY_DRAFT_BODY_IMMUTABLE.
 */
function draftStatusError(err: unknown, draftId: string): { code: string; message: string; recoverable: boolean } {
  // Structural fallback: a duplicate email-core install makes instanceof false
  // (see isProviderError).
  if (err instanceof MessageNotFoundError || (err instanceof Error && err.name === 'MessageNotFoundError')) {
    return { code: 'MESSAGE_NOT_FOUND', message: err.message, recoverable: false };
  }
  if (isProviderError(err) && /NOT_FOUND$/.test(err.code)) {
    return { code: err.code, message: err.message, recoverable: false };
  }
  const detail = err instanceof Error ? err.message : String(err);
  return {
    code: 'DRAFT_STATUS_UNAVAILABLE',
    message: `Could not determine whether draft ${draftId} is a reply draft, so the body was not changed. Retry later. (${detail})`,
    recoverable: isProviderError(err) ? err.recoverable : true,
  };
}
