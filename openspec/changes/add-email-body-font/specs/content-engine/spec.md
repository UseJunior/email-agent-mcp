## MODIFIED Requirements

### Requirement: Outbound Markdown Rendering

The system SHALL provide a shared outbound body renderer in `email-core/content/body-renderer.ts` that converts an author-supplied body string into a transport-ready form consisting of a plain-text field (the raw source) and an optional rendered-HTML field. The renderer SHALL accept `format: 'markdown' | 'html' | 'text'` (default `'markdown'`) and `forceBlack: boolean` (default `true`). It SHALL also accept an optional `font` holding a font family, a font size, or both. With a `font` and `format: 'markdown'`, the renderer SHALL write the font's declarations on the wrapper `<div>` — after `color: #000000;` when `forceBlack` is on, alone when it is off — and in a `style` attribute on each table cell it renders. The cell SHALL be marked's own markup with the `style` attribute after any `align` attribute. The body SHALL be rendered once: the renderer SHALL decide whether the cells carry the attribute after the body's size is known, and SHALL NOT run marked's extensions a second time. When marked has been given a renderer, hooks or extensions through `marked.use`, marked's output SHALL be used as produced, cells included, and the font SHALL go on the wrapper alone. The cells SHALL be left without the attribute, the font kept on the wrapper, and `tableCellFontOmitted: true` reported, when the cell attributes for one body would total more than 64 KB, or when they would take the HTML past the caller's `maxBytes` limit. When the HTML with the wrapper's font declarations would not fit `maxBytes` — whether or not it fits without them — the renderer SHALL add no font, return exactly the output it produces without one, and report `fontOmitted: true`, so that a caller which then cuts an oversized body cuts exactly what it would cut without a font. Text the author wrote, including raw HTML cells and anything resembling the renderer's own markup, SHALL NOT be changed by either decision. On request (`fallbacks: true`), and when a font was applied, the renderer SHALL also return the less-styled renderings of the same body, most styled first — the font on the wrapper only (when the cells were styled), then no font — each labelled with what it omits, and SHALL name the opening tag of the wrapper div of every rendering whose wrapper carries a font, the returned one included, for a caller whose provider takes the body apart and decides the final size. A rendering without a font SHALL name no wrapper, the force-black wrapper included. `font` SHALL be ignored for `'html'` and `'text'`. Without a `font`, output SHALL be byte-identical to the output before the option existed. The renderer SHALL validate the font's values itself and SHALL throw instead of writing a value that fails validation.

#### Scenario: Markdown to HTML conversion
- **WHEN** the renderer is called with `format: 'markdown'` (or the default) and a markdown string
- **THEN** it produces HTML via GitHub Flavored Markdown semantics (tables, fenced code, strikethrough) with single newlines converted to `<br>` elements
- **AND** the raw source is preserved in the `body` field for plain-text fallback

#### Scenario: HTML passthrough
- **WHEN** the renderer is called with `format: 'html'`
- **THEN** the input is treated as already-rendered HTML and returned as `bodyHtml` unchanged (aside from the force-black wrapper)

#### Scenario: Text mode skips rendering
- **WHEN** the renderer is called with `format: 'text'`
- **THEN** it returns only `{ body: raw }` with no `bodyHtml`, signaling the provider to send as plain text

#### Scenario: Force-black dark-mode wrapper
- **WHEN** the renderer produces HTML and `forceBlack` is not `false`
- **THEN** the HTML is wrapped in `<div style="color: #000000;">…</div>` so Outlook dark mode does not invert body text to white-on-white

#### Scenario: Force-black opt-out
- **WHEN** the renderer is called with `forceBlack: false`
- **THEN** the HTML output carries no force-black wrapper and the caller's styling applies directly
- **AND** when no `font` is given the output has no wrapper at all

#### Scenario: Raw HTML embedded in markdown is preserved
- **WHEN** the renderer processes markdown that contains inline raw HTML (e.g. `<a href="...">`)
- **THEN** the raw HTML is preserved verbatim in the output

#### Scenario: Font option styles the wrapper and table cells
- **WHEN** the renderer is called with a markdown table and `font: { family: 'Georgia, serif', size: '11pt' }`
- **THEN** the wrapper is `<div style="color: #000000; font-family: Georgia, serif; font-size: 11pt;">`
- **AND** each `<th>` and `<td>` carries `style="font-family: Georgia, serif; font-size: 11pt;"`

#### Scenario: Per-cell font stays within its size budget
- **WHEN** the renderer is called with a `font` and a markdown table whose cell attributes would total just under, and then just over, 64 KB
- **THEN** the first rendering styles every cell and reports nothing
- **AND** the second is the plain markdown rendering inside the font wrapper, with `tableCellFontOmitted: true` and all content present

#### Scenario: A font never pushes a body past its size limit
- **WHEN** the renderer is called with a `font`, a markdown body containing a table, and a `maxBytes` equal to the size of the fully styled HTML, then one byte less, then one byte less than the HTML with the font on the wrapper only
- **THEN** the first rendering is fully styled
- **AND** the second has the font on the wrapper only and reports `tableCellFontOmitted: true`
- **AND** the third is byte-identical to the rendering without a font and reports `fontOmitted: true`
- **AND** a body that exceeds `maxBytes` even without a font is returned without one, byte-identical to the rendering without a font, with `fontOmitted: true`
- **AND** the same holds with `list_style: "outlook"`

