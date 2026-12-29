// Font for outgoing markdown bodies, across the four compose actions (issue #292).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { marked } from 'marked';
import { MockEmailProvider } from '../testing/mock-provider.js';
import { createDraftAction, updateDraftAction } from './draft.js';
import { sendEmailAction } from './send.js';
import { replyToEmailAction } from './reply.js';
import { SendLedger } from '../security/send-ledger.js';
import { parseFontDefaults, DEFAULT_FONT_FAMILY_ENV, DEFAULT_FONT_SIZE_ENV } from '../content/font.js';
import type { ActionContext } from './registry.js';

const PARENT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const BUILT_IN_WRAPPER = '<div style="color: #000000; font-family: Aptos, Calibri, Arial, sans-serif; font-size: 12pt;">';
const TABLE_MD = 'Intro\n\n| a | b |\n| :- | - |\n| 1 | 2 |';

/** What marked gives for a body with no font involved. */
const plainRender = (md: string): string => marked.parse(md, { breaks: true, gfm: true, async: false }) as string;

let provider: MockEmailProvider;
let ctx: ActionContext;
let testDir: string;

beforeEach(async () => {
  provider = new MockEmailProvider();
  testDir = await mkdtemp(join(tmpdir(), 'font-test-'));
  provider.addMessage({
    id: PARENT_ID,
    subject: 'Quarterly numbers',
    from: { email: 'pat@allowed.com', name: 'Pat Example' },
    to: [{ email: 'me@allowed.com' }],
    receivedAt: '2024-03-15T10:00:00Z',
    isRead: true,
    hasAttachments: false,
  });
  ctx = {
    provider,
    sendLedger: new SendLedger(),
    sendAllowlist: { entries: ['*@allowed.com'] },
    safeDir: testDir,
  };
});

async function draftHtml(input: Parameters<typeof createDraftAction.run>[1]): Promise<string | undefined> {
  const result = await createDraftAction.run(ctx, input);
  expect(result.error).toBeUndefined();
  return provider.getDrafts().get(result.draftId!)!.bodyHtml;
}

