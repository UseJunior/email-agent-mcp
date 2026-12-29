// Kept in its own file: `marked.use` changes process-wide marked state, and
// vitest isolates that per test file. The first test renders with a font
// before anything else has rendered, on purpose: a renderer registered through
// `marked.use` only gets its parser when marked itself drives it.
import { describe, it, expect, afterEach } from 'vitest';
import { marked } from 'marked';
import { renderEmailBody } from './body-renderer.js';

const FONT = { family: 'Georgia, serif', size: '11pt' };
const FONT_CSS = 'font-family: Georgia, serif; font-size: 11pt;';
const MD = '# T\n\n**x**\n\n| a |\n| :- |\n| **1** |\n';

describe('content/body-renderer — embedder marked extensions (issue #292)', () => {
  afterEach(() => {
    marked.setOptions(marked.getDefaults());
  });

  it('Scenario: An embedder\'s marked renderer is left in charge', () => {
    let headings = 0;
    marked.use({
      renderer: {
        heading({ tokens }) {
          headings += 1;
          return `<h1 id="h${headings}">${this.parser.parseInline(tokens)}</h1>\n`;
        },
        strong() {
          return '<b>CUSTOM</b>';
        },
        // marked's convention for "use the built-in rendering".
        table() {
          return false;
        },
        tablecell(token) {
          if (token.header) return false;
          return `<td title="a > b" class="cell">${this.parser.parseInline(token.tokens)}</td>\n`;
        },
      },
    });
    const configured = marked.defaults.renderer;

    for (const listStyle of ['default', 'outlook'] as const) {
      // The styled rendering comes first, with nothing rendered before it.
      headings = 0;
      const styled = renderEmailBody(MD, { listStyle, forceBlack: false, font: FONT });
      // Rendered once: a stateful extension is not run a second time.
      expect(headings, listStyle).toBe(1);

      headings = 0;
      const plain = renderEmailBody(MD, { listStyle, forceBlack: false }).bodyHtml!;

      // The font is on the wrapper; everything inside is the embedder's own output.
      expect(styled, listStyle).toEqual({ body: MD, bodyHtml: `<div style="${FONT_CSS}">${plain}</div>` });
      expect(plain, listStyle).toContain('<h1 id="h1">T</h1>');
      expect(plain, listStyle).toContain('<b>CUSTOM</b>');
      expect(plain, listStyle).toContain('<th align="left">a</th>');
      expect(plain, listStyle).toContain('<td title="a > b" class="cell"><b>CUSTOM</b></td>');
    }

    // The configured renderer is not replaced.
    expect(marked.defaults.renderer).toBe(configured);
  });

  it('keeps its cell placeholders away from hooks and extensions that rewrite the HTML', () => {
    const table = '| a |\n| :- |\n| 1 |\n';
    const configurations = [
      // Attribute quotes normalised after rendering: a placeholder would not survive this.
      { hooks: { postprocess: (html: string) => html.replaceAll('"', "'") } },
      {
        extensions: [{
          name: 'table',
          renderer(this: { parser: { renderer: { table(token: unknown): string } } }, token: unknown) {
            return this.parser.renderer.table(token).replaceAll('"', "'");
          },
        }],
      },
    ];
    for (const [index, configuration] of configurations.entries()) {
      marked.use(configuration as Parameters<typeof marked.use>[0]);
      for (const listStyle of ['default', 'outlook'] as const) {
        const label = `${index} ${listStyle}`;
        const plain = renderEmailBody(table, { listStyle, forceBlack: false }).bodyHtml!;
        // (The Outlook-list path parses without marked's hooks, as it always has.)
        if (listStyle === 'default') expect(plain, label).toContain("<th align='left'>a</th>");

        const styled = renderEmailBody(table, { listStyle, forceBlack: false, font: FONT });
        expect(styled, label).toEqual({ body: table, bodyHtml: `<div style="${FONT_CSS}">${plain}</div>` });

        // The size limit still holds: at the plain size there is no room for a font.
        expect(renderEmailBody(table, { listStyle, forceBlack: false, font: FONT, maxBytes: Buffer.byteLength(plain, 'utf-8') }), label)
          .toEqual({ body: table, bodyHtml: plain, fontOmitted: true });
      }
      marked.setOptions(marked.getDefaults());
    }
  });

  it('still styles cells when an embedder adds extensions that are not renderer overrides', () => {
    marked.use({
      walkTokens(token) {
        if (token.type === 'text' && token.text === '1') token.text = 'one';
      },
    });
    expect(marked.defaults.renderer ?? null).toBeNull();
    const styled = renderEmailBody('| a |\n| - |\n| 1 |\n', { font: FONT }).bodyHtml!;
    expect(styled).toContain(`<td style="${FONT_CSS}">one</td>`);
  });
});
