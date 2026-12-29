## 1. Specification

- [x] Write the proposal and the `email-write` and `content-engine` spec deltas
- [x] Run `openspec validate add-email-body-font --strict`

## 2. Font values

- [x] Parse and normalize font family lists and font sizes; reject anything that could leave the `style` attribute
- [x] Resolve the font per message: frontmatter, call parameter, operator default, built-in default, with `none` as the off value
- [x] Read `AGENT_EMAIL_DEFAULT_FONT_FAMILY` and `AGENT_EMAIL_DEFAULT_FONT_SIZE` at server start; warn and fall back on an unusable value

## 3. Rendering

- [x] Put the font on the wrapper div (shared with force-black when both are on) for markdown bodies only
- [x] Repeat the font on each rendered table cell; leave an embedder's `marked.use` renderer in charge and put the font on the wrapper only
- [x] Render once and leave cells unstyled (`FONT_TABLE_CELLS_UNSTYLED`) when the per-cell font would add more than 64 KB or pass the email size limit
- [x] Add no font (`FONT_NOT_APPLIED`) when the wrapper's font alone would push a fitting body past the limit
- [x] Pass less-styled fallbacks to providers on replies and forwards (`ReplyOptions.bodyHtmlFallbacks`, `fitBodyHtml`); Graph reply/forward merge and Gmail forward choose the first that fits and report it
- [x] Name the renderer's wrapper tag to the provider (`bodyHtmlWrapperOpen`, `wrapperOpen` on fallbacks); Graph reply merge keeps that wrapper around a full HTML document and, inside it, matches tags without Unicode lowercasing; font-less bodies merge exactly as before
- [x] Leave `html` and `text` bodies, and rendering without a font, byte-identical

## 4. Actions

- [x] Add `font_family` and `font_size` to `send_email`, `create_draft`, `update_draft` and `reply_to_email`, and to body-file frontmatter
- [x] Return `INVALID_FONT` for an unusable per-message value before any provider call
- [x] Document in both READMEs and the tool descriptions

## 5. Verification

- [x] Tests: precedence, off switch, html/text untouched, byte-faithful HTML write-back, no added nesting on repeated `update_draft`, replies and forwards, tables and Outlook-shaped lists, unsafe values
- [x] `npm run build`, `npm run lint`, `npm run test:run`, `npm run check:spec-coverage`
- [ ] Live Outlook draft check after merge (new Outlook for Mac compose view; classic Outlook for Windows for tables)
