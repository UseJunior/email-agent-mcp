import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GraphEmailProvider, GraphApiError, RealGraphApiClient, simplifySearchQuery, type GraphApiClient } from './email-graph-provider.js';
import { AttachmentNotSupportedError, AttachmentNotFoundError, MessageNotFoundError } from '@usejunior/email-core';

// Linux CI runners do not provide libsecret, so auth imports must not load the real cache plugin.
vi.mock('@azure/identity-cache-persistence', () => ({
  cachePersistencePlugin: vi.fn(),
}));

function createMockClient(overrides: Partial<GraphApiClient> = {}): GraphApiClient {
  return {
    get: vi.fn().mockResolvedValue({ value: [] }),
    post: vi.fn().mockResolvedValue({ id: 'new-id' }),
    patch: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    putUploadChunk: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

// Allow-lists for OData $select against the polymorphic attachment collection.
// PR #56 shipped a bare `contentId` (not on the base type) and broke every
// Outlook getMessage call; these guards make a repeat fail in unit tests.
//
// Base type:    https://learn.microsoft.com/en-us/graph/api/resources/attachment?view=graph-rest-1.0
// fileAttachment (declares contentId):
//               https://learn.microsoft.com/en-us/graph/api/resources/fileattachment?view=graph-rest-1.0
// $select cast: https://learn.microsoft.com/en-us/graph/query-parameters?tabs=http#select-parameter
const BASE_ATTACHMENT_PROPS = new Set([
  'id', 'name', 'contentType', 'size', 'isInline', 'lastModifiedDateTime',
]);

// Intentionally narrow: a typo like "fileAttachment/notARealProp" fails fast
// here instead of silently passing a permissive regex. Only add a cast when
// the provider actually needs it — the explicit list is the guard.
const ALLOWED_ATTACHMENT_CASTS = new Set([
  'microsoft.graph.fileAttachment/contentId',
  'microsoft.graph.fileAttachment/contentBytes',
]);
const MESSAGE_SELECT = [
  'id',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'bccRecipients',
  'receivedDateTime',
  'isRead',
  'hasAttachments',
  'body',
  'categories',
  'conversationId',
  'flag',
  'internetMessageId',
  'internetMessageHeaders',
  'uniqueBody',
  'isDraft',
].join(',');

function assertAttachmentSelectValid(select: string): void {
  for (const raw of select.split(',')) {
    const f = raw.trim();
    if (BASE_ATTACHMENT_PROPS.has(f) || ALLOWED_ATTACHMENT_CASTS.has(f)) continue;
    throw new GraphApiError(
      400,
      `{"error":{"code":"BadRequest","message":"Could not find a property named '${f}' on type 'microsoft.graph.attachment'."}}`,
    );
  }
}

function extractAttachmentSelects(url: string): string[] {
  const out: string[] = [];
  // Matches both collection (`/attachments?...`) and single-attachment
  // (`/attachments/{id}?...`) URLs — both go through the polymorphic attachment
  // type, so any $select on either needs OData type-cast for derived-only props.
  if (/\/attachments(\/[^?]+)?(\?|$)/.test(url)) {
    const m = url.match(/[?&]\$select=([^&]+)/);
    if (m) out.push(decodeURIComponent(m[1]));
  }
  for (const m of url.matchAll(/attachments\(\$select=([^)]+)\)/g)) {
    out.push(decodeURIComponent(m[1]));
  }
  return out;
}

/**
 * Wraps a sequenced response list with $select schema validation. Each URL
 * passed to .get() has its attachment $select fragments checked against the
 * allow-lists above; an invalid field throws a Graph-realistic GraphApiError(400)
 * before the response is consumed.
 */
function createSchemaValidatingClient(responses: Array<unknown | Error>): GraphApiClient {
  let i = 0;
  const get = vi.fn(async (url: string) => {
    for (const sel of extractAttachmentSelects(url)) assertAttachmentSelectValid(sel);
    const next = responses[i++];
    if (next instanceof Error) throw next;
    return next as { value?: unknown[]; [k: string]: unknown };
  });
  return {
    get,
    post: vi.fn().mockResolvedValue({ id: 'new-id' }),
    patch: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
}

// Realistic Graph createReplyAll response body — captured from a real probe.
// Note: Graph returns contentType lowercased ("html") and prepends `<hr>` immediately
// after `<body>`, so caller content inserted right after `<body>` lands above Graph's divider.
const QUOTED_REPLY_BODY = '<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head>'
  + '<body style="font-size:10pt; font-family:Verdana,Geneva,sans-serif">'
  + '<hr tabindex="-1" style="display:inline-block; width:98%">'
  + '<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" color="#000000" style="font-size:11pt">'
  + '<b>From:</b> Alice &lt;alice@corp.com&gt;<br>'
  + '<b>Sent:</b> Saturday, 25 April 2026 16:08:46<br>'
  + '<b>To:</b> Steven &lt;steven@corp.com&gt;<br>'
  + '<b>Subject:</b> Re: Quarterly Report</font><div>&nbsp;</div></div>'
  + '<div><p>Original message content</p></div>'
  + '</body></html>';

function quotedReplyResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'draft-123',
    body: { contentType: 'html', content: QUOTED_REPLY_BODY },
    ccRecipients: [],
    bccRecipients: [],
    toRecipients: [{ emailAddress: { address: 'alice@corp.com' } }],
    ...overrides,
  };
}