describe('email-write/Body Font', () => {
  it('Scenario: Markdown body carries the built-in default font', async () => {
    const html = await draftHtml({ to: 'pat@allowed.com', subject: 'Hello', body: 'Hello **there**' });
    expect(html).toBe(`${BUILT_IN_WRAPPER}<p>Hello <strong>there</strong></p>\n</div>`);
  });

  it('Scenario: Operator default font replaces the built-in default', async () => {
    ctx.defaultFont = { family: 'Georgia, serif', size: '11pt' };
    const html = await draftHtml({ to: 'pat@allowed.com', subject: 'Hello', body: 'Hello' });
    expect(html).toBe('<div style="color: #000000; font-family: Georgia, serif; font-size: 11pt;"><p>Hello</p>\n</div>');
    expect(html).not.toContain('Aptos');
    expect(html).not.toContain('12pt');
  });

  it('Scenario: Per-call font overrides the operator default', async () => {
    ctx.defaultFont = { family: 'Georgia, serif' };
    const html = await draftHtml({
      to: 'pat@allowed.com', subject: 'Hello', body: 'Hello',
      font_family: 'Verdana, sans-serif', font_size: '10pt',
    });
    expect(html).toBe('<div style="color: #000000; font-family: Verdana, sans-serif; font-size: 10pt;"><p>Hello</p>\n</div>');
  });

  it('Scenario: Frontmatter font is authoritative', async () => {
    ctx.defaultFont = { family: 'Tahoma', size: '9pt' };
    await writeFile(join(testDir, 'note.md'), [
      '---',
      'to: pat@allowed.com',
      'subject: From a file',
      'font_family: Georgia, serif',
      'font_size: 11',
      '---',
      'Hello',
    ].join('\n'));

    const html = await draftHtml({ body_file: 'note.md', font_family: 'Verdana', font_size: '20pt' });
    expect(html).toBe('<div style="color: #000000; font-family: Georgia, serif; font-size: 11pt;"><p>Hello</p>\n</div>');

    // The same file through send_email resolves the same way.
    const sent = await sendEmailAction.run(ctx, { body_file: 'note.md', font_family: 'Verdana' });
    expect(sent.success).toBe(true);
    expect(provider.getSentMessages()[0]!.bodyHtml).toBe(html);

    // A blank frontmatter value, quoted or not, is not a font: the call's value stands.
    await writeFile(join(testDir, 'blank.md'), [
      '---',
      'to: pat@allowed.com',
      'subject: Blank keys',
      'font_family: ""',
      'font_size: "  "',
      '---',
      'Hello',
    ].join('\n'));
    expect(await draftHtml({ body_file: 'blank.md', font_family: 'Verdana', font_size: '15pt' }))
      .toBe('<div style="color: #000000; font-family: Verdana; font-size: 15pt;"><p>Hello</p>\n</div>');
  });

  it('Scenario: Each font property resolves independently', async () => {
    ctx.defaultFont = { size: '11pt' };
    const html = await draftHtml({ to: 'pat@allowed.com', subject: 'Hello', body: 'Hello', font_family: 'Georgia' });
    expect(html).toBe('<div style="color: #000000; font-family: Georgia; font-size: 11pt;"><p>Hello</p>\n</div>');
  });

  it('Scenario: Turning the font off restores the previous output', async () => {
    const previous = `<div style="color: #000000;">${plainRender(TABLE_MD)}</div>`;
    expect(previous).toContain('<th align="left">a</th>');

    // Operator setting.
    ctx.defaultFont = parseFontDefaults({ [DEFAULT_FONT_FAMILY_ENV]: 'none' }).defaults;
    expect(await draftHtml({ to: 'pat@allowed.com', subject: 'Off', body: TABLE_MD })).toBe(previous);

    // Per call, over an operator default that names a family.
    ctx.defaultFont = { family: 'Georgia, serif' };
    expect(await draftHtml({ to: 'pat@allowed.com', subject: 'Off', body: TABLE_MD, font_family: 'none' }))
      .toBe(previous);

    // Frontmatter, however the value is quoted.
    for (const value of ['none', '"none"', `"'none'"`, 'NONE']) {
      await writeFile(join(testDir, 'off.md'), `---\nto: pat@allowed.com\nsubject: Off\nfont_family: ${value}\n---\n${TABLE_MD}`);
      expect(await draftHtml({ body_file: 'off.md' }), value).toBe(previous);
    }

    // With force-black off as well there is no wrapper at all, as before.
    expect(await draftHtml({
      to: 'pat@allowed.com', subject: 'Off', body: TABLE_MD, font_family: 'none', force_black: false,
    })).toBe(plainRender(TABLE_MD));

    // A size set anywhere still applies when only the family is off.
    ctx.defaultFont = { size: '11pt' };
    expect(await draftHtml({ to: 'pat@allowed.com', subject: 'Off', body: 'Hi', font_family: 'none' }))
      .toBe('<div style="color: #000000; font-size: 11pt;"><p>Hi</p>\n</div>');
  });

  it('Scenario: Font without force_black uses a single wrapper', async () => {
    const html = await draftHtml({ to: 'pat@allowed.com', subject: 'Hello', body: 'Hello', force_black: false });
    expect(html).toBe('<div style="font-family: Aptos, Calibri, Arial, sans-serif; font-size: 12pt;"><p>Hello</p>\n</div>');
    expect(html!.match(/<div/g)).toHaveLength(1);
    expect(html).not.toContain('color');
  });

  it('Scenario: Font is not applied to html or text bodies', async () => {
    ctx.defaultFont = { family: 'Georgia, serif', size: '11pt' };
    const authored = '<p style="font-family: Courier New">Mine</p><table><tr><td>cell</td></tr></table>';

    const html = await draftHtml({
      to: 'pat@allowed.com', subject: 'HTML', body: authored, format: 'html', font_family: 'Georgia', font_size: '20pt',
    });
    expect(html).toBe(`<div style="color: #000000;">${authored}</div>`);

    const text = await createDraftAction.run(ctx, {
      to: 'pat@allowed.com', subject: 'Text', body: '### Literal', format: 'text', font_family: 'Georgia',
    });
    const stored = provider.getDrafts().get(text.draftId!)!;
    expect(stored.body).toBe('### Literal');
    expect(stored.bodyHtml).toBeUndefined();
  });

  it('Scenario: HTML write-back stays byte-faithful', async () => {
    ctx.defaultFont = { family: 'Georgia, serif', size: '11pt' };
    const created = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Round trip', body: 'First' });
    // What read_email(format: 'html') would hand back, with one sentence edited.
    const edited = provider.getDrafts().get(created.draftId!)!.bodyHtml!.replace('First', 'Edited');

    const result = await updateDraftAction.run(ctx, {
      draft_id: created.draftId!, body: edited, format: 'html', force_black: false, replace_body: true,
    });

    expect(result.success).toBe(true);
    expect(provider.getDrafts().get(created.draftId!)!.bodyHtml).toBe(edited);
  });

  it('Scenario: Repeated update_draft does not nest font wrappers', async () => {
    const created = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Repeat', body: 'Version one' });
    const update = () => updateDraftAction.run(ctx, {
      draft_id: created.draftId!, body: 'Version two', replace_body: true,
    });

    expect((await update()).success).toBe(true);
    const first = provider.getDrafts().get(created.draftId!)!.bodyHtml!;
    expect((await update()).success).toBe(true);
    const second = provider.getDrafts().get(created.draftId!)!.bodyHtml!;

    expect(first).toBe(`${BUILT_IN_WRAPPER}<p>Version two</p>\n</div>`);
    expect(second).toBe(first);
    expect(second.match(/<div/g)).toHaveLength(1);
  });

  it('Scenario: update_draft without a body edit keeps the stored body', async () => {
    const created = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Before', body: 'Keep me' });
    const before = provider.getDrafts().get(created.draftId!)!.bodyHtml;

    const result = await updateDraftAction.run(ctx, {
      draft_id: created.draftId!, subject: 'After', font_family: 'Georgia', font_size: '20pt',
    });

    expect(result.success).toBe(true);
    const stored = provider.getDrafts().get(created.draftId!)!;
    expect(stored.subject).toBe('After');
    expect(stored.bodyHtml).toBe(before);
    expect(stored.bodyHtml).not.toContain('Georgia');
  });

  it('Scenario: Reply font covers only the authored content', async () => {
    const authored = `${BUILT_IN_WRAPPER}<p>Thanks, Pat.</p>\n</div>`;

    // reply_to_email, send path and draft path.
    const reply = vi.spyOn(provider, 'replyToMessage');
    const sent = await replyToEmailAction.run(ctx, { message_id: PARENT_ID, body: 'Thanks, Pat.' });
    expect(sent.success).toBe(true);
    expect(reply.mock.calls[0]![2]!.bodyHtml).toBe(authored);

    const replyDraft = vi.spyOn(provider, 'createReplyDraft');
    const drafted = await replyToEmailAction.run(ctx, { message_id: PARENT_ID, body: 'Thanks, Pat.', draft: true });
    expect(drafted.success).toBe(true);
    expect(replyDraft.mock.calls[0]![2]!.bodyHtml).toBe(authored);

    // create_draft with reply_to.
    const viaCreate = await createDraftAction.run(ctx, { reply_to: PARENT_ID, body: 'Thanks, Pat.' });
    expect(viaCreate.success).toBe(true);
    expect(replyDraft.mock.calls[1]![2]!.bodyHtml).toBe(authored);

    // create_draft with forward_of.
    const createForwardDraft = vi.fn().mockResolvedValue({ success: true, draftId: 'forward-draft' });
    Object.assign(provider, { createForwardDraft });
    await createDraftAction.run(ctx, { forward_of: PARENT_ID, to: 'lee@allowed.com', body: 'Thanks, Pat.' });
    expect(createForwardDraft.mock.calls[0]![2].bodyHtml).toBe(authored);
  });

  it('Scenario: Font reaches table cells and Outlook-shaped lists', async () => {
    const md = [
      '1. First point.',
      '',
      '   a. Sub-paragraph.',
      '',
      '2. Second point.',
      '',
      '- bullet one',
      '- bullet two',
      '',
      '| Item | Cost |',
      '| :- | -: |',
      '| Widget | 12 |',
      '',
    ].join('\n');
    const css = 'font-family: Georgia, serif; font-size: 11pt;';

    const styled = (await draftHtml({
      to: 'pat@allowed.com', subject: 'Lists', body: md, list_style: 'outlook',
      font_family: 'Georgia, serif', font_size: '11pt',
    }))!;
    const plain = (await draftHtml({
      to: 'pat@allowed.com', subject: 'Lists', body: md, list_style: 'outlook', font_family: 'none',
    }))!;

    // Every cell carries the font itself and keeps its alignment.
    expect(styled).toContain(`<th style="${css}" align="left">Item</th>`);
    expect(styled).toContain(`<th style="${css}" align="right">Cost</th>`);
    expect(styled).toContain(`<td style="${css}" align="left">Widget</td>`);
    expect(styled).toContain(`<td style="${css}" align="right">12</td>`);
    expect(styled.match(/<t[hd][\s>]/g)).toHaveLength(4);
    expect(styled.match(/<t[hd] [^>]*style="font-family/g)).toHaveLength(4);

    // Lists and sub-paragraphs sit inside the one font wrapper, markup unchanged.
    expect(styled.startsWith(`<div style="color: #000000; ${css}">`)).toBe(true);
    expect(styled.endsWith('</div>')).toBe(true);
    expect(styled.match(/<div/g)).toHaveLength(1);
    expect(styled).toContain('<ol start="1">\n<li><p>First point.</p>\n</li>\n</ol>\n<p style="margin-left:80px">a. Sub-paragraph.</p>\n<ol start="2">');
    expect(styled).toContain('<ul>\n<li>bullet one</li>\n<li>bullet two</li>\n</ul>');
    expect(styled.replace(` ${css}"`, '"').replaceAll(` style="${css}"`, '')).toBe(plain);
  });

  it('Scenario: Unusable font values are rejected before sending', async () => {
    const base = { to: 'pat@allowed.com', subject: 'Nope', body: 'Hello' };

    const family = await sendEmailAction.run(ctx, { ...base, font_family: 'Arial; color: red' });
    expect(family).toMatchObject({ success: false, error: { code: 'INVALID_FONT', recoverable: false } });
    expect(family.error!.message).toMatch(/^font_family: /);

    const size = await sendEmailAction.run(ctx, { ...base, font_size: '200pt' });
    expect(size).toMatchObject({ success: false, error: { code: 'INVALID_FONT' } });
    expect(size.error!.message).toMatch(/^font_size: /);

    await writeFile(join(testDir, 'hostile.md'), [
      '---',
      'to: pat@allowed.com',
      'subject: Nope',
      'font_family: Arial"><script>alert(1)</script>',
      '---',
      'Hello',
    ].join('\n'));
    const fromFile = await sendEmailAction.run(ctx, { body_file: 'hostile.md' });
    expect(fromFile).toMatchObject({ success: false, error: { code: 'INVALID_FONT' } });

    expect(provider.getSentMessages()).toHaveLength(0);

    // The other three actions refuse the same way, before touching the provider.
    const created = await createDraftAction.run(ctx, { ...base, font_family: 'url(x)' });
    expect(created.error?.code).toBe('INVALID_FONT');
    expect(provider.getDrafts().size).toBe(0);

    const existing = await createDraftAction.run(ctx, base);
    const updateSpy = vi.spyOn(provider, 'updateDraft');
    const updated = await updateDraftAction.run(ctx, {
      draft_id: existing.draftId!, body: 'New', replace_body: true, font_size: '11pt; color: red',
    });
    expect(updated.error?.code).toBe('INVALID_FONT');
    expect(updateSpy).not.toHaveBeenCalled();

    const replySpy = vi.spyOn(provider, 'replyToMessage');
    const replied = await replyToEmailAction.run(ctx, { message_id: PARENT_ID, body: 'Hi', font_family: 'Arial<b>' });
    expect(replied.error?.code).toBe('INVALID_FONT');
    expect(replySpy).not.toHaveBeenCalled();

    // A value is checked even where the font is not applied, and a list at the
    // length limits is refused as INVALID_FONT, never thrown.
    const html = await createDraftAction.run(ctx, { ...base, body: '<p>Hi</p>', format: 'html', font_family: 'Arial;' });
    expect(html.error?.code).toBe('INVALID_FONT');
    const text = await createDraftAction.run(ctx, { ...base, format: 'text', font_size: 'huge' });
    expect(text.error?.code).toBe('INVALID_FONT');
    const long = await createDraftAction.run(ctx, { ...base, font_family: `${'A'.repeat(198)},B` });
    expect(long.error?.code).toBe('INVALID_FONT');
    expect(provider.getDrafts().size).toBe(1);
  });

  it('Scenario: Large tables keep their content and drop the per-cell font', async () => {
    const big = `| a | b | c | d |\n| - | - | - | - |\n${'| 1 | 2 | 3 | 4 |\n'.repeat(11000)}\nEND-AUTHORED`;
    const expected = `${BUILT_IN_WRAPPER}${plainRender(big)}</div>`;
    const fontWarning = (result: { warnings?: Array<{ code: string }> }) =>
      result.warnings?.filter(w => w.code === 'FONT_TABLE_CELLS_UNSTYLED') ?? [];

    const created = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Big', body: big });
    expect(created.success).toBe(true);
    expect(fontWarning(created)).toHaveLength(1);
    const stored = provider.getDrafts().get(created.draftId!)!.bodyHtml!;
    // Complete, not cut at the size limit, with the font on the wrapper alone.
    expect(stored).toBe(expected);
    expect(stored.endsWith('<p>END-AUTHORED</p>\n</div>')).toBe(true);
    expect(stored).not.toContain('truncated');

    const small = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Small', body: TABLE_MD });
    expect(fontWarning(small)).toHaveLength(0);
    const updated = await updateDraftAction.run(ctx, { draft_id: small.draftId!, body: big, replace_body: true });
    expect(fontWarning(updated)).toHaveLength(1);
    expect(provider.getDrafts().get(small.draftId!)!.bodyHtml).toBe(expected);

    const sent = await sendEmailAction.run(ctx, { to: 'pat@allowed.com', subject: 'Big', body: big });
    expect(sent.success).toBe(true);
    expect(fontWarning(sent)).toHaveLength(1);
    expect(provider.getSentMessages()[0]!.bodyHtml).toBe(expected);

    const replied = await replyToEmailAction.run(ctx, { message_id: PARENT_ID, body: big });
    expect(replied.success).toBe(true);
    expect(fontWarning(replied)).toHaveLength(1);
    expect(provider.getSentMessages()[1]!.bodyHtml).toBe(expected);

    // With the font off there is nothing to drop and nothing to warn about.
    const off = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Off', body: big, font_family: 'none' });
    expect(fontWarning(off)).toHaveLength(0);
  });

  it('Scenario: Every compose action accepts font parameters', async () => {
    const font = { font_family: 'Georgia, "Times New Roman", serif', font_size: '11pt' };
    const expected = '<div style="color: #000000; font-family: Georgia, \'Times New Roman\', serif; font-size: 11pt;"><p>Hello</p>\n</div>';

    const created = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Font', body: 'Hello', ...font });
    expect(provider.getDrafts().get(created.draftId!)!.bodyHtml).toBe(expected);

    const plain = await createDraftAction.run(ctx, { to: 'pat@allowed.com', subject: 'Font', body: 'Before' });
    const updated = await updateDraftAction.run(ctx, { draft_id: plain.draftId!, body: 'Hello', replace_body: true, ...font });
    expect(updated.success).toBe(true);
    expect(provider.getDrafts().get(plain.draftId!)!.bodyHtml).toBe(expected);

    const sent = await sendEmailAction.run(ctx, { to: 'pat@allowed.com', subject: 'Font', body: 'Hello', ...font });
    expect(sent.success).toBe(true);
    expect(provider.getSentMessages()[0]!.bodyHtml).toBe(expected);

    const replied = await replyToEmailAction.run(ctx, { message_id: PARENT_ID, body: 'Hello', ...font });
    expect(replied.success).toBe(true);
    expect(provider.getSentMessages()[1]!.bodyHtml).toBe(expected);

    // The four tool schemas advertise the same two parameters.
    for (const action of [createDraftAction, updateDraftAction, sendEmailAction, replyToEmailAction]) {
      const parsed = action.input.safeParse({
        ...(action === updateDraftAction ? { draft_id: 'd' } : {}),
        ...(action === replyToEmailAction ? { message_id: PARENT_ID, body: 'b' } : {}),
        ...font,
      });
      expect(parsed.success, action.name).toBe(true);
      expect(parsed.data, action.name).toMatchObject(font);
    }
  });

  it('Scenario: Unusable operator font setting falls back with a warning', async () => {
    const { defaults, warnings } = parseFontDefaults({
      [DEFAULT_FONT_FAMILY_ENV]: 'Arial; color: red',
      [DEFAULT_FONT_SIZE_ENV]: '11pt',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(DEFAULT_FONT_FAMILY_ENV);

    ctx.defaultFont = defaults;
    const html = await draftHtml({ to: 'pat@allowed.com', subject: 'Hello', body: 'Hello' });
    expect(html).toBe('<div style="color: #000000; font-family: Aptos, Calibri, Arial, sans-serif; font-size: 11pt;"><p>Hello</p>\n</div>');
  });
});
