// Markdown → HTML rendering for outgoing email bodies.
// Centralizes the "agents write markdown, providers ship HTML" contract so
// actions don't have to think about format and providers stay dumb.
//
// Ref: `~/Projects/foam-notes/scripts/save_draft_to_outlook.py` uses the same
// approach (python-markdown with `nl2br`+`extra`, force-black wrapper).

import { marked, Renderer } from 'marked';
import type { MarkedOptions, Tokens } from 'marked';
import { fontDeclarations } from './font.js';
import type { EmailFont } from './font.js';
import { renderMarkdownOutlookLists } from './outlook-lists.js';

export type BodyFormat = 'markdown' | 'html' | 'text';

export const BODY_FORMATS: readonly BodyFormat[] = ['markdown', 'html', 'text'];

/**
 * How ordered lists in a markdown body are shaped.
 *
 * - `default`: standard markdown rendering.
 * - `outlook`: ordered-list items with continuation paragraphs (and paragraphs
 *   sitting between two parts of one numbered list) are emitted in the split
 *   shape Outlook's own editor saves — `<ol start="N">` segments with the
 *   sub-paragraphs outside the list as `<p style="margin-left:80px">` — so a
 *   recipient editing in Outlook can indent a sub-paragraph without the list
 *   renumbering (issue #228).
 */
export type ListStyle = 'default' | 'outlook';

export const LIST_STYLES: readonly ListStyle[] = ['default', 'outlook'];

export interface RenderOptions {
  /** Default 'markdown'. */
  format?: BodyFormat;
  /**
   * Wrap rendered HTML in `<div style="color:#000000">` so Outlook dark mode
   * doesn't invert body text to unreadable white-on-white. Default true.
   * Ignored when format is 'text'.
   */
  forceBlack?: boolean;
  /**
   * Ordered-list shaping for markdown bodies. Default 'default'. Ignored when
   * format is 'html' (passthrough) or 'text' (no rendering).
   */
  listStyle?: ListStyle;
  /**
   * Font for a markdown body: set on the wrapper div and repeated on every
   * table cell the markdown produces. Default none. Ignored when format is
   * 'html' (the author's markup carries its own fonts) or 'text'.
   */
  font?: EmailFont;
}

export interface RenderedBody {
  /**
   * Plain-text / source content. Always populated — holds the raw input as
   * a plain-text fallback for clients that can't render HTML.
   */
  body: string;
  /**
   * Rendered HTML. Populated for `markdown` and `html` formats; undefined
   * for `text`. Providers that see `bodyHtml` send with HTML content-type;
   * otherwise they fall back to `body` as plain text.
   */
  bodyHtml?: string;
  /**
   * True when a font was applied to the wrapper but not repeated on the table
   * cells, because doing so would have added more than
   * `TABLE_CELL_FONT_BUDGET` bytes. Absent otherwise.
   */
  tableCellFontOmitted?: boolean;
}

/**
 * The most bytes the per-cell font may add to one body. Repeating the font on
 * every table cell multiplies the size of a table-heavy body several times
 * over; past this, a body that used to fit could be cut at the email size
 * limit. Beyond the budget the cells are left as marked renders them and only
 * the wrapper carries the font.
 */
export const TABLE_CELL_FONT_BUDGET = 128 * 1024;

/**
 * A renderer for one call that repeats the font on each table cell. Classic
 * Outlook for Windows renders with Word, which can reset inherited font
 * properties inside a table, so a wrapper-only font can leave table text in
 * Times New Roman; the usual remedy is the font inline on every cell. Lists
 * and paragraphs inherit the wrapper's font and keep their markup.
 *
 * It inherits from whatever renderer marked is configured with, so an
 * embedder's `marked.use({ renderer })` overrides still apply, and it styles
 * the cell that renderer produces instead of rebuilding it. A cell whose
 * opening tag is not a plain `<th>`/`<td>`, or already has a `style`, is left
 * alone.
 */
function tableCellFontRenderer(css: string, tally: { bytes: number }): Renderer {
  const base = marked.defaults.renderer ?? new Renderer();
  const renderer = Object.create(base) as Renderer;
  const attribute = ` style="${css}"`;
  const attributeBytes = Buffer.byteLength(attribute, 'utf-8');
  renderer.tablecell = function tablecell(this: Renderer, token: Tokens.TableCell): string {
    const cell = base.tablecell.call(this, token);
    const tag = /^<t[hd](?=[\s>])(?![^>]*\sstyle\s*=)/i.exec(cell);
    if (!tag) return cell;
    tally.bytes += attributeBytes;
    return tag[0] + attribute + cell.slice(tag[0].length);
  };
  return renderer;
}

/**
 * Render an email body for transport.
 *
 * - `markdown` (default): renders via `marked` with `breaks: true` (single `\n`
 *   becomes `<br>`) and `gfm: true` (tables, strikethrough, fenced code).
 *   Raw HTML inside markdown is preserved, so callers that already hand us
 *   HTML don't regress. The raw markdown is kept in `body` as a plain-text
 *   fallback.
 *   With `listStyle: 'outlook'`, ordered lists are reshaped into Outlook's
 *   split-list form (see `outlook-lists.ts`); without it the output is exactly
 *   `marked.parse`'s.
 * - `html`: passthrough; caller already rendered.
 * - `text`: no rendering; `bodyHtml` is undefined so providers send as plain.
 *
 * When HTML is produced, it is wrapped in a force-black div by default so
 * Outlook's dark mode doesn't make the text invisible.
 *
 * With `font`, a markdown body also carries that font: on the force-black div
 * when there is one (so the wrapper count does not grow), otherwise on a div of
 * its own, and on each rendered table cell — unless the cells would add more
 * than `TABLE_CELL_FONT_BUDGET` bytes, in which case they are left unstyled
 * and `tableCellFontOmitted` is set. Without `font` the output is exactly what
 * it was before the option existed.
 */
export function renderEmailBody(raw: string, opts: RenderOptions = {}): RenderedBody {
  const format: BodyFormat = opts.format ?? 'markdown';

  if (format === 'text') {
    return { body: raw };
  }

  // The font belongs to markdown bodies only: HTML is passed through as its
  // author wrote it.
  const fontCss = format === 'markdown' ? fontDeclarations(opts.font) : '';

  const renderMarkdown = (renderer?: Renderer): string => {
    const markedOptions: MarkedOptions = { breaks: true, gfm: true, ...(renderer ? { renderer } : {}) };
    return opts.listStyle === 'outlook'
      ? renderMarkdownOutlookLists(raw, markedOptions)
      // marked.parse is sync when async:false is passed; cast for TS.
      : marked.parse(raw, { ...markedOptions, async: false }) as string;
  };

  let html: string;
  let tableCellFontOmitted = false;
  if (format === 'html') {
    html = raw;
  } else if (fontCss === '') {
    html = renderMarkdown();
  } else {
    // A fresh renderer per call: the parser attaches itself to the one it is given.
    const tally = { bytes: 0 };
    html = renderMarkdown(tableCellFontRenderer(fontCss, tally));
    if (tally.bytes > TABLE_CELL_FONT_BUDGET) {
      html = renderMarkdown();
      tableCellFontOmitted = true;
    }
  }

  const wrapperCss = [opts.forceBlack !== false ? 'color: #000000;' : '', fontCss].filter(Boolean).join(' ');
  if (wrapperCss !== '') {
    html = `<div style="${wrapperCss}">${html}</div>`;
  }

  return { body: raw, bodyHtml: html, ...(tableCellFontOmitted ? { tableCellFontOmitted } : {}) };
}
