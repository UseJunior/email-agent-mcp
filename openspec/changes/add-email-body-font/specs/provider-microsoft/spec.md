## ADDED Requirements

### Requirement: Authored Reply HTML Normalization
Before merging caller-supplied HTML into Graph's quoted reply or forward document, the Microsoft provider SHALL reduce a full HTML document to the contents of its `<body>`, so the merged draft is a single document. When that document sits inside the body renderer's own wrapper — one outer `<div>` with only a `style` attribute, carrying the force-black color, the body font, or both — the provider SHALL keep the wrapper's opening and closing tags around the document's body content, so the wrapper stays balanced and its styling is kept. Tag matching SHALL be ASCII case-insensitive and SHALL use offsets into the original string, so that a non-ASCII character ahead of the body, such as a font name in the wrapper, cannot shift what is removed. HTML that is already a fragment SHALL be merged unchanged.

#### Scenario: A full document inside the renderer wrapper keeps the wrapper
- **WHEN** `createReplyDraft` is called with `bodyHtml` holding a full HTML document inside a wrapper div that carries `color: #000000;`, a font, or both, where the font family is `İstanbul`
- **THEN** the stored body contains the wrapper's opening tag, the document's body content complete from its first character, and the wrapper's closing tag, ahead of the quoted thread
- **AND** removing that fragment leaves exactly the document Graph assembled
- **AND** the same document with no wrapper is reduced to its body content
- **AND** a wrapped fragment that is not a full document is merged unchanged
