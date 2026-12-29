import { describe, it, expect } from 'vitest';
import { marked } from 'marked';
import { renderEmailBody, TABLE_CELL_FONT_BUDGET } from './body-renderer.js';
import { parseFrontmatter } from './frontmatter.js';
import { fitBodyHtml } from './body-loader.js';

describe('content-engine/Outbound Markdown Rendering', () => {
  it('Scenario: Markdown to HTML conversion', () => {
    const md = '### Morning Brief\n\n**bold** and *italic*\n- one\n- two';
    const { bodyHtml, body } = renderEmailBody(md);

    // Rendered via GFM semantics
    expect(bodyHtml).toContain('<h3>Morning Brief</h3>');
    expect(bodyHtml).toContain('<strong>bold</strong>');
    expect(bodyHtml).toContain('<em>italic</em>');
    expect(bodyHtml).toContain('<li>one</li>');

    // Raw source preserved in body for plain-text fallback
    expect(body).toBe(md);
  });

  it('Scenario: HTML passthrough', () => {
    const input = '<h1>Already HTML</h1>';
    const { bodyHtml } = renderEmailBody(input, { format: 'html' });
    // Returned verbatim inside the force-black wrapper
    expect(bodyHtml).toContain(input);
    expect(bodyHtml).toContain('<div style="color: #000000;">');
  });

  it('Scenario: Text mode skips rendering', () => {
    const { body, bodyHtml } = renderEmailBody('plain\ntext\nhere', { format: 'text' });
    expect(body).toBe('plain\ntext\nhere');
    expect(bodyHtml).toBeUndefined();
  });

  it('Scenario: Force-black dark-mode wrapper', () => {
    const { bodyHtml } = renderEmailBody('plain paragraph');
    expect(bodyHtml).toMatch(/^<div style="color: #000000;">/);
    expect(bodyHtml).toMatch(/<\/div>$/);
  });

  it('Scenario: Force-black opt-out', () => {
    const { bodyHtml } = renderEmailBody('plain paragraph', { forceBlack: false });
    expect(bodyHtml).not.toContain('<div style="color: #000000;">');
  });

  it('Scenario: Raw HTML embedded in markdown is preserved', () => {
    const { bodyHtml } = renderEmailBody('Hi <a href="https://example.com">link</a>');
    expect(bodyHtml).toContain('<a href="https://example.com">link</a>');
  });

  // Additional coverage beyond the spec scenarios — GFM tables and <br> on
  // single newlines — kept so regressions on either behavior fail loudly.
  it('preserves single newlines as <br> (breaks: true)', () => {
    const { bodyHtml } = renderEmailBody('line1\nline2');
    expect(bodyHtml).toMatch(/line1<br\s*\/?>\s*line2/);
  });

  it('renders GFM tables', () => {
    const md = '| a | b |\n| - | - |\n| 1 | 2 |';
    const { bodyHtml } = renderEmailBody(md);
    expect(bodyHtml).toContain('<table>');
    expect(bodyHtml).toContain('<th>a</th>');
    expect(bodyHtml).toContain('<td>1</td>');
  });

  const TABLE_MD = 'Intro\n\n| a | b |\n| :- | -: |\n| 1 | 2 |';
  const FONT = { family: 'Georgia, serif', size: '11pt' };
  const FONT_CSS = 'font-family: Georgia, serif; font-size: 11pt;';

  it('Scenario: Font option styles the wrapper and table cells', () => {
    const { bodyHtml, body } = renderEmailBody(TABLE_MD, { font: FONT });
    expect(bodyHtml).toMatch(new RegExp(`^<div style="color: #000000; ${FONT_CSS}">`));
    expect(bodyHtml).toMatch(/<\/div>$/);
    expect(bodyHtml).toContain(`<th align="left" style="${FONT_CSS}">a</th>`);
    expect(bodyHtml).toContain(`<th align="right" style="${FONT_CSS}">b</th>`);
    expect(bodyHtml).toContain(`<td align="left" style="${FONT_CSS}">1</td>`);
    expect(bodyHtml).toContain(`<td align="right" style="${FONT_CSS}">2</td>`);
    // The slot the cells were rendered with never reaches the output.
    expect(bodyHtml).not.toContain('data-font-slot');
    // No cell is left without the font, and the plain-text fallback is untouched.
    expect(bodyHtml).not.toMatch(/<t[hd](?=[\s>])(?![^>]*style=)[^>]*>/);
    expect(body).toBe(TABLE_MD);

    // With force-black off the font still has exactly one wrapper to sit on.
    const noBlack = renderEmailBody(TABLE_MD, { font: FONT, forceBlack: false }).bodyHtml!;
    expect(noBlack).toMatch(new RegExp(`^<div style="${FONT_CSS}">`));
    expect(noBlack.match(/<div/g)).toHaveLength(1);

    // Either property alone.
    expect(renderEmailBody('Hi', { font: { family: 'Times New Roman' } }).bodyHtml)
      .toBe('<div style="color: #000000; font-family: \'Times New Roman\';"><p>Hi</p>\n</div>');
    expect(renderEmailBody('Hi', { font: { size: '14px' }, forceBlack: false }).bodyHtml)
      .toBe('<div style="font-size: 14px;"><p>Hi</p>\n</div>');

    // Apart from the wrapper and the cell styles, the markup is the default rendering.
    const plain = renderEmailBody(TABLE_MD).bodyHtml!;
    const stripped = bodyHtml!.replace(` ${FONT_CSS}"`, '"').replaceAll(` style="${FONT_CSS}"`, '');
    expect(stripped).toBe(plain);
  });

  it('Scenario: Renderer output without a font is unchanged', () => {
    const plain = marked.parse(TABLE_MD, { breaks: true, gfm: true, async: false }) as string;
    expect(renderEmailBody(TABLE_MD).bodyHtml).toBe(`<div style="color: #000000;">${plain}</div>`);
    expect(renderEmailBody(TABLE_MD, { font: {} }).bodyHtml).toBe(`<div style="color: #000000;">${plain}</div>`);
    expect(renderEmailBody(TABLE_MD, { font: undefined, forceBlack: false }).bodyHtml).toBe(plain);
    expect(renderEmailBody(TABLE_MD, { font: {}, forceBlack: false }).bodyHtml).toBe(plain);
    expect(renderEmailBody(TABLE_MD, { font: { family: 'none', size: 'none' } }).bodyHtml)
      .toBe(`<div style="color: #000000;">${plain}</div>`);
  });

  it('Scenario: Renderer ignores the font for html and text', () => {
    const html = '<table><tr><td>cell</td></tr></table><p style="font-family: Courier">mine</p>';
    expect(renderEmailBody(html, { format: 'html', font: FONT }))
      .toEqual(renderEmailBody(html, { format: 'html' }));
    expect(renderEmailBody(html, { format: 'html', font: FONT, forceBlack: false }).bodyHtml).toBe(html);
    expect(renderEmailBody('plain', { format: 'text', font: FONT })).toEqual({ body: 'plain' });
  });

  it('Scenario: Renderer refuses an unvalidated font', () => {
    expect(() => renderEmailBody('Hi', { font: { family: 'Arial; color: red' } })).toThrow(TypeError);
    expect(() => renderEmailBody('Hi', { font: { size: '11pt" onclick="x' } })).toThrow(TypeError);
  });

  it('keeps Outlook-shaped lists intact inside the font wrapper', () => {
    const md = '1. First.\n\n   a. Sub-paragraph.\n\n2. Second.\n\n| a |\n| - |\n| 1 |\n';
    const plain = renderEmailBody(md, { listStyle: 'outlook' }).bodyHtml!;
    const styled = renderEmailBody(md, { listStyle: 'outlook', font: FONT }).bodyHtml!;
    expect(plain).toContain('<p style="margin-left:80px">a. Sub-paragraph.</p>');
    expect(styled).toContain('<ol start="1">');
    expect(styled).toContain('<p style="margin-left:80px">a. Sub-paragraph.</p>');
    expect(styled).toContain('<ol start="2">');
    expect(styled).toContain(`<td style="${FONT_CSS}">1</td>`);
    expect(styled.replace(` ${FONT_CSS}"`, '"').replaceAll(` style="${FONT_CSS}"`, '')).toBe(plain);
  });

  it('Scenario: Per-cell font stays within its size budget', () => {
    const row = '| 1 | 2 | 3 | 4 |\n';
    const perCell = Buffer.byteLength(` style="${FONT_CSS}"`, 'utf-8');
    const table = (rows: number): string => `| a | b | c | d |\n| - | - | - | - |\n${row.repeat(rows)}\nEND-AUTHORED`;
    // Header row included: the largest table that fits, and the first that does not.
    const fits = Math.floor(TABLE_CELL_FONT_BUDGET / perCell / 4) - 1;

    const within = renderEmailBody(table(fits), { font: FONT });
    expect(within.tableCellFontOmitted).toBeUndefined();
    expect(within.bodyHtml!.match(/<t[hd] style=/g)).toHaveLength((fits + 1) * 4);
    expect(within.bodyHtml).not.toContain('data-font-slot');

    const over = renderEmailBody(table(fits + 1), { font: FONT });
    expect(over.tableCellFontOmitted).toBe(true);
    // The wrapper keeps the font, the cells are marked's own, nothing is lost.
    expect(over.bodyHtml).toBe(
      `<div style="color: #000000; ${FONT_CSS}">${marked.parse(table(fits + 1), { breaks: true, gfm: true, async: false })}</div>`,
    );
    expect(over.bodyHtml).toContain('<p>END-AUTHORED</p>');

    // A very large table grows by the wrapper's declarations only, not per cell.
    const huge = table(11000);
    const plainBytes = Buffer.byteLength(renderEmailBody(huge).bodyHtml!, 'utf-8');
    const styledBytes = Buffer.byteLength(renderEmailBody(huge, { font: FONT }).bodyHtml!, 'utf-8');
    expect(styledBytes - plainBytes).toBe(FONT_CSS.length + 1);
  });

  it('Scenario: A font never pushes a body past its size limit', () => {
    const md = `${TABLE_MD}\n\n${'x'.repeat(2000)}TAIL`;
    const bytes = (html: string): number => Buffer.byteLength(html, 'utf-8');

    for (const listStyle of ['default', 'outlook'] as const) {
      const noFont = renderEmailBody(md, { listStyle }).bodyHtml!;
      const wrapperOnly = noFont.replace('<div style="color: #000000;">', `<div style="color: #000000; ${FONT_CSS}">`);
      const full = renderEmailBody(md, { listStyle, font: FONT }).bodyHtml!;
      expect(noFont, listStyle).toContain('TAIL');
      expect(bytes(noFont)).toBeLessThan(bytes(wrapperOnly));
      expect(bytes(wrapperOnly)).toBeLessThan(bytes(full));

      // Room for everything: fully styled, at the limit exactly.
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(full) }), listStyle)
        .toEqual({ body: md, bodyHtml: full });

      // One byte short of the cell styles: the wrapper keeps the font, the cells do not.
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(full) - 1 }), listStyle)
        .toEqual({ body: md, bodyHtml: wrapperOnly, tableCellFontOmitted: true });
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(wrapperOnly) }), listStyle)
        .toEqual({ body: md, bodyHtml: wrapperOnly, tableCellFontOmitted: true });

      // One byte short of the wrapper's font: exactly the output without a font.
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(wrapperOnly) - 1 }), listStyle)
        .toEqual({ body: md, bodyHtml: noFont, fontOmitted: true });
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(noFont) }), listStyle)
        .toEqual({ body: md, bodyHtml: noFont, fontOmitted: true });

      // A body that does not fit even without a font comes back without one,
      // so the caller cuts exactly the bytes it would cut with the font off.
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: bytes(noFont) - 1 }), listStyle)
        .toEqual({ body: md, bodyHtml: noFont, fontOmitted: true });
      expect(renderEmailBody(md, { listStyle, font: FONT, maxBytes: 1 }), listStyle)
        .toEqual({ body: md, bodyHtml: noFont, fontOmitted: true });
    }

    // No table, nothing to omit; with force-black off the fallback is the bare rendering.
    expect(renderEmailBody('Hi', { font: FONT, maxBytes: 1000 }).tableCellFontOmitted).toBeUndefined();
    expect(renderEmailBody('Hi', { font: FONT, forceBlack: false, maxBytes: 11 }))
      .toEqual({ body: 'Hi', bodyHtml: '<p>Hi</p>\n', fontOmitted: true });

    // The limit plays no part without a font, or for html and text.
    expect(renderEmailBody(md, { maxBytes: 10 }).bodyHtml).toBe(renderEmailBody(md).bodyHtml);
    expect(renderEmailBody('<p>x</p>', { format: 'html', font: FONT, maxBytes: 1 }).bodyHtml)
      .toBe('<div style="color: #000000;"><p>x</p></div>');
  });

  it('Scenario: Renderer offers less-styled fallbacks on request', () => {
    const blackOpen = '<div style="color: #000000;">';
    const fontOpen = `<div style="color: #000000; ${FONT_CSS}">`;
    const noFont = renderEmailBody(TABLE_MD).bodyHtml!;
    const wrapperOnly = noFont.replace(blackOpen, fontOpen);
    const full = renderEmailBody(TABLE_MD, { font: FONT });

    // Not unless asked.
    expect(full.fallbacks).toBeUndefined();
    expect(full.wrapperOpen).toBeUndefined();

    // Fully styled: first without the cell styles, then without any font. A
    // rendering with a font names its wrapper tag; the one without is handed
    // on exactly as it was before fonts existed, force-black wrapper unnamed.
    expect(renderEmailBody(TABLE_MD, { font: FONT, fallbacks: true })).toEqual({
      body: TABLE_MD,
      bodyHtml: full.bodyHtml,
      wrapperOpen: fontOpen,
      fallbacks: [
        { bodyHtml: wrapperOnly, wrapperOpen: fontOpen, omits: 'table-cells' },
        { bodyHtml: noFont, omits: 'font' },
      ],
    });

    // Already without cell styles (no room, or no table): only the no-font rendering is left.
    const limit = Buffer.byteLength(wrapperOnly, 'utf-8');
    expect(renderEmailBody(TABLE_MD, { font: FONT, fallbacks: true, maxBytes: limit })).toEqual({
      body: TABLE_MD,
      bodyHtml: wrapperOnly,
      wrapperOpen: fontOpen,
      tableCellFontOmitted: true,
      fallbacks: [{ bodyHtml: noFont, omits: 'font' }],
    });
    // With force-black off the wrapper carries the font alone.
    expect(renderEmailBody('Hi', { font: FONT, forceBlack: false, fallbacks: true })).toEqual({
      body: 'Hi',
      bodyHtml: `<div style="${FONT_CSS}"><p>Hi</p>\n</div>`,
      wrapperOpen: `<div style="${FONT_CSS}">`,
      fallbacks: [{ bodyHtml: '<p>Hi</p>\n', omits: 'font' }],
    });

    // Nothing to give up: no font applied, no font asked for, html, text.
    expect(renderEmailBody(TABLE_MD, { font: FONT, fallbacks: true, maxBytes: limit - 1 }))
      .toEqual({ body: TABLE_MD, bodyHtml: noFont, fontOmitted: true });
    expect(renderEmailBody(TABLE_MD, { fallbacks: true })).toEqual({ body: TABLE_MD, bodyHtml: noFont });
    expect(renderEmailBody('<p>x</p>', { format: 'html', font: FONT, fallbacks: true }))
      .toEqual({ body: '<p>x</p>', bodyHtml: `${blackOpen}<p>x</p></div>` });
    expect(renderEmailBody('<p>x</p>', { format: 'html', forceBlack: false, fallbacks: true }))
      .toEqual({ body: '<p>x</p>', bodyHtml: '<p>x</p>' });
    expect(renderEmailBody('x', { format: 'text', font: FONT, fallbacks: true })).toEqual({ body: 'x' });
  });

  it('Scenario: A provider gives up styling before content', () => {
    const assemble = (authored: { bodyHtml: string }): string => `${authored.bodyHtml}<hr>QUOTED`;
    const quoted = '<hr>QUOTED'.length;
    const full = { bodyHtml: 'FULL-STYLE', wrapperOpen: '<div>' };
    const fallbacks = [{ bodyHtml: 'LESS' }, { bodyHtml: 'NO' }];

    // The preferred rendering is used whenever it fits, and reported as such.
    expect(fitBodyHtml({ bodyHtml: 'FULL' }, fallbacks, assemble, 4 + quoted)).toEqual({ html: 'FULL<hr>QUOTED' });
    // Otherwise the first fallback that fits, by index.
    expect(fitBodyHtml(full, fallbacks, assemble, 4 + quoted)).toEqual({ html: 'LESS<hr>QUOTED', fallbackUsed: 0 });
    expect(fitBodyHtml(full, fallbacks, assemble, 3 + quoted)).toEqual({ html: 'NO<hr>QUOTED', fallbackUsed: 1 });
    // When nothing fits, the last fallback: the caller's own oversize handling
    // then works on what it would have had with no optional styling at all.
    expect(fitBodyHtml(full, fallbacks, assemble, 1 + quoted)).toEqual({ html: 'NO<hr>QUOTED', fallbackUsed: 1 });
    expect(fitBodyHtml(full, [{ bodyHtml: 'LESS' }], assemble, 1)).toEqual({ html: 'LESS<hr>QUOTED', fallbackUsed: 0 });
    // No fallbacks: unchanged behaviour. Sizes are bytes, not characters.
    expect(fitBodyHtml(full, undefined, assemble, 1)).toEqual({ html: 'FULL-STYLE<hr>QUOTED' });
    expect(fitBodyHtml(full, [], assemble, 1)).toEqual({ html: 'FULL-STYLE<hr>QUOTED' });
    expect(fitBodyHtml({ bodyHtml: 'ééé' }, [{ bodyHtml: 'éé' }, { bodyHtml: 'e' }], assemble, 3 + quoted))
      .toEqual({ html: 'e<hr>QUOTED', fallbackUsed: 1 });
    // Each rendering reaches the assembler whole, wrapper tag included.
    const seen: unknown[] = [];
    fitBodyHtml(full, fallbacks, authored => { seen.push(authored); return assemble(authored); }, 3 + quoted);
    expect(seen).toEqual([full, ...fallbacks]);
  });

  it('leaves text that looks like a cell slot or a styled cell exactly as written', () => {
    const rawCell = `<td data-font-slot="00000000-0000-0000-0000-000000000000" style="${FONT_CSS}">raw</td>`;
    const md = [
      'A `data-font-slot="x"` mention.',
      '',
      `<table><tr>${rawCell}</tr></table>`,
      '',
      '| a |',
      '| - |',
      '| 1 |',
    ].join('\n');
    const styled = renderEmailBody(md, { font: FONT }).bodyHtml!;
    expect(styled).toContain('<code>data-font-slot=&quot;x&quot;</code>');
    expect(styled).toContain(rawCell);
    expect(styled).toContain(`<td style="${FONT_CSS}">1</td>`);
    // Short of room for the cell styles, the author's own cell is still untouched.
    const unstyled = renderEmailBody(md, { font: FONT, maxBytes: Buffer.byteLength(styled, 'utf-8') - 1 });
    expect(unstyled.tableCellFontOmitted).toBe(true);
    expect(unstyled.bodyHtml).toContain(rawCell);
    expect(unstyled.bodyHtml).toContain('<td>1</td>');
  });

  it('does not rewrite a raw HTML table written inside markdown', () => {
    const md = 'Before\n\n<table><tr><td>raw</td></tr></table>\n\nAfter';
    expect(renderEmailBody(md, { font: FONT }).bodyHtml).toContain('<table><tr><td>raw</td></tr></table>');
  });
});

