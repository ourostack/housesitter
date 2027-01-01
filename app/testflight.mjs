// What .github/workflows/testflight.yml asks of GitHub and Apple, around app/ship.sh:
//   pick            the commit of main to send, or nothing
//   start <commit>  records the attempt and prints its build number
//   out <build>     waits for Apple, puts the build in Ari's group in place of the one before, reads the group back, and marks it as out
//   failed <commit> [build]  marks the attempt as failed, and after the second opens an issue naming the step
import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as rest } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const run = (command, args, input) => execFileSync(command, args, { encoding: "utf8", input, maxBuffer: 1e8 }).trim();
const gh = (path, body) => JSON.parse(run("gh", ["api", path, ...(body ? ["--input", "-"] : [])], body && JSON.stringify(body)) || "null");
const repo = process.env.GITHUB_REPOSITORY;

/** Can this change alter the app on a phone? */
export const inApp = (path) => /^app\//.test(path) && !/^app\/(UITests\/|HousesitterKit\/Tests\/|ship\.sh$)|\.(md|mjs)$/.test(path);

/** The workflow whose runs on main hold the app's jobs. testflight.yml starts when it finishes. */
export const TESTED_BY = "ci.yml";
/** Did Ouro Feel pass on the Duo in this run? CI passes without it when a push changes nothing in the app. */
export const duoPassed = (jobs) => jobs.some((j) => / on iPhone Duo/.test(j.name) && j.conclusion === "success");

/**
 * The newest commit whose own CI run passed, Ouro Feel on the Duo included, when its app differs from the last build that went out.
 * commits: main's, newest first. passed(sha): did it? changed(a, b): the paths that differ. tries: { sha, state } of every attempt, newest first.
 */
export function choose({ commits, passed, changed, tries }) {
  const last = commits.indexOf(tries.find((t) => t.state === "SUCCESS")?.sha);
  const sha = (last < 0 ? commits : commits.slice(0, last)).find(passed);
  if (!sha) return { why: "no newer commit has passed" };
  if (last >= 0 && !changed(commits[last], sha).some(inApp)) return { why: "nothing in the app changed since the last build" };
  if (tries.filter((t) => t.sha === sha).length >= 2) return { why: `${sha} has been tried twice` };
  return { sha, why: "it passed, and its app is new" };
}

const attempts = () => {
  const [owner, name] = repo.split("/");
  const query = `{ repository(owner: "${owner}", name: "${name}") { deployments(environments: ["testflight-builds"], last: 50) { nodes { databaseId commitOid description latestStatus { state } } } } }`;
  return gh("graphql", { query }).data.repository.deployments.nodes.reverse()
    .map((d) => ({ id: d.databaseId, sha: d.commitOid, build: Number(d.description.match(/\d+$/)), state: d.latestStatus?.state }));
};
const record = (sha, build) => gh(`repos/${repo}/deployments`, { ref: sha, environment: "testflight-builds", task: "testflight:build", description: `iPhone build ${build}`, auto_merge: false, required_contexts: [] }).id;
const mark = (id, state) => gh(`repos/${repo}/deployments/${id}/statuses`, { state });

