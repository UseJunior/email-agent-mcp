// Font for outgoing email bodies (issue #292).
//
// A markdown body rendered with no font leaves the choice to whichever client
// opens it: Outlook shows such a draft in Times New Roman, whatever its compose
// default says. This module holds the values that go into the rendered HTML's
// `style` attributes and the rules for where they come from.
//
// Every value reaches a `style="..."` attribute, so nothing is passed through
// as written. A font family is parsed into names made only of letters, digits,
// spaces, hyphens and underscores, then written back out by this module (names
// that are not plain identifiers are single-quoted); a size is a bounded number
// with a `pt` or `px` unit. A value that does not parse is rejected, never
// escaped, so a caller cannot close the attribute or add another declaration.

/** Operator setting: default font family for rendered markdown bodies. */
export const DEFAULT_FONT_FAMILY_ENV = 'AGENT_EMAIL_DEFAULT_FONT_FAMILY';
/** Operator setting: default font size for rendered markdown bodies. */
export const DEFAULT_FONT_SIZE_ENV = 'AGENT_EMAIL_DEFAULT_FONT_SIZE';

/** Used when neither the call, the body file, nor the operator names a family. */
export const BUILT_IN_FONT_FAMILY = 'Aptos, Calibri, Arial, sans-serif';
/** Used alongside a font family when no size is named anywhere. */
export const BUILT_IN_FONT_SIZE = '12pt';

/** The value that turns a font property off, at any level. */
export const FONT_OFF = 'none';

const MAX_FAMILY_LENGTH = 200;
const MAX_FAMILIES = 10;
const MIN_FONT_SIZE = 6;
const MAX_FONT_SIZE = 96;

// Letters, digits and combining marks from any script (font names are not
// always ASCII), plus space, hyphen and underscore. Must start with a letter
// or digit. Excludes every character with a meaning in CSS or HTML.
const FAMILY_NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]*$/u;
// Names CSS reads as one identifier — including the generic families
// (`sans-serif`, `monospace`), which must stay unquoted to keep their meaning.
const BARE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9-]*$/;
const FONT_SIZE = /^(\d{1,3}(?:\.\d{1,2})?) ?(pt|px)?$/;

/**
 * The font applied to a rendered body. Each property holds a validated CSS
 * value (as returned by `normalizeFontFamily` / `normalizeFontSize`); an absent
 * property is not styled.
 */
export interface EmailFont {
  family?: string;
  size?: string;
}

/**
 * An operator's default font. For each property: a validated CSS value, `null`
 * for "off", or absent for "not configured" (the built-in default applies).
 */
export interface FontDefaults {
  family?: string | null;
  size?: string | null;
}

/** A parsed font value: a CSS value, `null` for "off", or why it was rejected. */
export type FontValueResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: string };

/**
 * Parse a font family list such as `Georgia, "Times New Roman", serif` into the
 * CSS written to the `style` attribute. `none` (any case) turns the family off.
 */
export function normalizeFontFamily(raw: string): FontValueResult {
  let trimmed = raw.trim();
  // A quote pair around the whole list (`"Georgia, serif"`, the YAML habit) is
  // dropped; quotes around individual names are handled per name below.
  const outer = trimmed[0];
  if (trimmed.length >= 2 && (outer === '"' || outer === "'") && trimmed.endsWith(outer)
    && !trimmed.slice(1, -1).includes(outer)) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed === '') return { ok: false, reason: 'font family is empty' };
  if (trimmed.toLowerCase() === FONT_OFF) return { ok: true, value: null };
  if (trimmed.length > MAX_FAMILY_LENGTH) {
    return { ok: false, reason: `font family is longer than ${MAX_FAMILY_LENGTH} characters` };
  }

  const parts = trimmed.split(',');
  if (parts.length > MAX_FAMILIES) {
    return { ok: false, reason: `font family lists more than ${MAX_FAMILIES} fonts` };
  }

  const names: string[] = [];
  for (const part of parts) {
    let name = part.trim();
    const quote = name[0];
    if (name.length >= 2 && (quote === '"' || quote === "'") && name.endsWith(quote)) {
      name = name.slice(1, -1).trim();
    }
    if (!FAMILY_NAME.test(name)) {
      return {
        ok: false,
        reason: 'font family must be a comma-separated list of font names made of letters, digits, spaces, '
          + `hyphens and underscores (for example "Georgia, Times New Roman, serif"), or "${FONT_OFF}"`,
      };
    }
    name = name.replace(/ {2,}/g, ' ').trimEnd();
    names.push(BARE_IDENTIFIER.test(name) ? name : `'${name}'`);
  }
  return { ok: true, value: names.join(', ') };
}

/**
 * Parse a font size such as `11pt`, `14px` or a bare `11` (points) into the CSS
 * written to the `style` attribute. `none` (any case) turns the size off.
 */
