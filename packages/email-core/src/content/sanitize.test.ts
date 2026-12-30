import { describe, it, expect } from 'vitest';
import { htmlToMarkdown, normalizeEncoding, generateAttachmentSummary, unescapeMarkdownPunctuation, transformEmailContent, MAX_HTML_NESTING_DEPTH } from './sanitize.js';

describe('content-engine/HTML to Token-Efficient Markdown', () => {
  it('Scenario: HTML with tracking pixel', () => {
    const html = '<p>Hello world</p><img src="https://tracker.example.com/pixel.gif" width="1" height="1"><p>Goodbye</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('tracker.example.com');
    expect(result).not.toContain('<img');
    expect(result).toContain('Hello world');
    expect(result).toContain('Goodbye');
  });

  it('Scenario: Table preservation', () => {
    const html = `<table>
      <tr><th>Name</th><th>Amount</th></tr>
      <tr><td>Alice</td><td>$100</td></tr>
      <tr><td>Bob</td><td>$200</td></tr>
    </table>`;
    const result = htmlToMarkdown(html);

    // Library may pad columns for alignment; use flexible matching
    expect(result).toMatch(/\|\s*Name\s*\|\s*Amount\s*\|/);
    expect(result).toMatch(/\|\s*-+\s*\|\s*-+\s*\|/);
    expect(result).toMatch(/\|\s*Alice\s*\|\s*\$100\s*\|/);
    expect(result).toMatch(/\|\s*Bob\s*\|\s*\$200\s*\|/);
  });

  // --- New image preservation tests ---

  it('Scenario: Non-tracking image preserved as markdown link', () => {
    const html = '<p>See chart:</p><img src="https://example.com/chart.png" alt="Q1 Revenue"><p>End</p>';
    const result = htmlToMarkdown(html);

    expect(result).toContain('![Q1 Revenue](https://example.com/chart.png)');
    expect(result).toContain('See chart:');
  });

  it('Scenario: CID inline image preserved as markdown link', () => {
    const html = '<p>Logo:</p><img src="cid:image001"><p>End</p>';
    const result = htmlToMarkdown(html);

    expect(result).toContain('![](cid:image001)');
  });

  it('Scenario: Image with no alt text', () => {
    const html = '<img src="https://example.com/photo.jpg">';
    const result = htmlToMarkdown(html);

    expect(result).toContain('![](https://example.com/photo.jpg)');
  });

  it('Scenario: Tracking pixel via attributes stripped', () => {
    const html = '<p>Hi</p><img src="https://track.co/px" width="1" height="1"><p>Bye</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
    expect(result).toContain('Hi');
    expect(result).toContain('Bye');
  });

  it('Scenario: Tracking pixel with interleaved attributes', () => {
    const html = '<img height="1" src="https://track.co/px" width="1">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
  });

  it('Scenario: Tracking pixel via inline CSS stripped', () => {
    const html = '<img src="https://track.co/px" style="width:1px;height:1px">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
  });

  it('Scenario: Tracking pixel mixed attribute and CSS', () => {
    const html = '<img src="https://track.co/px" width="1" style="height:1px">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
  });

  it('Scenario: Zero-size tracking pixel stripped', () => {
    const html = '<img src="https://track.co/px" width="0" height="0">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
  });

  it('Scenario: False positive guard for max-width', () => {
    const html = '<img src="https://example.com/banner.png" style="max-width:1px; height:400px" width="600" height="400">';
    const result = htmlToMarkdown(html);

    // Should NOT be stripped — max-width:1px is not the same as width:1px
    expect(result).toContain('example.com/banner.png');
  });

  it('Scenario: Hidden self-closing image stripped', () => {
    const html = '<p>Visible</p><img style="display:none" src="https://spy.com/px">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('spy.com');
    expect(result).toContain('Visible');
  });

  it('Scenario: Hidden image with hidden attribute', () => {
    const html = '<img hidden src="https://spy.com/px"><p>Visible</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('spy.com');
    expect(result).toContain('Visible');
  });

  it('Scenario: Data URI image stripped', () => {
    const html = '<p>Before</p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg"><p>After</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('data:image');
    expect(result).toContain('Before');
    expect(result).toContain('After');
  });

  it('Scenario: Mixed tracker and real image', () => {
    const html = '<img src="https://track.co/px" width="1" height="1"><img src="https://example.com/chart.png" alt="Chart">';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
    expect(result).toContain('![Chart](https://example.com/chart.png)');
  });

  it('Scenario: Image inside link preserved', () => {
    const html = '<a href="https://example.com"><img src="https://example.com/chart.png" alt="Chart"></a>';
    const result = htmlToMarkdown(html);

    // Should contain the image, not be stripped
    expect(result).toContain('Chart');
    expect(result).toContain('example.com');
  });

  it('Scenario: Tracker inside link cleaned up', () => {
    const html = '<a href="https://example.com"><img src="https://track.co/px" width="1" height="1"></a>';
    const result = htmlToMarkdown(html);

    // Should not leave an empty link like [](url)
    expect(result).not.toContain('track.co');
    expect(result).not.toMatch(/\[\s*\]\([^)]+\)/);
  });

  it('Scenario: Tracker inside link inside table cell', () => {
    const html = '<table><tr><td><a href="https://example.com"><img src="https://track.co/px" width="1" height="1"></a>Text</td></tr></table>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('track.co');
  });

  it('Scenario: Alt text with special characters', () => {
    const html = '<img src="https://example.com/x.png" alt="Revenue ] Q1 [data]">';
    const result = htmlToMarkdown(html);

    // Special chars should be escaped in the alt text
    expect(result).toContain('example.com/x.png');
    expect(result).toContain('Revenue');
  });

  it('Scenario: URL with spaces and parens', () => {
    const html = '<img src="https://example.com/a b(1).png" alt="test">';
    const result = htmlToMarkdown(html);

    // URL should be wrapped in angle brackets or encoded
    expect(result).toContain('example.com/a b(1).png');
    expect(result).toContain('test');
  });

  it('Scenario: Hidden div container stripped', () => {
    const html = '<div style="display:none">secret tracking text</div><p>Visible content</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('secret tracking text');
    expect(result).toContain('Visible content');
  });

  it('Scenario: Hidden table row stripped', () => {
    const html = '<table><tr><th>A</th></tr><tr style="display:none"><td>hidden</td></tr><tr><td>visible</td></tr></table>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('hidden');
    expect(result).toContain('visible');
  });

  it('Scenario: Script content stripped', () => {
    const html = '<script>alert("xss")</script><p>Clean content</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('alert');
    expect(result).not.toContain('xss');
    expect(result).toContain('Clean content');
  });

  it('Scenario: Style content stripped', () => {
    const html = '<style>.hidden{color:red}</style><p>Clean content</p>';
    const result = htmlToMarkdown(html);

    expect(result).not.toContain('color:red');
    expect(result).not.toContain('.hidden');
    expect(result).toContain('Clean content');
  });

  it('Scenario: Blockquote preserved', () => {
    const html = '<blockquote>Quoted text here</blockquote>';
    const result = htmlToMarkdown(html);

    expect(result).toContain('>');
    expect(result).toContain('Quoted text here');
  });
});

