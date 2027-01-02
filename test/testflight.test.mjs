import './setup.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { choose, duoPassed, inApp, TESTED_BY } from "../app/testflight.mjs";

const pick = (over) => choose({ commits: ["c", "b", "a"], passed: () => true, changed: () => ["app/Housesitter/TalkView.swift"], tries: [], ...over }).sha;
const out = { sha: "a", state: "SUCCESS" };

test("the newest commit that passed is sent, when its app is new", () => {
  assert.equal(pick(), "c");
  assert.equal(pick({ tries: [out] }), "c");
  assert.equal(pick({ tries: [out], passed: (sha) => sha !== "c" }), "b");
  assert.equal(pick({ tries: [out], passed: (sha) => sha === "a" }), undefined);
  assert.equal(pick({ tries: [out], changed: () => ["app/README.md", "device/page.py"] }), undefined);
});

test("a send that fails is tried once more, and never again", () => {
  assert.equal(pick({ tries: [{ sha: "c", state: "FAILURE" }, out] }), "c");
  assert.equal(pick({ tries: [{ sha: "c", state: "FAILURE" }, { sha: "c", state: "FAILURE" }, out] }), undefined);
});

test("only what a phone gets counts as the app", () => {
  for (const path of ["app/project.yml", "app/Notice/Notice.swift", "app/HousesitterKit/Sources/HousesitterKit/Words.swift"]) assert.ok(inApp(path), path);
  for (const path of ["app/UITests/DuoTests.swift", "app/HousesitterKit/Tests/HousesitterKitTests/PureTests.swift", "app/ship.sh", "app/testflight.mjs", "app/README.md", "device/page.py"]) assert.ok(!inApp(path), path);
});

test("the Duo's result is found under the name CI gives it, and a run without one doesn't count", () => {
  // Names from CI runs 52949077233, 52979351672 and 52993846288.
  const job = (name, conclusion) => ({ name, conclusion });
  const tour = job("app / duo (Housesitter, HousesitterUITests/DuoTests) / Housesitter on an iPhone Duo, folded (xcode-27, Xcode 27.1)", "success");
  assert.equal(duoPassed([tour, job("app / feel / Housesitter on iPhone Duo", "success")]), true);
  assert.equal(duoPassed([tour, job("app / feel / Housesitter on iPhone Duo", "failure")]), false);
  assert.equal(duoPassed([job("app-changes", "success"), job("app", "skipped"), job("ci", "success")]), false);
});

test("the workflow it asks about runs on main, holds the app's jobs, and starts it (#2080)", () => {
  const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const tested = read(TESTED_BY);
  assert.match(tested, /^on:\n(?:  .*\n)*?  push:\n    branches: \[main\]$/m);
  assert.match(tested, /^    uses: \.\/\.github\/workflows\/app\.yml$/m);
  const starts = read("testflight.yml").match(/^  workflow_run:\n    workflows: \[(.+)\]$/m)[1];
  assert.equal(starts, tested.match(/^name: (.+)$/m)[1]);
});
