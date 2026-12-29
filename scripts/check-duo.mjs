import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function duoInventory(selectors, sources) {
  const expected = new Set();
  for (const selector of selectors.trim().split(/\s+/)) {
    const match = /^HousesitterUITests\/(\w+)(?:\/(test\w+))?$/.exec(selector);
    if (!match) throw new Error(`Unsupported Duo selector: ${selector}`);
    const [, name, method] = match;
    const source = sources[name];
    if (typeof source !== 'string') throw new Error(`No source for Duo class ${name}`);
    const methods = [...source.matchAll(/^\s*(?:@\w+\s+)?func (test\w+)\s*\(/gm)].map(item => item[1]);
    const selected = method ? methods.filter(item => item === method) : methods;
    if (!selected.length) throw new Error(`Duo selector names no tests: ${selector}`);
    for (const item of selected) expected.add(`${name}/${item}`);
  }
  return [...expected].sort();
}

export function checkDuo(log, expected, elapsedSeconds) {
  const errors = [];
  const results = [...log.matchAll(/^Test Case '-\[HousesitterUITests\.(\w+) (test\w+)\]' (passed|failed|skipped) \(/gm)];
  for (const name of expected) {
    const found = results.filter(item => `${item[1]}/${item[2]}` === name);
    if (found.length !== 1 || found[0][3] !== 'passed') {
      errors.push(`${name}: ${found.map(item => item[3]).join(', ') || 'no completed result'}`);
    }
  }
  if (results.length !== expected.length || results.some(item => item[3] !== 'passed')) {
    errors.push(`Expected ${expected.length} single passing results; read ${results.length} completed results.`);
  }
  if (/^Restarting after unexpected exit, crash, or test timeout/m.test(log)) {
    errors.push('The test runner restarted; this is not an uninterrupted proof.');
  }
  if (/\.swift:\d+(?::\d+)?: error:|\[ouro-feel\] FAIL/.test(log)) {
    errors.push('The log contains a test assertion or Ouro Feel failure.');
  }
  if (!log.includes('** TEST EXECUTE SUCCEEDED **') ||
      !new RegExp(`Executed ${expected.length} tests, with 0 failures`).test(log)) {
    errors.push('The full successful test-session result is missing.');
  }
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
    errors.push('The job start time is missing or invalid; elapsed time is unverified.');
  } else if (elapsedSeconds > 45 * 60) {
    errors.push(`Completion took ${Math.ceil(elapsedSeconds)} s; it must fit within 2700 s, before the existing 52-minute test deadline.`);
  }
  return { passed: errors.length === 0, errors, tests: expected, elapsedSeconds };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const selectors = process.env.ONLY_TESTING || '';
  const sources = {};
  for (const match of selectors.matchAll(/HousesitterUITests\/(\w+)/g)) {
    sources[match[1]] = readFileSync(`app/UITests/${match[1]}.swift`, 'utf8');
  }
  const log = readFileSync(resolve(process.env.RUNNER_TEMP, 'duo-out', 'test.log'), 'utf8');
  const began = Number(process.env.JOB_BEGAN);
  const elapsed = began > 0 ? Date.now() / 1000 - began : NaN;
  const result = checkDuo(log, duoInventory(selectors, sources), elapsed);
  const text = [
    '### Duo completion proof',
    `Elapsed through this check, before artifact upload: ${Number.isFinite(elapsed) ? `${Math.ceil(elapsed)} s` : 'unverified'} (2700 s acceptance budget; job limit unchanged).`,
    ...result.tests.map(name => `- ${name}`),
    result.passed ? 'Every selected test passed once, with time to spare.' : 'Completion proof failed:',
    ...result.errors.map(error => `- ${error}`),
  ].join('\n') + '\n';
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  process.exitCode = result.passed ? 0 : 1;
}
