## MODIFIED Requirements

### Requirement: Body Rendering

The `send_email`, `create_draft`, `update_draft`, and `reply_to_email` actions SHALL accept an optional `format` parameter — one of `"markdown" | "html" | "text"`, defaulting to `"markdown"` — and an optional `force_black` boolean defaulting to `true`. When `format` is `"markdown"`, the system SHALL render the body as GitHub Flavored Markdown with single-newline-to-`<br>` conversion. When `format` is `"html"`, the system SHALL treat the body as pre-rendered HTML and pass it through. When `format` is `"text"`, the system SHALL send the body as plain text with no rendering. For `"markdown"` and `"html"`, the rendered output SHALL be wrapped by default in a `<div>` whose `style` begins `color: #000000;`, so Outlook dark mode does not invert body text to unreadable white-on-white; callers SHALL be able to opt out via `force_black: false`. For `"html"` the wrapper SHALL be exactly `<div style="color: #000000;">…</div>`. For `"markdown"` the same wrapper SHALL also carry the body's font when one is in effect (see Body Font), and `force_black: false` SHALL remove the `color` declaration without removing the font.

#### Scenario: Markdown rendering by default
- **WHEN** `send_email` is called with `body: "### Header\n\n**bold** text"` and no `format` parameter
- **THEN** the recipient sees `Header` rendered as an `<h3>` and `bold` in bold, not as literal `###` and `**`
- **AND** the raw markdown is preserved in the provider's plain-text body field

#### Scenario: Single newlines preserved as line breaks
- **WHEN** `send_email` is called with `body: "line one\nline two\nline three"`
- **THEN** the recipient sees each line on its own line (rendered as `<br>`-separated content, not a single collapsed paragraph)

#### Scenario: GFM tables render
- **WHEN** `send_email` is called with a body containing a markdown pipe-table
- **THEN** the recipient sees a rendered HTML `<table>` with the header and body cells as `<th>` and `<td>` elements

#### Scenario: format text bypasses rendering
- **WHEN** `send_email` is called with `{body: "### Literal", format: "text"}`
- **THEN** the recipient sees the characters `### Literal` verbatim as plain text

#### Scenario: format html passthrough
- **WHEN** `send_email` is called with `{body: "<h1>Pre-rendered</h1>", format: "html"}`
- **THEN** the system ships the HTML without re-rendering

#### Scenario: Raw HTML embedded in markdown is preserved
- **WHEN** `send_email` is called with a markdown body containing `<a href="https://example.com">link</a>`
- **THEN** the rendered output preserves the anchor tag verbatim

#### Scenario: force_black wrapper default
- **WHEN** any write action renders a body to HTML and `force_black` is unset
- **THEN** the rendered HTML is wrapped in a single `<div>` whose `style` begins `color: #000000;`

#### Scenario: force_black opt-out
- **WHEN** any write action is called with `force_black: false`
- **THEN** the rendered HTML carries no `color: #000000` wrapper style

#### Scenario: Frontmatter format is authoritative
- **WHEN** `body_file` frontmatter contains `format: text` and the action call contains `format: markdown`
- **THEN** the system uses `text` (frontmatter overrides action parameters)

#### Scenario: reply_to_email also renders
- **WHEN** `reply_to_email` is called with a markdown body
- **THEN** the reply is sent with the markdown rendered to HTML, matching `send_email` behavior

#### Scenario: create_draft and update_draft also render
- **WHEN** `create_draft` or `update_draft` is called with a markdown body
- **THEN** the draft stored on the provider contains the rendered HTML and can be sent later without re-rendering

## ADDED Requirements

### Requirement: Body Font

The `send_email`, `create_draft`, `update_draft`, and `reply_to_email` actions SHALL accept optional `font_family` and `font_size` string parameters, and body-file frontmatter SHALL accept `font_family` and `font_size` keys that override the parameters, like `format`. The operator SHALL be able to set defaults with the `AGENT_EMAIL_DEFAULT_FONT_FAMILY` and `AGENT_EMAIL_DEFAULT_FONT_SIZE` environment variables, read once at server start. Each property SHALL resolve independently, in this order: frontmatter, call parameter, operator default, built-in default. The built-in family SHALL be `Aptos, Calibri, Arial, sans-serif`. The built-in size SHALL be `12pt` and SHALL apply only when a font family is in effect. A blank per-message value — including, in frontmatter, a quote pair around nothing but blank space — SHALL count as not given and SHALL NOT override a lower-precedence value.

The value `none` (any letter case) SHALL turn a property off at any level. When no family and no size are in effect, the rendered output SHALL be byte-identical to the output before these parameters existed.