#### Scenario: Renderer offers less-styled fallbacks on request
- **WHEN** the renderer is called with a `font`, a markdown table and `fallbacks: true`
- **THEN** the result also lists the rendering with the font on the wrapper only, labelled `table-cells`, then the rendering with no font, labelled `font`, and names the opening tag of the font-carrying wrapper of the returned rendering and of the first fallback
- **AND** a rendering that already has no cell styles lists only the no-font rendering
- **AND** nothing is listed when no font was applied, for `html` or `text`, or when `fallbacks` is not set, and no wrapper is named for a rendering without a font

#### Scenario: An embedder's marked renderer is left in charge
- **WHEN** an embedder has registered renderer overrides with `marked.use`, including ones that return `false` or use `this.parser`, and the renderer is called with a `font` before any other rendering
- **THEN** the call does not throw and each extension runs once
- **AND** the HTML is the embedder's own rendering inside a wrapper that carries the font, with no cell changed
- **AND** the same holds for a hook or extension that rewrites the rendered HTML, with nothing of the renderer's own left in the output and `maxBytes` still respected

#### Scenario: Renderer output without a font is unchanged
- **WHEN** the renderer is called without `font`, or with an empty `font`, for a markdown body with a table
- **THEN** the output equals the plain markdown rendering inside `<div style="color: #000000;">…</div>`

#### Scenario: Renderer ignores the font for html and text
- **WHEN** the renderer is called with a `font` and `format: 'html'` or `format: 'text'`
- **THEN** the output is identical to the output without `font`

#### Scenario: Renderer refuses an unvalidated font
- **WHEN** the renderer is called with `font: { family: 'Arial; color: red' }`
- **THEN** it throws and produces no HTML

### Requirement: Frontmatter Format Override

The body-file frontmatter parser SHALL recognize `format` and `force_black` keys so markdown files can declare their rendering preference authoritatively. It SHALL also recognize `font_family` and `font_size` keys. A `font_family` value SHALL be kept exactly as written, including any quotes around individual font names, and both font values SHALL be passed to the compose action for validation instead of being dropped by the parser when unusable.

#### Scenario: Format declared in frontmatter
- **WHEN** a body file contains `format: text` in its YAML frontmatter
- **THEN** the action sends the body as plain text even if the action input requested `markdown`

#### Scenario: force_black declared in frontmatter
- **WHEN** a body file contains `force_black: false` in its YAML frontmatter
- **THEN** the rendered HTML is not wrapped in the force-black div

#### Scenario: Font declared in frontmatter
- **WHEN** a body file contains `font_family: "Segoe UI", Arial, sans-serif` and `font_size: "11pt"` in its YAML frontmatter
- **THEN** the parser returns the family exactly as written and the size as `11pt`

## ADDED Requirements

### Requirement: Font Value Validation

The system SHALL parse every font value before it is written into a `style` attribute, and SHALL write only values it has produced itself. A font family SHALL be a comma-separated list of at most 10 font names; each name, after removing surrounding plain spaces and one pair of surrounding quotes, SHALL be at most 64 characters, SHALL consist only of letters, digits and combining marks of any script, spaces, hyphens and underscores, and SHALL start with a letter or digit. A value longer than 1000 characters as received SHALL be rejected; for a parameter or operator setting that counts surrounding whitespace, while a frontmatter value is received as the text after its key with surrounding whitespace already removed. A quote pair around the whole list SHALL be accepted and removed. Whitespace around the whole value SHALL be ignored; inside the value only plain spaces are whitespace, so a tab or line break between names SHALL cause rejection. Parsing a value the system produced SHALL return the same value. Names that are plain ASCII identifiers (including generic families such as `sans-serif`) SHALL be written unquoted; every other name SHALL be written in single quotes. A font size SHALL be a number from 6 to 96 with at most two decimals, followed by `pt` or `px`; a bare number SHALL mean points. The value `none` (any letter case) SHALL mean "off" for either property; for a family it SHALL be recognized after quote removal, when it is the only name in the list. Any other value SHALL be rejected, not escaped.

#### Scenario: Font family list is normalized
- **WHEN** the family `"Segoe UI", Times New Roman , sans-serif` is parsed
- **THEN** the result is `'Segoe UI', 'Times New Roman', sans-serif`
- **AND** parsing that result again returns it unchanged, as it does for a list of ten 64-character names

#### Scenario: Font value cannot leave the style attribute
- **WHEN** a family or size containing `;`, `:`, `"` inside a name, `<`, `>`, `(`, `\`, `/`, `&`, `!`, or a tab or line break inside the value, is parsed
- **THEN** the value is rejected with a reason

#### Scenario: Font size accepts points and pixels
- **WHEN** the sizes `11pt`, `14PX`, `10.5 pt` and `11` are parsed
- **THEN** the results are `11pt`, `14px`, `10.5pt` and `11pt`
- **AND** `5pt`, `97pt`, `1.5em`, `120%` and `large` are rejected

#### Scenario: none turns a font property off
- **WHEN** the family `None`, `"none"` or `"'none'"`, or the size `NONE`, is parsed
- **THEN** the result is "off" and no declaration is written for that property
