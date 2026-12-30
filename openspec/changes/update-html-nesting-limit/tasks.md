## 1. Dependencies

- [x] 1.1 Move `@usejunior/email-core` to `node-html-parser` 9.0.22, pinned exactly, and pin `node-html-markdown` to `2.0.0`
- [x] 1.2 Add the root override so the repository lockfile holds one parser version
- [x] 1.3 Confirm `npm audit --omit=dev` no longer lists the HTML parser chain

## 2. Conversion

- [x] 2.1 Parse in `htmlToMarkdown()` with `email-core`'s own parser and hand the tree to the markdown walker
- [x] 2.2 Measure nesting before the walker runs; past the limit, return text with quote markers
- [x] 2.3 Return the same output if the walker throws a `RangeError` within the limit (in practice an exhausted stack); let other errors propagate

## 3. Tests

- [x] 3.1 Converter tests for each scenario, including closed and unclosed deep nesting within a time budget
- [x] 3.2 `read_email` tests: deep body returns, quoted-history and signature stripping still apply
- [x] 3.3 Pin the output on loosely written markup
- [x] 3.4 Compose-side nested-list check stays fast on deep unclosed lists

## 4. Installed layout

- [x] 4.1 `check:isolated-runtime` reports the parser each package resolves and converts made-up bodies in the installed layout
- [x] 4.2 Unit-test the smoke check's pass/fail rule, which fails on anything missing, malformed or unexpected