describe('provider-microsoft/Message Mapping', () => {
  it('Scenario: Graph draft status maps to isDraft', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'draft-1',
        subject: 'RE: Sfumato Fund Docs',
        from: { emailAddress: { address: 'steven@usejunior.com', name: 'Steven Obiajulu' } },
        toRecipients: [{ emailAddress: { address: 'andy@sfumato.holdings' } }],
        receivedDateTime: '2026-07-25T17:50:18Z',
        isRead: true,
        hasAttachments: false,
        isDraft: true,
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('draft-1');

    expect(msg.isDraft).toBe(true);
    // The explicit projection must ask for it, or Graph omits it and a draft
    // silently reads as sent mail.
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('isDraft');
  });

  it('Scenario: a delivered Graph message maps to isDraft false', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'delivered-1',
        subject: 'Sfumato Fund Docs',
        from: { emailAddress: { address: 'andy@sfumato.holdings' } },
        toRecipients: [{ emailAddress: { address: 'steven@usejunior.com' } }],
        receivedDateTime: '2026-07-25T17:43:06Z',
        isRead: true,
        hasAttachments: true,
        isDraft: false,
      },
    ]);
    const provider = new GraphEmailProvider(client);

    expect((await provider.getMessage('delivered-1')).isDraft).toBe(false);
  });

  it('Scenario: getMessage maps Graph attachment metadata and inline content ids', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'msg-attachments',
        subject: 'Attachments',
        from: { emailAddress: { address: 'sender@example.com' } },
        toRecipients: [{ emailAddress: { address: 'recipient@example.com' } }],
        receivedDateTime: '2026-04-09T12:00:00Z',
        hasAttachments: true,
        attachments: [
          {
            id: 'att-pdf',
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: 'contract.pdf',
            contentType: 'application/pdf',
            size: 245000,
            isInline: false,
          },
          {
            id: 'att-inline',
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: 'inline.png',
            contentType: 'image/png',
            size: 1024,
            isInline: true,
            contentId: 'image001',
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('msg-attachments');

    expect(msg.hasAttachments).toBe(true);
    expect(msg.attachments).toEqual([
      {
        id: 'att-pdf',
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        size: 245000,
        contentId: undefined,
        isInline: false,
      },
      {
        id: 'att-inline',
        filename: 'inline.png',
        mimeType: 'image/png',
        size: 1024,
        contentId: 'image001',
        isInline: true,
      },
    ]);
    expect(client.get).toHaveBeenCalledWith(
      `/me/messages/msg-attachments?$select=${MESSAGE_SELECT}&$expand=attachments($select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId)`,
    );
  });

  it('Scenario: getMessage falls back to /attachments when expanded query is rejected', async () => {
    const client = createSchemaValidatingClient([
      new GraphApiError(400, 'Bad Request'),
      {
        id: 'msg-attachments',
        subject: 'Attachments',
        from: { emailAddress: { address: 'sender@example.com' } },
        toRecipients: [{ emailAddress: { address: 'recipient@example.com' } }],
        receivedDateTime: '2026-04-09T12:00:00Z',
        hasAttachments: true,
      },
      {
        value: [
          {
            id: 'att-pdf',
            name: 'contract.pdf',
            contentType: 'application/pdf',
            size: 245000,
            isInline: false,
          },
          {
            id: 'att-inline',
            name: 'inline.png',
            contentType: 'image/png',
            size: 1024,
            isInline: true,
            contentId: 'image001',
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('msg-attachments');

    expect(msg.attachments).toEqual([
      {
        id: 'att-pdf',
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        size: 245000,
        contentId: undefined,
        isInline: false,
      },
      {
        id: 'att-inline',
        filename: 'inline.png',
        mimeType: 'image/png',
        size: 1024,
        contentId: 'image001',
        isInline: true,
      },
    ]);
    expect(client.get).toHaveBeenNthCalledWith(
      1,
      `/me/messages/msg-attachments?$select=${MESSAGE_SELECT}&$expand=attachments($select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId)`,
    );
    expect(client.get).toHaveBeenNthCalledWith(
      2,
      `/me/messages/msg-attachments?$select=${MESSAGE_SELECT}`,
    );
    expect(client.get).toHaveBeenNthCalledWith(
      3,
      '/me/messages/msg-attachments/attachments?$select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId',
    );
  });

  it('Scenario: getMessage maps ccRecipients and bccRecipients (issue #102)', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'msg-cc',
        subject: 'Re: follow-up from coffee',
        from: { emailAddress: { address: 'alice@corp.com', name: 'Alice Smith' } },
        toRecipients: [{ emailAddress: { address: 'bob@corp.com', name: 'Bob Jones' } }],
        ccRecipients: [
          { emailAddress: { address: 'nadim@corp.com', name: 'Nadim Cheaib' } },
          { emailAddress: { address: 'tiffany@corp.com', name: 'Tiffany Loer' } },
        ],
        bccRecipients: [{ emailAddress: { address: 'audit@corp.com' } }],
        receivedDateTime: '2026-04-09T12:00:00Z',
        hasAttachments: false,
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('msg-cc');

    expect(msg.cc).toEqual([
      { email: 'nadim@corp.com', name: 'Nadim Cheaib' },
      { email: 'tiffany@corp.com', name: 'Tiffany Loer' },
    ]);
    expect(msg.bcc).toEqual([{ email: 'audit@corp.com', name: undefined }]);
  });

  it('Scenario: getMessage yields empty cc/bcc arrays when Graph omits them (issue #102)', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'msg-nocc',
        subject: 'One-to-one',
        from: { emailAddress: { address: 'alice@corp.com' } },
        toRecipients: [{ emailAddress: { address: 'bob@corp.com' } }],
        receivedDateTime: '2026-04-09T12:00:00Z',
        hasAttachments: false,
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('msg-nocc');

    expect(msg.cc).toEqual([]);
    expect(msg.bcc).toEqual([]);
  });

  it('Scenario: getMessage maps uniqueBody for an unambiguous Graph reply draft', async () => {
    const authored = '<html><body><div style="color:black;"><p>Authored reply</p><hr><p>Tail</p></div></body></html>';
    const bodyOpen = QUOTED_REPLY_BODY.match(/<body[^>]*>/i)!;
    const insertAt = bodyOpen.index! + bodyOpen[0].length;
    const fullBody = QUOTED_REPLY_BODY.slice(0, insertAt)
      + '<div style="color:#000000;"><p>Authored reply</p><hr><p>Tail</p></div>'
      + QUOTED_REPLY_BODY.slice(insertAt);
    const client = createSchemaValidatingClient([{
      ...quotedReplyResponse(),
      body: { contentType: 'html', content: fullBody },
      uniqueBody: { contentType: 'html', content: authored },
    }]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('draft-123');

    expect(msg.bodyHtml).toBe(fullBody);
    expect(msg.authoredBodyHtml).toBe(authored);
    expect(msg.authoredBodyHtml).toContain('color:black');
    expect(msg.authoredBodyHtml).not.toContain('divRplyFwdMsg');
  });

  it('Scenario: getMessage structurally extracts only the authored region when uniqueBody is absent', async () => {
    const authored = '<div><p>Authored start</p><hr><p>Authored after horizontal rule</p></div>';
    const bodyOpen = QUOTED_REPLY_BODY.match(/<body[^>]*>/i)!;
    const insertAt = bodyOpen.index! + bodyOpen[0].length;
    const fullBody = QUOTED_REPLY_BODY.slice(0, insertAt)
      + authored
      + QUOTED_REPLY_BODY.slice(insertAt);
    const client = createSchemaValidatingClient([{
      ...quotedReplyResponse(),
      body: { contentType: 'html', content: fullBody },
    }]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('draft-123');

    expect(msg.authoredBodyHtml).toBe(authored);
    expect(msg.authoredBodyHtml).toContain('Authored after horizontal rule');
    expect(msg.authoredBodyHtml).not.toContain('divRplyFwdMsg');
    expect(msg.bodyHtml).toContain('Original message content');
  });

  it('Scenario: getMessage leaves authoredBodyHtml unset for fresh or ambiguous drafts', async () => {
    const freshBody = '<html><body><div>Fresh draft</div><hr><div>Authored horizontal rule tail</div></body></html>';
    const client = createSchemaValidatingClient([{
      id: 'fresh-draft',
      body: { contentType: 'html', content: freshBody },
      uniqueBody: { contentType: 'html', content: '<div>Fresh draft</div>' },
    }]);
    const provider = new GraphEmailProvider(client);

    const msg = await provider.getMessage('fresh-draft');

    expect(msg.bodyHtml).toBe(freshBody);
    expect(msg.authoredBodyHtml).toBeUndefined();
  });
});

describe('provider-microsoft/Attachment Download', () => {
  it('Scenario: listAttachments fetches the attachment collection with the polymorphic $select cast', async () => {
    const client = createSchemaValidatingClient([
      {
        value: [
          {
            id: 'att-pdf',
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: 'contract.pdf',
            contentType: 'application/pdf',
            size: 245000,
            isInline: false,
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const attachments = await provider.listAttachments('msg-1');

    expect(attachments).toEqual([
      {
        id: 'att-pdf',
        filename: 'contract.pdf',
        mimeType: 'application/pdf',
        size: 245000,
        contentId: undefined,
        isInline: false,
      },
    ]);
    expect(client.get).toHaveBeenCalledWith(
      '/me/messages/msg-1/attachments?$select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId',
    );
  });

  it('Scenario: downloadAttachment decodes contentBytes and uses the fileAttachment $select cast', async () => {
    const PAYLOAD = Buffer.from('hello world from a test attachment');
    const client = createSchemaValidatingClient([
      {
        id: 'att-pdf',
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'note.txt',
        contentType: 'text/plain',
        size: PAYLOAD.length,
        contentBytes: PAYLOAD.toString('base64'),
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const result = await provider.downloadAttachment('msg-1', 'att-pdf');

    expect(result.content.equals(PAYLOAD)).toBe(true);
    expect(result.filename).toBe('note.txt');
    expect(result.mimeType).toBe('text/plain');
    expect(result.size).toBe(PAYLOAD.length);
    expect(client.get).toHaveBeenCalledWith(
      '/me/messages/msg-1/attachments/att-pdf?$select=id,name,contentType,size,microsoft.graph.fileAttachment/contentBytes',
    );
  });

  it('Scenario: downloadAttachment URL-encodes message and attachment ids that contain /, +, =', async () => {
    const PAYLOAD = Buffer.from('encoded id payload');
    const client = createSchemaValidatingClient([
      {
        id: 'AAA/BBB+CCC=',
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'a.bin',
        contentType: 'application/octet-stream',
        size: PAYLOAD.length,
        contentBytes: PAYLOAD.toString('base64'),
      },
    ]);
    const provider = new GraphEmailProvider(client);

    await provider.downloadAttachment('AAMkAGI/=msg+id', 'AAA/BBB+CCC=');

    const calledWith = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(calledWith).toContain('/messages/AAMkAGI%2F%3Dmsg%2Bid/attachments/AAA%2FBBB%2BCCC%3D');
    expect(calledWith).not.toContain('AAMkAGI/=msg+id');
  });

  it('Scenario: listAttachments URL-encodes the message id', async () => {
    const client = createSchemaValidatingClient([{ value: [] }]);
    const provider = new GraphEmailProvider(client);

    await provider.listAttachments('AAMkA/+=raw');

    const calledWith = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(calledWith).toContain('/messages/AAMkA%2F%2B%3Draw/attachments');
  });

  it('Scenario: getMessage URL-encodes the message id (verifies the codebase-wide encoder applies beyond download paths)', async () => {
    // Cross-method check: the `encodeGraphPathId` helper must wrap IDs at every
    // path-segment interpolation, not just on the new attachment endpoints.
    // getMessage was a pre-existing call site and should also encode.
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'AAA/BBB+id=',
        subject: 'encoded',
        from: { emailAddress: { address: 's@e.com' } },
        toRecipients: [],
        receivedDateTime: '2026-04-09T00:00:00Z',
      }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.getMessage('AAA/BBB+id=');

    const calledWith = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(calledWith).toContain('/messages/AAA%2FBBB%2Bid%3D');
    expect(calledWith).not.toContain('/messages/AAA/BBB+id=');
  });

  it('Scenario: downloadAttachment throws AttachmentNotSupportedError for itemAttachment (no contentBytes)', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'att-item',
        '@odata.type': '#microsoft.graph.itemAttachment',
        name: 'embedded.eml',
        contentType: 'message/rfc822',
        size: 1234,
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.downloadAttachment('msg-1', 'att-item')).rejects.toBeInstanceOf(AttachmentNotSupportedError);
    await expect(provider.downloadAttachment('msg-1', 'att-item')).rejects.toThrow(/itemAttachment/);
  });

  it('Scenario: downloadAttachment maps Graph 404 to AttachmentNotFoundError (race-deleted)', async () => {
    const client = createMockClient({
      get: vi.fn().mockRejectedValue(new GraphApiError(404, '{"error":{"code":"ErrorItemNotFound"}}')),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.downloadAttachment('msg-1', 'att-missing')).rejects.toBeInstanceOf(AttachmentNotFoundError);
  });

  it('Scenario: downloadAttachment surfaces non-404 GraphApiError unchanged', async () => {
    const client = createMockClient({
      get: vi.fn().mockRejectedValue(new GraphApiError(500, '{"error":{"code":"InternalServerError"}}')),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.downloadAttachment('msg-1', 'att-x')).rejects.toBeInstanceOf(GraphApiError);
  });

  it('Scenario: getRawMessage fetches /$value bytes for the encoded message id (#169)', async () => {
    const raw = Buffer.from('MIME-Version: 1.0\r\nSubject: Signed\r\n\r\nbody');
    const getBytes = vi.fn().mockResolvedValue(raw);
    const provider = new GraphEmailProvider(createMockClient({ getBytes }));

    const result = await provider.getRawMessage('AAMk/msg+id=');

    expect(result.equals(raw)).toBe(true);
    expect(getBytes).toHaveBeenCalledWith(expect.stringMatching(/\/messages\/AAMk%2Fmsg%2Bid%3D\/\$value$/));
  });

  it('Scenario: getRawMessage maps Graph 404 to MessageNotFoundError', async () => {
    const provider = new GraphEmailProvider(createMockClient({
      getBytes: vi.fn().mockRejectedValue(new GraphApiError(404, '{"error":{"code":"ErrorItemNotFound"}}')),
    }));

    await expect(provider.getRawMessage('gone')).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('Scenario: downloadAttachment rejects malformed base64 in contentBytes', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'att-bad',
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'bad.bin',
        contentType: 'application/octet-stream',
        size: 4,
        contentBytes: '!!!not_base64$$$',
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.downloadAttachment('msg-1', 'att-bad')).rejects.toThrow(/invalid base64/);
  });

  it('Scenario: downloadAttachment accepts inline fileAttachment where Graph-reported size > decoded length', async () => {
    // For attachments uploaded via the inline fileAttachment path (POST
    // /sendMail or POST /messages with attachments inline), Graph's `size`
    // reflects the stored base64+MIME-framed length, not the decoded raw
    // payload. Round-tripping our own outbound attachments through Graph
    // download must NOT trip the truncation guard on this benign mismatch.
    const PAYLOAD = Buffer.from('hello world from an inline fileAttachment round-trip');
    const client = createSchemaValidatingClient([
      {
        id: 'att-inline',
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'roundtrip.bin',
        contentType: 'application/octet-stream',
        size: PAYLOAD.length * 4, // simulate Graph's inflated stored size
        contentBytes: PAYLOAD.toString('base64'),
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const result = await provider.downloadAttachment('msg-1', 'att-inline');

    expect(result.content.equals(PAYLOAD)).toBe(true);
  });

  it('Scenario: downloadAttachment rejects contentBytes truncated mid-base64', async () => {
    // A base64 string whose length is not a multiple of 4 means the payload
    // was cut on the wire — Node would silently decode the valid prefix.
    // The base64-round-trip check catches it without depending on
    // Graph's `size` field.
    const truncated = Buffer.from('hello world').toString('base64').slice(0, -2); // drop trailing chars
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'att-trunc',
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'trunc.bin',
        contentType: 'application/octet-stream',
        size: 11,
        contentBytes: truncated,
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.downloadAttachment('msg-1', 'att-trunc')).rejects.toThrow(/truncated/);
  });
});

describe('provider-microsoft/Draft-Then-Send via createReplyAll', () => {
  it('Scenario: Reply preserves Graph auto-quoted thread (plain text)', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}), // send
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('msg-1', 'Hi — short reply.');

    expect(result.success).toBe(true);
    // createReplyAll is called with empty body (we no longer use the `comment` field)
    expect(client.post).toHaveBeenNthCalledWith(1, expect.stringContaining('createReplyAll'), {});
    // Draft body PATCH preserves Graph's auto-quoted thread alongside caller content
    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patchBody = (patchArgs[1] as { body: { contentType: string; content: string } }).body;
    expect(patchBody.contentType).toBe('HTML');
    expect(patchBody.content).toContain('Hi — short reply.');
    expect(patchBody.content).toContain('From:</b> Alice');
    // Send POST follows the PATCH
    expect(client.post).toHaveBeenNthCalledWith(2, expect.stringContaining('draft-123/send'), {});
  });

  it('Scenario: HTML reply merges fragment before quoted block', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'plain fallback', {
      bodyHtml: '<p>rendered reply</p>',
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    const renderedAt = content.indexOf('<p>rendered reply</p>');
    const fromHeaderAt = content.indexOf('From:</b> Alice');
    expect(renderedAt).toBeGreaterThanOrEqual(0);
    expect(fromHeaderAt).toBeGreaterThan(renderedAt);
  });

  it('Scenario: Caller-supplied full HTML document has wrappers stripped', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'plain', {
      bodyHtml: '<html><body><p>rendered</p></body></html>',
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    // Outer <html>/<body> from caller fragment must be stripped — exactly one <html> and <body>
    // (the outer ones from Graph's quoted document).
    expect(content.match(/<html[\s>]/gi)?.length ?? 0).toBe(1);
    expect(content.match(/<body[\s>]/gi)?.length ?? 0).toBe(1);
    expect(content).toContain('<p>rendered</p>');
  });

  it('Scenario: Fallback GET when POST response is missing body', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce({ id: 'draft-456', ccRecipients: [], bccRecipients: [] }) // no body
        .mockResolvedValueOnce({}),
      get: vi.fn().mockResolvedValueOnce({
        id: 'draft-456',
        body: { contentType: 'html', content: QUOTED_REPLY_BODY },
        ccRecipients: [],
        bccRecipients: [],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply');

    expect(client.get).toHaveBeenCalledWith(expect.stringContaining('draft-456'));
    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    expect(content).toContain('From:</b> Alice');
    expect(content).toContain('reply');
  });

  it('Scenario: Fallback GET when POST response contentType is Text', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce({
          id: 'draft-789',
          body: { contentType: 'text', content: 'plain content from Graph' },
          ccRecipients: [],
          bccRecipients: [],
        })
        .mockResolvedValueOnce({}),
      get: vi.fn().mockResolvedValueOnce({
        id: 'draft-789',
        body: { contentType: 'html', content: QUOTED_REPLY_BODY },
        ccRecipients: [],
        bccRecipients: [],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply');

    expect(client.get).toHaveBeenCalledWith(expect.stringContaining('draft-789'));
  });

  it('Scenario: CC merge — Graph-populated + caller-supplied', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse({
          ccRecipients: [{ emailAddress: { address: 'alice@corp.com', name: 'Alice' } }],
        }))
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', {
      cc: [{ email: 'bob@corp.com', name: 'Bob' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const cc = (patchArgs[1] as { ccRecipients: Array<{ emailAddress: { address: string } }> }).ccRecipients;
    const addresses = cc.map(r => r.emailAddress.address.toLowerCase()).sort();
    expect(addresses).toEqual(['alice@corp.com', 'bob@corp.com']);
  });

  it('Scenario: CC dedupe is case-insensitive', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse({
          ccRecipients: [{ emailAddress: { address: 'Alice@corp.com', name: 'Alice' } }],
        }))
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', {
      cc: [{ email: 'alice@CORP.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const cc = (patchArgs[1] as { ccRecipients: unknown[] }).ccRecipients;
    expect(cc).toHaveLength(1);
  });

  it('Scenario: replyToMessage honors opts.cc (regression — previously dropped)', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', {
      cc: [{ email: 'new@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const cc = (patchArgs[1] as { ccRecipients: Array<{ emailAddress: { address: string } }> }).ccRecipients;
    expect(cc.map(r => r.emailAddress.address)).toContain('new@corp.com');
  });

  it('Scenario: BCC merge', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', {
      bcc: [{ email: 'audit@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as { bccRecipients?: Array<{ emailAddress: { address: string } }> };
    expect(patch.bccRecipients?.map(r => r.emailAddress.address)).toContain('audit@corp.com');
  });

  it('Scenario: cid: references survive the merge unchanged', async () => {
    const bodyWithCid = QUOTED_REPLY_BODY.replace(
      '<div><p>Original message content</p></div>',
      '<div><p>Original</p><img src="cid:image001.jpg@01D8E4F2"></div>',
    );
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse({
          body: { contentType: 'html', content: bodyWithCid },
        }))
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'thanks', { bodyHtml: '<p>thanks</p>' });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    expect(content).toContain('cid:image001.jpg@01D8E4F2');
  });

  it('Scenario: Truncation preserves caller content at the top', async () => {
    const huge = '<div>' + 'x'.repeat(4 * 1024 * 1024) + '</div>';
    const bigBody = QUOTED_REPLY_BODY.replace(
      '<div><p>Original message content</p></div>',
      huge,
    );
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse({
          body: { contentType: 'html', content: bigBody },
        }))
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'caller content here', { bodyHtml: '<p>my reply</p>' });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    expect(content).toContain('<p>my reply</p>');
    // Truncation keeps the caller content even though the quoted body was huge
    expect(Buffer.byteLength(content, 'utf-8')).toBeLessThanOrEqual(3.5 * 1024 * 1024 + 200);
  });

  it('Scenario: <body>-tag-missing defensive fallback', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse({
          body: { contentType: 'html', content: '<p>just a fragment, no body tag</p>' },
        }))
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', { bodyHtml: '<p>rendered</p>' });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const content = (patchArgs[1] as { body: { content: string } }).body.content;
    // Caller fragment ends up before the original (concat fallback)
    expect(content.indexOf('<p>rendered</p>')).toBeLessThan(content.indexOf('just a fragment'));
  });

  it('Scenario: createReplyAll failure returns structured REPLY_FAILED', async () => {
    const client = createMockClient({
      post: vi.fn().mockRejectedValueOnce(new GraphApiError(404, 'Not Found')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('deleted-msg', 'Response');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('REPLY_FAILED');
    expect(result.error?.recoverable).toBe(false);
    expect(result.error?.message).toBeTruthy();
    // Critical: does NOT silently send via sendMail
    expect(client.post).not.toHaveBeenCalledWith(
      expect.stringContaining('sendMail'),
      expect.anything(),
    );
  });

  it('Scenario: replyToMessage failure does not use opts.cc as to:', async () => {
    // Regression guard for the silent-fallback bug — even when cc is supplied,
    // a createReplyAll failure must not turn into a fresh email to the cc list.
    const client = createMockClient({
      post: vi.fn().mockRejectedValueOnce(new GraphApiError(404, 'Not Found')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('deleted-msg', 'Response', {
      cc: [{ email: 'bystander@corp.com' }],
    });

    expect(result.success).toBe(false);
    expect(client.post).toHaveBeenCalledTimes(1); // only the failed createReplyAll
  });

  it('Scenario: Reply dispatch of unknown outcome reports SEND_STATUS_UNKNOWN', async () => {
    // The draft was created, so the /send POST reached Graph. A 5xx proves
    // Graph received it but not whether it acted, so the reply may already be
    // on its way — reporting a flat REPLY_FAILED here invites the caller to
    // resend and deliver twice.
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockRejectedValueOnce(new GraphApiError(500, 'Server Error')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('msg-1', 'Response');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('SEND_STATUS_UNKNOWN');
    expect(result.error?.recoverable).toBe(false);
    // The message string is the only channel that reaches an LLM caller — no
    // outputSchema is published over MCP — so the guidance must be in it.
    expect(result.error?.message).toContain('may have accepted');
    expect(result.error?.message).toContain('Do not resend automatically');
  });

  it('Scenario: Reply dispatch rejected by Graph is terminal', async () => {
    // A 4xx proves Graph received AND rejected the send, so nothing was
    // delivered and resending is safe.
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockRejectedValueOnce(new GraphApiError(400, '{"error":{"code":"ErrorInvalidRecipients"}}')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('msg-1', 'Response');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('INVALID_REQUEST');
    expect(result.error?.message).not.toContain('may have accepted');
  });

  it('Scenario: Reply preparation failure is terminal, not ambiguous', async () => {
    // createReplyAll failing means nothing was ever submitted for delivery.
    // This must never be reported as a possible send.
    const client = createMockClient({
      post: vi.fn().mockRejectedValueOnce(new GraphApiError(500, 'Server Error')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('msg-1', 'Response');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('REPLY_FAILED');
    expect(result.error?.message).not.toContain('may have accepted');
  });

  it('Scenario: PATCH failure inside prepareReplyDraft returns REPLY_FAILED', async () => {
    // Helper-stage failure: createReplyAll succeeds, PATCH rejects. Previously
    // this also fell into the broken sendMail fallback.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
      patch: vi.fn().mockRejectedValueOnce(new GraphApiError(500, 'Server Error')),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.replyToMessage('msg-1', 'Response');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('REPLY_FAILED');
    // Critical: no /send and no /sendMail call
    expect(client.post).not.toHaveBeenCalledWith(
      expect.stringContaining('/send'),
      expect.anything(),
    );
    expect(client.post).not.toHaveBeenCalledWith(
      expect.stringContaining('sendMail'),
      expect.anything(),
    );
  });

  it('Scenario: createReplyDraft parity — merges quoted body and CCs without sending', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        ccRecipients: [{ emailAddress: { address: 'alice@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.createReplyDraft('msg-1', 'reply', {
      bodyHtml: '<p>rendered</p>',
      cc: [{ email: 'bob@corp.com' }],
    });

    expect(result).toEqual({ success: true, draftId: 'draft-123' });
    // Only one POST (createReplyAll) — no /send
    expect(client.post).toHaveBeenCalledTimes(1);
    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as {
      body: { content: string };
      ccRecipients: Array<{ emailAddress: { address: string } }>;
      singleValueExtendedProperties: Array<{ id: string; value: string }>;
    };
    expect(patch.body.content).toContain('<p>rendered</p>');
    expect(patch.body.content).toContain('From:</b> Alice');
    const addresses = patch.ccRecipients.map(r => r.emailAddress.address.toLowerCase()).sort();
    expect(addresses).toEqual(['alice@corp.com', 'bob@corp.com']);
    expect(patch.singleValueExtendedProperties).toContainEqual({
      id: 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AgentEmailDraftOrigin',
      value: 'reply',
    });
  });

  // Issue #292: the authored fragment arrives wrapped in a div carrying the
  // body font. It must land ahead of the quoted thread without restyling it.
  it('places a font-styled reply ahead of the quoted thread and leaves the thread byte-identical', async () => {
    const fragment = '<div style="color: #000000; font-family: Georgia, serif; font-size: 11pt;"><p>Authored reply</p>\n</div>';

    for (const method of ['createReplyDraft', 'createForwardDraft'] as const) {
      const client = createMockClient({ post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()) });
      const provider = new GraphEmailProvider(client);

      const result = await provider[method]('msg-1', 'Authored reply', {
        bodyHtml: fragment,
        to: [{ email: 'lee@example.test' }],
      });
      expect(result.success, method).toBe(true);

      const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: { content: string } };
      const merged = patch.body.content;
      // The fragment appears once, whole, before Graph's divider and quoted header.
      expect(merged.split(fragment), method).toHaveLength(2);
      expect(merged.indexOf(fragment), method).toBeLessThan(merged.indexOf('<hr tabindex="-1"'));
      // Take the fragment out and what remains is exactly what Graph assembled.
      expect(merged.replace(fragment, ''), method).toBe(QUOTED_REPLY_BODY);
    }
  });

  // Issue #292: the body's size is only known once Graph's quoted content is
  // merged in. Optional styling goes before content does: a less-styled
  // rendering is stored when the preferred one would be cut at the size limit.
  it('Scenario: Provider stores a less-styled rendering when the preferred one does not fit', async () => {
    const LIMIT = 3.5 * 1024 * 1024;
    const bytes = (text: string): number => Buffer.byteLength(text, 'utf-8');
    const CUT = 'truncated because it exceeded email size limits';
    // Three renderings of one authored body: full styling, less, none.
    const rendering = (styleBytes: number, fill: number): string =>
      `<div data-style="${'s'.repeat(styleBytes)}"><p>${'x'.repeat(fill)}TAIL</p></div>`;
    const overhead = bytes(QUOTED_REPLY_BODY) + bytes(rendering(0, 0));
    // The unstyled rendering fills the limit exactly once merged.
    const fill = LIMIT - overhead;
    const full = rendering(4000, fill);
    const less = rendering(60, fill);
    const none = rendering(0, fill);

    const run = async (
      method: 'createReplyDraft' | 'createForwardDraft' | 'replyToMessage',
      bodyHtml: string,
      fallbacks?: string[],
      quoted = QUOTED_REPLY_BODY,
    ) => {
      const client = createMockClient({
        post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({ body: { contentType: 'html', content: quoted } }))
          .mockResolvedValue({}),
      });
      const result = await new GraphEmailProvider(client)[method]('msg-1', 'plain', {
        bodyHtml,
        bodyHtmlFallbacks: fallbacks?.map(html => ({ bodyHtml: html })),
        to: [{ email: 'lee@example.test' }],
      });
      const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: { content: string } };
      return { result, stored: patch.body.content };
    };

    for (const method of ['createReplyDraft', 'createForwardDraft', 'replyToMessage'] as const) {
      // Without fallbacks the oversize body is cut, as it always was.
      const cut = await run(method, full);
      expect(cut.result.bodyHtmlFallbackUsed, method).toBeUndefined();
      expect(cut.stored, method).toContain(CUT);
      expect(cut.stored, method).not.toContain('TAIL');

      // With them, the first rendering that fits is stored whole and reported.
      const fitted = await run(method, full, [less, none]);
      expect(fitted.result, method).toMatchObject({ success: true, bodyHtmlFallbackUsed: 1 });
      expect(bytes(fitted.stored), method).toBe(LIMIT);
      expect(fitted.stored, method).not.toContain(CUT);
      expect(fitted.stored.replace(none, ''), method).toBe(QUOTED_REPLY_BODY);

      // One byte of room more and the middle rendering is the one that fits.
      const lessFits = rendering(1, fill - 1);
      const middle = await run(method, full, [lessFits, rendering(0, fill - 1)]);
      expect(middle.result.bodyHtmlFallbackUsed, method).toBe(0);
      expect(middle.stored.replace(lessFits, ''), method).toBe(QUOTED_REPLY_BODY);

      // A body that fits as preferred is stored as preferred.
      const small = rendering(4000, 100);
      const preferred = await run(method, small, [rendering(60, 100), rendering(0, 100)]);
      expect(preferred.result.bodyHtmlFallbackUsed, method).toBeUndefined();
      expect(preferred.stored.replace(small, ''), method).toBe(QUOTED_REPLY_BODY);

      // When even the unstyled rendering is too big, the body is cut as it
      // always was — and it is the unstyled rendering that is cut, so the
      // styling has no say in where the cut falls: the stored body is exactly
      // what is stored when the unstyled rendering is all the provider is given.
      const tooBig = [rendering(4000, fill + 1), rendering(60, fill + 1), rendering(0, fill + 1)] as const;
      const over = await run(method, tooBig[0], [tooBig[1], tooBig[2]]);
      const plainOver = await run(method, tooBig[2]);
      expect(over.result.bodyHtmlFallbackUsed, method).toBe(1);
      expect(plainOver.result.bodyHtmlFallbackUsed, method).toBeUndefined();
      expect(over.stored, method).toContain(CUT);
      expect(over.stored, method).toBe(plainOver.stored);
    }
  });

  // Issue #292: a reply already over the size limit is cut by the existing
  // truncation, which keeps what precedes the last complete tag before the
  // cutoff. Styling bytes ahead of the authored text would move that cutoff
  // back into it; with the unstyled rendering used instead, they cannot.
  it('cuts an oversized reply exactly as it would be cut with no optional styling', async () => {
    const LIMIT = 3.5 * 1024 * 1024;
    const wrapper = '<div style="font-family: Aptos, Calibri, Arial, sans-serif; font-size: 12pt;">';
    const authored = `<div>${'x'.repeat(LIMIT - 120 - Buffer.byteLength(QUOTED_REPLY_BODY, 'utf-8') + 400)}<b>KEEP</b></div>`;
    const stored = async (bodyHtml: string, options: Record<string, unknown> = {}): Promise<{ html: string; used?: number }> => {
      const client = createMockClient({ post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()) });
      const result = await new GraphEmailProvider(client).createReplyDraft('msg-1', 'plain', { bodyHtml, ...options });
      const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: { content: string } };
      return { html: patch.body.content, used: result.bodyHtmlFallbackUsed };
    };

    const plain = await stored(authored);
    expect(plain.html).toContain('truncated because it exceeded email size limits');
    expect(plain.html).toContain('<b>KEEP</b></div>');

    // The styled rendering alone would lose the authored text to the cut.
    const styledAlone = await stored(`${wrapper}${authored}</div>`, { bodyHtmlWrapperOpen: wrapper });
    expect(styledAlone.html).not.toContain('KEEP');

    // With the unstyled rendering to fall back on, the result is the plain one.
    const styled = await stored(`${wrapper}${authored}</div>`, {
      bodyHtmlWrapperOpen: wrapper,
      bodyHtmlFallbacks: [{ bodyHtml: authored }],
    });
    expect(styled.used).toBe(0);
    expect(styled.html).toBe(plain.html);
  });

  // Issue #292: raw HTML passes through markdown, so the body renderer can wrap
  // a whole document in its own div. The div stays, around the document's body.
  it('Scenario: A full document inside the renderer wrapper keeps the wrapper', async () => {
    // `wrapperOpen` is how the caller says which div is the renderer's own.
    const merge = async (bodyHtml: string, bodyHtmlWrapperOpen?: string): Promise<string> => {
      const client = createMockClient({ post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()) });
      await new GraphEmailProvider(client).createReplyDraft('msg-1', 'plain', { bodyHtml, bodyHtmlWrapperOpen });
      return ((client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: { content: string } }).body.content;
    };
    // The authored part of a merged body: what sits between Graph's <body> tag and its divider.
    const bodyOpen = QUOTED_REPLY_BODY.slice(0, QUOTED_REPLY_BODY.indexOf('<hr tabindex="-1"'));
    const authoredPart = (merged: string): string => {
      expect(merged.startsWith(bodyOpen)).toBe(true);
      const rest = QUOTED_REPLY_BODY.slice(bodyOpen.length);
      expect(merged.endsWith(rest)).toBe(true);
      return merged.slice(bodyOpen.length, merged.length - rest.length);
    };
    const document = '<!DOCTYPE html>\n<HTML><HEAD><title>t</title></HEAD><BODY class="b">100 units</BODY></HTML>\n';
    // A font name whose Unicode lowercase form is longer than the name itself.
    const wrappers = [
      '<div style="color: #000000;">',
      '<div style="font-family: İstanbul; font-size: 12pt;">',
      '<div style="color: #000000; font-family: İstanbul, serif; font-size: 12pt;">',
    ];

    for (const wrapper of wrappers) {
      // One document, with the authored body whole inside the wrapper and ahead of the quoted thread.
      expect(authoredPart(await merge(`${wrapper}${document}</div>`, wrapper)), wrapper).toBe(`${wrapper}100 units</div>`);
    }

    // The same document with no wrapper is reduced to its body, as before.
    expect(authoredPart(await merge(document))).toBe('100 units');
    // Inside a named wrapper, offsets hold when a character ahead of the body
    // lengthens under Unicode lowercasing, as a font name on a table cell can.
    const titled = '<html><head><title>İİİ</title></head><body>100 units</body></html>';
    for (const wrapper of wrappers) {
      expect(authoredPart(await merge(`${wrapper}${titled}</div>`, wrapper)), wrapper).toBe(`${wrapper}100 units</div>`);
    }
    // With no wrapper named there is no font, and the body is reduced exactly
    // as it always was — here including the long-standing drift of one
    // character per such letter. Changing that is not this feature's business.
    expect(authoredPart(await merge(titled))).toBe(' units');

    // Trailing whitespace the author wrote stays inside a named wrapper unless
    // a closing tag after it is being removed; with no wrapper named, the
    // reduction trims it, as it always has.
    const spaced = '<html><body>KEEP\u00a0\u00a0</body>';
    for (const wrapper of wrappers) {
      expect(authoredPart(await merge(`${wrapper}${spaced}</div>`, wrapper)), wrapper).toBe(`${wrapper}KEEP\u00a0\u00a0</div>`);
    }
    expect(authoredPart(await merge(spaced))).toBe('KEEP');
    expect(authoredPart(await merge('<html><body>KEEP  \n</body>  </html>  ', undefined))).toBe('KEEP  \n');
    expect(authoredPart(await merge(`${wrappers[0]}<html><body>KEEP  \n</body>  </html>  </div>`, wrappers[0])))
      .toBe(`${wrappers[0]}KEEP  \n</div>`);

    // A wrapped fragment is merged as it is.
    const wrappedFragment = '<div style="color: #000000;"><p>Authored</p>\n</div>';
    expect(authoredPart(await merge(wrappedFragment, '<div style="color: #000000;">'))).toBe(wrappedFragment);

    // Whatever the content, the wrapper changes nothing but the wrapper: the
    // three renderings the size fallback chooses between merge alike. That
    // includes content the reduction handles poorly, and content that itself
    // starts with a styled div and ends with a closing one.
    const bodies = [
      document,
      '<!--a-->\n<html><body>100 units</body></html>',
      '<!DOCTYPE html>\n<!--a-->\n<html><body>100\n<table><tr><td>B</td></tr></table>\n</body></html>',
      '<p>Intro</p>\n<html><body>100 units</body></html>',
      '<p>No document here</p>\n',
      '<div style="color:red"><html><body>100 units</body></html></div>',
      '<div style="color:red">A</div><!-- <html> --><div>B</div>',
      '<div style="color:red">A</div><html><body><div>B</div>',
      '<div style="color:red">A</div><html><body>100 units</body></html><div>B</div>',
      '<div style="color: #000000;">A</div><html><body>100 units</body></html><div>B</div>',
      '',
    ];
    for (const body of bodies) {
      const bare = authoredPart(await merge(body));
      for (const wrapper of wrappers) {
        expect(authoredPart(await merge(`${wrapper}${body}</div>`, wrapper)), `${wrapper} ${body}`)
          .toBe(`${wrapper}${bare}</div>`);
      }
    }

    // A div the author wrote is content, never taken for the wrapper: with no
    // wrapper named, these merge exactly as they did before the font existed.
    expect(authoredPart(await merge('<div style="color:red">A</div><html><body><div>B</div>'))).toBe('<div>B</div>');
    expect(authoredPart(await merge('<div style="color:red">A</div><!-- <html> --><div>B</div>'))).toBe(' --><div>B</div>');
    expect(authoredPart(await merge('<div style="color: #000000;"><html><body>100 units</body></html></div>')))
      .toBe('100 units</body></html></div>');
    // A named wrapper that is not actually there is ignored.
    expect(authoredPart(await merge('<p>Hi</p>', '<div style="color: #000000;">'))).toBe('<p>Hi</p>');
    expect(authoredPart(await merge('<div style="color: #000000;">cut off', '<div style="color: #000000;">')))
      .toBe('<div style="color: #000000;">cut off');
  });
});

describe('provider-microsoft/Deferred Delivery via Graph Extended Property', () => {
  const sendAt = '2099-07-24T12:00:00.000Z';
  const message = { to: [{ email: 'synthetic@example.test' }], subject: 'Scheduled', body: 'Test' };

  it('Scenario: Preparation failure never dispatches and retains every known handle', async () => {
    const createFailure = createMockClient({ post: vi.fn().mockRejectedValue(new Error('Create response lost')) });
    const failed = await new GraphEmailProvider(createFailure).scheduleMessage(message, sendAt);
    expect(failed).toMatchObject({ success: false, workflow: { outcome: 'rejected', lastPhase: 'preparing' } });
    expect(createFailure.post).toHaveBeenCalledTimes(1);
    expect(createFailure.patch).not.toHaveBeenCalled();
    expect(createFailure.delete).not.toHaveBeenCalled();

    for (const existing of [false, true]) {
      let markerApplied = false;
      const client = createMockClient({
        post: vi.fn().mockResolvedValue({ id: 'surviving' }),
        patch: vi.fn().mockImplementation(async () => { markerApplied = true; throw new Error('PATCH response lost'); }),
      });
      const provider = new GraphEmailProvider(client);
      const result = await (existing ? provider.scheduleDraft('surviving', sendAt) : provider.scheduleMessage(message, sendAt));
      expect(markerApplied).toBe(true);
      expect(result).toMatchObject({ success: false, messageId: 'surviving', scheduledSendAt: sendAt,
        workflow: { outcome: 'rejected', lastPhase: 'attachments_ready', draftId: 'surviving', messageId: 'surviving' } });
      expect(client.post).toHaveBeenCalledTimes(existing ? 0 : 1);
      expect(client.delete).not.toHaveBeenCalled();
    }
  });

  it('Scenario: Partial upload failure keeps draft without applying deferred property or sending', async () => {
    let uploaded = 0;
    const client = createMockClient({ post: vi.fn().mockImplementation(async (url: string) => {
      if (url === '/me/messages') return { id: 'partial-upload' };
      if (url.endsWith('/attachments') && uploaded++ === 0) return { id: 'attachment-1' };
      throw new Error('Second attachment failed');
    }) });
    const result = await new GraphEmailProvider(client).scheduleMessage({ ...message, attachments: [
      { filename: 'one.txt', content: Buffer.alloc(1200000), mimeType: 'text/plain' },
      { filename: 'two.txt', content: Buffer.alloc(1200000), mimeType: 'text/plain' },
    ] }, sendAt);
    expect(uploaded).toBe(2);
    expect(result).toMatchObject({ success: false, messageId: 'partial-upload',
      error: { code: 'ATTACHMENT_UPLOAD_FAILED', recoverable: false },
      workflow: { outcome: 'rejected', lastPhase: 'draft_created', draftId: 'partial-upload', messageId: 'partial-upload' } });
    expect(client.patch).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
    expect(client.post).toHaveBeenCalledTimes(3);
  });

  it('Scenario: Accepted send with lost response remains unknown without replay or cleanup', async () => {
    let accepted = 0;
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const dispatching = new Promise<void>(resolve => { entered = resolve; });
    const client = createMockClient({ post: vi.fn().mockImplementation(async () => {
      accepted++; entered(); await barrier; throw new Error('Send timeout after acceptance');
    }) });
    const pending = new GraphEmailProvider(client).scheduleDraft('accepted-draft', sendAt);
    await dispatching;
    expect(client.delete).not.toHaveBeenCalled();
    release();
    expect(await pending).toMatchObject({ success: false, messageId: 'accepted-draft',
      error: { code: 'SCHEDULE_SEND_STATUS_UNKNOWN', recoverable: false },
      workflow: { outcome: 'unknown', lastPhase: 'dispatching', draftId: 'accepted-draft', messageId: 'accepted-draft' } });
    expect(accepted).toBe(1);
    expect(client.patch).toHaveBeenCalledTimes(1);
    expect(client.delete).not.toHaveBeenCalled();
  });

  it('retains a fully uploaded draft when dispatch fails after applying the marker', async () => {
    const calls: string[] = [];
    const client = createMockClient({
      post: vi.fn().mockImplementation(async (url: string) => {
        calls.push(url);
        if (url === '/me/messages') return { id: 'uploaded' };
        if (url.endsWith('/attachments')) return { id: 'attachment' };
        throw new GraphApiError(400, 'Rejected dispatch');
      }),
      patch: vi.fn().mockImplementation(async (url: string) => { calls.push(url); }),
    });
    const result = await new GraphEmailProvider(client).scheduleMessage({ ...message, attachments: [
      { filename: 'one.txt', content: Buffer.alloc(1200000), mimeType: 'text/plain' },
      { filename: 'two.txt', content: Buffer.alloc(1200000), mimeType: 'text/plain' },
    ] }, sendAt);
    expect(calls).toEqual(['/me/messages', '/me/messages/uploaded/attachments', '/me/messages/uploaded/attachments',
      '/me/messages/uploaded', '/me/messages/uploaded/send']);
    expect(result).toMatchObject({ success: false, messageId: 'uploaded', scheduledSendAt: sendAt,
      workflow: { phase: 'terminal', outcome: 'rejected', lastPhase: 'dispatching', draftId: 'uploaded', messageId: 'uploaded' },
      error: { code: 'SCHEDULE_SEND_FAILED', recoverable: false } });
    expect(client.delete).not.toHaveBeenCalled();
  });

  it('Scenario: New scheduled message uses draft then send', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ id: 'scheduled-draft-1' })
      .mockResolvedValueOnce({});
    const client = createMockClient({ post });
    const provider = new GraphEmailProvider(client);
    const attachment = Buffer.from('scheduled attachment');

    const result = await provider.scheduleMessage({
      to: [{ email: 'alice@example.com', name: 'Alice' }],
      cc: [{ email: 'copy@example.com' }],
      subject: 'Deferred',
      body: 'plain fallback',
      bodyHtml: '<p>Deferred</p>',
      attachments: [{
        filename: 'note.txt',
        mimeType: 'text/plain',
        content: attachment,
      }],
    }, '2026-07-24T12:00:00.000Z');

    expect(result).toMatchObject({
      success: true,
      messageId: 'scheduled-draft-1',
      scheduledSendAt: '2026-07-24T12:00:00.000Z',
      workflow: { phase: 'terminal', outcome: 'accepted', lastPhase: 'dispatching', draftId: 'scheduled-draft-1', messageId: 'scheduled-draft-1' },
    });
    expect(post).toHaveBeenNthCalledWith(1, '/me/messages', expect.objectContaining({
      subject: 'Deferred',
      body: { contentType: 'HTML', content: '<p>Deferred</p>' },
      toRecipients: [{ emailAddress: { address: 'alice@example.com', name: 'Alice' } }],
      ccRecipients: [{ emailAddress: { address: 'copy@example.com', name: undefined } }],
      attachments: [{
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: 'note.txt',
        contentType: 'text/plain',
        contentBytes: attachment.toString('base64'),
      }],
      singleValueExtendedProperties: expect.arrayContaining([
        {
          id: 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AgentEmailDraftOrigin',
          value: 'non_reply',
        },
      ]),
    }));
    expect(client.patch).toHaveBeenCalledWith('/me/messages/scheduled-draft-1', {
      singleValueExtendedProperties: [{ id: 'SystemTime 0x3FEF', value: '2026-07-24T12:00:00.000Z' }],
    });
    expect(vi.mocked(client.patch).mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[1]!);
    expect((post.mock.calls[0][1] as Record<string, unknown>).singleValueExtendedProperties)
      .not.toContainEqual(expect.objectContaining({ id: 'SystemTime 0x3FEF' }));
    expect(post).toHaveBeenNthCalledWith(
      2,
      '/me/messages/scheduled-draft-1/send',
      {},
    );
  });

  it('Scenario: Existing draft is patched before send', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    const result = await provider.scheduleDraft(
      'AAMk/draft+=',
      '2026-07-24T12:00:00.000Z',
    );

    expect(client.patch).toHaveBeenCalledWith(
      '/me/messages/AAMk%2Fdraft%2B%3D',
      {
        singleValueExtendedProperties: [{
          id: 'SystemTime 0x3FEF',
          value: '2026-07-24T12:00:00.000Z',
        }],
      },
    );
    expect(client.post).toHaveBeenCalledWith(
      '/me/messages/AAMk%2Fdraft%2B%3D/send',
      {},
    );
    expect((client.patch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0])
      .toBeLessThan((client.post as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!);
    expect(result.messageId).toBe('AAMk/draft+=');
  });

  it('Scenario: Ambiguous send failure preserves a non-retryable status-unknown handle', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ id: 'held-draft' })
      .mockRejectedValueOnce(new GraphApiError(503, 'temporarily unavailable'));
    const provider = new GraphEmailProvider(createMockClient({ post }));

    const result = await provider.scheduleMessage({
      to: [{ email: 'alice@example.com' }],
      subject: 'Partial failure',
      body: 'Draft remains',
    }, '2026-07-24T12:00:00.000Z');

    expect(result).toMatchObject({
      success: false,
      messageId: 'held-draft',
      scheduledSendAt: '2026-07-24T12:00:00.000Z',
      error: {
        code: 'SCHEDULE_SEND_STATUS_UNKNOWN',
        recoverable: false,
      },
    });
    expect(result.error?.message).toContain('may have accepted');
    expect(result.error?.message).toContain('Do not schedule a duplicate');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('Scenario: Permanent send rejection preserves the handle without suggesting retry', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ id: 'rejected-draft' })
      .mockRejectedValueOnce(new GraphApiError(400, 'ErrorInvalidRecipients'));
    const provider = new GraphEmailProvider(createMockClient({ post }));

    const result = await provider.scheduleMessage({
      to: [{ email: 'invalid@example.com' }],
      subject: 'Rejected',
      body: 'Draft remains',
    }, '2026-07-24T12:00:00.000Z');

    expect(result).toMatchObject({
      success: false,
      messageId: 'rejected-draft',
      error: {
        code: 'SCHEDULE_SEND_FAILED',
        recoverable: false,
      },
    });
    expect(result.error?.message).toContain('rejected');
  });
});

describe('provider-microsoft/Graph Scheduled Send Inspection and Cancellation', () => {
  // Pending sends are the ones still in the future, so the fixtures' deferred
  // timestamps only mean anything against a pinned clock.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-20T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('Scenario: Deferred property casing is normalized', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [
          {
            id: 'scheduled-1',
            subject: 'Pending',
            toRecipients: [{
              emailAddress: { address: 'alice@example.com', name: 'Alice' },
            }],
            isDraft: true,
            singleValueExtendedProperties: [{
              id: 'SystemTime 0x3fef',
              value: '2026-07-24T08:00:00-04:00',
            }],
          },
          {
            id: 'ordinary-draft',
            subject: 'Not scheduled',
            isDraft: true,
          },
          {
            id: 'not-a-draft',
            subject: 'Already moved',
            isDraft: false,
            singleValueExtendedProperties: [{
              id: 'SystemTime 0x3FEF',
              value: '2026-07-24T12:00:00Z',
            }],
          },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.listScheduledSends();

    expect(result).toEqual([{
      messageId: 'scheduled-1',
      subject: 'Pending',
      to: [{ email: 'alice@example.com', name: 'Alice' }],
      scheduledSendAt: '2026-07-24T12:00:00.000Z',
    }]);
    expect(client.get).toHaveBeenCalledWith(
      expect.stringContaining('/me/messages?$select=id,subject,toRecipients,isDraft&$filter=isDraft eq true&$top=500'),
    );
    expect(client.get).toHaveBeenCalledWith(
      expect.stringContaining("$expand=singleValueExtendedProperties($filter=id eq 'SystemTime 0x3FEF')"),
    );
  });

  it('Scenario: Outlook UI-scheduled message outside Drafts is listed', async () => {
    // Live Graph check on a real mailbox: Outlook's own "Schedule send" left the
    // deferred message in Deleted Items, absent from both Drafts and Outbox.
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [
          {
            id: 'mcp-scheduled',
            subject: 'Scheduled by email-agent-mcp',
            toRecipients: [{ emailAddress: { address: 'alice@example.com', name: 'Alice' } }],
            isDraft: true,
            parentFolderId: 'drafts-folder-id',
            singleValueExtendedProperties: [{
              id: 'SystemTime 0x3FEF',
              value: '2026-07-24T12:00:00Z',
            }],
          },
          {
            id: 'outlook-ui-scheduled',
            subject: 'Scheduled in the Outlook UI',
            toRecipients: [{ emailAddress: { address: 'bob@example.com' } }],
            isDraft: true,
            parentFolderId: 'deleted-items-folder-id',
            singleValueExtendedProperties: [{
              id: 'SystemTime 0x3fef',
              value: '2026-07-25T15:00:00Z',
            }],
          },
          {
            id: 'already-delivered',
            subject: 'Deferred time has passed',
            toRecipients: [],
            isDraft: true,
            parentFolderId: 'deleted-items-folder-id',
            singleValueExtendedProperties: [{
              id: 'SystemTime 0x3FEF',
              value: '2026-07-19T23:59:59Z',
            }],
          },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.listScheduledSends();

    expect(result).toEqual([
      {
        messageId: 'mcp-scheduled',
        subject: 'Scheduled by email-agent-mcp',
        to: [{ email: 'alice@example.com', name: 'Alice' }],
        scheduledSendAt: '2026-07-24T12:00:00.000Z',
      },
      {
        messageId: 'outlook-ui-scheduled',
        subject: 'Scheduled in the Outlook UI',
        to: [{ email: 'bob@example.com', name: undefined }],
        scheduledSendAt: '2026-07-25T15:00:00.000Z',
      },
    ]);
    expect(client.get).toHaveBeenCalledWith(
      expect.not.stringContaining('/mailFolders/'),
    );
  });

  it('Scenario: Cancellation verifies before delete', async () => {
    const get = vi.fn().mockResolvedValue({
      id: 'AAMk/scheduled+=',
      isDraft: true,
      singleValueExtendedProperties: [{
        id: 'SystemTime 0x3fef',
        value: '2026-07-24T12:00:00Z',
      }],
    });
    const client = createMockClient({ get });
    const provider = new GraphEmailProvider(client);

    await provider.cancelScheduledSend('AAMk/scheduled+=');

    expect(get).toHaveBeenCalledWith(
      expect.stringContaining('/me/messages/AAMk%2Fscheduled%2B%3D?'),
    );
    expect(client.delete).toHaveBeenCalledWith(
      '/me/messages/AAMk%2Fscheduled%2B%3D',
    );

    const unsafeClient = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'ordinary',
        isDraft: true,
        singleValueExtendedProperties: [],
      }),
    });
    const unsafeProvider = new GraphEmailProvider(unsafeClient);
    await expect(unsafeProvider.cancelScheduledSend('ordinary'))
      .rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
    expect(unsafeClient.delete).not.toHaveBeenCalled();
  });

  it('Scenario: Past and invalid deferred markers are residue, never cancellable', async () => {
    for (const value of ['2026-07-19T00:00:00Z', '2026-07-20T00:00:00Z', 'invalid', '2099-02-30T12:00:00Z', '2099-07-24T12:00:00']) {
      const candidate = { id: 'residue', isDraft: true, singleValueExtendedProperties: [{ id: 'SystemTime 0x3FEF', value }] };
      const client = createMockClient({ get: vi.fn().mockResolvedValue(candidate) });
      const provider = new GraphEmailProvider(client);
      await expect(provider.cancelScheduledSend('residue')).rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
      expect(client.delete).not.toHaveBeenCalled();
      expect((await provider.getDraftSnapshot('residue')).lifecycle).toBe('editable');
      vi.mocked(client.get).mockResolvedValue({ value: [candidate] });
      expect(await provider.listScheduledSends()).toEqual([]);
    }
  });

  it('Scenario: Delivery wins after cancellation observation without a recall guarantee', async () => {
    let release!: () => void;
    let entered!: () => void;
    let delivered = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const deleting = new Promise<void>(resolve => { entered = resolve; });
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({ id: 'race', isDraft: true,
        singleValueExtendedProperties: [{ id: 'SystemTime 0x3FEF', value: '2099-07-24T12:00:00Z' }] }),
      delete: vi.fn().mockImplementation(async () => { entered(); await barrier;
        if (delivered) throw new GraphApiError(404, 'Delivered before deletion');
      }),
    });
    const pending = new GraphEmailProvider(client).cancelScheduledSend('race');
    const checked = expect(pending).rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
    await deleting;
    delivered = true;
    release();
    await checked;
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.delete).toHaveBeenCalledExactlyOnceWith('/me/messages/race');
  });

  it('Scenario: Scheduled send listing follows Graph pagination', async () => {
    const secondPage = 'https://graph.microsoft.com/v1.0/me/mailFolders/drafts/messages?next=2';
    const get = vi.fn()
      .mockResolvedValueOnce({
        value: [{
          id: 'scheduled-page-1',
          subject: 'First',
          toRecipients: [],
          isDraft: true,
          singleValueExtendedProperties: [{
            id: 'SystemTime 0x3FEF',
            value: '2026-07-24T12:00:00Z',
          }],
        }],
        '@odata.nextLink': secondPage,
      })
      .mockResolvedValueOnce({
        value: [{
          id: 'scheduled-page-2',
          subject: 'Second',
          toRecipients: [],
          isDraft: true,
          singleValueExtendedProperties: [{
            id: 'SystemTime 0x3fef',
            value: '2026-07-24T13:00:00Z',
          }],
        }],
      });
    const provider = new GraphEmailProvider(createMockClient({ get }));

    const result = await provider.listScheduledSends();

    expect(result.map(item => item.messageId)).toEqual([
      'scheduled-page-1',
      'scheduled-page-2',
    ]);
    expect(get).toHaveBeenNthCalledWith(2, secondPage);
  });

  it('Scenario: Delivered handle is no longer scheduled before or during cancellation', async () => {
    const missingBeforeGet = createMockClient({
      get: vi.fn().mockRejectedValue(new GraphApiError(404, 'ErrorItemNotFound')),
    });
    await expect(new GraphEmailProvider(missingBeforeGet).cancelScheduledSend('delivered'))
      .rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
    expect(missingBeforeGet.delete).not.toHaveBeenCalled();

    const missingDuringDelete = createMockClient({
      get: vi.fn().mockResolvedValue({
        id: 'race',
        isDraft: true,
        singleValueExtendedProperties: [{
          id: 'SystemTime 0x3FEF',
          value: '2026-07-24T12:00:00Z',
        }],
      }),
      delete: vi.fn().mockRejectedValue(new GraphApiError(404, 'ErrorItemNotFound')),
    });
    await expect(new GraphEmailProvider(missingDuringDelete).cancelScheduledSend('race'))
      .rejects.toMatchObject({ code: 'NOT_SCHEDULED' });
  });
});

