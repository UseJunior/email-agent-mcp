## MODIFIED Requirements

### Requirement: HTML to Token-Efficient Markdown

The system SHALL convert HTML email bodies to token-efficient markdown, preserving tables, lists, links, and non-tracking images while stripping tracking pixels, data URI images, CSS, scripts, and hidden elements. A body that the HTML Nesting Limit requirement converts to text-only markdown is the exception: it is converted as that requirement describes, without tables, lists, links or images.

#### Scenario: HTML with tracking pixel
- **WHEN** an HTML email contains `<img src="https://tracker.example.com/pixel.gif" width="1" height="1">`
- **THEN** the system strips the tracking pixel from the output

#### Scenario: Table preservation
- **WHEN** an HTML email contains a data table
- **THEN** the system converts it to markdown table format

#### Scenario: Non-tracking image preserved as markdown link
- **WHEN** an HTML email contains `<img src="https://example.com/chart.png" alt="Q1 Revenue">`
- **THEN** the system converts it to `![Q1 Revenue](https://example.com/chart.png)`

#### Scenario: CID inline image preserved as markdown link
- **WHEN** an HTML email contains `<img src="cid:image001">`
- **THEN** the system converts it to `![](cid:image001)` so agents can correlate with attachment metadata

#### Scenario: Tracking pixel via inline CSS stripped
- **WHEN** an HTML email contains `<img src="https://tracker.co/px" style="width:1px;height:1px">`
- **THEN** the system strips the tracking pixel from the output

#### Scenario: Data URI image stripped
- **WHEN** an HTML email contains `<img src="data:image/png;base64,...">`
- **THEN** the system strips the data URI image to preserve token efficiency

## ADDED Requirements

### Requirement: HTML Nesting Limit

The system SHALL measure element nesting in an HTML email body before converting it, counting the outermost element of the HTML as received as level 1 (in a full document `<html>` is level 1 and `<body>` level 2). When no element is nested more than 500 levels deep, the system SHALL convert the body with full markdown structure, provided that conversion completes. For a body with an element nested more deeply, the system SHALL return markdown that keeps the visible text, one line per block, and marks each line of quoted text with `>`, without headings, lists, tables, links or images, and without hidden elements, scripts or styles. If the markdown walker throws a `RangeError` for a body within the limit, level 500 included, which is how an exhausted call stack is reported, the system SHALL return that same text-only markdown instead of an error. Nesting depth alone SHALL NOT make the conversion fail, whether or not the nested elements are closed.

#### Scenario: Deeply nested HTML body
- **WHEN** an HTML email nests elements thousands of levels deep, closed or left unclosed
- **THEN** the system returns the body's visible text instead of failing

#### Scenario: Nesting at the limit keeps markdown structure
- **WHEN** the most deeply nested element of an HTML email is at level 500, whether the HTML is a fragment or a full document
- **THEN** the system converts headings, emphasis and tables to markdown as it does for any other body, provided the walker completes
- **AND** the same body with one more level of nesting is returned as text without that structure

#### Scenario: Quoted text stays marked in a deeply nested body
- **WHEN** an HTML email with an element nested more than 500 levels deep contains a `<blockquote>`
- **THEN** each line of the quoted text starts with `>`
- **AND** quoted-history stripping applies to it as it does to any other body

#### Scenario: Hidden content left out of a deeply nested body
- **WHEN** an HTML email with an element nested more than 500 levels deep contains an element hidden with `display:none` or the `hidden` attribute
- **THEN** the hidden element's text is not in the output
