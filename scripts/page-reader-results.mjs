import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const required = [
  'AppUITests/testANewPhoneFindsYourMacs',
  'AppUITests/testAnApprovalOpensADetailsQuestionNotAnApproval',
  'AppUITests/testRecordedWaitsStaySeparateFromWhoHasThePart',
  'AppUITests/testHistoricalPasswordReasonAndRequesterStayRecorded',
  'AppUITests/testPasswordHistoryDoesNotMatchSimilarNamesOrInventMissingDetails',
  'AppUITests/testOldDeskNotesDoNotInventAMachineOrWhichFilesWereRemoved',
  'HouseTests/testAnEmptyHousesitterIsNamedButNotCountedAsAMacNeedingALook',
  'HouseTests/testAnEmptyBoxKeepsItsSetupStateWhenUnreachable',
  'FeelTests/testEveryScreen',
];

export function verify(summary, tree) {
  if (summary?.failedTests !== 0 || !Number.isInteger(summary.passedTests) || summary.passedTests < required.length) {
    throw new Error(`Native proof is incomplete or failed: ${JSON.stringify(summary)}`);
  }
  const cases = [];
  function visit(value) {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    if (value.nodeType === 'Test Case') cases.push(value);
    Object.values(value).forEach(visit);
  }
  visit(tree);
  if (cases.some(row => row.result === 'Failed')) throw new Error('The result bundle contains a failed test.');
  for (const name of required) {
    const matches = cases.filter(row => row.nodeIdentifier?.replace(/\(\)$/, '').endsWith(name));
    if (!matches.length || matches.some(row => row.result !== 'Passed')) {
      throw new Error(`Required native walk did not pass: ${name}`);
    }
  }
  return `${required.length} required native walks passed in the actual result bundle.`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'selectors') {
    console.log(required.map(name => `-only-testing:HousesitterUITests/${name}`).join(' '));
  } else {
    const [summary, tests] = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, 'utf8')));
    console.log(verify(summary, tests));
  }
}
