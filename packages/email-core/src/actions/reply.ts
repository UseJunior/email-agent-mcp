// reply_to_email action — reply within existing thread, gated by send allowlist
import { z } from 'zod';
import type { ActionContext, EmailAction } from './registry.js';
import type { EmailAddress, EmailMessage } from '../types.js';
import { checkSendAllowlist } from '../security/send-allowlist.js';
import { isPlausibleMessageId } from '../security/reply-validation.js';
import { BODY_SIZE_LIMIT } from '../content/body-loader.js';
import { renderEmailBody } from '../content/body-renderer.js';
import {
  checkMailboxRequired,
  handleProviderError,
  parseRecipients,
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
  fontOmissionWarning,
  fontFallbackHtml,
  type ActionWarning,
  collectWarnings,
} from './compose-helpers.js';

const ReplyToEmailInput = z.object({
  message_id: z.string(),
  body: z.string(),
  mailbox: z.string().optional(),
  cc: z.array(z.string()).optional(),
  draft: z.boolean().optional(),
  include_quoted: z.boolean().optional().default(false)
    .describe('Include provider-assembled quoted history in preview.bodyHtml for draft replies. This affects only the preview, never the stored or sent body.'),
  reply_all: z.boolean().optional().default(true)
    .describe('When false, reply only to the original sender. Default true preserves reply-all behavior (cc the original thread).'),
  format: z.enum(['markdown', 'html', 'text']).optional()
    .describe("Body format. 'markdown' (default) renders via GFM with line-break preservation; 'html' is passthrough; 'text' sends as plain text."),
  force_black: z.boolean().optional()
    .describe('Wrap rendered HTML in a force-black div so Outlook dark mode does not hide the text. Default true.'),
  list_style: ListStyleSchema.optional(),
  font_family: FontFamilySchema.optional(),
  font_size: FontSizeSchema.optional(),
  attachments: z.array(AttachmentInputSchema).optional()
    .describe('Files to attach, maximum 25 MB per file. Each entry takes a sandboxed `path` or inline `base64`.'),
  allow_duplicate: AllowDuplicateSchema.optional(),
});

const ReplyToEmailOutput = z.object({
  success: z.boolean(),
  messageId: z.string().optional(),
  draftId: z.string().optional(),
  preview: DraftPreviewSchema.optional(),
  previewError: PreviewErrorSchema.optional(),
  warnings: z.array(ActionWarningSchema).optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean(),
    availableMailboxes: z.array(z.string()).optional(),
    defaultMailbox: z.string().optional(),
    retryAfter: z.number().optional(),
  }).optional(),
});

function collectCurrentMailboxEmails(ctx: ActionContext): Set<string> {
  const currentMailboxEmails = new Set<string>();

  if (ctx.mailboxName?.includes('@')) {
    currentMailboxEmails.add(ctx.mailboxName.toLowerCase());
  }

  const resolvedMailbox = ctx.mailboxName
    ? ctx.allMailboxes?.find(mailbox =>
      mailbox.name.toLowerCase() === ctx.mailboxName!.toLowerCase()
      || mailbox.emailAddress?.toLowerCase() === ctx.mailboxName!.toLowerCase(),
    )
    : (ctx.allMailboxes?.length === 1
      ? ctx.allMailboxes[0]
      : ctx.allMailboxes?.find(mailbox => mailbox.isDefault));

  if (resolvedMailbox?.emailAddress) {
    currentMailboxEmails.add(resolvedMailbox.emailAddress.toLowerCase());
  }

  return currentMailboxEmails;
}

