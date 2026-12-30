import { describe, it, expect, vi, beforeEach } from 'vitest';

// Stand in for node-html-markdown's tree walker so its failure modes can be
// produced on demand; sanitize.test.ts covers the real walker.
const walker = vi.hoisted(() => ({ getMarkdownForHtmlNodes: vi.fn() }));
vi.mock('node-html-markdown/dist/visitor.js', () => walker);

const { htmlToMarkdown } = await import('./sanitize.js');

describe('content-engine/HTML Nesting Limit — walker failure', () => {
  beforeEach(() => {
    walker.getMarkdownForHtmlNodes.mockReset();
  });

  it('returns the text when the walker runs out of stack under the limit', () => {
    walker.getMarkdownForHtmlNodes.mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });

    expect(htmlToMarkdown('<h2>Agenda</h2><p>See <b>notes</b></p><blockquote>Quoted</blockquote>')).toBe(
      ['Agenda', '', 'See notes', '', '> Quoted'].join('\n'),
    );
    expect(walker.getMarkdownForHtmlNodes).toHaveBeenCalledTimes(1);
  });

  it('does not hide any other walker error', () => {
    walker.getMarkdownForHtmlNodes.mockImplementation(() => {
      throw new TypeError('unexpected node');
    });

    expect(() => htmlToMarkdown('<p>Body</p>')).toThrow(TypeError);
  });

  it('does not call the walker for a body past the nesting limit', () => {
    const html = `${'<div>'.repeat(5000)}deep text${'</div>'.repeat(5000)}`;

    expect(htmlToMarkdown(html)).toBe('deep text');
    expect(walker.getMarkdownForHtmlNodes).not.toHaveBeenCalled();
  });
});
