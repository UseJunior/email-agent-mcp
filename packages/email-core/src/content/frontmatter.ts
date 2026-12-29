// Lightweight YAML frontmatter parser for .md body files
// Flat key-value only — no nesting, no arrays, no multi-line values
import type { BodyFormat, ListStyle } from './body-renderer.js';
import { BODY_FORMATS, LIST_STYLES } from './body-renderer.js';

export interface FrontmatterFields {
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  reply_to?: string;
  forward_of?: string;
  draft?: boolean;
  format?: BodyFormat;
  force_black?: boolean;
  list_style?: ListStyle;
  /**
   * Font values as written in the file. They are validated by the compose
   * action, not here, so an unusable value is rejected by name instead of the
   * message going out in a font its author did not ask for.
   */
  font_family?: string;
  font_size?: string;
}

const KNOWN_KEYS = new Set(['to', 'cc', 'bcc', 'subject', 'reply_to', 'forward_of', 'draft', 'format', 'force_black', 'list_style', 'font_family', 'font_size']);

/** True for an empty value, or one that is only a quote pair around blank space. */
function isBlankScalar(value: string): boolean {
  const quote = value[0];
  const inner = value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)
    ? value.slice(1, -1)
    : value;
  return inner.trim() === '';
}

export function parseFrontmatter(
  content: string,
): { frontmatter?: FrontmatterFields; body: string } {
  // Normalize CRLF to LF
  const normalized = content.replace(/\r\n/g, '\n');

  // Must start with --- on line 1
  if (!normalized.startsWith('---\n')) {
    return { body: content };
  }

  // Find closing ---
  const closingIdx = normalized.indexOf('\n---\n', 4);
  if (closingIdx === -1) {
    // Unclosed frontmatter — treat as no frontmatter
    return { body: content };
  }

  const fmBlock = normalized.substring(4, closingIdx);
  const body = normalized.substring(closingIdx + 5); // skip past \n---\n

  const fields: FrontmatterFields = {};
  for (const line of fmBlock.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Split on first colon only
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;

    const key = trimmed.substring(0, colonIdx).trim().toLowerCase();
    let value = trimmed.substring(colonIdx + 1).trim();

    if (!KNOWN_KEYS.has(key)) continue;

    // A font family keeps its quotes: the list may quote individual names
    // (`"Segoe UI", "Arial"`), which stripping the outer pair would unbalance.
    // A blank value, quoted or not, is not a font: it must not shadow the
    // call's own parameter.
    if (key === 'font_family') {
      if (!isBlankScalar(value)) fields.font_family = value;
      continue;
    }

    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (key === 'to' || key === 'cc' || key === 'bcc') {
      const parts = value.split(',').map(s => s.trim()).filter(Boolean);
      fields[key] = parts.length === 1 ? parts[0]! : parts;
    } else if (key === 'draft') {
      fields.draft = value.toLowerCase() === 'true';
    } else if (key === 'subject') {
      fields.subject = value;
    } else if (key === 'reply_to' || key === 'forward_of') {
      fields[key] = value;
    } else if (key === 'format') {
      const lowered = value.toLowerCase();
      if ((BODY_FORMATS as readonly string[]).includes(lowered)) {
        fields.format = lowered as BodyFormat;
      }
      // unknown values silently ignored — action layer falls back to default
    } else if (key === 'force_black') {
      fields.force_black = value.toLowerCase() === 'true';
    } else if (key === 'font_size') {
      if (value.trim() !== '') fields.font_size = value;
    } else if (key === 'list_style') {
      const lowered = value.toLowerCase();
      if ((LIST_STYLES as readonly string[]).includes(lowered)) {
        fields.list_style = lowered as ListStyle;
      }
      // unknown values silently ignored, like format
    }
  }

  const hasSomeField = Object.keys(fields).length > 0;
  return { frontmatter: hasSomeField ? fields : undefined, body };
}
