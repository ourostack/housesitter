import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkDuo, duoInventory } from '../scripts/check-duo.mjs';

const sources = {
  DuoTests: 'func testFold() {}\nfunc testBack() {}',
  FeelTests: 'func testEveryFold() {}\nfunc testOtherPhone() {}',
};
const selectors = 'HousesitterUITests/DuoTests HousesitterUITests/FeelTests/testEveryFold';
const expected = duoInventory(selectors, sources);
const result = (name, state = 'passed') =>
  `Test Case '-[HousesitterUITests.${name.replace('/', ' ')}]' ${state} (1.000 seconds).`;
const success = names => names.map(name => result(name)).join('\n') +
  `\nExecuted ${names.length} tests, with 0 failures (0 unexpected)\n** TEST EXECUTE SUCCEEDED **\n`;
const log = success(expected);

test('Duo completion derives class tests and validates explicit method selectors against source', () => {
  assert.deepEqual(expected, ['DuoTests/testBack', 'DuoTests/testFold', 'FeelTests/testEveryFold']);
  const added = duoInventory(selectors, { ...sources, DuoTests: sources.DuoTests + '\nfunc testNewFold() {}' });
  assert.ok(added.includes('DuoTests/testNewFold'));
  assert.equal(checkDuo(log, added, 100).passed, false);
  assert.throws(() => duoInventory(selectors.replace('testEveryFold', 'testRenamed'), sources), /names no tests/);
  assert.throws(() => duoInventory('', sources), /Unsupported/);
});

test('Duo completion accepts the whole selected inventory and ordinary app relaunches', () => {
  const checked = checkDuo(`${log}\nLaunch app\nTerminate app\n`, expected, 44 * 60 + 59);
  assert.equal(checked.passed, true, checked.errors.join('\n'));
});

test('Duo completion rejects missing results even with a success-shaped session ending', () => {
  const checked = checkDuo(log.replace(result(expected[0]), ''), expected, 100);
  assert.equal(checked.passed, false);
  assert.ok(checked.errors.some(error => error.includes(`${expected[0]}: no completed result`)));
});

test('Duo completion retains failures, skips, runner restarts and unexpected test results', () => {
  for (const bad of [
    log.replace(result(expected[0]), result(expected[0], 'failed')),
    log.replace(result(expected[0]), result(expected[0], 'skipped')),
    result(expected[0], 'failed') + '\n' + log,
    result(expected[0]) + '\n' + log,
    log + result('DuoTests/testUnselected', 'failed'),
    log + '\nRestarting after unexpected exit, crash, or test timeout; summary will include totals from previous launches.',
    log + '\nExample.swift:42: error: assertion failed',
    log + '\n[ouro-feel] FAIL the clock stays readable',
  ]) {
    assert.equal(checkDuo(bad, expected, 100).passed, false, bad);
  }
});

test('Duo completion rejects truncated sessions and elapsed time without headroom', () => {
  for (const bad of ['', log.replace('** TEST EXECUTE SUCCEEDED **', ''), log.replace('with 0 failures', 'with 1 failures')]) {
    assert.equal(checkDuo(bad, expected, 100).passed, false);
  }
  for (const elapsed of [NaN, 0, -1, 45 * 60 + 1]) {
    assert.equal(checkDuo(log, expected, elapsed).passed, false, String(elapsed));
  }
  assert.equal(checkDuo(log, expected, 45 * 60).passed, true);
});

test('App uses the same completion proof for branch dispatch, pull requests and main without masking failures', () => {
  const workflow = readFileSync(new URL('../.github/workflows/app.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(workflow, /\n  workflow_dispatch:/);
  assert.match(workflow, /\n      after: node scripts\/check-duo\.mjs/);
  const duo = workflow.split('\n  duo:\n')[1].split('\n  # Ouro Feel')[0];
  assert.doesNotMatch(duo, /report-only:|continue-on-error:|timeout-minutes:|if:/);
  const selected = duo.match(/only-testing: (.+)/)[1];
  const actualSources = Object.fromEntries(['DuoTests', 'FeelTests'].map(name =>
    [name, readFileSync(new URL(`../app/UITests/${name}.swift`, import.meta.url), 'utf8')]));
  assert.equal(duoInventory(selected, actualSources).length, 10);
});