describe('content-engine/Frontmatter Format Override', () => {
  it('Scenario: Format declared in frontmatter', () => {
    const { frontmatter, body } = parseFrontmatter(
      '---\nformat: text\n---\n### Not rendered',
    );
    expect(frontmatter?.format).toBe('text');
    expect(body).toBe('### Not rendered');
  });

  it('Scenario: force_black declared in frontmatter', () => {
    const { frontmatter } = parseFrontmatter(
      '---\nforce_black: false\n---\nBody',
    );
    expect(frontmatter?.force_black).toBe(false);
  });

  it('Scenario: Font declared in frontmatter', () => {
    const { frontmatter, body } = parseFrontmatter(
      '---\nfont_family: "Segoe UI", Arial, sans-serif\nfont_size: "11pt"\n---\nBody',
    );
    expect(frontmatter?.font_family).toBe('"Segoe UI", Arial, sans-serif');
    expect(frontmatter?.font_size).toBe('11pt');
    expect(body).toBe('Body');

    // Quotes around every name survive, so the list still parses name by name.
    expect(parseFrontmatter('---\nfont_family: "Segoe UI", "Arial"\n---\nB').frontmatter?.font_family)
      .toBe('"Segoe UI", "Arial"');
    // An unusable value is kept for the action to reject, not dropped here.
    expect(parseFrontmatter('---\nfont_family: Arial; color: red\n---\nB').frontmatter?.font_family)
      .toBe('Arial; color: red');
    // A blank value, quoted or not, is not a font.
    expect(parseFrontmatter('---\nsubject: S\nfont_family:\nfont_size:\n---\nB').frontmatter)
      .toEqual({ subject: 'S' });
    expect(parseFrontmatter('---\nsubject: S\nfont_family: ""\nfont_size: \'  \'\n---\nB').frontmatter)
      .toEqual({ subject: 'S' });
    // A lone quote is malformed, not blank: it is kept so the action rejects it.
    expect(parseFrontmatter('---\nfont_size: "\nfont_family: \'\n---\nB').frontmatter)
      .toEqual({ font_size: '"', font_family: "'" });
  });
});

