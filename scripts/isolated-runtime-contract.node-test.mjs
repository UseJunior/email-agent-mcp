import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { converterContractError, EXPECTED_CONVERSIONS, HTML_PARSER_VERSION, toolContractError } from './isolated-runtime-contract.mjs';

test('runtime contract accepts exact identities regardless of order', () => {
  assert.equal(toolContractError([{ name: 'b' }, { name: 'a' }], ['a', 'b']), null);
});
test('runtime contract rejects missing, extra and substituted tools', () => {
  for (const names of [['a'], ['a', 'b', 'c'], ['a', 'c']]) {
    assert.match(toolContractError(names.map(name => ({ name })), ['a', 'b']), /mismatch/);
  }
});
test('runtime contract rejects duplicate names even when count matches', () => {
  assert.match(toolContractError([{ name: 'a' }, { name: 'a' }], ['a', 'b']), /Duplicate/);
});
test('runtime contract rejects malformed tool responses', () => {
  for (const tools of [undefined, {}, [null], [{}], [{ name: 1 }]]) {
    assert.match(toolContractError(tools, ['a']), /Malformed/);
  }
});

const conversions = (change = {}) => Object.entries(EXPECTED_CONVERSIONS).map(([name, output]) => ({
  name, output, elapsedMs: 3, ...(change[name] ?? {}),
}));
const converterReport = (overrides = {}) => ({
  parserVersion: HTML_PARSER_VERSION,
  markdownParserVersion: '6.1.13',
  conversions: conversions(),
  ...overrides,
});
test('converter contract names the parser release email-core pins', () => {
  const manifest = JSON.parse(readFileSync(new URL('../packages/email-core/package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dependencies['node-html-parser'], HTML_PARSER_VERSION);
});
test('converter contract accepts the pinned parser', () => {
  assert.equal(converterContractError(converterReport()), null);
  // node-html-markdown may resolve another parser release; only the shape is checked.
  assert.equal(converterContractError(converterReport({ markdownParserVersion: HTML_PARSER_VERSION })), null);
});
test('converter contract rejects any other parser version', () => {
  const bad = ['6.1.13', '9.0.21', '9.0.23', '9.0.25', '10.0.0', `${HTML_PARSER_VERSION}-rc.1`, `${HTML_PARSER_VERSION}oops`, `${HTML_PARSER_VERSION}.1`, `${HTML_PARSER_VERSION}\n`, `^${HTML_PARSER_VERSION}`, '10.nonsense', '', 'unknown', undefined, null, 9];
  for (const parserVersion of bad) {
    assert.match(converterContractError(converterReport({ parserVersion })), /expected exactly/, String(parserVersion));
  }
  for (const markdownParserVersion of ['unknown', '6.1', '6.1.13-x', undefined]) {
    assert.match(converterContractError(converterReport({ markdownParserVersion })), /expected a release version/);
  }
});
test('converter contract rejects wrong output and slow or unmeasured conversions', () => {
  const report = change => converterReport({ conversions: conversions({ ordinary: change }) });
  assert.match(converterContractError(report({ output: 'Agenda' })), /"ordinary" returned "Agenda"/);
  assert.match(converterContractError(report({ output: undefined })), /"ordinary" returned "undefined"/);
  assert.match(converterContractError(report({ elapsedMs: 5000 })), /took 5000 ms/);
  for (const elapsedMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, '3', undefined]) {
    assert.match(converterContractError(report({ elapsedMs })), /no usable duration/, String(elapsedMs));
  }
});
test('converter contract rejects missing, extra and repeated conversions', () => {
  const all = conversions();
  for (const list of [[], all.slice(1), [...all, all[0]], [...all, { name: 'extra', output: 'x', elapsedMs: 1 }]]) {
    assert.match(converterContractError(converterReport({ conversions: list })), /Conversion mismatch/);
  }
});
test('converter contract rejects malformed reports', () => {
  const malformed = [undefined, null, 'text', {}, { parserVersion: HTML_PARSER_VERSION }];
  for (const report of malformed) {
    assert.match(converterContractError(report), /Malformed/);
  }
  for (const list of [[null], [{}], [{ name: 1 }]]) {
    assert.match(converterContractError(converterReport({ conversions: list })), /Malformed/);
  }
});