// Made-up bodies. `repeats` is far past the limit.
describe('content-engine/HTML Nesting Limit', () => {
  // Several times the nesting limit, and small enough that the slowest shape
  // stays well inside the time budget on an instrumented CI run with the
  // pinned parser.
  const repeats = 2000;
  const wrap = (inner: string, depth: number): string => `${'<div>'.repeat(depth)}${inner}${'</div>'.repeat(depth)}`;
  const pastLimit = (inner: string): string => wrap(inner, MAX_HTML_NESTING_DEPTH + 50);

  const deepBodies: Array<[shape: string, html: string, expected: string]> = [
    ['closed divs', `${'<div>'.repeat(repeats)}deep text${'</div>'.repeat(repeats)}`, 'deep text'],
    ['closed tables', `${'<table><tr><td>'.repeat(repeats)}deep text${'</td></tr></table>'.repeat(repeats)}`, 'deep text'],
    ['closed lists', `${'<ul><li>'.repeat(repeats)}deep text${'</li></ul>'.repeat(repeats)}`, 'deep text'],
    ['closed quotes', `${'<blockquote>'.repeat(repeats)}deep text${'</blockquote>'.repeat(repeats)}`, '> deep text'],
    ['closed inline tags', `${'<b><i><span>'.repeat(repeats)}deep text${'</span></i></b>'.repeat(repeats)}`, 'deep text'],
    ['unclosed divs', `${'<div>'.repeat(repeats)}deep text`, 'deep text'],
    ['unclosed mixed tags', `${'<div><span><b>'.repeat(repeats)}deep text`, 'deep text'],
    ['unclosed tables', `<p>deep text</p>${'<table><tr><td>'.repeat(repeats)}`, 'deep text'],
  ];

  it('Scenario: Deeply nested HTML body', () => {
    for (const [shape, html, expected] of deepBodies) {
      const started = performance.now();
      const result = htmlToMarkdown(html);
      const elapsedMs = performance.now() - started;

      expect(result, shape).toBe(expected);
      // Milliseconds in practice; the wide margin keeps a loaded machine green.
      expect(elapsedMs, shape).toBeLessThan(5000);
    }
  });

  it('Scenario: Nesting at the limit keeps markdown structure', () => {
    // wrappers > table > tr > th: the cells are the deepest elements.
    const inner = '<h2>Agenda</h2><p>See <b>notes</b></p><table><tr><th>Item</th><th>Owner</th></tr><tr><td>Budget</td><td>Dana</td></tr></table>';
    const atLimit = htmlToMarkdown(wrap(inner, MAX_HTML_NESTING_DEPTH - 3));
    expect(atLimit).toContain('## Agenda');
    expect(atLimit).toContain('See **notes**');
    expect(atLimit).toMatch(/\|\s*Item\s*\|\s*Owner\s*\|/);
    expect(atLimit).toMatch(/\|\s*Budget\s*\|\s*Dana\s*\|/);

    // One element level deeper: the same text without the structure.
    expect(htmlToMarkdown(wrap(inner, MAX_HTML_NESTING_DEPTH - 2))).toBe(
      ['Agenda', '', 'See notes', '', 'Item', '', 'Owner', '', 'Budget', '', 'Dana'].join('\n'),
    );

    // The limit counts elements: a heading that is itself the 500th level
    // converts, one that is the 501st does not.
    expect(htmlToMarkdown(wrap('<h2>Agenda</h2>', MAX_HTML_NESTING_DEPTH - 1))).toBe('## Agenda');
    expect(htmlToMarkdown(wrap('<h2>Agenda</h2>', MAX_HTML_NESTING_DEPTH))).toBe('Agenda');

    // Levels count from the outermost element as received, so in a full
    // document <html> and <body> are levels 1 and 2.
    const page = (content: string): string =>
      `<!DOCTYPE html><html><head><title>Subject</title><style>p { margin: 0 }</style></head><body>${content}</body></html>`;
    expect(htmlToMarkdown(page(wrap('<h2>Agenda</h2>', MAX_HTML_NESTING_DEPTH - 3)))).toBe('## Agenda');
    expect(htmlToMarkdown(page(wrap('<h2>Agenda</h2>', MAX_HTML_NESTING_DEPTH - 2)))).toBe('Agenda');
  });

  it('Scenario: Quoted text stays marked in a deeply nested body', () => {
    const inner = '<p>Latest reply</p><blockquote><p>Earlier message</p><p>Second paragraph</p><blockquote>Oldest message</blockquote></blockquote><p>After the quote</p>';
    expect(htmlToMarkdown(pastLimit(inner))).toBe([
      'Latest reply',
      '',
      '> Earlier message',
      '>',
      '> Second paragraph',
      '>',
      '> Oldest message',
      '',
      'After the quote',
    ].join('\n'));
  });

  it('Scenario: Hidden content left out of a deeply nested body', () => {
    const inner = [
      '<h1>Title</h1>',
      '<p>First &amp; second   line</p>',
      '<div style="display:none">hidden preheader</div>',
      '<p hidden>hidden paragraph</p>',
      '<script>var notText = 1;</script><style>.x { color: red }</style>',
      '<ul><li>one</li><li>two</li></ul>',
      '<p>before<br>after</p>',
      '<p>See <a href="https://example.com/doc">the <b>doc</b></a> today</p>',
      '<img src="https://example.com/chart.png" alt="chart">',
    ].join('');

    expect(htmlToMarkdown(pastLimit(inner))).toBe([
      'Title',
      '',
      'First & second line',
      '',
      'one',
      '',
      'two',
      '',
      'before',
      'after',
      '',
      'See the doc today',
    ].join('\n'));
  });

  // Whole-text-node examples; see textOnlyMarkdownOf for syntax split across inline elements.
  it('escapes literal markdown characters the same way at any depth', () => {
    const paragraphs = [
      'Literal \\[1\\] with *stars*, _underscores_, `ticks` and [brackets]',
      '# not a heading',
      '- not a bullet',
      '+ not a bullet either',
      '3. not a list',
      '&gt; not a quote',
      'see nipsco[.]com and note [1]',
    ];
    for (const text of paragraphs) {
      const inner = `<p>${text}</p>`;
      expect(htmlToMarkdown(pastLimit(inner)), text).toBe(htmlToMarkdown(wrap(inner, 5)));
      expect(transformEmailContent(undefined, pastLimit(inner)), text).toBe(transformEmailContent(undefined, wrap(inner, 5)));
    }
    expect(transformEmailContent(undefined, pastLimit('<p>see nipsco[.]com and note [1]</p>'))).toBe('see nipsco[.]com and note [1]');
    // Same result in both paths for syntax split across inline elements, too.
    const split = '<p><span>#</span><span> Heading</span></p>';
    expect(htmlToMarkdown(pastLimit(split))).toBe(htmlToMarkdown(wrap(split, 5)));
  });

  it('puts a blank line between a quote and the unquoted text around it', () => {
    expect(htmlToMarkdown(pastLimit('before<blockquote>quoted</blockquote>after'))).toBe('before\n\n> quoted\n\nafter');
  });

  it('keeps ordinary deep mail as full markdown (long quoted thread, nested layout tables)', () => {
    const thread = `${'<div class="gmail_quote"><blockquote><div dir="ltr">'.repeat(60)}earliest message${'</div></blockquote></div>'.repeat(60)}`;
    expect(htmlToMarkdown(thread)).toBe(`${'>'.repeat(60)} earliest message`);

    const layout = `${'<table><tbody><tr><td>'.repeat(25)}<img src="https://example.com/offer.png" alt="Offer">${'</td></tr></tbody></table>'.repeat(25)}`;
    expect(htmlToMarkdown(layout)).toContain('![Offer](https://example.com/offer.png)');
  });

  it('appends the attachment summary to a deeply nested body too', () => {
    const result = transformEmailContent(undefined, pastLimit('<p>deep text</p>'), [
      { id: 'a1', filename: 'notes.pdf', mimeType: 'application/pdf', size: 2048, isInline: false },
    ]);
    expect(result).toBe('deep text\n\nAttachments: notes.pdf (2KB)');
  });
});