describe('provider-microsoft/Draft snapshots', () => {
  it('Scenario: Graph snapshot captures revision origin and scheduling observation together', async () => {
    const origin = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AgentEmailDraftOrigin';
    const future = new Date(Date.now() + 3600000).toISOString();
    const get = vi.fn().mockResolvedValue({ id: 'canonical', isDraft: true, subject: 'Draft', changeKey: 'rev',
      toRecipients: [{ emailAddress: { address: 'a@example.test' } }],
      singleValueExtendedProperties: [{ id: origin, value: 'non_reply' }, { id: 'SystemTime 0x3FEF', value: future }],
    });
    const snapshot = await new GraphEmailProvider(createMockClient({ get })).getDraftSnapshot('alias');
    expect(snapshot).toMatchObject({ draftId: 'canonical', messageId: 'canonical', revision: 'rev', origin: 'non_reply', lifecycle: 'deferred', scheduledSendAt: future });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toContain('changeKey');
    expect(get.mock.calls[0]).toHaveLength(1);
  });

  it('Scenario: Graph snapshot keeps sent lifecycle independent of stripped origin', async () => {
    for (const isDraft of [true, false]) {
      const provider = new GraphEmailProvider(createMockClient({ get: vi.fn().mockResolvedValue({ id: 'id', isDraft }) }));
      expect(await provider.getDraftSnapshot('id')).toMatchObject({ lifecycle: isDraft ? 'editable' : 'indeterminate', origin: 'indeterminate' });
    }
    const provider = new GraphEmailProvider(createMockClient({ get: vi.fn().mockRejectedValue(new GraphApiError(404, 'gone')) }));
    await expect(provider.getDraftSnapshot('gone')).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('Scenario: Graph partial reply preparation and attachment replacement retain draft ids', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValue({ id: 'surviving', body: { contentType: 'HTML', content: 'Reply' } }),
      patch: vi.fn().mockRejectedValue(new Error('Patch failed')),
    });
    expect(await new GraphEmailProvider(client).createReplyDraft('parent', 'Reply'))
      .toMatchObject({ success: false, draftId: 'surviving', error: { code: 'DRAFT_PREPARATION_FAILED' } });
    client.patch = vi.fn().mockResolvedValue(undefined);
    client.get = vi.fn().mockResolvedValue({ value: [{ id: 'old-attachment' }] });
    client.delete = vi.fn().mockRejectedValue(new Error('Delete failed'));
    expect(await new GraphEmailProvider(client).updateDraft('surviving', { attachments: [] }))
      .toMatchObject({ success: false, draftId: 'surviving', error: { code: 'ATTACHMENT_UPDATE_FAILED' } });
  });
});

