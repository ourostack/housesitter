import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const release = resolve(process.env.PROBE_RELEASE);
const output = resolve(process.env.PROBE_EVIDENCE);
mkdirSync(output, { recursive: true });
const newest = "a".repeat(40);
const previous = "b".repeat(40);
const cases = ["eligible", "duo-failed", "duo-skipped", "no-app-change", "already-delivered", "twice-failed"];
const preload = `
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
const fixture = JSON.parse(process.env.PROBE_PICKER_FIXTURE);
const calls = [];
cp.execFileSync = (command, args) => {
  calls.push({ command, args });
  if (command === "git" && args[0] === "rev-list") return fixture.commits.join("\\n");
  if (command === "git" && args[0] === "diff") return fixture.paths.join("\\n");
  if (command !== "gh" || args[0] !== "api") throw new Error("Unexpected process: " + command + " " + args.join(" "));
  const route = args[1];
  if (route === "graphql") return JSON.stringify({ data: { repository: { deployments: { nodes: fixture.deployments } } } });
  if (route === "repos/fictional/house/actions/workflows/app.yml/runs?branch=main&event=push&status=success&per_page=50") return JSON.stringify({ workflow_runs: [] });
  if (route === "repos/fictional/house/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=50") return JSON.stringify({ workflow_runs: fixture.runs });
  if (route === "repos/fictional/house/actions/runs/7/jobs?per_page=100") return JSON.stringify({ jobs: fixture.jobs });
  throw new Error("Unexpected GitHub operation: " + route);
};
syncBuiltinESMExports();
process.argv = [process.execPath, process.env.PROBE_PICKER_SOURCE, "pick"];
await import(pathToFileURL(process.env.PROBE_PICKER_SOURCE));
console.error("FICTIONAL_PROCESS_CALLS=" + JSON.stringify(calls));
`;
const observations = [];
for (const scenario of cases) {
  const deployments = [{ databaseId: 1, commitOid: previous, description: "iPhone build 1", latestStatus: { state: "SUCCESS" } }];
  if (scenario === "already-delivered") deployments.push({ databaseId: 2, commitOid: newest, description: "iPhone build 2", latestStatus: { state: "SUCCESS" } });
  if (scenario === "twice-failed") for (const id of [2, 3]) deployments.push({ databaseId: id, commitOid: newest, description: `iPhone build ${id}`, latestStatus: { state: "FAILURE" } });
  const fixture = {
    commits: [newest, previous],
    runs: [{ id: 7, head_sha: newest }],
    jobs: [{ name: "Ouro Feel on iPhone Duo", conclusion: scenario === "duo-failed" ? "failure" : scenario === "duo-skipped" ? "skipped" : "success" }],
    paths: [scenario === "no-app-change" ? "app/UITests/FictionalTest.swift" : "app/FictionalView.swift"],
    deployments,
  };
  const began = performance.now();
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", preload], {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      GITHUB_REPOSITORY: "fictional/house",
      PROBE_PICKER_SOURCE: join(release, "app", "testflight.mjs"),
      PROBE_PICKER_FIXTURE: JSON.stringify(fixture),
    },
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  const picked = child.stdout.trim();
  const expected = process.env.PROBE_PICKER_VARIANT === "new" && scenario === "eligible" ? newest : "";
  assert.equal(picked, expected, `${scenario}: ${child.stderr}`);
  observations.push({ scenario, pid: child.pid, deadlineMs: 15000, exit: child.status, elapsedMs: Math.round(performance.now() - began), picked, stdout: child.stdout, stderr: child.stderr, fixture });
  console.log(JSON.stringify(observations.at(-1)));
}
writeFileSync(join(output, "picker-observations.json"), JSON.stringify(observations, null, 2));
console.log(`Installed source package version: ${JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version}`);
