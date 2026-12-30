## Why

`npm audit --omit=dev` flags `node-html-parser` 6.1.13 through `css-select`, `css-what` and `domutils`. `@usejunior/email-core` parses email HTML with that parser in two places: converting a received body to markdown (through `node-html-markdown`) and the compose-side nested-list check. Clearing the advisories takes `node-html-parser` 9, three majors ahead.

`node-html-markdown` 2.0.0, the latest release, still declares `node-html-parser ^6.1.13`. A root `overrides` entry fixes this repository's lockfile but does not reach an installed copy of the published packages, which would go on parsing received mail with the older parser.

Separately, the markdown conversion walks the parsed tree recursively, so how deeply a body may nest was bounded only by the call stack.

## What Changes

- `@usejunior/email-core` depends on `node-html-parser` 9.0.22, pinned exactly: the release that updates the flagged packages had been public for two weeks when this change was made. A root override keeps a single parser version in this repository.
- `htmlToMarkdown()` parses with `email-core`'s own parser and passes the tree to `node-html-markdown`'s walker, so an installed copy parses mail with the upgraded parser too. The walker is an internal module of `node-html-markdown`, so that dependency is pinned to exactly `2.0.0`.
- Element nesting is measured before the walker runs. HTML with an element nested more than 500 levels deep (the outermost element as received is level 1, so `<html>` and `<body>` count in a full document) is converted to markdown that keeps its visible text, one line per block, and marks quoted text with `>`; headings, lists, tables, links and images are not kept. `bodyFormat` stays `markdown`, and quoted-history and signature stripping apply as they do to any other body. The existing conversion requirement is modified to name this exception.
- If the walker throws a `RangeError` for a body within the limit, level 500 included (in practice an exhausted call stack), the same output is returned. Other errors propagate.
- The packed-install smoke check (`npm run check:isolated-runtime`) also reports which parser each package resolves and converts a few made-up bodies in the installed layout.

## Impact

- Affected specs: `content-engine`
- Affected code: `packages/email-core/src/content/sanitize.ts`, `packages/email-core/package.json`, root `package.json` (`overrides`), `scripts/check-isolated-runtime.mjs`, `scripts/isolated-runtime-contract.mjs`
- User-visible behavior:
  - Ordinary mail converts as before. Loosely written markup is read the way the HTML standard reads it (omitted table, heading and definition-list end tags, comments, ampersands in attribute values), which changes the output for such bodies.
  - A body with an element nested more than 500 levels deep comes back as text with quote markers instead of an error.
- An installed copy still has `node-html-parser` 6 on disk under `node-html-markdown`, which loads it for its node-type constants. It no longer parses mail. `npm audit` in an installed copy keeps listing it until `node-html-markdown` publishes a release on a newer parser.