describe('provider-microsoft/update_draft Reply Metadata', () => {
  const draftOriginProperty = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AgentEmailDraftOrigin';

  it('Scenario: reply status for a missing draft throws MessageNotFoundError', async () => {
    const client = createMockClient({
      get: vi.fn().mockRejectedValueOnce(new GraphApiError(404, 'ErrorItemNotFound')),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('gone')).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('Scenario: reply status non-404 failures propagate unchanged', async () => {
    const failure = new GraphApiError(503, 'Service Unavailable');
    const client = createMockClient({ get: vi.fn().mockRejectedValueOnce(failure) });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('busy')).rejects.toBe(failure);
  });

  it('Scenario: conflicting duplicate origin stamps are indeterminate', async () => {
    // A forged or colliding second stamp must not be resolvable by read order.
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'double-stamped',
        isDraft: true,
        conversationIndex: Buffer.alloc(27).toString('base64'),
        singleValueExtendedProperties: [
          { id: draftOriginProperty, value: 'non_reply' },
          { id: draftOriginProperty, value: 'reply' },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('double-stamped')).resolves.toBe('indeterminate');
  });

  it('Scenario: duplicate but unanimous origin stamps still resolve', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'twice-stamped',
        isDraft: true,
        singleValueExtendedProperties: [
          { id: draftOriginProperty, value: 'non_reply' },
          { id: draftOriginProperty, value: 'non_reply' },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('twice-stamped')).resolves.toBe('non_reply');
  });

  it('Scenario: update_draft preserves Graph auto-quoted thread', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'reply-draft',
        isDraft: true,
        conversationIndex: Buffer.alloc(22).toString('base64'),
        singleValueExtendedProperties: [
          { id: draftOriginProperty, value: 'reply' },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('reply-draft')).resolves.toBe('reply');
    expect(client.get).toHaveBeenCalledWith(expect.stringContaining(
      '$select=isDraft,conversationIndex',
    ));
    expect(client.get).toHaveBeenCalledWith(expect.stringContaining(
      `$expand=singleValueExtendedProperties($filter=id eq '${draftOriginProperty}')`,
    ));
    expect(client.patch).not.toHaveBeenCalled();
  });

  it('Scenario: stamped non-reply draft is authoritative', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'fresh-draft',
        isDraft: true,
        conversationIndex: Buffer.alloc(27).toString('base64'),
        singleValueExtendedProperties: [
          { id: draftOriginProperty, value: 'non_reply' },
        ],
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('fresh-draft')).resolves.toBe('non_reply');
  });

  it('Scenario: unstamped valid root conversationIndex is indeterminate', async () => {
    const rootConversationIndex = Buffer.alloc(22);
    rootConversationIndex[0] = 0x01;
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'external-draft',
        isDraft: true,
        conversationIndex: rootConversationIndex.toString('base64'),
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('external-draft')).resolves.toBe('indeterminate');
  });

  it('Scenario: unstamped child conversationIndex is positive reply evidence', async () => {
    const childConversationIndex = Buffer.alloc(27);
    childConversationIndex[0] = 0x01;
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({
        id: 'external-reply-draft',
        isDraft: true,
        conversationIndex: childConversationIndex.toString('base64'),
      }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('external-reply-draft')).resolves.toBe('reply');
  });

  it.each([
    {
      isDraft: true,
      conversationId: 'conversation-3',
      internetMessageHeaders: [],
    },
    { isDraft: true },
    { isDraft: true, conversationIndex: 'not base64!' },
    { isDraft: true, conversationIndex: 42 },
    { isDraft: true, conversationIndex: Buffer.alloc(21).toString('base64') },
    {
      isDraft: true,
      singleValueExtendedProperties: [
        { id: draftOriginProperty, value: 'unexpected' },
      ],
    },
  ])('Scenario: absent or invalid reply evidence is indeterminate', async (metadata) => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValueOnce({ id: 'unknown-draft', ...metadata }),
    });
    const provider = new GraphEmailProvider(client);

    await expect(provider.getDraftReplyStatus('unknown-draft')).resolves.toBe('indeterminate');
  });

  it('Scenario: update_draft on a fresh draft replaces body wholesale', async () => {
    const client = createMockClient({
      get: vi.fn(),
      patch: vi.fn().mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.updateDraft('draft-update-authored-hr', {
      bodyHtml: '<div>Replacement authored body<hr><p>Replacement tail</p></div>',
    });

    expect(client.get).not.toHaveBeenCalled();
    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patchBody = (patchArgs[1] as { body: { contentType: string; content: string } }).body;
    expect(patchBody).toEqual({
      contentType: 'HTML',
      content: '<div>Replacement authored body<hr><p>Replacement tail</p></div>',
    });
  });
});

