// Markdown → HTML rendering for outgoing email bodies.
// Centralizes the "agents write markdown, providers ship HTML" contract so
// actions don't have to think about format and providers stay dumb.
//
// Ref: `~/Projects/foam-notes/scripts/save_draft_to_outlook.py` uses the same
// approach (python-markdown with `nl2br`+`extra`, force-black wrapper).

import { randomUUID } from 'node:crypto';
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
  /**
   * The size limit the caller will hold the HTML to, in UTF-8 bytes. Font
   * styling is added only as far as the result fits: the table-cell styles are
   * left out, then the font altogether (see `RenderedBody`). A body over the
   * limit even without a font is returned without one, so the caller cuts
   * exactly what it would have cut before fonts existed. Default: no limit.
   */
  maxBytes?: number;
  /**
   * Also return what a provider needs when it takes this body apart and adds
   * content of its own after rendering: the renderer's wrapper tag
   * (`RenderedBody.wrapperOpen`) and the less-styled renderings of the same
   * body (`RenderedBody.fallbacks`). Default false.
   */
  fallbacks?: boolean;
}

/** A rendering of the same body with less font styling than the one returned. */
export interface FontFallback {
  bodyHtml: string;
  /** The opening tag of the font-carrying wrapper div around this rendering, when it has one. */
  wrapperOpen?: string;
  /** What this rendering leaves out: the per-cell font, or the font altogether. */
  omits: 'table-cells' | 'font';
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
   * True when the font is on the wrapper but was not repeated on the table
   * cells markdown produced: doing so would have added more than
   * `TABLE_CELL_FONT_BUDGET` bytes or pushed the body past `maxBytes`. Absent
   * otherwise.
   */
  tableCellFontOmitted?: true;
  /**
   * True when no font was added at all, because the body with the wrapper's
   * font declarations would not fit `maxBytes` (whether or not it fits without
   * them). The HTML is then exactly what it would be without a font. Absent
   * otherwise.
   */
  fontOmitted?: true;
  /**
   * With `fallbacks: true` and a font applied: the same body with less font
   * styling, most styled first, ending with the rendering that has no font.
   * Absent when there is nothing left to give up.
   */
  fallbacks?: FontFallback[];
  /**
   * With `fallbacks: true`: the opening tag of the wrapper div around
   * `bodyHtml`, when that wrapper carries a font. Its close is the final
   * `</div>`. A wrapper with the force-black color alone is not named.
   */
  wrapperOpen?: string;
}

/**
 * The most bytes the per-cell font may add to one body. Repeating the font on
 * every table cell multiplies the size of a table-heavy body several times
 * over. `maxBytes` and the fallbacks keep that from costing a body its
 * content; this budget keeps the font from being most of what a table-heavy
 * email weighs. Past it, the cells are left as marked renders them and only
 * the wrapper carries the font.
 */
export const TABLE_CELL_FONT_BUDGET = 64 * 1024;

/**
 * marked's renderer with a slot on each table cell where the font's `style`
 * attribute may go. Classic Outlook for Windows renders with Word, which can
 * reset inherited font properties inside a table, so a wrapper-only font can
 * leave table text in Times New Roman; the usual remedy is the font inline on
 * every cell. Lists and paragraphs inherit the wrapper's font and keep marked's
 * markup.
 *
 * The cell is marked's own markup with the slot after the `align` attribute.
 * The slot is filled or removed once the whole body has been rendered and its
 * size is known, so the body is rendered exactly once.
 */
class TableCellSlotRenderer extends Renderer {
  constructor(private readonly slot: string) {
    super();
  }

