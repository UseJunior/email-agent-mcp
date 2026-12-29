import { describe, it, expect } from 'vitest';
import {
  BUILT_IN_FONT_FAMILY,
  BUILT_IN_FONT_SIZE,
  DEFAULT_FONT_FAMILY_ENV,
  DEFAULT_FONT_SIZE_ENV,
  fontDeclarations,
  normalizeFontFamily,
  normalizeFontSize,
  parseFontDefaults,
  resolveFont,
} from './font.js';

describe('content-engine/Font Value Validation', () => {
  it('Scenario: Font family list is normalized', () => {
    expect(normalizeFontFamily('"Segoe UI", Times New Roman , sans-serif'))
      .toEqual({ ok: true, value: "'Segoe UI', 'Times New Roman', sans-serif" });

    // Generic families and plain identifiers stay unquoted; anything else is quoted.
    expect(normalizeFontFamily('Aptos, Calibri, Arial, sans-serif'))
      .toEqual({ ok: true, value: 'Aptos, Calibri, Arial, sans-serif' });
    expect(normalizeFontFamily("'Georgia'")).toEqual({ ok: true, value: 'Georgia' });
    expect(normalizeFontFamily('Source_Sans, 3M Circular, メイリオ'))
      .toEqual({ ok: true, value: "'Source_Sans', '3M Circular', 'メイリオ'" });
    expect(normalizeFontFamily('Helvetica   Neue')).toEqual({ ok: true, value: "'Helvetica Neue'" });

    // A quote pair around the whole list (the YAML habit) is dropped.
    expect(normalizeFontFamily('"Georgia, serif"')).toEqual({ ok: true, value: 'Georgia, serif' });
    expect(normalizeFontFamily('\'"Segoe UI", Arial\'')).toEqual({ ok: true, value: "'Segoe UI', Arial" });

    // Whitespace around the whole value is dropped.
    expect(normalizeFontFamily('  Georgia, serif\n')).toEqual({ ok: true, value: 'Georgia, serif' });

    // Normalizing a normalized value changes nothing, including at the limits:
    // ten names of the longest length, each needing quotes.
    const once = normalizeFontFamily('"Segoe UI", Times New Roman, serif');
    expect(once.ok && normalizeFontFamily(once.value!)).toEqual(once);
    const longest = Array.from({ length: 10 }, (_, i) => `${i} ${'x'.repeat(62)}`).join(',');
    const atLimit = normalizeFontFamily(longest);
    expect(atLimit.ok).toBe(true);
    expect(atLimit.ok && normalizeFontFamily(atLimit.value!)).toEqual(atLimit);
    expect(normalizeFontFamily('A'.repeat(64)).ok).toBe(true);
  });

  it('Scenario: Font value cannot leave the style attribute', () => {
    const hostileFamilies = [
      'Arial; color: red',
      'Arial: bold',
      'Ari"al',
      'Arial"><script>alert(1)</script>',
      "Arial', x: 'y",
      'Arial<b>',
      'Arial>',
      'url(https://example.test/f.woff)',
      'Arial\\3b color:red',
      'Arial/*x*/',
      'Arial &quot; onmouseover=x',
      'Arial !important',
      'Arial\ncolor: red',
      'Arial\tBold',
      'Arial}',
      'Arial{',
      'expression(alert(1))',
      '@import',
      'Arial, , serif',
      'Arial,',
      '-webkit-body',
      '   ',
      '""',
      'A'.repeat(65),
      `${'A'.repeat(198)},B`,
      'A'.repeat(1001),
      'Arial,\nserif',
      'Arial ,\tserif',
      'Arial,\u00a0serif',
      '"Arial\n", serif',
      Array.from({ length: 11 }, (_, i) => `Font${i}`).join(', '),
    ];
    for (const value of hostileFamilies) {
      const result = normalizeFontFamily(value);
      expect(result.ok, `family ${JSON.stringify(value)}`).toBe(false);
      expect(result.ok === false && result.reason.length > 0).toBe(true);
    }

    for (const value of ['11pt; color: red', '11pt"', '11pt<', 'calc(1px)', '1e2pt', '-12pt', '11\npt', '']) {
      const result = normalizeFontSize(value);
      expect(result.ok, `size ${JSON.stringify(value)}`).toBe(false);
    }

    // Whatever is accepted is written with only style-safe characters.
    const accepted = normalizeFontFamily('"Segoe UI", Times New Roman, メイリオ, sans-serif');
    expect(accepted.ok && accepted.value).toMatch(/^[\p{L}\p{M}\p{N} _,'-]+$/u);
  });

  it('Scenario: Font size accepts points and pixels', () => {
    expect(normalizeFontSize('11pt')).toEqual({ ok: true, value: '11pt' });
    expect(normalizeFontSize('14PX')).toEqual({ ok: true, value: '14px' });
    expect(normalizeFontSize('10.5 pt')).toEqual({ ok: true, value: '10.5pt' });
    expect(normalizeFontSize('11')).toEqual({ ok: true, value: '11pt' });
    expect(normalizeFontSize(' 12.50pt ')).toEqual({ ok: true, value: '12.5pt' });
    expect(normalizeFontSize('6pt')).toEqual({ ok: true, value: '6pt' });
    expect(normalizeFontSize('96px')).toEqual({ ok: true, value: '96px' });

    for (const value of ['5pt', '97pt', '1.5em', '120%', 'large', '0', '5.99pt', '96.01pt', '1000pt', '11.555pt']) {
      expect(normalizeFontSize(value).ok, value).toBe(false);
    }
  });

  it('Scenario: none turns a font property off', () => {
    expect(normalizeFontFamily('None')).toEqual({ ok: true, value: null });
    expect(normalizeFontSize('NONE')).toEqual({ ok: true, value: null });
    expect(normalizeFontFamily('"none"')).toEqual({ ok: true, value: null });
    // Recognized after every permitted quote is removed.
    expect(normalizeFontFamily(`"'none'"`)).toEqual({ ok: true, value: null });
    expect(normalizeFontFamily(`'"None"'`)).toEqual({ ok: true, value: null });
    expect(normalizeFontFamily(" ' none ' ")).toEqual({ ok: true, value: null });
    // In a list it is a font name like any other, not the off value.
    expect(normalizeFontFamily('Arial, none')).toEqual({ ok: true, value: 'Arial, none' });

    expect(resolveFont({ family: 'none', size: 'none' })).toEqual({ font: {} });
    // However it is quoted, an off family never leaves the built-in size behind.
    expect(resolveFont({ family: `"'none'"` })).toEqual({ font: {} });
    expect(fontDeclarations({})).toBe('');
    expect(fontDeclarations(undefined)).toBe('');
  });
});

describe('content/font — resolution', () => {
  it('uses the built-in default when nothing is configured', () => {
    expect(resolveFont({})).toEqual({ font: { family: BUILT_IN_FONT_FAMILY, size: BUILT_IN_FONT_SIZE } });
    expect(resolveFont({}, {})).toEqual({ font: { family: BUILT_IN_FONT_FAMILY, size: BUILT_IN_FONT_SIZE } });
  });

  it('prefers the per-message value, then the operator default, per property', () => {
    const defaults = { family: 'Georgia, serif', size: '11pt' };
    expect(resolveFont({}, defaults)).toEqual({ font: { family: 'Georgia, serif', size: '11pt' } });
    expect(resolveFont({ family: 'Verdana' }, defaults)).toEqual({ font: { family: 'Verdana', size: '11pt' } });
    expect(resolveFont({ size: '14px' }, defaults)).toEqual({ font: { family: 'Georgia, serif', size: '14px' } });
    expect(resolveFont({ family: 'Verdana' }, { size: '11pt' })).toEqual({ font: { family: 'Verdana', size: '11pt' } });
  });

  it('applies the built-in size only alongside a family', () => {
    // Family off, no size anywhere: nothing is styled.
    expect(resolveFont({ family: 'none' })).toEqual({ font: {} });
    expect(resolveFont({}, { family: null })).toEqual({ font: {} });
    // Family off, size set somewhere: the size alone.
    expect(resolveFont({ family: 'none', size: '11pt' })).toEqual({ font: { size: '11pt' } });
    expect(resolveFont({ family: 'none' }, { size: '11pt' })).toEqual({ font: { size: '11pt' } });
    // Size off: the family alone.
    expect(resolveFont({ size: 'none' })).toEqual({ font: { family: BUILT_IN_FONT_FAMILY } });
    // A per-message family turns an operator "off" back on, with the built-in size.
    expect(resolveFont({ family: 'Georgia' }, { family: null }))
      .toEqual({ font: { family: 'Georgia', size: BUILT_IN_FONT_SIZE } });
  });

  it('treats a blank per-message value as not given', () => {
    expect(resolveFont({ family: '', size: '  ' }, { family: 'Georgia', size: '11pt' }))
      .toEqual({ font: { family: 'Georgia', size: '11pt' } });
  });

  it('returns INVALID_FONT naming the field for an unusable per-message value', () => {
    const family = resolveFont({ family: 'Arial; color: red' });
    expect(family).toMatchObject({ error: { code: 'INVALID_FONT', recoverable: false } });
    expect('error' in family && family.error.message).toMatch(/^font_family: /);

    const size = resolveFont({ size: '200pt' });
    expect(size).toMatchObject({ error: { code: 'INVALID_FONT' } });
    expect('error' in size && size.error.message).toMatch(/^font_size: /);
  });

  it('re-checks operator defaults, so an unvalidated embedder value never reaches the HTML', () => {
    expect(resolveFont({}, { family: 'Arial"><script>', size: '11pt; color: red' }))
      .toEqual({ font: { family: BUILT_IN_FONT_FAMILY, size: BUILT_IN_FONT_SIZE } });
    expect(resolveFont({}, { family: 'Times New Roman' }))
      .toEqual({ font: { family: "'Times New Roman'", size: BUILT_IN_FONT_SIZE } });
  });

  it('builds declarations in a fixed order and refuses an unvalidated value', () => {
    expect(fontDeclarations({ family: 'Georgia, serif', size: '11pt' }))
      .toBe('font-family: Georgia, serif; font-size: 11pt;');
    expect(fontDeclarations({ size: '11' })).toBe('font-size: 11pt;');
    expect(fontDeclarations({ family: 'none' })).toBe('');
    expect(() => fontDeclarations({ family: 'Arial; color: red' })).toThrow(TypeError);
    expect(() => fontDeclarations({ size: '11pt;' })).toThrow(TypeError);
  });
});

describe('content/font — operator defaults', () => {
  it('reads both settings and treats unset or blank as not configured', () => {
    expect(parseFontDefaults({})).toEqual({ defaults: {}, warnings: [] });
    expect(parseFontDefaults({ [DEFAULT_FONT_FAMILY_ENV]: '  ', [DEFAULT_FONT_SIZE_ENV]: '' }))
      .toEqual({ defaults: {}, warnings: [] });
    expect(parseFontDefaults({
      [DEFAULT_FONT_FAMILY_ENV]: 'Georgia, "Times New Roman", serif',
      [DEFAULT_FONT_SIZE_ENV]: '11',
    })).toEqual({ defaults: { family: "Georgia, 'Times New Roman', serif", size: '11pt' }, warnings: [] });
  });

  it('records "none" as off, distinct from not configured', () => {
    expect(parseFontDefaults({ [DEFAULT_FONT_FAMILY_ENV]: 'none', [DEFAULT_FONT_SIZE_ENV]: 'None' }))
      .toEqual({ defaults: { family: null, size: null }, warnings: [] });
  });

  it('drops an unusable value with a warning naming the setting and keeps the other', () => {
    const { defaults, warnings } = parseFontDefaults({
      [DEFAULT_FONT_FAMILY_ENV]: 'Arial; color: red',
      [DEFAULT_FONT_SIZE_ENV]: '11pt',
    });
    expect(defaults).toEqual({ size: '11pt' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(DEFAULT_FONT_FAMILY_ENV);
    expect(warnings[0]).toContain(BUILT_IN_FONT_FAMILY);
    // The rejected value is not echoed into the log line.
    expect(warnings[0]).not.toContain('color: red');

    // A family that is too long is reported, not silently replaced.
    const long = parseFontDefaults({ [DEFAULT_FONT_FAMILY_ENV]: `${'A'.repeat(198)},B` });
    expect(long.defaults).toEqual({});
    expect(long.warnings).toHaveLength(1);

    const size = parseFontDefaults({ [DEFAULT_FONT_SIZE_ENV]: 'huge' });
    expect(size.defaults).toEqual({});
    expect(size.warnings[0]).toContain(DEFAULT_FONT_SIZE_ENV);
  });
});