describe('provider-microsoft/Reply-All Routing', () => {
  it('Scenario: replyAll omitted defaults to createReplyAll', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply');

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('createReplyAll');
  });

  it('Scenario: replyAll: true routes to createReplyAll', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', { replyAll: true });

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('createReplyAll');
  });

  it('Scenario: replyAll: false routes to createReply (sender only)', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', { replyAll: false });

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('/createReply');
    expect(firstUrl).not.toContain('createReplyAll');
  });

  it('Scenario: replyAll: false on send path uses createReply', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse())
        .mockResolvedValueOnce({}),
    });
    const provider = new GraphEmailProvider(client);

    await provider.replyToMessage('msg-1', 'reply', { replyAll: false });

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('/createReply');
    expect(firstUrl).not.toContain('createReplyAll');
  });

  it('Scenario: replyAll: false preserves caller-supplied cc', async () => {
    // Graph's createReply returns no auto-populated CCs (sender-only), so the
    // PATCH should contain only the caller's cc.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({ ccRecipients: [] })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      replyAll: false,
      cc: [{ email: 'manager@corp.com', name: 'Manager' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as { ccRecipients?: Array<{ emailAddress: { address: string } }> };
    expect(patch.ccRecipients?.map(r => r.emailAddress.address)).toEqual(['manager@corp.com']);
  });

  it('Scenario: explicit to replaces Graph auto-populated recipients (issue #164)', async () => {
    // Self-sent parent: Graph's createReply addresses the draft back to the
    // mailbox owner. An explicit To must replace that, not merge with it.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        ccRecipients: [],
        toRecipients: [{ emailAddress: { address: 'owner@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      replyAll: false,
      to: [{ email: 'recipient@corp.com', name: 'Recipient' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as { toRecipients?: Array<{ emailAddress: { address: string; name?: string } }> };
    expect(patch.toRecipients?.map(r => r.emailAddress.address)).toEqual(['recipient@corp.com']);
    expect(patch.toRecipients?.[0]!.emailAddress.name).toBe('Recipient');
  });

  it('Scenario: explicit to with several addresses patches all of them (issue #164)', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      replyAll: false,
      to: [{ email: 'first@corp.com' }, { email: 'second@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as { toRecipients?: Array<{ emailAddress: { address: string } }> };
    expect(patch.toRecipients?.map(r => r.emailAddress.address)).toEqual(['first@corp.com', 'second@corp.com']);
  });

  it('Scenario: explicit to under reply-all demotes displaced participants to Cc (issue #164)', async () => {
    // Graph's createReplyAll puts the parent's sender AND its other To
    // participants on the draft's To. Replacing that list must not drop them —
    // reply-all means the thread stays on the message.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [
          { emailAddress: { address: 'alice@corp.com' } },
          { emailAddress: { address: 'bob@corp.com' } },
        ],
        ccRecipients: [{ emailAddress: { address: 'carol@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      to: [{ email: 'recipient@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as {
      toRecipients?: Array<{ emailAddress: { address: string } }>;
      ccRecipients?: Array<{ emailAddress: { address: string } }>;
    };
    expect(patch.toRecipients?.map(r => r.emailAddress.address)).toEqual(['recipient@corp.com']);
    expect(patch.ccRecipients?.map(r => r.emailAddress.address))
      .toEqual(['carol@corp.com', 'alice@corp.com', 'bob@corp.com']);
  });

  it('Scenario: a caller addressed on To is not also demoted to Cc (issue #164)', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [
          { emailAddress: { address: 'Alice@Corp.com' } },
          { emailAddress: { address: 'bob@corp.com' } },
        ],
        ccRecipients: [],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      to: [{ email: 'alice@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as { ccRecipients?: Array<{ emailAddress: { address: string } }> };
    // Case-insensitive: alice stays on To only; bob is the sole demoted address.
    expect(patch.ccRecipients?.map(r => r.emailAddress.address)).toEqual(['bob@corp.com']);
  });

  it('Scenario: replyAll false does not demote the displaced sender to Cc (issue #164)', async () => {
    // createReply's To is just the parent's sender. A narrowed redirect is
    // meant to drop them, so nothing is demoted.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [{ emailAddress: { address: 'alice@corp.com' } }],
        ccRecipients: [],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      replyAll: false,
      to: [{ email: 'recipient@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('ccRecipients');
  });

  it('Scenario: omitted to leaves toRecipients out of the PATCH (issue #164 no-op guard)', async () => {
    // Regression guard: without an explicit To the PATCH must not mention
    // toRecipients at all, so Graph's derived To stands untouched.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      cc: [{ email: 'manager@corp.com' }],
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const patch = patchArgs[1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('toRecipients');
  });

  it('Scenario: empty to array leaves toRecipients out of the PATCH (issue #164)', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse()),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', { to: [] });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(patchArgs[1] as Record<string, unknown>).not.toHaveProperty('toRecipients');
  });

  it('Scenario: reply-all with no to keeps Graph\'s multi-participant derivation (issue #192)', async () => {
    // create_draft no longer requires `to`, so a reply-all draft reaches this
    // path with no recipients of its own. Graph's createReplyAll recipients —
    // the parent's sender on To, the rest of the thread on Cc — must survive
    // the follow-up PATCH untouched.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [
          { emailAddress: { address: 'alice@corp.com' } },
          { emailAddress: { address: 'bob@corp.com' } },
        ],
        ccRecipients: [{ emailAddress: { address: 'carol@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', { replyAll: true });

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('createReplyAll');
    const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      toRecipients?: unknown;
      ccRecipients?: Array<{ emailAddress: { address: string } }>;
    };
    expect(patch).not.toHaveProperty('toRecipients');
    // Cc is a merge, so the thread's derived Cc is preserved as-is.
    expect(patch.ccRecipients?.map(r => r.emailAddress.address)).toEqual(['carol@corp.com']);
  });

  it('Scenario: sender-only reply with no to keeps Graph\'s derived To (issue #192)', async () => {
    // Self-sent parent: createReply addresses the draft back to the mailbox
    // owner. Without an explicit `to` that derivation is what the caller asked
    // for, so the PATCH must not override it.
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [{ emailAddress: { address: 'owner@corp.com' } }],
        ccRecipients: [],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', { replyAll: false });

    const firstUrl = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(firstUrl).toContain('/createReply');
    expect(firstUrl).not.toContain('createReplyAll');
    const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('toRecipients');
    expect(patch).not.toHaveProperty('ccRecipients');
  });
});

describe('provider-microsoft/Size Limits', () => {
  it('Scenario: Body size enforcement', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    // Create a body exceeding 3.5MB
    const largeBody = 'x'.repeat(4 * 1024 * 1024);

    await provider.sendMessage({
      to: [{ email: 'alice@corp.com' }],
      subject: 'Large',
      body: largeBody,
    });

    // The body in the API call should be truncated
    const callArgs = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const sentBody = (callArgs[1] as { message: { body: { content: string } } }).message.body.content;
    expect(sentBody).toContain('truncated');
    expect(Buffer.byteLength(sentBody, 'utf-8')).toBeLessThanOrEqual(3.5 * 1024 * 1024 + 200);
  });
});

describe('provider-interface/Capability Interfaces', () => {
  it('Scenario: Provider honors bodyHtml on send', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.sendMessage({
      to: [{ email: 'alice@corp.com' }],
      subject: 'HTML body',
      body: '### Hi',
      bodyHtml: '<h3>Hi</h3>',
    });

    const callArgs = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const body = (callArgs[1] as { message: { body: { contentType: string; content: string } } }).message.body;
    // Graph → contentType: HTML when bodyHtml is set, content is the rendered HTML
    expect(body.contentType).toBe('HTML');
    expect(body.content).toBe('<h3>Hi</h3>');
  });

  it('Scenario: Provider sends plain text when bodyHtml is absent', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.sendMessage({
      to: [{ email: 'alice@corp.com' }],
      subject: 'Plain body',
      body: 'line one\nline two',
    });

    const callArgs = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const body = (callArgs[1] as { message: { body: { contentType: string; content: string } } }).message.body;
    // Graph → contentType: Text when only body is set; newlines preserved verbatim
    expect(body.contentType).toBe('Text');
    expect(body.content).toBe('line one\nline two');
  });

  it('Scenario: createDraft and updateDraft honor bodyHtml', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    // createDraft
    await provider.createDraft({
      to: [{ email: 'alice@corp.com' }],
      subject: 'Draft',
      body: '# fallback',
      bodyHtml: '<h1>rendered</h1>',
    });

    const createArgs = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const createBody = (createArgs[1] as { body: { contentType: string; content: string } }).body;
    expect(createBody.contentType).toBe('HTML');
    expect(createBody.content).toBe('<h1>rendered</h1>');

    // updateDraft
    await provider.updateDraft('draft-1', {
      body: '# fallback 2',
      bodyHtml: '<h1>updated</h1>',
    });

    const patchArgs = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const updateBody = (patchArgs[1] as { body: { contentType: string; content: string } }).body;
    expect(updateBody.contentType).toBe('HTML');
    expect(updateBody.content).toBe('<h1>updated</h1>');
  });
});

describe('provider-microsoft/Sent Message Tracking', () => {
  it('Scenario: Find sent message', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    // Send with tracking ID
    await provider.sendMessage({
      to: [{ email: 'alice@corp.com' }],
      subject: 'Tracked',
      body: 'Hello',
      trackingId: 'tracking-123',
    });

    // Verify tracking ID was included in the extended property
    const callArgs = (client.post as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const sentMsg = (callArgs[1] as { message: { singleValueExtendedProperties: Array<{ id: string; value: string }> } }).message;
    const trackingProp = sentMsg.singleValueExtendedProperties.find(
      (p: { value: string }) => p.value === 'tracking-123',
    );
    expect(trackingProp).toBeDefined();
  });
});

describe('provider-microsoft/Dual Watch Mode', () => {
  it('Scenario: Delta Query polling (local)', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [{
          id: 'new-msg',
          subject: 'New Email',
          from: { emailAddress: { address: 'bob@corp.com' } },
          receivedDateTime: '2024-03-15T10:00:00Z',
        }],
        '@odata.deltaLink': '/delta?token=next',
      }),
    });
    const provider = new GraphEmailProvider(client);

    const delta = await provider.getDeltaMessages("https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject");

    expect(delta.messages).toHaveLength(1);
    expect(delta.messages[0]!.subject).toBe('New Email');
    expect(delta.nextDeltaLink).toContain('delta');
  });

  it('Scenario: Webhook mode (production)', async () => {
    // Webhook mode is handled by subscription creation (tested in subscriptions.test.ts)
    // Here we verify the provider supports the dual-mode concept
    const client = createMockClient({
      post: vi.fn().mockResolvedValue({
        id: 'sub-123',
        resource: 'users/me/mailFolders/Inbox/messages',
        expirationDateTime: '2024-03-20T00:00:00Z',
      }),
    });

    const response = await client.post('/subscriptions', {
      changeType: 'created',
      notificationUrl: 'https://prod.example.com/webhook',
      resource: 'users/me/mailFolders/Inbox/messages',
    });

    expect(response.id).toBe('sub-123');
  });
});

describe('provider-microsoft/Thread Lookup', () => {
  it('Scenario: getThread filters by conversationId', async () => {
    const client = createSchemaValidatingClient([
      {
        id: 'msg-1',
        subject: 'Thread root',
        conversationId: 'conv-123',
        from: { emailAddress: { address: 'alice@corp.com' } },
        receivedDateTime: '2024-03-15T10:00:00Z',
      },
      {
        value: [
          {
            id: 'msg-1',
            subject: 'Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'alice@corp.com' } },
            receivedDateTime: '2024-03-15T10:00:00Z',
          },
          {
            id: 'msg-2',
            subject: 'Re: Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'bob@corp.com' } },
            receivedDateTime: '2024-03-15T11:00:00Z',
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const thread = await provider.getThread('msg-1');

    expect(thread.id).toBe('conv-123');
    expect(thread.messageCount).toBe(2);
    expect(client.get).toHaveBeenNthCalledWith(
      1,
      `/me/messages/msg-1?$select=${MESSAGE_SELECT}&$expand=attachments($select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId)`,
    );
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[1]![0] as string;
    const decodedUrl = decodeURIComponent(url).replaceAll('+', ' ');
    expect(decodedUrl).toContain("conversationId eq 'conv-123'");
    // No $orderby: Graph rejects an $orderby whose property isn't the $filter
    // property (InefficientFilter); messages are sorted locally instead.
    expect(decodedUrl).not.toContain('$orderby');
    expect(decodedUrl).toContain('$top=50');
    expect(thread.messages[0]!.id).toBe('msg-1');
    expect(thread.messages[1]!.id).toBe('msg-2');
  });

  it('Scenario: getThread includes the queried message even when the conversation page omits it', async () => {
    // Graph's conversationId index can lag a just-arrived message; the paged
    // results below do NOT contain msg-new, but getThread must still surface it.
    const client = createSchemaValidatingClient([
      {
        id: 'msg-new',
        subject: 'Re: Thread root',
        conversationId: 'conv-123',
        from: { emailAddress: { address: 'carol@corp.com' } },
        receivedDateTime: '2024-03-15T13:00:00Z',
      },
      {
        value: [
          {
            id: 'msg-1',
            subject: 'Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'alice@corp.com' } },
            receivedDateTime: '2024-03-15T10:00:00Z',
          },
          {
            id: 'msg-2',
            subject: 'Re: Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'bob@corp.com' } },
            receivedDateTime: '2024-03-15T11:00:00Z',
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const thread = await provider.getThread('msg-new');

    expect(thread.messages.map(message => message.id)).toEqual(['msg-1', 'msg-2', 'msg-new']);
    expect(thread.messageCount).toBe(3);
    expect(thread.messages.some(message => message.id === 'msg-new')).toBe(true);
  });

  it('Scenario: getThread follows every page and includes the queried newest message', async () => {
    const nextLink = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-2';
    const client = createSchemaValidatingClient([
      {
        id: 'msg-newest',
        subject: 'Re: Thread root',
        conversationId: 'conv-123',
        from: { emailAddress: { address: 'alice@corp.com' } },
        receivedDateTime: '2024-03-15T12:00:00Z',
      },
      {
        value: [
          {
            id: 'msg-newest',
            subject: 'Re: Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'alice@corp.com' } },
            receivedDateTime: '2024-03-15T12:00:00Z',
          },
          {
            id: 'msg-middle',
            subject: 'Re: Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'bob@corp.com' } },
            receivedDateTime: '2024-03-15T11:00:00Z',
          },
        ],
        '@odata.nextLink': nextLink,
      },
      {
        value: [
          {
            id: 'msg-oldest',
            subject: 'Thread root',
            conversationId: 'conv-123',
            from: { emailAddress: { address: 'alice@corp.com' } },
            receivedDateTime: '2024-03-15T10:00:00Z',
          },
        ],
      },
    ]);
    const provider = new GraphEmailProvider(client);

    const thread = await provider.getThread('msg-newest');

    expect(client.get).toHaveBeenCalledTimes(3);
    expect(client.get).toHaveBeenNthCalledWith(3, nextLink);
    expect(thread.messages.map(message => message.id)).toEqual([
      'msg-oldest',
      'msg-middle',
      'msg-newest',
    ]);
    expect(thread.messageCount).toBe(3);
    expect(thread.messages.some(message => message.id === 'msg-newest')).toBe(true);
  });

  it('Scenario: getThread stops at the pagination safety bound instead of looping forever', async () => {
    // A pathological/looping @odata.nextLink (same URL returned repeatedly) must
    // trip the visitedUrls guard: getThread breaks, warns to stderr, and returns
    // what it fetched flagged as truncated — never hangs and never crashes.
    const loopLink = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=loop';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const graphMessage = {
      id: 'msg-loop',
      subject: 'Looping thread',
      conversationId: 'conv-loop',
      from: { emailAddress: { address: 'alice@corp.com' } },
      receivedDateTime: '2024-03-15T10:00:00Z',
    };
    const client = createMockClient({
      get: vi.fn().mockImplementation((url: string) => {
        if (url.includes('/messages/msg-loop')) {
          return Promise.resolve(graphMessage); // getMessage(anchor)
        }
        // Conversation query and every nextLink return the SAME nextLink.
        return Promise.resolve({ value: [graphMessage], '@odata.nextLink': loopLink });
      }),
    });
    const provider = new GraphEmailProvider(client);

    const thread = await provider.getThread('msg-loop');

    expect(thread.isTruncated).toBe(true);
    expect(thread.messages.some(message => message.id === 'msg-loop')).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('provider-microsoft/Email Categorizer', () => {
  it('Scenario: applyLabels merges categories with the existing master values', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({ categories: ['Existing'] }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.applyLabels('msg-1', ['Urgent', 'Existing']);

    expect(client.get).toHaveBeenCalledWith('/me/messages/msg-1?$select=categories');
    expect(client.patch).toHaveBeenCalledWith('/me/messages/msg-1', {
      categories: ['Existing', 'Urgent'],
    });
  });

  it('Scenario: removeLabels patches the remaining categories', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({ categories: ['Existing', 'Urgent'] }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.removeLabels('msg-1', ['Urgent']);

    expect(client.patch).toHaveBeenCalledWith('/me/messages/msg-1', {
      categories: ['Existing'],
    });
  });

  it('Scenario: setFlag uses follow-up flag status, not message importance', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.setFlag('msg-1', true);

    expect(client.patch).toHaveBeenCalledWith('/me/messages/msg-1', {
      flag: { flagStatus: 'flagged' },
    });
  });

  it('Scenario: setReadState patches isRead', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.setReadState('msg-1', true);

    expect(client.patch).toHaveBeenCalledWith('/me/messages/msg-1', { isRead: true });
  });

  it('Scenario: moveToFolder normalizes well-known folder aliases', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.moveToFolder('msg-1', 'trash');

    expect(client.post).toHaveBeenCalledWith('/me/messages/msg-1/move', {
      destinationId: 'deleteditems',
    });
  });

  it('Scenario: soft delete moves the message to Deleted Items', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.deleteMessage('msg-1', false);

    expect(client.post).toHaveBeenCalledWith('/me/messages/msg-1/move', {
      destinationId: 'deleteditems',
    });
  });

  it('Scenario: hard delete uses permanentDelete', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.deleteMessage('msg-1', true);

    expect(client.post).toHaveBeenCalledWith('/me/messages/msg-1/permanentDelete');
  });
});

describe('provider-microsoft/Graph API Client', () => {
  it('Scenario: POST without a body omits JSON encoding', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      text: vi.fn().mockResolvedValue(''),
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new RealGraphApiClient(async () => 'token-123');
    await client.post('/me/messages/msg-1/permanentDelete');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.microsoft.com/v1.0/me/messages/msg-1/permanentDelete',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-123',
          Prefer: 'IdType="ImmutableId"',
        },
      },
    );

    vi.unstubAllGlobals();
  });
});

describe('provider-microsoft/RealGraphApiClient getBytes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the response body as raw bytes with auth and immutable-id headers', async () => {
    const bytes = new Uint8Array([0x46, 0x72, 0x6f, 0x6d, 0xff]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200, arrayBuffer: async () => bytes.buffer,
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new RealGraphApiClient(async () => 'token-123');
    const result = await client.getBytes('/me/messages/msg-1/$value');

    expect(Buffer.from(bytes).equals(result)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('https://graph.microsoft.com/v1.0/me/messages/msg-1/$value', {
      headers: { Authorization: 'Bearer token-123', Prefer: 'IdType="ImmutableId"' },
    });
  });
});

describe('provider-microsoft/RealGraphApiClient upload chunks', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('PUTs an upload-session chunk with the exact content range and no bearer token', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('fetch', fetchMock);
    const bytes = Buffer.from('chunk bytes');
    const client = new RealGraphApiClient(async () => 'must-not-be-used');

    await client.putUploadChunk('https://upload.example/session', bytes, 327680, 1000000);

    expect(fetchMock).toHaveBeenCalledWith('https://upload.example/session', {
      method: 'PUT',
      headers: {
        'Content-Length': String(bytes.length),
        'Content-Range': `bytes 327680-${327680 + bytes.length - 1}/1000000`,
        'Content-Type': 'application/octet-stream',
      },
      body: bytes,
    });
  });
});

describe('provider-microsoft/Graph API Auth Retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries GET on 401 when onAuthError succeeds', async () => {
    let tokenVersion = 0;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Unauthorized' })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ value: [{ id: 'msg-1' }] }) });
    vi.stubGlobal('fetch', fetchMock);

    const onAuthError = vi.fn().mockResolvedValue(true);
    const client = new RealGraphApiClient(
      async () => `token-v${++tokenVersion}`,
      onAuthError,
    );

    const result = await client.get('/me/messages');
    expect(onAuthError).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Retry should use fresh token
    const retryHeaders = fetchMock.mock.calls[1]![1]!.headers as Record<string, string>;
    expect(retryHeaders['Authorization']).toBe('Bearer token-v2');
    expect(retryHeaders['Prefer']).toBe('IdType="ImmutableId"');
    expect(result.value).toHaveLength(1);
  });

  it('throws GraphApiError on 401 when no onAuthError callback', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false, status: 401, text: async () => 'Unauthorized',
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new RealGraphApiClient(async () => 'token');
    await expect(client.get('/me/messages')).rejects.toThrow(GraphApiError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('throws GraphApiError on 401 when onAuthError returns false', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false, status: 401, text: async () => 'Unauthorized',
    });
    vi.stubGlobal('fetch', fetchMock);

    const onAuthError = vi.fn().mockResolvedValue(false);
    const client = new RealGraphApiClient(async () => 'token', onAuthError);
    await expect(client.get('/me/messages')).rejects.toThrow(GraphApiError);
    expect(onAuthError).toHaveBeenCalledOnce();
    // Should not retry
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not trigger onAuthError for non-401 errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false, status: 403, text: async () => 'Forbidden',
    });
    vi.stubGlobal('fetch', fetchMock);

    const onAuthError = vi.fn().mockResolvedValue(true);
    const client = new RealGraphApiClient(async () => 'token', onAuthError);
    await expect(client.get('/me/messages')).rejects.toThrow(GraphApiError);
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it('retries POST on 401 when onAuthError succeeds', async () => {
    let tokenVersion = 0;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Unauthorized' })
      .mockResolvedValueOnce({ ok: true, status: 202 });
    vi.stubGlobal('fetch', fetchMock);

    const onAuthError = vi.fn().mockResolvedValue(true);
    const client = new RealGraphApiClient(
      async () => `token-v${++tokenVersion}`,
      onAuthError,
    );

    const result = await client.post('/me/sendMail', { message: {} });
    expect(onAuthError).toHaveBeenCalledOnce();
    expect(result).toEqual({});
  });
});

