// Content engine — HTML to token-efficient markdown transformation
import { NodeHtmlMarkdown, PostProcessResult } from 'node-html-markdown';
// The tree walker behind NodeHtmlMarkdown.translate(). Imported directly so the
// HTML is parsed here, by this package's own node-html-parser, and not by the
// older parser release that node-html-markdown declares for itself. This is an
// internal path of node-html-markdown, which is why its version is pinned.
import { getMarkdownForHtmlNodes } from 'node-html-markdown/dist/visitor.js';
import { parse, NodeType } from 'node-html-parser';
import type { HTMLElement as ParsedElement, Node as ParsedNode } from 'node-html-parser';
import type { EmailAttachment } from '../types.js';

// --- Helpers for image filtering and markdown escaping ---

function isTrackingPixel(width: string | null, height: string | null, style: string): boolean {
  const w = width?.trim();
  const h = height?.trim();

  // Attribute-based: 0x0 or 1x1
  if ((w === '0' || w === '1') && (h === '0' || h === '1')) return true;

  // CSS-based: width:0/1px AND height:0/1px (word boundaries to avoid 11px, max-width, etc.)
  const hasSmallWidth = /\bwidth:\s*[01]px\b/i.test(style) && !/\b(?:max|min)-width/i.test(style);
  const hasSmallHeight = /\bheight:\s*[01]px\b/i.test(style) && !/\b(?:max|min)-height/i.test(style);
  if (hasSmallWidth && hasSmallHeight) return true;

  // Mixed: attribute width + CSS height or vice versa
  if ((w === '0' || w === '1') && hasSmallHeight) return true;
  if ((h === '0' || h === '1') && hasSmallWidth) return true;

  return false;
}

function isHidden(node: any): boolean {
  const style = String(node.getAttribute?.('style') ?? '');
  return (
    /\bdisplay:\s*none\b/i.test(style) ||
    /\bvisibility:\s*hidden\b/i.test(style) ||
    /\bmso-hide:\s*all\b/i.test(style) ||
    node.hasAttribute?.('hidden') === true ||
    String(node.getAttribute?.('aria-hidden') ?? '') === 'true'
  );
}

function escapeAlt(alt: string): string {
  return alt.replace(/[\[\]\\]/g, '\\$&');
}

function escapeUrl(url: string): string {
  if (/[\s()]/.test(url)) return `<${url}>`;
  return url;
}

// --- Configure NodeHtmlMarkdown instance ---

const nhm = new NodeHtmlMarkdown(
  {
    keepDataImages: false,
    maxConsecutiveNewlines: 2,
    bulletMarker: '-',
    useInlineLinks: false,
  },
  // Custom translators passed via constructor (applied to main translators collection)
  {
    // Custom img: strip trackers/hidden, preserve legitimate images with escaping
    'img': ({ node, options }: any) => {
      const src = String(node.getAttribute('src') ?? '');
      const style = String(node.getAttribute('style') ?? '');
      const width = node.getAttribute('width') ?? null;
      const height = node.getAttribute('height') ?? null;

      // Strip tracking pixels
      if (isTrackingPixel(width, height, style)) return { ignore: true };

      // Strip hidden images
      if (isHidden(node)) return { ignore: true };

      // Strip data: URIs (also handled by keepDataImages, but be explicit)
      if (!src || (!options.keepDataImages && /^data:/i.test(src))) return { ignore: true };

      // Surviving image → generate markdown with escaping
      const alt = escapeAlt(String(node.getAttribute('alt') ?? ''));
      const title = String(node.getAttribute('title') ?? '');
      const escapedSrc = escapeUrl(src);
      return {
        content: `![${alt}](${escapedSrc}${title ? ` "${title}"` : ''})`,
        recurse: false,
      };
    },

    // Custom link: clean up empty anchors after child image stripping
    'a': {
      postprocess: ({ content }) => {
        if (!content.trim()) return PostProcessResult.RemoveNode;
        return content;
      },
    },
  },
);

// Hidden element translator (factory-style: returns { ignore: true } to skip recursion)
const hiddenElementTranslator = (ctx: { node: { getAttribute?: (name: string) => string | null; hasAttribute?: (name: string) => boolean } }) => {
  if (isHidden(ctx.node)) return { ignore: true };
  return {};
};

