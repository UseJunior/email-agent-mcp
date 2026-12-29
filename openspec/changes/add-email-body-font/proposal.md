## Why

A markdown body is rendered into `<div style="color: #000000;">…</div>` with no font. Outlook then shows the draft in Times New Roman, even while its toolbar names the user's default compose font (seen in Outlook for Mac with a markdown `create_draft` on 0.6.1, issue #292). The user has to select everything and set the font by hand on each draft; if they do not, the recipient's mail client picks the font. There is no per-call parameter, frontmatter key or operator setting for it.

## What Changes

- `send_email`, `create_draft`, `update_draft` and `reply_to_email` accept optional `font_family` and `font_size`. Body-file frontmatter accepts the same two keys.
- The operator sets a default once with `AGENT_EMAIL_DEFAULT_FONT_FAMILY` and `AGENT_EMAIL_DEFAULT_FONT_SIZE`, alongside the other `AGENT_EMAIL_*` settings.
- With nothing configured, a markdown body gets `Aptos, Calibri, Arial, sans-serif` at `12pt`. **This changes the HTML of every markdown body**: the wrapper div gains `font-family` and `font-size`, and each rendered table cell gains a `style` attribute.
- The value `none` turns a property off at any level. With the family off and no size set anywhere, the output is byte-identical to before this change.
- `format: "html"` and `format: "text"` are untouched: the font is not applied, whatever the parameters say.

## Design

**Precedence: frontmatter, then call parameter, then operator setting, then built-in.** The issue proposed parameter over frontmatter. The existing keys resolve the other way: `resolveComposeFields` treats body-file frontmatter as authoritative over `format`, `force_black` and `list_style`, and the `email-write` spec says so ("Frontmatter format is authoritative"). The font keys follow that rule so one body file cannot have two precedence orders.

**Each property resolves on its own, and the built-in size accompanies a family.** A caller can change the family and keep the operator's size, or the reverse. If the built-in `12pt` applied unconditionally, `font_family: none` alone would still leave a `font-size` on the body, and turning the font off would take two settings. So the built-in size is used only when a family is in effect; an explicitly set size always applies.

**The font goes on the existing wrapper.** With `force_black` on, the declarations join `color: #000000;` in the one div that is already there, so the wrapper count does not change and repeated `update_draft` calls nest nothing new. With `force_black: false` the font needs an element to sit on, so the body gets one div; with the font off as well, there is no wrapper, as today.

**Table cells carry the font inline.** Classic Outlook for Windows renders with Word, which can reset inherited font properties inside a table, so a wrapper-only font can leave table text in Times New Roman; the usual remedy among email authors is the font inline on every cell. This has not been checked here against a current classic Outlook build (see the open task). marked's `tablecell` renderer is overridden to add the same declarations to each `<th>` and `<td>` it produces. Paragraphs and lists, including the `<p style="margin-left:80px">` sub-paragraphs of `list_style: "outlook"`, inherit from the wrapper and keep their markup, so the shapes pinned by `add-outlook-list-style` and `add-outlook-nested-list-shape` are unchanged apart from the wrapper. A raw HTML table written inside a markdown body is the author's markup and is not rewritten. The cell is marked's own markup with one attribute added. When an embedder has given marked a renderer through `marked.use`, that renderer is left in charge of every element, cells included, and the font goes on the wrapper only: marked binds a registered override to its own renderer object, so there is no reliable way to decorate one cell of someone else's renderer.

**The font never costs a body its content.** Repeating the declarations on every cell multiplies the size of a table-heavy body: an 11,000-row table went from 0.6 MB to 3.8 MB and was cut at the 3.5 MiB body limit, where it used to fit. So the body is rendered once, with a placeholder on each cell, and the styling is decided when the size is known:

- Cell styles are dropped (`FONT_TABLE_CELLS_UNSTYLED` warning, font kept on the wrapper) when they would total more than 64 KB, about 750 cells with the default font, or would take the HTML past the 3.5 MiB limit.
- The font is dropped altogether (`FONT_NOT_APPLIED` warning) when the wrapper's declarations alone would take an otherwise fitting body past the limit. The HTML is then exactly what the font turned off would give.

The 64 KB budget exists for replies and forwards. There the provider appends the quoted thread after rendering and applies the same limit, so the renderer cannot see the final size. The budget caps what the font can add to the authored part at 64 KB plus the wrapper. A reply whose quoted thread is within that distance of the limit can still have its history cut where it previously fit; closing that fully means carrying a fallback through the provider interface, which is left for a follow-up because provider changes need a live-mailbox check.

**Markdown only.** `format: "html"` is a passthrough whose author owns the markup, and the read-edit-write flow (`read_email` with `format: "html"`, then `update_draft` with `format: "html"` and `force_black: false`) must stay byte-faithful. Applying even an explicit font to HTML would style the wrapper but not the author's tables, so the font is not applied there, as `list_style` is not. (The values are still checked; see below.)

**Replies and forwards.** The font is part of the authored fragment's own wrapper. Providers place that fragment ahead of the quoted thread or forwarded message, whose markup is not touched.

**Values are parsed, not escaped.** Both values end up in `style` attributes. A family is split on commas into at most 10 names of at most 64 characters that may hold only letters, digits and combining marks (any script), spaces, hyphens and underscores; each name is written back out by the renderer, single-quoted unless it is a plain identifier (which keeps generic families such as `sans-serif` meaningful). A size is a number from 6 to 96 with `pt` or `px` (a bare number means points). Anything else is rejected, so no input can close the attribute or add a declaration. The limits are on names, not on the written-out list, so a value the parser produced always parses to itself. The renderer parses the values again itself, so a caller of the exported function cannot bypass the check.

**An unusable value is an error for a message, a warning for the operator.** A bad `font_family` or `font_size` on a call or in frontmatter returns `INVALID_FONT` before any provider call: the caller is present to fix it, and a silently ignored font cannot be corrected after the message is sent. (Unknown `format` and `list_style` frontmatter values are silently ignored today; the font keys are deliberately stricter.) The check runs for every format, including `html` and `text` where the font is not applied, so a typo is reported where it is made. A bad operator setting is logged to stderr at startup and dropped, so the built-in default applies and the server still starts.

**`update_draft`.** The font applies when the call replaces the body. A call that only changes recipients or the subject does not re-render the stored body, so it cannot change its font; the values are still validated.

## Impact

- Affected specs: `email-write` (MODIFIED `Body Rendering`, ADDED `Body Font`), `content-engine` (MODIFIED `Outbound Markdown Rendering`, MODIFIED `Frontmatter Format Override`, ADDED `Font Value Validation`)
- Affected code: new `packages/email-core/src/content/font.ts`; `packages/email-core/src/content/{body-renderer,frontmatter}.ts`; `packages/email-core/src/actions/{compose-helpers,registry,send,draft,reply}.ts`; `packages/email-core/src/index.ts`; `packages/email-mcp/src/server.ts`; `README.md`, `packages/email-agent-mcp/README.md`
- User-visible behavior: markdown bodies now carry a font by default. Set `AGENT_EMAIL_DEFAULT_FONT_FAMILY=none` to keep the previous output.
- Out of scope: applying a font to `format: "html"` bodies, changing the font of a stored draft without replacing its body, styling raw HTML tables embedded in markdown, per-mailbox defaults.
