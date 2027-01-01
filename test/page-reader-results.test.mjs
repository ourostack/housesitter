import assert from 'node:assert/strict';
import { test } from 'node:test';
import { required, verify } from '../scripts/page-reader-results.mjs';

const summary = { failedTests: 0, passedTests: required.length };
const cases = () => required.map(name => ({ nodeType: 'Test Case', nodeIdentifier: `${name}()`, result: 'Passed' }));

test('native proof checks every actual selected test, not the final green wrapper', () => {
  const tests = cases();
  assert.match(verify(summary, { children: tests }), /native walks passed/);
  tests[2].result = 'Failed';
  assert.throws(() => verify(summary, { children: tests }), /failed test/);
  assert.throws(() => verify({ ...summary, failedTests: 2 }, { children: cases() }), /incomplete or failed/);
});

test('missing, skipped and zero-test native results never count as proof', () => {
  assert.throws(() => verify(summary, {}), /did not pass/);
  assert.throws(() => verify(summary, { children: cases().slice(1) }), /did not pass/);
  assert.throws(() => verify({ failedTests: 0, passedTests: 0 }, {}), /incomplete/);
  for (const malformed of [null, {}, { failedTests: 0 }, { ...summary, passedTests: null }, { ...summary, passedTests: '9' }]) {
    assert.throws(() => verify(malformed, { children: cases() }), /incomplete or failed/);
  }
  const tests = cases();
  tests[0].result = 'Skipped';
  assert.throws(() => verify(summary, { children: tests }), /did not pass/);
});