// Output pinned on markup where the parser's reading of omitted end tags,
// comments and attribute character references decides the result.
describe('content-engine/HTML to Token-Efficient Markdown — loosely written markup', () => {
  it('reads table rows and cells whose end tags are left out', () => {
    expect(htmlToMarkdown('<table><tr><td>Name<td>Role<tr><td>Dana<td>Counsel</table><p>After the table</p>')).toBe(
      ['| Name | Role    |', '| ---- | ------- |', '| Dana | Counsel |', '', 'After the table'].join('\n'),
    );
  });

  it('keeps the rows of a table whose caption, colgroup and thead end tags are left out', () => {
    // The rows and cells are right; the unclosed caption still runs into the first header cell.
    const html = '<table><caption>Q1 totals<colgroup><col><col><thead><tr><th>Region<th>Total<tbody><tr><td>North<td>12<tr><td>South<td>9</table>';
    expect(htmlToMarkdown(html)).toBe(
      ['| Q1 totals|  Region | Total |', '| ------------------ | ----- |', '| North              | 12    |', '| South              | 9     |'].join('\n'),
    );
  });

  it('starts a new heading when a heading of another level opens', () => {
    expect(htmlToMarkdown('<h1>Title<h2>Subtitle<p>Body text')).toBe('# Title\n\n## SubtitleBody text');
  });

  it('separates definition terms that follow an unclosed paragraph', () => {
    expect(htmlToMarkdown('<dl><dt><p>Term<dd>Definition</dl>')).toBe('Term\n\nDefinition');
  });

  it('ends comments where the HTML standard does', () => {
    expect(htmlToMarkdown('<p>Before<!-- a comment -->After</p><p>Second<!--> kept --> tail</p><!-- never closed <p>dropped</p>')).toBe(
      'BeforeAfterSecond kept --> tail',
    );
  });

  it('leaves an ampersand in an image URL alone when it is not a character reference', () => {
    expect(htmlToMarkdown('<img src="https://example.com/logo?ref=&copy=nav" alt="Logo">')).toBe(
      '![Logo](https://example.com/logo?ref=&copy=nav)',
    );
  });
});