// Apply hidden element detection to non-table tags in the main translator collection.
// Table-related tags (table, tr, td, th, etc.) are NOT patched in table sub-collections
// because returning {} for non-hidden elements would override the library's table formatting.
const HIDDEN_TAGS = [
  'div', 'span', 'p', 'section', 'article',
  'header', 'footer', 'li', 'ul', 'ol',
];

for (const tag of HIDDEN_TAGS) {
  nhm.translators.set(tag, hiddenElementTranslator as any);
}

// Also handle hidden tables/rows at the top level (main translators only)
const TABLE_HIDDEN_TAGS = ['table', 'tbody', 'thead', 'tfoot', 'tr', 'th', 'td'];
for (const tag of TABLE_HIDDEN_TAGS) {
  const existing = nhm.translators.get(tag);
  if (existing) {
    // Wrap the existing translator to add hidden detection
    const wrapped = (ctx: any) => {
      if (isHidden(ctx.node)) return { ignore: true };
      return typeof existing === 'function' ? existing(ctx) : existing;
    };
    nhm.translators.set(tag, wrapped as any);
  } else {
    nhm.translators.set(tag, hiddenElementTranslator as any);
  }
}

// Wrap table sub-collection translators to handle hidden rows/cells
function wrapWithHiddenCheck(collection: any, tag: string) {
  const existing = collection.get(tag);
  if (existing) {
    const wrapped = (ctx: any) => {
      if (isHidden(ctx.node)) return { ignore: true };
      return typeof existing === 'function' ? existing(ctx) : existing;
    };
    collection.set(tag, wrapped as any);
  }
}

for (const collection of [nhm.tableTranslators, nhm.tableRowTranslators, nhm.tableCellTranslators]) {
  for (const tag of TABLE_HIDDEN_TAGS) {
    wrapWithHiddenCheck(collection, tag);
  }
}

// Patch img and link translators into sub-collections (constructor only sets main translators)
const imgTranslator = nhm.translators.get('img');
const linkTranslator = nhm.translators.get('a');
if (imgTranslator) {
  for (const collection of [nhm.aTagTranslators, nhm.tableTranslators, nhm.tableRowTranslators, nhm.tableCellTranslators]) {
    collection.set('img', imgTranslator);
  }
}
if (linkTranslator) {
  for (const collection of [nhm.tableTranslators, nhm.tableRowTranslators, nhm.tableCellTranslators]) {
    collection.set('a', linkTranslator);
  }
}

// --- Parsing and nesting limit ---

// The options NodeHtmlMarkdown.translate() gives the parser, so the tree handed
// to the walker is the one translate() would have built.
const PARSE_OPTIONS = {
  lowerCaseTagName: true,
  comment: false,
  fixNestedATags: true,
  blockTextElements: { script: false, noscript: false, style: false },
};

/**
 * Deepest element nesting converted with full markdown structure. Levels are
 * counted from the outermost element of the HTML as received: that element is
 * level 1, its child elements level 2, and so on, so in a full document
 * `<html>` is level 1 and `<body>` level 2. The markdown walker recurses once
 * per level, so nesting has to be bounded before it runs. Ordinary mail, long
 * quoted threads and table layouts included, stays far below this; HTML with
 * an element nested deeper is converted by `textOnlyMarkdownOf`.
 */
export const MAX_HTML_NESTING_DEPTH = 500;

/** True when any element sits more than `limit` levels below `root`. Iterative. */
function nestingExceeds(root: ParsedNode, limit: number): boolean {
  const nodes: ParsedNode[] = [root];
  const depths: number[] = [0];
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    const depth = depths.pop()!;
    // Only elements nest; text and other leaves do not add a level.
    if (node.nodeType !== NodeType.ELEMENT_NODE) continue;
    if (depth > limit) return true;
    for (const child of node.childNodes) {
      nodes.push(child);
      depths.push(depth + 1);
    }
  }
  return false;
}

/** Elements whose text is never shown. */
const NO_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'title']);
/** Elements that start and end a line of text. */
const LINE_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'div', 'dl', 'dt', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

const END_LINE = Symbol('end of a line-level element');
const END_QUOTE = Symbol('end of a blockquote');

/** A blank line, inside a quote or not. */
function isBlankLine(line: string): boolean {
  return line === '' || line === '>';
}

