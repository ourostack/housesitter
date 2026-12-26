import './setup.mjs';
import test from "node:test";
import assert from "node:assert/strict";
import { choose, inApp } from "../app/testflight.mjs";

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