// Issue #228: numbered items with lettered sub-paragraphs, verbatim from the issue.
const OUTLOOK_REPRO_INDENTED = `1. **Apples are the first topic.** Apples grow on trees.

   **_a. Red apples_**_._ Sweeter.

   **_b. Green apples_**_._ Sharper.

2. **Pears are the second topic.** Pears ripen after picking.

   **_a. Soft pears_**_._ Eat within a few days.

3. **Plums are the third topic.** Short season.
`;
const OUTLOOK_REPRO_UNINDENTED = OUTLOOK_REPRO_INDENTED.replace(/^ {3}/gm, '');

// Outlook's own saved shape for the repro (issue #228, "Outlook's own shape").
const OUTLOOK_REPRO_EXPECTED = [
  '<ol start="1">\n<li><p><strong>Apples are the first topic.</strong> Apples grow on trees.</p>\n</li>\n</ol>\n',
  '<p style="margin-left:80px"><strong><em>a. Red apples</em></strong><em>.</em> Sweeter.</p>\n',
  '<p style="margin-left:80px"><strong><em>b. Green apples</em></strong><em>.</em> Sharper.</p>\n',
  '<ol start="2">\n<li><p><strong>Pears are the second topic.</strong> Pears ripen after picking.</p>\n</li>\n</ol>\n',
  '<p style="margin-left:80px"><strong><em>a. Soft pears</em></strong><em>.</em> Eat within a few days.</p>\n',
  '<ol start="3">\n<li><p><strong>Plums are the third topic.</strong> Short season.</p>\n</li>\n</ol>\n',
].join('');