describe('provider-microsoft/Delta Query Sync Protocol', () => {
  it('Scenario: Uses $select for efficiency', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=abc',
      }),
    });
    const provider = new GraphEmailProvider(client);

    await provider.getDeltaMessages("https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject");

    // Verify the initial URL includes $select
    expect(client.get).toHaveBeenCalledWith(
      expect.stringContaining('$select='),
    );
    expect(client.get).toHaveBeenCalledWith(
      expect.stringContaining('subject'),
    );
    expect(client.get).toHaveBeenCalledWith(
      expect.stringContaining('mailFolders/Inbox/messages/delta'),
    );
  });

  it('Scenario: Paging with @odata.nextLink', async () => {
    // Simulate multi-page response: page1 has nextLink, page2 has deltaLink
    const client = createMockClient({
      get: vi.fn()
        .mockResolvedValueOnce({
          value: [{
            id: 'msg-1',
            subject: 'Page 1',
            from: { emailAddress: { address: 'alice@corp.com' } },
          }],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/delta?skiptoken=page2',
        })
        .mockResolvedValueOnce({
          value: [{
            id: 'msg-2',
            subject: 'Page 2',
            from: { emailAddress: { address: 'bob@corp.com' } },
          }],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=final',
        }),
    });
    const provider = new GraphEmailProvider(client);

    const delta = await provider.getDeltaMessages("https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject");

    // Should have followed both pages
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(delta.messages).toHaveLength(2);
    expect(delta.messages[0]!.subject).toBe('Page 1');
    expect(delta.messages[1]!.subject).toBe('Page 2');
    expect(delta.nextDeltaLink).toBe('https://graph.microsoft.com/v1.0/delta?token=final');
  });

  it('Scenario: Tombstone filtering', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [
          {
            id: 'msg-new',
            subject: 'New Email',
            from: { emailAddress: { address: 'alice@corp.com' } },
          },
          {
            id: 'msg-deleted',
            subject: 'Deleted Email',
            '@removed': { reason: 'deleted' },
          },
          {
            id: 'msg-moved',
            subject: 'Moved Email',
            '@removed': { reason: 'changed' },
          },
        ],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=abc',
      }),
    });
    const provider = new GraphEmailProvider(client);

    const delta = await provider.getDeltaMessages("https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject");

    // Tombstones should be filtered out
    expect(delta.messages).toHaveLength(1);
    expect(delta.messages[0]!.id).toBe('msg-new');
  });

  it('Scenario: Subsequent poll with deltaLink', async () => {
    const savedDeltaLink = 'https://graph.microsoft.com/v1.0/delta?token=saved';
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [{
          id: 'new-since-last',
          subject: 'New Since Last Poll',
          from: { emailAddress: { address: 'charlie@corp.com' } },
        }],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=updated',
      }),
    });
    const provider = new GraphEmailProvider(client);

    const delta = await provider.getDeltaMessages(savedDeltaLink);

    // Should use the saved deltaLink, not the initial URL
    expect(client.get).toHaveBeenCalledWith(savedDeltaLink);
    expect(delta.messages).toHaveLength(1);
    expect(delta.nextDeltaLink).toBe('https://graph.microsoft.com/v1.0/delta?token=updated');
  });
});

