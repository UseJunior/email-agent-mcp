// Kept in its own file: `marked.use` changes process-wide marked state, and
// vitest isolates that per test file.
import { describe, it, expect, afterAll } from 'vitest';
import { marked } from 'marked';
import { renderEmailBody } from './body-renderer.js';

const FONT = { family: 'Georgia, serif', size: '11pt' };
const FONT_CSS = 'font-family: Georgia, serif; font-size: 11pt;';

describe('content/body-renderer — embedder marked extensions (issue #292)', () => {
  afterAll(() => {
    marked.setOptions(marked.getDefaults());
  });

  it('keeps marked.use renderer overrides when a font is applied', () => {
    marked.use({
      renderer: {
        strong() {
          return '<b>CUSTOM</b>';
        },
        tablecell(token) {
          // A cell the embedder builds itself, with its own class.
          return `<${token.header ? 'th' : 'td'} class="cell">${this.parser.parseInline(token.tokens)}</${token.header ? 'th' : 'td'}>\n`;
        },
      },
    });
    const configured = marked.defaults.renderer;
    const md = '**x**\n\n| a |\n| - |\n| 1 |\n';

    for (const listStyle of ['default', 'outlook'] as const) {
      const plain = renderEmailBody(md, { listStyle, forceBlack: false }).bodyHtml!;
      const styled = renderEmailBody(md, { listStyle, forceBlack: false, font: FONT }).bodyHtml!;

      expect(plain, listStyle).toContain('<b>CUSTOM</b>');
      expect(styled, listStyle).toContain('<b>CUSTOM</b>');
      // The embedder's cell is styled, not rebuilt.
      expect(styled, listStyle).toContain(`<th style="${FONT_CSS}" class="cell">a</th>`);
      expect(styled, listStyle).toContain(`<td style="${FONT_CSS}" class="cell">1</td>`);
      // Apart from the wrapper and cell styles, the two renderings agree.
      expect(styled.replaceAll(` style="${FONT_CSS}"`, '').replace(/^<div>/, '').replace(/<\/div>$/, ''), listStyle)
        .toBe(plain);
    }

    // The configured renderer itself is not replaced or given a new method.
    expect(marked.defaults.renderer).toBe(configured);
    expect(renderEmailBody('**x**', { forceBlack: false }).bodyHtml).toBe('<p><b>CUSTOM</b></p>\n');
  });

  it('leaves a cell alone when the embedder already styles it', () => {
    marked.use({
      renderer: {
        tablecell(token) {
          return `<td style="color: red">${this.parser.parseInline(token.tokens)}</td>\n`;
        },
      },
    });
    const styled = renderEmailBody('| a |\n| - |\n| 1 |\n', { font: FONT }).bodyHtml!;
    expect(styled).toContain('<td style="color: red">1</td>');
    expect(styled).not.toContain(`<td style="${FONT_CSS}"`);
    expect(styled.match(/<td[^>]*style=/g)).toHaveLength(2);
  });
});