// Issue #227: a list item whose nested list is followed by a paragraph. The
// issue gives the HTML; this is the markdown that GFM renders to that shape,
// plus a following item so the list has to reopen.
const NESTED_REPRO_INDENTED = `1. **ITEM 2 lead-in.** Body ending with a colon:

   - BULLET a;
   - BULLET b.

   AFTER-BULLETS paragraph. It should appear below the bullets.

2. **ITEM 3.** Next item.
`;
const NESTED_REPRO_UNINDENTED = NESTED_REPRO_INDENTED.replace('   AFTER-BULLETS', 'AFTER-BULLETS');

// Outlook's own surviving shape for the repro: lead-in and bullets stay in the
// list; the follow-on paragraph leaves it at the sub-paragraph margin.
const NESTED_REPRO_EXPECTED = [
  '<ol start="1">\n<li><p><strong>ITEM 2 lead-in.</strong> Body ending with a colon:</p>\n',
  '<ul>\n<li>BULLET a;</li>\n<li>BULLET b.</li>\n</ul>\n</li>\n</ol>\n',
  '<p style="margin-left:80px">AFTER-BULLETS paragraph. It should appear below the bullets.</p>\n',
  '<ol start="2">\n<li><p><strong>ITEM 3.</strong> Next item.</p>\n</li>\n</ol>\n',
].join('');