  override tablecell(token: Tokens.TableCell): string {
    const content = this.parser.parseInline(token.tokens);
    const tag = token.header ? 'th' : 'td';
    const align = token.align ? ` align="${token.align}"` : '';
    return `<${tag}${align}${this.slot}>${content}</${tag}>\n`;
  }
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf-8');

/** The wrapper div's opening tag for `css`; none when there is nothing to carry. */
const wrapperOpen = (css: string): string => (css === '' ? '' : `<div style="${css}">`);

/** `inner` in a div carrying `css`, or bare when there is nothing to carry. */
const wrap = (inner: string, css: string): string => (css === '' ? inner : `${wrapperOpen(css)}${inner}</div>`);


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
 * its own, and on each table cell markdown produces. The cells are left
 * unstyled (`tableCellFontOmitted`) when styling them would add more than
 * `TABLE_CELL_FONT_BUDGET` bytes or push the body past `maxBytes`, and the font
 * is left out entirely (`fontOmitted`) when the body with the wrapper's
 * declarations would not fit `maxBytes`. Without `font` the
 * output is exactly what it was before the option existed.
 */
export function renderEmailBody(raw: string, opts: RenderOptions = {}): RenderedBody {
  const format: BodyFormat = opts.format ?? 'markdown';

  if (format === 'text') {
    return { body: raw };
  }

  const blackCss = opts.forceBlack !== false ? 'color: #000000;' : '';
  if (format === 'html') {
    // Passed through as its author wrote it: no font.
    return { body: raw, bodyHtml: wrap(raw, blackCss) };
  }

  const renderMarkdown = (renderer?: Renderer): string => {
    const markedOptions: MarkedOptions = { breaks: true, gfm: true, ...(renderer ? { renderer } : {}) };
    return opts.listStyle === 'outlook'
      ? renderMarkdownOutlookLists(raw, markedOptions)
      // marked.parse is sync when async:false is passed; cast for TS.
      : marked.parse(raw, { ...markedOptions, async: false }) as string;
  };

  const fontCss = fontDeclarations(opts.font);
  if (fontCss === '') {
    return { body: raw, bodyHtml: wrap(renderMarkdown(), blackCss) };
  }

  // Cells get a slot only when marked is configured as it ships. A renderer,
  // hook or extension registered with `marked.use` can produce or rewrite the
  // HTML in ways a slot would not survive, so an embedder who has any of them
  // keeps marked's output untouched, cells included, and gets the font on the
  // wrapper alone.
  const { renderer, hooks, extensions } = marked.defaults;
  let plain: string | undefined;
  let slotted = '';
  let slot = '';
  let cells = 0;
  if (renderer == null && hooks == null && extensions == null) {
    // Unguessable, so nothing the author wrote can be mistaken for a slot.
    const id = randomUUID();
    slot = ` data-font-slot="${id}"`;
    slotted = renderMarkdown(new TableCellSlotRenderer(slot));
    const pieces = slotted.split(slot);
    // Every slot came back exactly as written, or none is used.
    if (!pieces.some(piece => piece.includes(id))) {
      cells = pieces.length - 1;
      plain = pieces.join('');
    }
  }
  plain ??= renderMarkdown();

  const attribute = ` style="${fontCss}"`;
  const fontWrapperCss = [blackCss, fontCss].filter(Boolean).join(' ');
  const limit = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const plainBytes = utf8Bytes(plain);
  const cellBytes = cells * utf8Bytes(attribute);
  const withFontWrapper = plainBytes + utf8Bytes(wrap('', fontWrapperCss));

  // Only the wrapper that carries a font is named. The rendering without a
  // font is exactly what was produced before fonts existed, and is handed on
  // exactly as it was then, so a provider treats it exactly as it did.
  const fontWrapper = { wrapperOpen: wrapperOpen(fontWrapperCss) };
  const noFont: FontFallback = { bodyHtml: wrap(plain, blackCss), omits: 'font' };
  // The font goes on only when the result fits. That covers a body the font
  // would push over the limit, and one that is over it regardless: the caller
  // will cut that one, and must cut exactly the bytes it would cut without a
  // font, or the font decides where the cut falls and what is lost.
  if (withFontWrapper > limit) {
    return { body: raw, bodyHtml: noFont.bodyHtml, fontOmitted: true };
  }

  const wrapperOnly: FontFallback = { bodyHtml: wrap(plain, fontWrapperCss), ...fontWrapper, omits: 'table-cells' };
  if (cells > 0 && cellBytes <= TABLE_CELL_FONT_BUDGET && withFontWrapper + cellBytes <= limit) {
    return {
      body: raw,
      bodyHtml: wrap(slotted.replaceAll(slot, attribute), fontWrapperCss),
      ...(opts.fallbacks ? { fallbacks: [wrapperOnly, noFont], ...fontWrapper } : {}),
    };
  }
  return {
    body: raw,
    bodyHtml: wrapperOnly.bodyHtml,
    ...(cells > 0 ? { tableCellFontOmitted: true as const } : {}),
    ...(opts.fallbacks ? { fallbacks: [noFont], ...fontWrapper } : {}),
  };
}