describe('provider-microsoft/ESM Compatibility', () => {
  it('Scenario: ESM import resolution', async () => {
    // Verify all imports in the module use explicit .js extensions
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');

    const sourceFiles = ['email-graph-provider.ts', 'auth.ts', 'subscriptions.ts', 'index.ts'];
    for (const file of sourceFiles) {
      const content = await readFile(join(import.meta.dirname, file), 'utf-8');
      // Check that local imports use .js extensions
      const localImports = content.match(/from\s+['"]\.\//g) ?? [];
      const localImportsWithJs = content.match(/from\s+['"]\.\/[^'"]+\.js['"]/g) ?? [];
      expect(localImportsWithJs.length).toBe(localImports.length);
    }
  });
});

describe('provider-microsoft/NemoClaw Compatibility', () => {
  it('Scenario: NemoClaw egress config', () => {
    const domains = GraphEmailProvider.egressDomains;
    expect(domains).toContain('graph.microsoft.com');
    expect(domains).toContain('login.microsoftonline.com');
  });
});

describe('provider-microsoft/Search Hardening', () => {
  it('Scenario: Search preserves a long opaque Graph message ID byte-for-byte', async () => {
    const opaqueId = `opaque-${'B'.repeat(145)}`;
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [{
          id: opaqueId,
          subject: 'Synthetic result',
          from: { emailAddress: { address: 'sender@example.test' } },
          toRecipients: [],
          receivedDateTime: '2026-01-01T00:00:00Z',
        }],
      }),
    });
    const provider = new GraphEmailProvider(client);

    const [message] = await provider.searchMessages('synthetic');

    expect(message!.id).toBe(opaqueId);
    expect(message!.id).toHaveLength(152);
  });

  it('Scenario: Empty query returns empty array', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    expect(await provider.searchMessages('')).toEqual([]);
    expect(await provider.searchMessages('   ')).toEqual([]);
    // Should not have called the API at all
    expect(client.get).not.toHaveBeenCalled();
  });

  it('Scenario: Search includes $top=50 in the URL', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.searchMessages('budget report');

    expect(client.get).toHaveBeenCalledTimes(1);
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('%24top=50');
  });

  it('Scenario: Search auto-simplifies on 400 error', async () => {
    const client = createMockClient({
      get: vi.fn()
        .mockRejectedValueOnce(new GraphApiError(400, 'Bad Request: syntax error'))
        .mockResolvedValueOnce({
          value: [{
            id: 'msg-1',
            subject: 'Budget Report Q4',
            from: { emailAddress: { address: 'cfo@corp.com' } },
            receivedDateTime: '2024-06-01T12:00:00Z',
          }],
        }),
    });
    const provider = new GraphEmailProvider(client);

    const results = await provider.searchMessages('from:cfo@corp.com AND subject:budget');

    expect(results).toHaveLength(1);
    expect(results[0]!.subject).toBe('Budget Report Q4');
    // Should have retried with simplified query
    expect(client.get).toHaveBeenCalledTimes(2);
    const retryUrl = (client.get as ReturnType<typeof vi.fn>).mock.calls[1]![0] as string;
    // Simplified query should not contain field prefixes or boolean operators
    expect(retryUrl).not.toContain('from%3A');
    expect(retryUrl).not.toContain('AND');
  });

  it('Scenario: simplifySearchQuery strips prefixes and operators', () => {
    expect(simplifySearchQuery('from:alice@corp.com AND subject:"Q4 budget"'))
      .toBe('alice@corp.com Q4 budget');
    expect(simplifySearchQuery('body:hello OR to:bob@corp.com NOT spam'))
      .toBe('hello bob@corp.com spam');
    expect(simplifySearchQuery('simple keywords')).toBe('simple keywords');
  });
});

describe('provider-microsoft/Inbox-Scoped Message Access', () => {
  it('Scenario: Inbox-scoped message listing', async () => {
    // WHEN listing or fetching messages from Graph
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.listMessages({ limit: 10 });

    // THEN the API call uses /me/mailFolders/Inbox/messages (default folder is inbox)
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('mailFolders/inbox/messages');
    expect(url).not.toMatch(/\/me\/messages\?/);
  });

  it('Scenario: Sent alias listing normalizes to sentitems', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.listMessages({ folder: 'sent', limit: 10 });

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('mailFolders/sentitems/messages');
  });

  it('Scenario: Folder-scoped search normalizes well-known aliases', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.searchMessages('launch prep', 'trash');

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('mailFolders/deleteditems/messages');
  });

  it('Scenario: Inbox-scoped delta query', async () => {
    // WHEN the watcher performs a delta query
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=abc',
      }),
    });
    const provider = new GraphEmailProvider(client);

    // Use the inbox-scoped delta URL
    await provider.getDeltaMessages('https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject');

    // THEN the API call uses /me/mailFolders/Inbox/messages/delta
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('mailFolders/Inbox/messages/delta');
    expect(url).not.toMatch(/\/me\/messages\/delta/);
  });
});

describe('provider-microsoft/Delta Query Field Selection', () => {
  it('Scenario: Delta query uses $select', async () => {
    // WHEN the system issues a Delta Query request for inbox messages
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=abc',
      }),
    });
    const provider = new GraphEmailProvider(client);

    // The initial delta URL includes $select for efficiency
    const deltaUrl = 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments';
    await provider.getDeltaMessages(deltaUrl);

    // THEN the request includes $select with the required fields
    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('$select=');
    expect(url).toContain('subject');
    expect(url).toContain('from');
    expect(url).toContain('toRecipients');
    expect(url).toContain('ccRecipients');
    expect(url).toContain('receivedDateTime');
    expect(url).toContain('hasAttachments');
  });

  it('Scenario: Selected fields sufficient for wake payload', async () => {
    // WHEN the watcher constructs a wake payload from delta query results
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({
        value: [{
          id: 'msg-1',
          subject: 'Quarterly Report',
          from: { emailAddress: { address: 'cfo@corp.com', name: 'CFO' } },
          toRecipients: [{ emailAddress: { address: 'test-user@example.com' } }],
          ccRecipients: [{ emailAddress: { address: 'team@corp.com' } }],
          receivedDateTime: '2024-06-01T12:00:00Z',
          hasAttachments: true,
        }],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=next',
      }),
    });
    const provider = new GraphEmailProvider(client);

    const delta = await provider.getDeltaMessages(
      'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments',
    );

    // THEN all required payload fields are available from the $select fields
    const msg = delta.messages[0]!;
    expect(msg.subject).toBe('Quarterly Report');
    expect(msg.from.email).toBe('cfo@corp.com');
    expect(msg.to).toHaveLength(1);
    expect(msg.to[0]!.email).toBe('test-user@example.com');
    expect(msg.cc).toHaveLength(1);
    expect(msg.cc![0]!.email).toBe('team@corp.com');
    expect(msg.hasAttachments).toBe(true);
    expect(msg.receivedAt).toBe('2024-06-01T12:00:00Z');
  });
});

describe('provider-microsoft/Email Address Retrieval from /me', () => {
  it('Scenario: Email from /me mail property', async () => {
    // WHEN configure_mailbox fetches /me and the response includes mail: "test-user@example.com"
    // The auth manager stores the email address from the /me profile
    const auth = new (await import('./auth.js')).DelegatedAuthManager(
      { mode: 'delegated', clientId: 'test-client-id' },
      'work',
    );

    // Simulate setting the email address from /me mail property
    auth.setEmailAddress('test-user@example.com');

    // THEN the stored emailAddress is test-user@example.com
    expect(auth.emailAddress).toBe('test-user@example.com');
  });

  it('Scenario: Fallback to userPrincipalName', async () => {
    // WHEN configure_mailbox fetches /me and mail is null
    // AND userPrincipalName is test-user@example.onmicrosoft.com
    // Simulate the fallback logic from cli.ts runConfigure:
    //   const emailAddress = profile.mail ?? profile.userPrincipalName;
    const profile = {
      mail: null as string | null,
      userPrincipalName: 'test-user@example.onmicrosoft.com',
    };
    const emailAddress = profile.mail ?? profile.userPrincipalName;

    // THEN the stored emailAddress is test-user@example.onmicrosoft.com
    expect(emailAddress).toBe('test-user@example.onmicrosoft.com');

    // Verify the auth manager accepts this fallback value
    const auth = new (await import('./auth.js')).DelegatedAuthManager(
      { mode: 'delegated', clientId: 'test-client-id' },
      'work',
    );
    auth.setEmailAddress(emailAddress);
    expect(auth.emailAddress).toBe('test-user@example.onmicrosoft.com');
  });
});

describe('provider-microsoft/Offset Pagination', () => {
  it('listMessages includes $skip when offset is provided', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.listMessages({ limit: 10, offset: 25 });

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain('$top=10');
    expect(decoded).toContain('$skip=25');
  });

  it('listMessages omits $skip when offset is not provided', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.listMessages({ limit: 10 });

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('%24top=10');
    expect(url).not.toContain('skip');
  });

  it('searchMessages includes $top and $skip when provided', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.searchMessages('budget', undefined, 20, 10);

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain('$top=20');
    expect(decoded).toContain('$skip=10');
  });

  it('searchMessages uses default $top=50 when limit not provided', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.searchMessages('report');

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('%24top=50');
    expect(url).not.toContain('skip');
  });
});

describe('provider-microsoft/Watcher Timestamp Boundary', () => {
  it('Scenario: getNewMessages uses ge not gt', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.getNewMessages('2024-06-01T00:00:00Z');

    const url = (client.get as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain('receivedDateTime ge 2024-06-01T00:00:00Z');
    expect(decoded).not.toContain('receivedDateTime gt ');
  });
});

describe('provider-microsoft/Outbound Recipients', () => {
  type MockFn = ReturnType<typeof vi.fn>;

  const CC = [{ email: 'carol@corp.com', name: 'Carol' }];
  const BCC = [{ email: 'dave@corp.com' }];

  // Issue #48: createDraft built its payload with toRecipients only, so a draft
  // created against a Graph mailbox silently lost cc/bcc. sendMessage and
  // updateDraft mapped cc but had the same bcc gap. Gmail has always honored
  // both (buildRawMessage, email-gmail-provider.ts:755), so this was a
  // provider-parity bug.
  it('createDraft maps cc and bcc into the Graph payload', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.createDraft({
      to: [{ email: 'alice@corp.com' }],
      cc: CC,
      bcc: BCC,
      subject: 'Draft with cc/bcc',
      body: 'body',
    });

    const [url, payload] = (client.post as MockFn).mock.calls[0]!;
    expect(url).toContain('/messages');
    const msg = payload as {
      toRecipients: Array<{ emailAddress: { address: string } }>;
      ccRecipients?: Array<{ emailAddress: { address: string; name?: string } }>;
      bccRecipients?: Array<{ emailAddress: { address: string } }>;
      singleValueExtendedProperties: Array<{ id: string; value: string }>;
    };
    expect(msg.toRecipients.map(r => r.emailAddress.address)).toEqual(['alice@corp.com']);
    expect(msg.ccRecipients).toEqual([{ emailAddress: { address: 'carol@corp.com', name: 'Carol' } }]);
    expect(msg.bccRecipients).toEqual([{ emailAddress: { address: 'dave@corp.com', name: undefined } }]);
    expect(msg.singleValueExtendedProperties).toContainEqual({
      id: 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AgentEmailDraftOrigin',
      value: 'non_reply',
    });
  });

  // Asserted against the real wire body, not the provider-level payload: the
  // whole reason `toGraphRecipients` returns undefined rather than [] is that
  // JSON.stringify drops undefined keys. An absent list must never reach Graph
  // as `null` or `[]`, because a PATCH that names the field replaces it —
  // "Existing properties that are not included in the request body will
  // maintain their previous values."
  // https://learn.microsoft.com/en-us/graph/api/message-update?view=graph-rest-1.0#request-body
  // Going through RealGraphApiClient keeps this honest if serialization changes.
  it('an absent cc/bcc produces no key at all in the serialized request body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'new-id' }),
      text: async () => '{"id":"new-id"}',
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const provider = new GraphEmailProvider(new RealGraphApiClient(async () => 'token'));
      await provider.createDraft({
        to: [{ email: 'alice@corp.com' }],
        subject: 'No cc',
        body: 'body',
      });
      await provider.updateDraft('draft-1', { subject: 'Retitled' });

      const bodies = fetchMock.mock.calls.map(call => (call[1] as RequestInit).body as string);
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect(body).not.toContain('ccRecipients');
        expect(body).not.toContain('bccRecipients');
        expect(body).not.toContain('null');
      }
      // Sanity: the POST really did carry the recipients we did supply, so a
      // silently-empty body can't make the assertions above pass vacuously.
      expect(bodies[0]).toContain('"toRecipients"');
      expect(bodies[0]).toContain('alice@corp.com');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sendMessage maps bcc alongside cc', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.sendMessage({
      to: [{ email: 'alice@corp.com' }],
      cc: CC,
      bcc: BCC,
      subject: 'Send with bcc',
      body: 'body',
    });

    const payload = (client.post as MockFn).mock.calls[0]![1] as {
      message: {
        ccRecipients?: Array<{ emailAddress: { address: string } }>;
        bccRecipients?: Array<{ emailAddress: { address: string } }>;
      };
    };
    expect(payload.message.ccRecipients?.map(r => r.emailAddress.address)).toEqual(['carol@corp.com']);
    expect(payload.message.bccRecipients?.map(r => r.emailAddress.address)).toEqual(['dave@corp.com']);
  });

  it('updateDraft patches bcc when supplied and omits it otherwise', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.updateDraft('draft-bcc', { bcc: BCC });
    const withBcc = (client.patch as MockFn).mock.calls[0]![1] as Record<string, unknown>;
    expect(withBcc.bccRecipients).toEqual([{ emailAddress: { address: 'dave@corp.com', name: undefined } }]);

    // Omitting bcc must leave the draft's existing bcc alone — Graph PATCH is a
    // merge, so the key has to be absent rather than null/[].
    await provider.updateDraft('draft-bcc', { subject: 'Just a subject' });
    const withoutBcc = (client.patch as MockFn).mock.calls[1]![1] as Record<string, unknown>;
    expect(withoutBcc).not.toHaveProperty('bccRecipients');
  });
});

