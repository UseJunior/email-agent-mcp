## ADDED Requirements

### Requirement: Body HTML Fallbacks
`ReplyOptions` SHALL accept `bodyHtmlFallbacks`: renderings of the same `bodyHtml` with less optional styling, most preferred first. `ReplyOptions` SHALL also accept `bodyHtmlWrapperOpen`, and each fallback its own `wrapperOpen`: the opening tag of the outer `<div>` the body renderer put around that rendering to carry the body font, whose close is the rendering's final `</div>`. A rendering without a font names no wrapper, so it is handled exactly as it was before fonts existed. A provider that takes authored HTML apart before merging it SHALL identify the renderer's wrapper only from this value and SHALL treat every other element, including a `<div>` the author wrote, as content. A provider that adds content of its own to the authored HTML before applying a size limit — a quoted thread on a reply, the forwarded message on a forward — SHALL choose the authored HTML once the assembled size is known: `bodyHtml` when the assembled HTML fits the limit; otherwise the first fallback whose assembled HTML fits; otherwise the last fallback, the least styled, with the provider's usual oversize handling, so that what is cut does not depend on the optional styling. A provider that stores a fallback SHALL report its index as `bodyHtmlFallbackUsed` on the `SendResult` or `DraftResult`, and SHALL leave the field unset otherwise. The content the provider adds SHALL be the same whichever rendering is chosen. A provider that adds nothing to the authored HTML MAY ignore `bodyHtmlFallbacks`. The shared `fitBodyHtml` helper SHALL implement this choice, measuring sizes in UTF-8 bytes.

#### Scenario: A provider gives up styling before content
- **WHEN** `fitBodyHtml` is given a preferred rendering, an ordered list of fallbacks, a function that assembles the final HTML around one rendering, and a size limit
- **THEN** it returns the preferred rendering assembled when that fits, with no index
- **AND** otherwise the first fallback whose assembled HTML fits, with its index
- **AND** when none fits, the last fallback assembled, with its index
- **AND** when no fallbacks are given, the preferred rendering assembled, with no index

#### Scenario: Provider stores a less-styled rendering when the preferred one does not fit
- **WHEN** the Microsoft provider's `createReplyDraft`, `createForwardDraft`, or `replyToMessage` is called with a `bodyHtml` whose merge with the quoted thread exceeds the body size limit, and `bodyHtmlFallbacks` of which the second fits exactly
- **THEN** the stored body is the second fallback merged with the quoted thread, whole and not truncated, and the result reports `bodyHtmlFallbackUsed: 1`
- **AND** the quoted thread is byte-identical to the one Graph assembled
- **AND** a `bodyHtml` that fits is stored as given with `bodyHtmlFallbackUsed` unset
- **AND** when no fallback fits, the stored body is byte-identical to the one stored when the last fallback is given as the only rendering, existing truncation included, and the result reports that fallback's index
