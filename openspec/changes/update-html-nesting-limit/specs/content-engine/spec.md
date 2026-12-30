## MODIFIED Requirements

### Requirement: HTML to Token-Efficient Markdown

The system SHALL convert HTML email bodies to token-efficient markdown, preserving tables, lists, links, and non-tracking images while stripping tracking pixels, data URI images, CSS, scripts, and hidden elements. A body whose elements nest more deeply than the HTML Nesting Limit requirement allows is the exception: it is converted as that requirement describes, without tables, lists, links or images.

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

The system SHALL convert an HTML email body with full markdown structure when no element in it is nested more than 500 levels deep, counting an element directly in the body as level 1. For a body with an element nested more deeply, the system SHALL return markdown that keeps the visible text, one line per block, and marks each line of quoted text with `>`, without headings, lists, tables, links or images, and without hidden elements, scripts or styles. Nesting depth alone SHALL NOT make the conversion fail, whether or not the nested elements are closed.

#### Scenario: Deeply nested HTML body
- **WHEN** an HTML email nests elements thousands of levels deep, closed or left unclosed
- **THEN** the system returns the body's visible text instead of failing

#### Scenario: Nesting at the limit keeps markdown structure
- **WHEN** the most deeply nested element of an HTML email is at level 500
- **THEN** the system converts headings, emphasis and tables to markdown as it does for any other body
- **AND** the same body with one more level of nesting is returned as text without that structure

#### Scenario: Quoted text stays marked in a deeply nested body
- **WHEN** an HTML email with an element nested more than 500 levels deep contains a `<blockquote>`
- **THEN** each line of the quoted text starts with `>`
- **AND** quoted-history stripping applies to it as it does to any other body

#### Scenario: Hidden content left out of a deeply nested body
- **WHEN** an HTML email with an element nested more than 500 levels deep contains an element hidden with `display:none` or the `hidden` attribute
- **THEN** the hidden element's text is not in the output