function outlook(md: string): string {
  return renderEmailBody(md, { listStyle: 'outlook', forceBlack: false }).bodyHtml!;
}
function standard(md: string): string {
  return renderEmailBody(md, { forceBlack: false }).bodyHtml!;
}

describe('email-write/Outlook List Style', () => {
  it("Scenario: Indented sub-paragraphs render in Outlook's split-list shape", () => {
    const html = outlook(OUTLOOK_REPRO_INDENTED);
    expect(html).toBe(OUTLOOK_REPRO_EXPECTED);
    expect([...html.matchAll(/<ol start="(\d+)">/g)].map(m => m[1])).toEqual(['1', '2', '3']);
    expect(html.match(/<p style="margin-left:80px">/g)).toHaveLength(3);
    // Each <li> holds only the item's own first paragraph.
    for (const li of html.match(/<li>[^]*?<\/li>/g)!) {
      expect(li.match(/<p[ >]/g)).toHaveLength(1);
    }
  });

  it('Scenario: Unindented sub-paragraphs render identically', () => {
    expect(outlook(OUTLOOK_REPRO_UNINDENTED)).toBe(outlook(OUTLOOK_REPRO_INDENTED));
    expect(outlook(OUTLOOK_REPRO_UNINDENTED)).toBe(OUTLOOK_REPRO_EXPECTED);
  });

  it("Scenario: A list's own start number is respected", () => {
    const html = outlook('3. Third\n\n   a. sub\n\n4. Fourth\n');
    expect(html).toBe(
      '<ol start="3">\n<li><p>Third</p>\n</li>\n</ol>\n'
      + '<p style="margin-left:80px">a. sub</p>\n'
      + '<ol start="4">\n<li><p>Fourth</p>\n</li>\n</ol>\n',
    );
    // Unindented variant with explicit continuing numbers gives the same.
    expect(outlook('3. Third\n\na. sub\n\n4. Fourth\n')).toBe(html);
  });

  it('Scenario: Lists with nothing to reshape are unchanged', () => {
    const bodies = [
      '- one\n\n  continuation of one\n\n- two\n',
      '1. one\n2. two\n3. three\n',
      '1. one\n\n2. two\n',
      '### Heading\n\nIntro line\nsecond line\n\n| a | b |\n|---|---|\n| 1 | 2 |\n',
      'Some prose.\n\n1. first\n2. second\n\nClosing prose.\n',
      '1. one\n2. two\n\nInterlude.\n\n1. restarted\n',
      '> 1. quoted\n>\n>    quoted continuation\n',
      '- [ ] task\n- [x] done\n',
      '',
    ];
    for (const md of bodies) {
      expect(outlook(md)).toBe(standard(md));
    }
  });

  it('Scenario: Items containing a nested list stay whole', () => {
    // Nested list as the item's last block: nothing for Outlook to reorder.
    const last = '1. Parent\n\n   - child a\n   - child b\n\n2. Next\n';
    expect(outlook(last)).toBe(standard(last));
    // Two nested lists, or a non-paragraph block after the nested list, cannot be
    // moved out as margin paragraphs; the item keeps everything (issue #227 scope).
    for (const md of [
      '1. Parent\n\n   - a\n\n   between\n\n   1. b\n\n   after\n\n2. Next\n',
      '1. Parent\n\n   - a\n\n   ```\n   code\n   ```\n\n2. Next\n',
      '1. Parent\n\n   - a\n\n   > quoted\n\n2. Next\n',
      '- [ ] task\n\n  - a\n\n  after\n',
    ]) {
      expect(outlook(md)).toBe(standard(md));
    }

    // A tight nested-list item inside a reshaped chain keeps marked's own
    // markup — no paragraph wrapper is added to it (peer-review finding).
    const tight = '1. Parent\n   - child\n\na. bridge\n\n2. Next\n';
    const defaultItem = standard(tight).match(/<li>Parent[^]*?<\/ul>\n<\/li>/)![0];
    expect(defaultItem).toBe('<li>Parent<ul>\n<li>child</li>\n</ul>\n</li>');
    expect(outlook(tight)).toBe(
      `<ol start="1">\n${defaultItem}\n</ol>\n`
      + '<p style="margin-left:80px">a. bridge</p>\n'
      + '<ol start="2">\n<li><p>Next</p>\n</li>\n</ol>\n',
    );
  });

  it('Scenario: Content after a nested list moves out of the item', () => {
    // Issue #227 repro (markdown equivalent of the issue's HTML), plus a next item.
    const html = outlook(NESTED_REPRO_INDENTED);
    expect(html).toBe(NESTED_REPRO_EXPECTED);
    // Order: lead-in, bullets, then the follow-on paragraph — outside the list.
    const lead = html.indexOf('ITEM 2 lead-in.');
    const bulletA = html.indexOf('BULLET a;');
    const bulletB = html.indexOf('BULLET b.');
    const after = html.indexOf('AFTER-BULLETS');
    expect(lead).toBeLessThan(bulletA);
    expect(bulletA).toBeLessThan(bulletB);
    expect(bulletB).toBeLessThan(after);
    expect(html.lastIndexOf('</ol>', after)).toBeGreaterThan(bulletB);
    for (const li of html.match(/<li>[^]*?<\/li>\n<\/ol>/g)!) {
      expect(li).not.toContain('AFTER-BULLETS');
    }

    // Several follow-on paragraphs all move out, in order, at the same margin;
    // other items in the chain keep #228's treatment.
    const many = outlook('1. One\n\n   a. sub\n\n2. Two:\n\n   - x\n\n   p1\n\n   p2\n\n3. Three\n');
    expect(many).toBe(
      '<ol start="1">\n<li><p>One</p>\n</li>\n</ol>\n'
      + '<p style="margin-left:80px">a. sub</p>\n'
      + '<ol start="2">\n<li><p>Two:</p>\n<ul>\n<li>x</li>\n</ul>\n</li>\n</ol>\n'
      + '<p style="margin-left:80px">p1</p>\n'
      + '<p style="margin-left:80px">p2</p>\n'
      + '<ol start="3">\n<li><p>Three</p>\n</li>\n</ol>\n',
    );

    // A list's own start number carries through, and a nested ordered list
    // is treated like a nested bullet list.
    expect(outlook('4. Four:\n\n   1. x\n   2. y\n\n   after\n\n5. Five\n')).toBe(
      '<ol start="4">\n<li><p>Four:</p>\n<ol>\n<li>x</li>\n<li>y</li>\n</ol>\n</li>\n</ol>\n'
      + '<p style="margin-left:80px">after</p>\n'
      + '<ol start="5">\n<li><p>Five</p>\n</li>\n</ol>\n',
    );
  });

  it('Scenario: Follow-on paragraph indentation does not change the output', () => {
    expect(outlook(NESTED_REPRO_UNINDENTED)).toBe(outlook(NESTED_REPRO_INDENTED));
    // Tight lead-in (no blank line before the nested list) gives the same too.
    expect(outlook(NESTED_REPRO_INDENTED.replace(':\n\n   - BULLET a', ':\n   - BULLET a')))
      .toBe(NESTED_REPRO_EXPECTED);
  });

  it('Scenario: Bullet-list items with content after a nested list are split', () => {
    const md = '- Lead:\n\n  - a\n  - b\n\n  After\n\n- Next\n\n  continuation of next\n';
    expect(outlook(md)).toBe(
      '<ul>\n<li><p>Lead:</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n</li>\n</ul>\n'
      + '<p style="margin-left:80px">After</p>\n'
      // The other item keeps marked's own markup, continuation paragraph included.
      + '<ul>\n<li><p>Next</p>\n<p>continuation of next</p>\n</li>\n</ul>\n',
    );
  });

  it('Scenario: Closing prose and restarted lists are not indented', () => {
    const md = '1. One\n\n   a. sub\n\n2. Two\n\nThanks,\nSteven\n\n1. A new list\n\n   x. its sub\n';
    const html = outlook(md);
    expect(html).toContain('<p>Thanks,<br>Steven</p>\n');
    expect(html).not.toContain('margin-left:80px">Thanks');
    // The restarted list is its own chain, starting again at 1.
    expect([...html.matchAll(/<ol start="(\d+)">/g)].map(m => m[1])).toEqual(['1', '2', '1']);
    expect(html).toContain('<p style="margin-left:80px">x. its sub</p>');
  });

  it('Scenario: Omitting list_style leaves rendering unchanged', () => {
    // Golden string: the pre-#228 rendering of the repro, captured from main.
    const golden = '<div style="color: #000000;"><ol>\n'
      + '<li><p><strong>Apples are the first topic.</strong> Apples grow on trees.</p>\n'
      + '<p><strong><em>a. Red apples</em></strong><em>.</em> Sweeter.</p>\n'
      + '<p><strong><em>b. Green apples</em></strong><em>.</em> Sharper.</p>\n'
      + '</li>\n'
      + '<li><p><strong>Pears are the second topic.</strong> Pears ripen after picking.</p>\n'
      + '<p><strong><em>a. Soft pears</em></strong><em>.</em> Eat within a few days.</p>\n'
      + '</li>\n'
      + '<li><p><strong>Plums are the third topic.</strong> Short season.</p>\n'
      + '</li>\n'
      + '</ol>\n</div>';
    expect(renderEmailBody(OUTLOOK_REPRO_INDENTED).bodyHtml).toBe(golden);
    expect(renderEmailBody(OUTLOOK_REPRO_INDENTED, { listStyle: 'default' }).bodyHtml).toBe(golden);

    // Same for the issue #227 repro: default mode keeps marked's nesting.
    const nestedGolden = '<div style="color: #000000;"><ol>\n'
      + '<li><p><strong>ITEM 2 lead-in.</strong> Body ending with a colon:</p>\n'
      + '<ul>\n<li>BULLET a;</li>\n<li>BULLET b.</li>\n</ul>\n'
      + '<p>AFTER-BULLETS paragraph. It should appear below the bullets.</p>\n'
      + '</li>\n'
      + '<li><p><strong>ITEM 3.</strong> Next item.</p>\n'
      + '</li>\n'
      + '</ol>\n</div>';
    expect(renderEmailBody(NESTED_REPRO_INDENTED).bodyHtml).toBe(nestedGolden);
    expect(renderEmailBody(NESTED_REPRO_INDENTED, { listStyle: 'default' }).bodyHtml).toBe(nestedGolden);
  });

  it('Scenario: list_style is ignored for html and text formats', () => {
    for (const format of ['html', 'text'] as const) {
      expect(renderEmailBody(OUTLOOK_REPRO_INDENTED, { format, listStyle: 'outlook' }))
        .toEqual(renderEmailBody(OUTLOOK_REPRO_INDENTED, { format }));
    }
  });

  it('keeps the force-black wrapper around the reshaped HTML', () => {
    const { bodyHtml, body } = renderEmailBody(OUTLOOK_REPRO_INDENTED, { listStyle: 'outlook' });
    expect(bodyHtml).toBe(`<div style="color: #000000;">${OUTLOOK_REPRO_EXPECTED}</div>`);
    expect(body).toBe(OUTLOOK_REPRO_INDENTED);
  });

  it('parses list_style from frontmatter and ignores unknown values', () => {
    expect(parseFrontmatter('---\nlist_style: Outlook\n---\nBody').frontmatter?.list_style).toBe('outlook');
    expect(parseFrontmatter('---\nlist_style: fancy\n---\nBody').frontmatter).toBeUndefined();
  });
});
