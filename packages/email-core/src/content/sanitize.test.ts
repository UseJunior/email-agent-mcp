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

// A body nested deeper than the limit is returned as plain text. These bodies
// are made up; `repeats` is far past the limit so the test would be slow or
// throw if nesting were not bounded before the recursive markdown walk.
describe('content-engine/HTML nesting limit', () => {
  const repeats = 5000;
  const deepBodies: Record<string, string> = {
    'closed divs': `${'<div>'.repeat(repeats)}deep text${'</div>'.repeat(repeats)}`,
    'closed tables': `${'<table><tr><td>'.repeat(repeats)}deep text${'</td></tr></table>'.repeat(repeats)}`,
    'closed lists': `${'<ul><li>'.repeat(repeats)}deep text${'</li></ul>'.repeat(repeats)}`,
    'closed quotes': `${'<blockquote>'.repeat(repeats)}deep text${'</blockquote>'.repeat(repeats)}`,
    'closed inline tags': `${'<b><i><span>'.repeat(repeats)}deep text${'</span></i></b>'.repeat(repeats)}`,
    'unclosed divs': `${'<div>'.repeat(repeats)}deep text`,
    'unclosed mixed tags': `${'<div><span><b>'.repeat(repeats)}deep text`,
    'unclosed tables': `<p>deep text</p>${'<table><tr><td>'.repeat(repeats)}`,
  };

  for (const [shape, html] of Object.entries(deepBodies)) {
    it(`returns the text of a deeply nested body quickly (${shape})`, () => {
      const started = performance.now();
      const result = htmlToMarkdown(html);
      const elapsedMs = performance.now() - started;

      expect(result).toBe('deep text');
      // Milliseconds in practice; the wide margin keeps a loaded machine green.
      expect(elapsedMs).toBeLessThan(5000);
    });
  }

  // root > wrappers > h2 > text: the text node is the deepest node.
  const headingAtDepth = (textDepth: number): string => {
    const wrappers = textDepth - 2;
    return `${'<div>'.repeat(wrappers)}<h2>Agenda</h2>${'</div>'.repeat(wrappers)}`;
  };

  it('still converts to markdown at the nesting limit', () => {
    expect(htmlToMarkdown(headingAtDepth(MAX_HTML_NESTING_DEPTH))).toBe('## Agenda');
  });

  it('returns plain text one level past the nesting limit', () => {
    expect(htmlToMarkdown(headingAtDepth(MAX_HTML_NESTING_DEPTH + 1))).toBe('Agenda');
  });

  it('keeps ordinary deep mail as markdown (long quoted thread, nested layout tables)', () => {
    const thread = `${'<div class="gmail_quote"><blockquote><div dir="ltr">'.repeat(60)}earliest message${'</div></blockquote></div>'.repeat(60)}`;
    expect(htmlToMarkdown(thread)).toMatch(/^(?:> ?){60}earliest message$/);

    const layout = `${'<table><tbody><tr><td>'.repeat(25)}<a href="https://example.com/offer">Offer</a>${'</td></tr></tbody></table>'.repeat(25)}`;
    expect(htmlToMarkdown(layout)).toContain('Offer');
  });

  it('plain text keeps visible text line by line and leaves out hidden content', () => {
    const inner = [
      '<h1>Title</h1>',
      '<p>First &amp; second   line</p>',
      '<div style="display:none">hidden preheader</div>',
      '<p hidden>hidden paragraph</p>',
      '<script>var notText = 1;</script><style>.x { color: red }</style>',
      '<ul><li>one</li><li>two</li></ul>',
      '<p>before<br>after</p>',
      '<table><tr><td>cell a</td><td>cell b</td></tr></table>',
      '<p>See <a href="https://example.com/doc">the <b>doc</b></a> today</p>',
      '<img src="https://example.com/chart.png" alt="chart">',
    ].join('');
    const depth = MAX_HTML_NESTING_DEPTH + 50;
    const result = htmlToMarkdown(`${'<div>'.repeat(depth)}${inner}${'</div>'.repeat(depth)}`);

    expect(result).toBe([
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
      'cell a',
      '',
      'cell b',
      '',
      'See the doc today',
    ].join('\n'));
  });

  it('appends the attachment summary to a plain-text body too', () => {
    const html = `${'<div>'.repeat(repeats)}deep text${'</div>'.repeat(repeats)}`;
    const result = transformEmailContent(undefined, html, [
      { id: 'a1', filename: 'notes.pdf', mimeType: 'application/pdf', size: 2048, isInline: false },
    ]);
    expect(result).toBe('deep text\n\nAttachments: notes.pdf (2KB)');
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