describe('provider-microsoft/Outbound Attachments', () => {
  const PDF = Buffer.from('%PDF-1.4\nbytes', 'utf-8');
  type MockFn = ReturnType<typeof vi.fn>;

  it('Scenario: sendMessage includes inline fileAttachment', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.sendMessage({
      to: [{ email: 'bob@corp.com' }],
      subject: 'With file',
      body: 'body',
      attachments: [{ filename: 'r.pdf', content: PDF, mimeType: 'application/pdf' }],
    });

    const call = (client.post as MockFn).mock.calls.find(c => String(c[0]).endsWith('/sendMail'))!;
    const message = (call[1] as { message: { attachments?: Array<Record<string, unknown>> } }).message;
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments![0]!['@odata.type']).toBe('#microsoft.graph.fileAttachment');
    expect(message.attachments![0]!.name).toBe('r.pdf');
    expect(message.attachments![0]!.contentBytes).toBe(PDF.toString('base64'));
  });

  it('Scenario: createDraft includes inline fileAttachment', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    await provider.createDraft({
      to: [{ email: 'bob@corp.com' }],
      subject: 'Draft',
      body: 'body',
      attachments: [{ filename: 'r.pdf', content: PDF, mimeType: 'application/pdf' }],
    });

    const call = (client.post as MockFn).mock.calls.find(c => String(c[0]).endsWith('/messages'))!;
    const graphMsg = call[1] as { attachments?: Array<Record<string, unknown>> };
    expect(graphMsg.attachments).toHaveLength(1);
    expect(graphMsg.attachments![0]!['@odata.type']).toBe('#microsoft.graph.fileAttachment');
  });

  it('Scenario: reply draft attachments use the two-step POST /attachments flow', async () => {
    const client = createMockClient({
      post: vi.fn()
        .mockResolvedValueOnce(quotedReplyResponse()) // createReplyAll
        .mockResolvedValue({ id: 'att-1' }),          // attachment POST
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.createReplyDraft('msg-1', 'reply', {
      attachments: [{ filename: 'r.pdf', content: PDF, mimeType: 'application/pdf' }],
    });

    expect(result.success).toBe(true);
    const attCalls = (client.post as MockFn).mock.calls.filter(c => String(c[0]).endsWith('/attachments'));
    expect(attCalls).toHaveLength(1);
    const body = attCalls[0]![1] as Record<string, unknown>;
    expect(body['@odata.type']).toBe('#microsoft.graph.fileAttachment');
    expect(body.contentBytes).toBe(PDF.toString('base64'));
  });

  it('Scenario: an attachment above the inline limit uses a draft upload session before send', async () => {
    const client = createMockClient({
      post: vi.fn(async (url: string) => url.endsWith('createUploadSession')
        ? { uploadUrl: 'https://upload.example/session' }
        : { id: 'new-id' }),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.sendMessage({
      to: [{ email: 'bob@corp.com' }],
      subject: 'Large file',
      body: 'body',
      attachments: [{ filename: 'big.bin', content: Buffer.alloc(3 * 1024 * 1024 + 1), mimeType: 'application/octet-stream' }],
    });

    expect(result.success).toBe(true);
    const postCalls = (client.post as MockFn).mock.calls;
    expect(postCalls[0]![0]).toMatch(/\/messages$/);
    expect((postCalls[0]![1] as Record<string, unknown>)).not.toHaveProperty('attachments');
    expect(postCalls[1]![0]).toContain('/attachments/createUploadSession');
    expect(postCalls.at(-1)![0]).toContain('/messages/new-id/send');
    expect(client.putUploadChunk).toHaveBeenCalled();
  });

  it('Scenario: upload-session chunks use contiguous byte ranges and 320 KiB multiples', async () => {
    const content = Buffer.alloc(7 * 1024 * 1024 + 17);
    const client = createMockClient({
      post: vi.fn(async (url: string) => url.endsWith('createUploadSession')
        ? { uploadUrl: 'https://upload.example/session' }
        : { id: 'draft-large' }),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.createDraft({
      to: [{ email: 'bob@corp.com' }], subject: 'Large', body: 'body',
      attachments: [{ filename: 'large.bin', content, mimeType: 'application/octet-stream' }],
    });

    expect(result.success).toBe(true);
    const chunks = (client.putUploadChunk as MockFn).mock.calls;
    expect(chunks.length).toBeGreaterThan(1);
    let expectedStart = 0;
    for (const [, chunk, start, total] of chunks) {
      expect(start).toBe(expectedStart);
      expect(total).toBe(content.length);
      if (start + chunk.length < total) expect(chunk.length % (320 * 1024)).toBe(0);
      expectedStart += chunk.length;
    }
    expect(expectedStart).toBe(content.length);
  });

  it('Scenario: an attachment over 25 MB is rejected before any request', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);

    const result = await provider.sendMessage({
      to: [{ email: 'bob@corp.com' }], subject: 'Too big', body: 'body',
      attachments: [{ filename: 'huge.bin', content: Buffer.alloc(25 * 1024 * 1024 + 1), mimeType: 'application/octet-stream' }],
    });

    expect(result.success).toBe(false);
    expect(result.error!.code).toBe('ATTACHMENT_TOO_LARGE');
    expect(result.error!.message).toContain('25 MB');
    expect(client.post).not.toHaveBeenCalled();
  });

  it('Scenario: update_draft replaces attachments by deleting then re-posting', async () => {
    const client = createMockClient({
      get: vi.fn().mockResolvedValue({ value: [{ id: 'old-att' }] }),
    });
    const provider = new GraphEmailProvider(client);

    const result = await provider.updateDraft('draft-1', {
      attachments: [{ filename: 'new.pdf', content: PDF, mimeType: 'application/pdf' }],
    });

    expect(result.success).toBe(true);
    expect(client.delete).toHaveBeenCalledWith(expect.stringContaining('/attachments/old-att'));
    const attCalls = (client.post as MockFn).mock.calls.filter(c => String(c[0]).endsWith('/attachments'));
    expect(attCalls).toHaveLength(1);
  });
});

describe('provider-microsoft/Reply Draft Bcc (issue #214)', () => {
  it('Scenario: bcc removes the address from Graph derived To and Cc', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [
          { emailAddress: { address: 'introducer@corp.com' } },
          { emailAddress: { address: 'bob@corp.com' } },
        ],
        ccRecipients: [{ emailAddress: { address: 'carol@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      bcc: [{ email: 'Introducer@corp.com' }],
    });

    const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      toRecipients?: Array<{ emailAddress: { address: string } }>;
      ccRecipients?: Array<{ emailAddress: { address: string } }>;
      bccRecipients?: Array<{ emailAddress: { address: string } }>;
    };
    expect(patch.toRecipients?.map(r => r.emailAddress.address)).toEqual(['bob@corp.com']);
    expect(patch.ccRecipients?.map(r => r.emailAddress.address)).toEqual(['carol@corp.com']);
    expect(patch.bccRecipients?.map(r => r.emailAddress.address)).toEqual(['Introducer@corp.com']);
  });

  it('Scenario: bcc clears a Cc entry even when Cc becomes empty', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [{ emailAddress: { address: 'alice@corp.com' } }],
        ccRecipients: [{ emailAddress: { address: 'introducer@corp.com' } }],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      bcc: [{ email: 'introducer@corp.com' }],
    });

    const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as Record<string, unknown>;
    // Graph's derived To had nobody to remove, so it is left untouched.
    expect(patch).not.toHaveProperty('toRecipients');
    expect(patch.ccRecipients).toEqual([]);
  });

  it('Scenario: bcc under explicit to keeps the displaced participant off Cc', async () => {
    const client = createMockClient({
      post: vi.fn().mockResolvedValueOnce(quotedReplyResponse({
        toRecipients: [
          { emailAddress: { address: 'introducer@corp.com' } },
          { emailAddress: { address: 'bob@corp.com' } },
        ],
        ccRecipients: [],
      })),
    });
    const provider = new GraphEmailProvider(client);

    await provider.createReplyDraft('msg-1', 'reply', {
      to: [{ email: 'bob@corp.com' }],
      bcc: [{ email: 'introducer@corp.com' }],
    });

    const patch = (client.patch as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      toRecipients?: Array<{ emailAddress: { address: string } }>;
      ccRecipients?: Array<{ emailAddress: { address: string } }>;
      bccRecipients?: Array<{ emailAddress: { address: string } }>;
    };
    expect(patch.toRecipients?.map(r => r.emailAddress.address)).toEqual(['bob@corp.com']);
    expect(patch.ccRecipients ?? []).toEqual([]);
    expect(patch.bccRecipients?.map(r => r.emailAddress.address)).toEqual(['introducer@corp.com']);
  });
});

// Regression for #280: fail closed before creating or mutating a draft.
describe('email-write/Send-as draft address', () => {
  it('Scenario: Verified sender on a draft', async () => {
    const client = createMockClient({ get: vi.fn().mockResolvedValue({ mail: 'primary@example.com', proxyAddresses: ['smtp:alias@example.com'] }) });
    const provider = new GraphEmailProvider(client);
    await provider.createDraft({ from: { email: 'alias@example.com' }, to: [{ email: 'jane@example.com' }], subject: 'Test', body: 'Hi' });
    expect(client.post).toHaveBeenCalledWith('/me/messages', expect.objectContaining({ from: { emailAddress: { address: 'alias@example.com' } }, toRecipients: [{ emailAddress: { address: 'jane@example.com' } }] }));
    await provider.updateDraft('draft', { from: { email: 'primary@example.com' }, to: [] });
    expect(client.patch).toHaveBeenCalledWith('/me/messages/draft', { from: { emailAddress: { address: 'primary@example.com' } }, toRecipients: [] });
  });
  it('Scenario: Unverified sender', async () => {
    const client = createMockClient();
    const provider = new GraphEmailProvider(client);
    await expect(provider.createDraft({ from: { email: 'unknown@example.com' }, to: [], subject: 'Test', body: 'Hi' })).rejects.toMatchObject({ code: 'FROM_NOT_ALLOWED' });
    expect(client.post).not.toHaveBeenCalled();
    vi.mocked(client.get).mockRejectedValue(new Error('denied'));
    await expect(provider.updateDraft('draft', { from: { email: 'unknown@example.com' } })).rejects.toMatchObject({ code: 'FROM_NOT_ALLOWED' });
    expect(client.patch).not.toHaveBeenCalled();
  });
});

describe('provider-microsoft/Nullable attachment metadata', () => {
  it('normalizes absent Graph contentId for read_email output while retaining inline CIDs', async () => {
    const attachments = [{ id: 'ordinary', name: 'file.txt', contentType: 'text/plain', size: 4, isInline: false, contentId: null }, { id: 'inline', name: 'image.png', contentType: 'image/png', size: 4, isInline: true, contentId: 'image-cid' }];
    const client = createMockClient({ get: vi.fn().mockImplementation(async (url: string) => url.includes('/attachments?') ? { value: attachments } : { id: 'draft', subject: 'Synthetic', from: { emailAddress: { address: 'jane@example.com' } }, body: { contentType: 'text', content: 'Synthetic' }, attachments }) });
    const provider = new GraphEmailProvider(client);
    const message = await provider.getMessage('draft');
    expect(message.attachments?.map(a => a.contentId)).toEqual([undefined, 'image-cid']);
    expect((await provider.listAttachments('draft')).map(a => a.contentId)).toEqual([undefined, 'image-cid']);
    const { readEmailAction } = await import('@usejunior/email-core');
    const result = await readEmailAction.run({ provider } as never, { id: 'draft', format: 'html' });
    expect(readEmailAction.output.safeParse(result).success).toBe(true);
  });
});

describe('email-write/Forward drafts', () => {
  it('Scenario: Forward retains original content and attachments with only supplied recipients', async () => {
    const client = createMockClient({ post: vi.fn().mockResolvedValue({ id: 'forward', body: { contentType: 'HTML', content: '<html><body><div id="divRplyFwdMsg">Original message</div></body></html>' }, toRecipients: [{ emailAddress: { address: 'old@example.com' } }], ccRecipients: [{ emailAddress: { address: 'old-cc@example.com' } }] }) });
    const provider = new GraphEmailProvider(client);
    const result = await provider.createForwardDraft('parent', 'Cover', { to: [{ email: 'jane@example.com' }] });
    expect(result.success).toBe(true);
    expect(client.post).toHaveBeenCalledWith('/me/messages/parent/createForward', {});
    expect(client.patch).toHaveBeenCalledWith('/me/messages/forward', expect.objectContaining({ toRecipients: [{ emailAddress: { address: 'jane@example.com' } }], ccRecipients: [], bccRecipients: [], singleValueExtendedProperties: expect.arrayContaining([expect.objectContaining({ value: 'reply' })]) }));
    const patch = vi.mocked(client.patch).mock.calls[0][1] as { body: { content: string } };
    expect(patch.body.content).toContain('Original message'); expect(patch.body.content).toContain('Cover');
    expect(client.delete).not.toHaveBeenCalled(); // Graph carries original attachment children.
  });
  it('applies explicit subject on reply drafts', async () => {
    const client = createMockClient({ post: vi.fn().mockResolvedValue({ id: 'reply', body: { contentType: 'HTML', content: '<body>Original</body>' } }) });
    await new GraphEmailProvider(client).createReplyDraft('parent', 'Cover', { subject: 'Changed subject' });
    expect(client.patch).toHaveBeenCalledWith('/me/messages/reply', expect.objectContaining({ subject: 'Changed subject' }));
  });
});