/**
 * Markdown for a body nested too deeply for the markdown walker: the visible
 * text, one line per block, with quoted text marked. It is still markdown, so
 * the rest of the read pipeline treats it like any other body: each text node
 * goes through the walker's own escaping and text replacements (which drop a
 * doctype), and every line inside a `<blockquote>` starts with a single `>`
 * whatever its quote depth, which keeps quoted-history stripping working.
 * Headings, lists, tables, links, images and preformatted whitespace are not
 * kept.
 *
 * Like the walker, this escapes one text node at a time, so markdown syntax
 * split across inline elements (`<span>#</span><span> x</span>`) is not
 * escaped in either path.
 *
 * Iterative, so any depth is safe. An element hidden by style or attribute is
 * left out whatever its tag (the walker checks block, table and image tags).
 */
function textOnlyMarkdownOf(root: ParsedNode): string {
  const [escapePattern, escapeReplacement] = nhm.options.globalEscape;
  const [lineStartPattern, lineStartReplacement] = nhm.options.lineStartEscape;
  const textReplacements = nhm.options.textReplace ?? [];
  /** What the walker's own text handling does to one text node. */
  const processText = (raw: string): string => {
    let text = raw
      .replace(/\s+/g, ' ')
      .replace(escapePattern, escapeReplacement)
      .replace(lineStartPattern, lineStartReplacement);
    for (const [pattern, replacement] of textReplacements) text = text.replace(pattern, replacement);
    return text;
  };
  const lines: string[] = [];
  let line = '';
  let quoteDepth = 0;
  const endLine = (): void => {
    const text = line.trim();
    line = '';
    const finished = quoteDepth > 0 ? (text ? `> ${text}` : '>') : text;
    if (isBlankLine(finished)) {
      // One blank line between blocks, none at the start; where a quote meets
      // unquoted text the blank line is the unquoted kind.
      if (lines.length === 0) return;
      const last = lines.length - 1;
      if (isBlankLine(lines[last]!)) {
        if (finished === '') lines[last] = '';
        return;
      }
    }
    lines.push(finished);
  };
  /** End the current line, then leave a blank line before whatever follows. */
  const endBlock = (): void => {
    if (line.trim()) endLine();
    endLine();
  };

  const stack: Array<ParsedNode | typeof END_LINE | typeof END_QUOTE> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === END_LINE) {
      endBlock();
      continue;
    }
    if (node === END_QUOTE) {
      endBlock();
      quoteDepth--;
      // The blank line after the quote belongs to the level outside it, so
      // what follows is not read as part of the quote.
      endLine();
      continue;
    }
    if (node.nodeType === NodeType.TEXT_NODE) {
      line += processText(node.text);
      continue;
    }
    if (node.nodeType !== NodeType.ELEMENT_NODE) continue;
    const tag = (node as ParsedElement).rawTagName?.toLowerCase() ?? '';
    if (NO_TEXT_TAGS.has(tag) || isHidden(node)) continue;
    if (tag === 'br') {
      endLine();
      continue;
    }
    if (tag === 'blockquote') {
      endBlock();
      quoteDepth++;
      stack.push(END_QUOTE);
    } else if (LINE_TAGS.has(tag)) {
      endBlock();
      stack.push(END_LINE);
    }
    for (let k = node.childNodes.length - 1; k >= 0; k--) stack.push(node.childNodes[k]!);
  }
  if (line.trim()) endLine();
  while (lines.length > 0 && isBlankLine(lines[lines.length - 1]!)) lines.pop();
  return lines.join('\n');
}

/**
 * Convert HTML email body to token-efficient markdown.
 * Strips tracking pixels, data URI images, CSS, scripts, and hidden elements.
 * Preserves tables, lists, links, and non-tracking images.
 *
 * HTML with an element nested more than MAX_HTML_NESTING_DEPTH levels deep
 * keeps its visible text and quote markers only (see `textOnlyMarkdownOf`).
 */
export function htmlToMarkdown(html: string): string {
  const root = parse(html, PARSE_OPTIONS);
  if (nestingExceeds(root, MAX_HTML_NESTING_DEPTH)) return textOnlyMarkdownOf(root);
  try {
    return getMarkdownForHtmlNodes(nhm, root);
  } catch (err) {
    // The walker is recursive, and V8 reports an exhausted stack as a
    // RangeError; within the limit that can still happen when the caller is
    // itself deep in the stack. Every RangeError the walker throws is handled
    // this way, whatever its cause: the text is returned instead of failing
    // the read. Errors of any other type propagate, as do errors from parse().
    if (err instanceof RangeError) return textOnlyMarkdownOf(root);
    throw err;
  }
}

