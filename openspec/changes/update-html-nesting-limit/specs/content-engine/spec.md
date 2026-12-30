## ADDED Requirements

### Requirement: HTML Nesting Limit

The system SHALL convert an HTML email body with full markdown structure when its elements nest at most 500 levels deep. For a body nested more deeply, the system SHALL return markdown that keeps the visible text, one line per block, and marks each line of quoted text with `>`, without headings, lists, tables, links or images. The conversion SHALL complete without error, whether or not the nested elements are closed, and SHALL NOT include hidden elements, scripts or styles.

#### Scenario: Deeply nested HTML body
- **WHEN** an HTML email nests elements thousands of levels deep, closed or left unclosed
- **THEN** the system returns the body's visible text without error

#### Scenario: Nesting at the limit keeps markdown structure
- **WHEN** an HTML email nests elements exactly 500 levels deep
- **THEN** the system converts headings, emphasis and tables to markdown as it does for any other body

#### Scenario: Quoted text stays marked in a deeply nested body
- **WHEN** an HTML email nested more than 500 levels deep contains a `<blockquote>`
- **THEN** each line of the quoted text starts with `>`
- **AND** quoted-history stripping applies to it as it does to any other body

#### Scenario: Hidden content left out of a deeply nested body
- **WHEN** an HTML email nested more than 500 levels deep contains an element hidden with `display:none` or the `hidden` attribute
- **THEN** the hidden element's text is not in the output