async function apple(path, method = "GET", body) {
  const key = JSON.parse(readFileSync(process.env.APPLE_DISTRIBUTION_KIT_CONFIG, "utf8"));
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claim = `${part({ alg: "ES256", kid: key.keyId, typ: "JWT" })}.${part({ iss: key.issuerId, iat: now, exp: now + 300, aud: "appstoreconnect-v1" })}`;
  const token = `${claim}.${sign("sha256", Buffer.from(claim), { key: readFileSync(key.privateKeyPath), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  const answer = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
  if (!answer.ok) throw new Error(`App Store Connect answered ${answer.status} to ${method} ${path.split("?")[0]}`);
  return answer.status === 204 ? null : answer.json();
}
const app = async () => (await apple("apps?filter[bundleId]=bot.ouro.housesitter")).data[0].id;
/** Asks every half minute until there is an answer, for up to 45 minutes. */
async function until(what, ask) {
  for (let n = 0; n < 90; n++) {
    const answer = await ask();
    if (answer) return answer;
    await rest(30_000);
  }
  throw new Error(`waited 45 minutes for ${what}`);
}

const does = {
  pick() {
    const commits = run("git", ["rev-list", "--first-parent", "-n", "300", "HEAD"]).split("\n");
    const green = new Map(gh(`repos/${repo}/actions/workflows/${TESTED_BY}/runs?branch=main&event=push&status=success&per_page=50`).workflow_runs.map((r) => [r.head_sha, r.id]));
    const passed = (sha) => green.has(sha) && duoPassed(gh(`repos/${repo}/actions/runs/${green.get(sha)}/jobs?per_page=100`).jobs);
    const changed = (a, b) => run("git", ["diff", "--name-only", "--no-renames", a, b]).split("\n");
    const { sha = "", why } = choose({ commits, passed, changed, tries: attempts() });
    // The title is what the list of waits goes by: ourostack/.github tools/waiting/waiting.mjs.
    console.error(sha ? `sending ${sha}: ${why}` : `::notice title=Nothing to do::No build: ${why}`);
    console.log(sha);
  },
  async start(sha) {
    const builds = (await apple(`builds?filter[app]=${await app()}&sort=-uploadedDate&limit=50&fields[builds]=version`)).data;
    const build = Math.max(0, ...builds.map((b) => Number(b.attributes.version))) + 1;
    record(sha, build);
    console.log(build);
  },
  async out(build) {
    const id = await app();
    const found = await until("Apple to process the build", async () => {
      const [b] = (await apple(`builds?filter[app]=${id}&filter[version]=${build}`)).data;
      if (["FAILED", "INVALID"].includes(b?.attributes.processingState)) throw new Error(`Apple says build ${build} is ${b.attributes.processingState}`);
      return b?.attributes.processingState === "VALID" && b;
    });
    const group = (await apple(`betaGroups?filter[app]=${id}&filter[name]=Ari`)).data.find((g) => g.attributes.name === "Ari").id;
    const held = async () => (await apple(`betaGroups/${group}/builds?fields[builds]=version&limit=50`)).data.map((b) => ({ type: "builds", id: b.id }));
    await apple(`betaGroups/${group}/relationships/builds`, "POST", { data: [{ type: "builds", id: found.id }] });
    const before = (await held()).filter((b) => b.id !== found.id);
    if (before.length) await apple(`betaGroups/${group}/relationships/builds`, "DELETE", { data: before });
    await until("Ari's group to hold only this build", async () => (await held()).map((b) => b.id).join() === found.id);
    await until("Apple to let testers install it", async () => (await apple(`builds/${found.id}/buildBetaDetail`)).data.attributes.internalBuildState === "IN_BETA_TESTING");
    mark(attempts().find((t) => t.build === Number(build)).id, "success");
    console.log(`Apple says build ${build} is IN_BETA_TESTING, and the only one in Ari's group`);
  },
  failed(sha, build) {
    // A try that broke before it had a number counts too, or it would be tried every hour for ever.
    mark(build ? attempts().find((t) => t.build === Number(build)).id : record(sha, "without a number"), "failure");
    const tries = attempts().filter((t) => t.sha === sha);
    if (tries.length < 2) return;
    const { jobs } = gh(`repos/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs`);
    const step = jobs.flatMap((j) => j.steps).find((s) => s.conclusion === "failure")?.name ?? "the Mac it ran on";
    const link = `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    gh(`repos/${repo}/issues`, { title: `TestFlight: ${sha.slice(0, 7)} failed twice, at "${step}"`, body: `Neither try reached testers, and it won't be tried again. The next change to the app is sent as usual.\n\n${link}` });
  },
};
if (process.argv[1] === fileURLToPath(import.meta.url)) await does[process.argv[2]](...process.argv.slice(3));