// node-html-markdown escapes literal `[`, `]`, `(`, `)` in prose even when they
// aren't markdown syntax (e.g. footnote refs `[1]`, URL obfuscation `nipsco[.]com`).
// This helper unescapes them outside code regions and link/image syntax so LLM
// consumers see the literal characters from the source HTML.
const FENCE_RE = /^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$/gm;
const REF_DEF_RE = /^\[[^\]\n]+\]:\s+\S.*$/gm;
// Link text disallows unescaped `[` and `]` so the regex can't greedily span
// across escaped-bracket prose to a later real link.
const LINK_TEXT = /(?:[^\[\]\\]|\\.)*/.source;
const DEST = /\(\s*(?:<[^>\n]*>|(?:\([^)\n]*\)|[^\s()\\]|\\.)+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/.source;
const INLINE_IMG_RE = new RegExp(`!\\[${LINK_TEXT}\\]${DEST}`, 'g');
const INLINE_LINK_RE = new RegExp(`\\[${LINK_TEXT}\\]${DEST}`, 'g');
const REF_LINK_RE = new RegExp(`!?\\[${LINK_TEXT}\\]\\[[^\\]\\n]*\\]`, 'g');
// Match CommonMark code spans of any backtick run length: opener and closer
// must be backtick strings of equal length, content cannot contain that exact
// run. Lazy `*?` lets empty spans (`` `` ``) match; `[^\n]` keeps the span
// single-line, matching NHM output.
const CODE_SPAN_RE = /(`+)(?:(?!\1)[^\n])*?\1/g;

export function unescapeMarkdownPunctuation(md: string): string {
  const tokens: string[] = [];
  const protect = (m: string): string => {
    const i = tokens.length;
    tokens.push(m);
    return `\x00${i}\x00`;
  };

  let s = md;
  s = s.replace(FENCE_RE, protect);
  s = s.replace(REF_DEF_RE, protect);
  s = s.replace(INLINE_IMG_RE, protect);
  s = s.replace(INLINE_LINK_RE, protect);
  s = s.replace(REF_LINK_RE, protect);
  s = s.replace(CODE_SPAN_RE, protect);

  s = s
    .replace(/\\\[/g, '[')
    .replace(/\\\]/g, ']')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')');

  // Recurse until fixed point so nested placeholders (e.g. code span inside a
  // protected link) resolve fully.
  let prev: string;
  do {
    prev = s;
    s = s.replace(/\x00(\d+)\x00/g, (_, i) => tokens[Number(i)] ?? '');
  } while (s !== prev);

  return s;
}

/**
 * Normalize character encoding to UTF-8.
 * Handles ISO-8859-1 and other common encodings.
 */
export function normalizeEncoding(content: Buffer | string, charset?: string): string {
  if (typeof content === 'string') return content;

  const encoding = (charset ?? 'utf-8').toLowerCase().replace(/[-_]/g, '');

  if (encoding === 'utf8' || encoding === 'utf16le') {
    return content.toString(encoding === 'utf16le' ? 'utf16le' : 'utf-8');
  }

  // For ISO-8859-1 / Latin-1
  if (encoding === 'iso88591' || encoding === 'latin1') {
    return content.toString('latin1');
  }

  // Default: try utf-8
  return content.toString('utf-8');
}

/**
 * Generate inline attachment summary for email body.
 */
export function generateAttachmentSummary(attachments: EmailAttachment[]): string {
  if (attachments.length === 0) return '';

  const parts = attachments.map(att => {
    const size = formatFileSize(att.size);
    if (att.isInline) {
      return `${att.filename} (inline)`;
    }
    return `${att.filename} (${size})`;
  });

  return `Attachments: ${parts.join(', ')}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Transform raw email content into token-efficient markdown.
 * Main entry point for the content engine.
 */
export function transformEmailContent(
  body: string | undefined,
  bodyHtml: string | undefined,
  attachments?: EmailAttachment[],
): string {
  let content = '';

  if (bodyHtml) {
    content = unescapeMarkdownPunctuation(htmlToMarkdown(bodyHtml));
  } else if (body) {
    content = body;
  }

  if (attachments && attachments.length > 0) {
    const summary = generateAttachmentSummary(attachments);
    if (summary) {
      content = content ? `${content}\n\n${summary}` : summary;
    }
  }

  return content;
}