When a body is rendered from markdown and a font is in effect, the system SHALL set `font-family` and `font-size` (those in effect) on the body's wrapper `<div>` — the same div that carries `color: #000000;` when `force_black` is on, otherwise a div of its own — and SHALL repeat them in a `style` attribute on every `<th>` and `<td>` the markdown renders, because classic Outlook for Windows can drop an inherited font inside a table. Lists and paragraphs, including those produced by `list_style: "outlook"`, SHALL keep the markup they have without a font. The font SHALL NOT cost a body its content. When repeating the font on a body's table cells would add more than 64 KB to it, or would take the rendered HTML past the email size limit (3.5 MiB), the system SHALL leave the cells unstyled, keep the font on the wrapper, and include a warning with code `FONT_TABLE_CELLS_UNSTYLED` in the response's `warnings` array. When the body with the wrapper's font would not fit the limit, the system SHALL add no font, store or send exactly the HTML it would with the font off, and include a warning with code `FONT_NOT_APPLIED`. A body that fits the limit without a font SHALL therefore be stored or sent complete, and a body that does not SHALL be truncated exactly as it is with the font off. Where a provider adds a quoted thread or forwarded message after rendering — `reply_to_email`, and `create_draft` with `reply_to` or `forward_of` — the system SHALL pass the provider the opening tag of the font-carrying wrapper it rendered (`bodyHtmlWrapperOpen`) and the less-styled renderings of the body as `bodyHtmlFallbacks` (first without the per-cell font, with its wrapper tag, then without any font, exactly as rendered before fonts existed and with no wrapper named; see `provider-interface`, Body HTML Fallbacks), and SHALL return the `FONT_TABLE_CELLS_UNSTYLED` or `FONT_NOT_APPLIED` warning that matches the rendering the provider reports it stored. The font SHALL therefore not cause a reply or forward to be truncated when the same message without a font would fit. When no rendering fits once the provider has assembled the message, the provider SHALL store the no-font rendering under its existing truncation, so the result is the one produced with the font off. The font SHALL NOT be applied when `format` is `"html"` or `"text"`, whatever the parameters or defaults say. A font SHALL cover only the content authored in the call: quoted thread history and forwarded content SHALL be left as the provider assembled them.

Font values SHALL be validated as specified in `content-engine` (Font Value Validation) before any provider call. An unusable `font_family` or `font_size` on a call or in frontmatter SHALL fail the action with error code `INVALID_FONT` and SHALL NOT store or send anything; this check SHALL run whatever the `format`, including `"html"` and `"text"` where the font is not applied. An unusable operator default SHALL be reported on stderr at server start and ignored, so the built-in default applies. `update_draft` SHALL apply the font only when the call replaces the body; a call that does not replace the body SHALL leave the stored body unchanged.

#### Scenario: Markdown body carries the built-in default font
- **WHEN** `create_draft` is called with a markdown body, no font parameters, and no operator default
- **THEN** the stored HTML is wrapped in `<div style="color: #000000; font-family: Aptos, Calibri, Arial, sans-serif; font-size: 12pt;">…</div>`

#### Scenario: Operator default font replaces the built-in default
- **WHEN** the operator default is family `Georgia, serif` and size `11pt`, and `create_draft` is called with a markdown body and no font parameters
- **THEN** the wrapper carries `font-family: Georgia, serif; font-size: 11pt;` and not the built-in values

#### Scenario: Per-call font overrides the operator default
- **WHEN** the operator default is family `Georgia, serif` and `create_draft` is called with `font_family: "Verdana, sans-serif"` and `font_size: "10pt"`
- **THEN** the wrapper carries `font-family: Verdana, sans-serif; font-size: 10pt;`

#### Scenario: Frontmatter font is authoritative
- **WHEN** a `body_file` declares `font_family: Georgia, serif` and `font_size: 11` in its frontmatter and the action call passes a different `font_family` and `font_size`
- **THEN** the wrapper carries `font-family: Georgia, serif; font-size: 11pt;`
- **AND** a body file whose frontmatter sets `font_family: ""` and `font_size: "  "` is rendered with the call's own `font_family` and `font_size`

#### Scenario: Each font property resolves independently
- **WHEN** the operator default sets only a size of `11pt` and the call passes only `font_family: "Georgia"`
- **THEN** the wrapper carries `font-family: Georgia; font-size: 11pt;`

#### Scenario: Turning the font off restores the previous output
- **WHEN** a markdown body with a table is rendered once with the operator default family `none`, once with `font_family: "none"` on the call, and once with frontmatter `font_family` of `none`, `"none"` or `"'none'"`, with no size set anywhere
- **THEN** each stored HTML is byte-identical to `<div style="color: #000000;">…</div>` around the plain markdown rendering, with no `style` on table cells

#### Scenario: Font without force_black uses a single wrapper
- **WHEN** `create_draft` is called with a markdown body and `force_black: false`
- **THEN** the stored HTML is wrapped in exactly one `<div>` whose `style` holds the font and no `color`

#### Scenario: Font is not applied to html or text bodies
- **WHEN** `create_draft` is called with `format: "html"` or `format: "text"` and `font_family: "Georgia"`
- **THEN** the HTML body is the caller's HTML inside the plain force-black wrapper, and the text body has no HTML at all