function collectReplyAllowlistRecipients(
  ctx: ActionContext,
  originalMessage: EmailMessage,
  parsedCc: EmailAddress[],
  replyAll: boolean,
): string[] {
  const currentMailboxEmails = collectCurrentMailboxEmails(ctx);
  const recipients: string[] = [];
  const seen = new Set<string>();

  const addRecipient = (email: string, opts?: { skipCurrentMailbox?: boolean }) => {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return;
    if (opts?.skipCurrentMailbox && currentMailboxEmails.has(normalized)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    recipients.push(email);
  };

  addRecipient(originalMessage.from.email);

  if (replyAll) {
    for (const recipient of originalMessage.to) {
      addRecipient(recipient.email, { skipCurrentMailbox: true });
    }
    for (const recipient of originalMessage.cc ?? []) {
      addRecipient(recipient.email, { skipCurrentMailbox: true });
    }
  }

  for (const recipient of parsedCc) {
    addRecipient(recipient.email);
  }

  return recipients;
}

export const replyToEmailAction: EmailAction<
  z.infer<typeof ReplyToEmailInput>,
  z.infer<typeof ReplyToEmailOutput>
> = {
  name: 'reply_to_email',
  description: 'Reply to an email within an existing thread. Default reply_all=true cc\'s the original thread; pass reply_all=false to reply only to the sender. Send path validates all effective recipients against the send allowlist; draft path bypasses. If a send fails with SEND_STATUS_UNKNOWN, the message may already have been delivered; do not resend without checking Sent Items. An identical reply repeated within the duplicate window is refused with a DUPLICATE_SEND_* code instead of delivering twice; pass allow_duplicate: true only when a human has decided to send the same reply again.',
  input: ReplyToEmailInput,
  output: ReplyToEmailOutput,
  annotations: { readOnlyHint: false, destructiveHint: false },
  run: async (ctx, input) => {
    // Check mailbox requirement for multi-mailbox
    const mailboxError = checkMailboxRequired(input.mailbox, ctx.allMailboxes);
    if (mailboxError) {
      return { success: false, error: mailboxError };
    }

    // Validate message ID plausibility
    if (!isPlausibleMessageId(input.message_id)) {
      return {
        success: false,
        error: {
          code: 'INVALID_MESSAGE_ID',
          message: 'message_id does not appear to be a valid provider message ID',
          recoverable: false,
        },
      };
    }

    // Parse cc once — name-address strings ('Jane <jane@x>') become {name, email}.
    // Errors return INVALID_ADDRESS before any provider call or retry logic.
    const parsed = parseRecipients({ cc: input.cc });
    if ('error' in parsed) {
      return { success: false, error: parsed.error };
    }

    // Resolve attachments (sandboxed path reads + validation)
    const attResult = await resolveAttachments(input.attachments, pathSandbox(ctx));
    if (attResult.error) {
      return { success: false, error: attResult.error };
    }
    const attachments = attResult.files!.length > 0 ? attResult.files : undefined;

    // The font covers only the reply written here: providers put this HTML
    // ahead of the quoted thread, which keeps its own markup.
    const resolvedFont = resolveComposeFont(ctx, { fontFamily: input.font_family, fontSize: input.font_size });
    if ('error' in resolvedFont) {
      return { success: false, error: resolvedFont.error };
    }

    // Render body: markdown → HTML by default
    const rendered = renderEmailBody(input.body, {
      format: input.format,
      forceBlack: input.force_black,
      listStyle: input.list_style,
      font: resolvedFont.font,
      maxBytes: BODY_SIZE_LIMIT,
      fallbacks: true,
    });
    const bodyPlain = rendered.body;
    const bodyHtml = rendered.bodyHtml;
    // Outlook reorders content after a nested list inside an <li> (issue #227).
    const listWarning = outlookNestedListWarning(bodyHtml, input.format, input.list_style);
    // The provider adds the quoted thread and only then knows the final size:
    // it gets the less-styled renderings to fall back on, and says if it used one.
    const bodyHtmlFallbacks = fontFallbackHtml(rendered, bodyHtml);
    const warningsFor = (result: { bodyHtmlFallbackUsed?: number }): { warnings?: ActionWarning[] } => {
      const all = collectWarnings(listWarning, fontOmissionWarning(rendered, result.bodyHtmlFallbackUsed));
      return all ? { warnings: all } : {};
    };

    // Draft branch — create reply draft, bypass allowlist
    if (input.draft) {
      if (!ctx.provider.createReplyDraft) {
        return {
          success: false,
          error: {
            code: 'NOT_SUPPORTED',
            message: 'Reply drafts are not supported by this email provider',
            recoverable: false,
          },
        };
      }
      try {
        const draftResult = await ctx.provider.createReplyDraft(input.message_id, bodyPlain, {
          cc: parsed.cc,
          bodyHtml,
          bodyHtmlFallbacks,
          replyAll: input.reply_all,
          attachments,
        });
        const previewResult = draftResult.success && draftResult.draftId
          ? await buildDraftPreview(ctx.provider, draftResult.draftId, {
            authoredOnly: !input.include_quoted,
          })
          : {};
        return {
          success: draftResult.success,
          draftId: draftResult.draftId,
          ...previewResult,
          ...warningsFor(draftResult),
          error: draftResult.error ? {
            code: draftResult.error.code,
            message: draftResult.error.message,
            recoverable: draftResult.error.recoverable,
          } : undefined,
        };
      } catch (err) {
        return handleProviderError(err, 'DRAFT_FAILED');
      }
    }

    // Send path — check every effective recipient against the allowlist
    const originalMessage = await ctx.provider.getMessage(input.message_id);
    const replyRecipients = collectReplyAllowlistRecipients(ctx, originalMessage, parsed.cc, input.reply_all !== false);

    // Check send allowlist — reply recipients must also be allowed
    const allowlistError = checkSendAllowlist(replyRecipients, ctx.sendAllowlist);
    if (allowlistError) {
      return {
        success: false,
        error: {
          code: 'ALLOWLIST_BLOCKED',
          message: allowlistError.includes('not configured')
            ? allowlistError
            : `Recipient not in send allowlist`,
          recoverable: false,
        },
      };
    }

    // Reserve this delivery before touching the provider — see claimDelivery.
    // The draft branch above deliberately does not claim: creating a draft
    // delivers nothing, so a repeat is not a duplicate send.
    const claimed = claimDelivery(
      ctx,
      'reply_to_email',
      {
        cc: parsed.cc,
        body: bodyPlain,
        bodyHtml,
        attachments,
        parentMessageId: input.message_id,
        replyAll: input.reply_all,
      },
      input.allow_duplicate,
    );
    if ('duplicate' in claimed) return claimed.duplicate;
    const { claim } = claimed;

    try {
      // Exactly one provider attempt — replies deliver mail through
      // non-idempotent provider endpoints with no idempotency key, so an
      // automatic retry after an ambiguous failure (timeout/5xx post-
      // acceptance) could deliver duplicates. Fail fast instead.
      claim.markDispatched();
      const result = await ctx.provider.replyToMessage(input.message_id, bodyPlain, {
        cc: parsed.cc,
        bodyHtml,
        bodyHtmlFallbacks,
        replyAll: input.reply_all,
        attachments,
      });

      claim.settle({
        success: result.success,
        ...(result.messageId !== undefined ? { messageId: result.messageId } : {}),
        ...(result.error?.code !== undefined ? { errorCode: result.error.code } : {}),
      });

      return {
        success: result.success,
        messageId: result.messageId,
        ...warningsFor(result),
        error: result.error ? {
            code: result.error.code,
            message: result.error.message,
            recoverable: result.error.recoverable,
            ...(typeof result.error.retryAfter === 'number' ? { retryAfter: result.error.retryAfter } : {}),
        } : undefined,
      };
    } catch (err) {
      settleClaimFromThrow(claim, err);
      const handled = handleProviderError(err, 'SEND_STATUS_UNKNOWN');
      return handled;
    }
  },
};
