import { test } from 'node:test';
import assert from 'node:assert/strict';
import { converterContractError, toolContractError } from './isolated-runtime-contract.mjs';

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

const converterReport = (overrides = {}) => ({
  parserVersion: '9.0.25',
  markdownParserVersion: '6.1.13',
  conversions: [{ name: 'ordinary', output: '## Agenda', expected: '## Agenda', elapsedMs: 3 }],
  ...overrides,
});
test('converter contract accepts the minimum parser and newer releases', () => {
  for (const parserVersion of ['9.0.25', '9.0.26', '9.1.0', '10.0.0']) {
    assert.equal(converterContractError(converterReport({ parserVersion })), null);
  }
});
test('converter contract rejects an older or unreadable parser version', () => {
  for (const parserVersion of ['6.1.13', '9.0.24', '8.9.99', undefined, 'unknown']) {
    assert.match(converterContractError(converterReport({ parserVersion })), /expected 9\.0\.25 or newer/);
  }
});
test('converter contract rejects wrong output and slow conversions', () => {
  const wrong = [{ name: 'ordinary', output: 'Agenda', expected: '## Agenda', elapsedMs: 3 }];
  assert.match(converterContractError(converterReport({ conversions: wrong })), /"ordinary" returned "Agenda"/);
  const slow = [{ name: 'deep', output: 'deep text', expected: 'deep text', elapsedMs: 5000 }];
  assert.match(converterContractError(converterReport({ conversions: slow })), /took 5000 ms/);
});
test('converter contract rejects malformed reports', () => {
  for (const report of [undefined, null, 'text', {}, { parserVersion: '9.0.25' }]) {
    assert.match(converterContractError(report), /Malformed/);
  }
});