export function normalizeFontSize(raw: string): FontValueResult {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return { ok: false, reason: 'font size is empty' };
  if (trimmed === FONT_OFF) return { ok: true, value: null };

  const match = FONT_SIZE.exec(trimmed);
  const amount = match ? Number(match[1]) : Number.NaN;
  if (!match || amount < MIN_FONT_SIZE || amount > MAX_FONT_SIZE) {
    return {
      ok: false,
      reason: `font size must be a number from ${MIN_FONT_SIZE} to ${MAX_FONT_SIZE} in pt or px `
        + `(for example "11pt"; a bare number means points), or "${FONT_OFF}"`,
    };
  }
  return { ok: true, value: `${amount}${match[2] ?? 'pt'}` };
}

/**
 * Read the operator's default font from the environment. An unset or blank
 * variable is "not configured"; an unusable value is dropped with a warning so
 * a typo falls back to the built-in default instead of reaching the HTML.
 */
export function parseFontDefaults(
  env: Record<string, string | undefined>,
): { defaults: FontDefaults; warnings: string[] } {
  const defaults: FontDefaults = {};
  const warnings: string[] = [];

  const read = (
    name: string,
    normalize: (raw: string) => FontValueResult,
    builtIn: string,
  ): string | null | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    const result = normalize(raw);
    if (result.ok) return result.value;
    warnings.push(`ignoring ${name}: ${result.reason}. Using the built-in default (${builtIn}).`);
    return undefined;
  };

  const family = read(DEFAULT_FONT_FAMILY_ENV, normalizeFontFamily, BUILT_IN_FONT_FAMILY);
  if (family !== undefined) defaults.family = family;
  const size = read(DEFAULT_FONT_SIZE_ENV, normalizeFontSize, BUILT_IN_FONT_SIZE);
  if (size !== undefined) defaults.size = size;

  return { defaults, warnings };
}

export interface FontRequest {
  /** Per-message font family (call parameter or body-file frontmatter), as written. */
  family?: string;
  /** Per-message font size (call parameter or body-file frontmatter), as written. */
  size?: string;
}

export type ResolvedFont =
  | { font: EmailFont }
  | { error: { code: string; message: string; recoverable: boolean } };

/** A default re-checked before use, so an unvalidated embedder value cannot reach the HTML. */
function checkedDefault(
  value: string | null | undefined,
  normalize: (raw: string) => FontValueResult,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  const result = normalize(value);
  return result.ok ? result.value : undefined;
}

/**
 * Settle the font for one message. Each property resolves on its own: the
 * per-message value, then the operator default, then the built-in default. The
 * built-in size accompanies a font family, so turning the family off with no
 * size named anywhere leaves the body unstyled.
 *
 * A blank per-message value counts as not given. An unusable one is an error —
 * unlike an unusable operator default, the caller is there to correct it.
 */
export function resolveFont(request: FontRequest, defaults?: FontDefaults): ResolvedFont {
  const invalid = (field: string, reason: string): ResolvedFont => ({
    error: { code: 'INVALID_FONT', message: `${field}: ${reason}`, recoverable: false },
  });

  let family = checkedDefault(defaults?.family, normalizeFontFamily);
  if (request.family !== undefined && request.family.trim() !== '') {
    const result = normalizeFontFamily(request.family);
    if (!result.ok) return invalid('font_family', result.reason);
    family = result.value;
  }
  if (family === undefined) family = BUILT_IN_FONT_FAMILY;

  let size = checkedDefault(defaults?.size, normalizeFontSize);
  if (request.size !== undefined && request.size.trim() !== '') {
    const result = normalizeFontSize(request.size);
    if (!result.ok) return invalid('font_size', result.reason);
    size = result.value;
  }
  if (size === undefined) size = family === null ? null : BUILT_IN_FONT_SIZE;

  const font: EmailFont = {};
  if (family !== null) font.family = family;
  if (size !== null) font.size = size;
  return { font };
}

/**
 * The CSS declarations for a font, e.g. `font-family: Georgia; font-size: 11pt;`
 * — empty when nothing is styled. Values are parsed again here, so this is safe
 * to call with a font that did not come from `resolveFont`; a value that does
 * not parse throws instead of being written out.
 */
export function fontDeclarations(font: EmailFont | undefined): string {
  const declarations: string[] = [];
  const add = (property: string, raw: string | undefined, normalize: (raw: string) => FontValueResult): void => {
    if (raw === undefined) return;
    const result = normalize(raw);
    if (!result.ok) throw new TypeError(`Invalid ${property}: ${result.reason}`);
    if (result.value !== null) declarations.push(`${property}: ${result.value};`);
  };
  add('font-family', font?.family, normalizeFontFamily);
  add('font-size', font?.size, normalizeFontSize);
  return declarations.join(' ');
}