describe('content-engine/Encoding Handling', () => {
  it('Scenario: Non-UTF8 email', () => {
    // Create a buffer with ISO-8859-1 encoded content (é = 0xe9)
    const latin1Buffer = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0xe9]);

    const result = normalizeEncoding(latin1Buffer, 'iso-8859-1');
    expect(result).toContain('Hello');
    expect(result).toContain('é');
  });
});

describe('content-engine/Attachment Summary', () => {
  it('Scenario: Attachment list in body', () => {
    const attachments = [
      { id: '1', filename: 'contract.docx', mimeType: 'application/docx', size: 245 * 1024, isInline: false },
      { id: '2', filename: 'logo.png', mimeType: 'image/png', size: 50 * 1024, isInline: true },
      { id: '3', filename: 'data.xlsx', mimeType: 'application/xlsx', size: 1.2 * 1024 * 1024, isInline: false },
    ];

    const result = generateAttachmentSummary(attachments);
    expect(result).toContain('contract.docx (245KB)');
    expect(result).toContain('logo.png (inline)');
    expect(result).toContain('data.xlsx (1.2MB)');
    expect(result).toMatch(/^Attachments: /);
  });
});

describe('content-engine/Unescape Markdown Punctuation (issue #79)', () => {
  it('unescapes footnote-style refs', () => {
    expect(unescapeMarkdownPunctuation('See \\[1\\] and \\[2\\]')).toBe('See [1] and [2]');
  });

  it('unescapes URL obfuscation pattern', () => {
    expect(unescapeMarkdownPunctuation('Visit nipsco\\[.\\]com today')).toBe('Visit nipsco[.]com today');
  });

  it('unescapes bare parens in prose', () => {
    expect(unescapeMarkdownPunctuation('Note \\(important\\) detail')).toBe('Note (important) detail');
  });

  it('preserves inline links', () => {
    const md = 'See [docs](https://example.com) for info';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves inline images', () => {
    const md = '![Q1 Revenue](https://example.com/chart.png)';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves images with escaped brackets in alt text', () => {
    const md = '![Revenue \\[Q1\\]](https://example.com/x.png)';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves images with angle-bracket destinations', () => {
    const md = '![test](<https://example.com/a b(1).png>)';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves titled images with parens in title', () => {
    const md = '![x](https://example.com/x.png "Q(1) chart")';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves links with depth-1 balanced parens in URL', () => {
    const md = '[docs](https://example.com?a=(b))';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves reference-style links and definitions', () => {
    const md = 'See [docs][1] for info\n\n[1]: https://example.com';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves escapes inside inline code spans', () => {
    const md = 'Use `\\[escaped\\]` syntax';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves escapes inside 3-backtick code spans (CommonMark allows any run length)', () => {
    // NHM emits 3-backtick delimiters (with surrounding spaces) when the inline
    // code content itself contains 2 backticks. The escapes inside must survive.
    const md = 'Use ``` ``\\[x\\]`` ``` literally';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves escapes inside 4-backtick code spans', () => {
    const md = 'See ```` ```\\[x\\]``` ```` here';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves escapes inside fenced code blocks', () => {
    const md = 'Example:\n\n```\n\\[in fence\\]\n```\n';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('preserves links containing code spans (nested constructs)', () => {
    const md = '[`code`](https://example.com)';
    expect(unescapeMarkdownPunctuation(md)).toBe(md);
  });

  it('handles mixed escaped prose and valid links', () => {
    const md = 'See \\[1\\] at \\[example.com\\] for [docs](https://x.com)';
    expect(unescapeMarkdownPunctuation(md)).toBe(
      'See [1] at [example.com] for [docs](https://x.com)',
    );
  });

  it('end-to-end: HTML with footnote-style brackets', () => {
    const result = transformEmailContent(undefined, '<p>See [1] at nipsco[.]com</p>');
    expect(result).toContain('See [1] at nipsco[.]com');
    expect(result).not.toContain('\\[');
    expect(result).not.toContain('\\]');
  });

  it('end-to-end: plain-text body passes through unchanged', () => {
    // Plain-text bodies bypass the unescape pass — escapes typed by humans survive.
    const plain = 'Literal \\[escape\\] in plain text';
    expect(transformEmailContent(plain, undefined)).toBe(plain);
  });

  it('end-to-end: HTML with <a> tag does not introduce stray escapes', () => {
    // Note: the repo's custom <a> postprocess (sanitize.ts) flattens anchors
    // to their inner text — that's a separate pre-existing concern. This test
    // just guards that the unescape pass doesn't introduce backslash artifacts.
    const result = transformEmailContent(
      undefined,
      '<p>Read <a href="https://example.com">our docs</a> please</p>',
    );
    expect(result).toContain('our docs');
    expect(result).not.toContain('\\[');
    expect(result).not.toContain('\\]');
  });
});