#### Scenario: HTML write-back stays byte-faithful
- **WHEN** `update_draft` replaces a body with `format: "html"`, `force_black: false`, and an operator default font configured
- **THEN** the stored HTML is byte-identical to the HTML passed in

#### Scenario: Repeated update_draft does not nest font wrappers
- **WHEN** `update_draft` replaces the body of the same draft twice with a markdown body
- **THEN** the stored HTML after the second call has exactly one wrapper `<div>` and is identical to the HTML after the first call

#### Scenario: update_draft without a body edit keeps the stored body
- **WHEN** `update_draft` is called with a new subject and `font_family: "Georgia"` but no body
- **THEN** the stored body HTML is unchanged

#### Scenario: Reply font covers only the authored content
- **WHEN** `reply_to_email` or `create_draft` with `reply_to` or `forward_of` is called with a markdown body
- **THEN** the HTML handed to the provider is the authored content alone inside the font wrapper
- **AND** the provider places it ahead of the quoted or forwarded content, which is byte-identical to what the provider assembled

#### Scenario: Font reaches table cells and Outlook-shaped lists
- **WHEN** a markdown body with a table and numbered items carrying sub-paragraphs is rendered with `list_style: "outlook"` and a font in effect
- **THEN** every `<th>` and `<td>` carries the font in its own `style` attribute, keeping its `align` attribute
- **AND** the split lists and `<p style="margin-left:80px">` sub-paragraphs sit inside the font wrapper with the same markup as without a font

#### Scenario: Unusable font values are rejected before sending
- **WHEN** `send_email` is called with `font_family: "Arial; color: red"`, or `font_size: "200pt"`, or a `body_file` whose frontmatter declares `font_family: Arial"><script>`
- **THEN** the action fails with `INVALID_FONT` naming the field
- **AND** nothing is sent
- **AND** `create_draft` with `format: "html"` or `format: "text"` and an unusable font value fails the same way
- **AND** a body file whose `font_size` or `font_family` is a lone quote character fails the same way

#### Scenario: Large tables keep their content and drop the per-cell font
- **WHEN** `create_draft`, `update_draft`, `send_email`, or `reply_to_email` is called with a markdown table of 11,000 four-cell rows followed by a closing paragraph, and the default font
- **THEN** the stored or sent HTML is the plain markdown rendering inside the font wrapper, complete through the closing paragraph and not truncated
- **AND** the response includes a `FONT_TABLE_CELLS_UNSTYLED` warning
- **AND** a small table in the same font produces no such warning

#### Scenario: Replies and forwards let the provider drop the font before content
- **WHEN** `reply_to_email` (sending or with `draft: true`) or `create_draft` with `reply_to` or `forward_of` is called with a markdown body containing a table and the default font
- **THEN** the provider receives the fully styled `bodyHtml`, its wrapper's opening tag as `bodyHtmlWrapperOpen`, and `bodyHtmlFallbacks` holding, in order, the rendering with the font on the wrapper only, with its wrapper tag, and the rendering with no font, with none
- **AND** when the provider reports `bodyHtmlFallbackUsed: 0` the response carries a `FONT_TABLE_CELLS_UNSTYLED` warning, and for `1` a `FONT_NOT_APPLIED` warning
- **AND** when it reports nothing there is no font warning
- **AND** no fallbacks are passed when the font is off, for `format: "html"`, or for a new message, and no wrapper is named: the provider receives exactly what it received before fonts existed

#### Scenario: The font never costs a body its content
- **WHEN** `create_draft` is called with the default font and a markdown body, containing a 100-row table, whose fully styled HTML is exactly 3.5 MiB
- **THEN** the HTML is stored fully styled with no font warning
- **AND** when the body is one byte longer, `create_draft`, `update_draft`, `send_email`, and `reply_to_email` each store or send the complete body with the font on the wrapper only and a `FONT_TABLE_CELLS_UNSTYLED` warning
- **AND** when the body fits the limit only without any font, the HTML stored is byte-identical to the one stored with `font_family: "none"`, with a `FONT_NOT_APPLIED` warning
- **AND** when the body is over the limit even without a font, each action stores or sends HTML byte-identical to the truncated HTML it produces with `font_family: "none"`, with a `FONT_NOT_APPLIED` warning

#### Scenario: Every compose action accepts font parameters
- **WHEN** `create_draft`, `update_draft`, `send_email`, or `reply_to_email` is called with a markdown body, `font_family: "Georgia, serif"` and `font_size: "11pt"`
- **THEN** the HTML stored or sent through the provider carries `font-family: Georgia, serif; font-size: 11pt;` on its wrapper

#### Scenario: Unusable operator font setting falls back with a warning
- **WHEN** `AGENT_EMAIL_DEFAULT_FONT_FAMILY` is `Arial; color: red` and `AGENT_EMAIL_DEFAULT_FONT_SIZE` is `11pt` at server start
- **THEN** a warning naming `AGENT_EMAIL_DEFAULT_FONT_FAMILY` is reported and the family falls back to the built-in default
- **AND** the valid size `11pt` is still used
