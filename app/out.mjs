// app/ship.sh <build> out: marks a build as out once Apple says testers can install it. That's what puts its fixes on the
// "See these fixes working in the release" list. Apple is only read. The key is Apple Distribution Kit's, on this Mac.
import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const build = process.argv[2];
const stop = (why) => { console.error(why); process.exit(1); };
const key = JSON.parse(readFileSync(`${homedir()}/Library/Application Support/AppleDistributionKit/app-store-connect/config.json`, "utf8"));
const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const claim = `${part({ alg: "ES256", kid: key.keyId, typ: "JWT" })}.${part({ iss: key.issuerId, iat: now, exp: now + 300, aud: "appstoreconnect-v1" })}`;
const token = `${claim}.${sign("sha256", Buffer.from(claim), { key: readFileSync(key.privateKeyPath), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
const apple = async (path) => {
  const answer = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, { headers: { authorization: `Bearer ${token}` } });
  return answer.ok ? answer.json() : stop(`App Store Connect answered ${answer.status}`);
};
const app = (await apple("apps?filter[bundleId]=bot.ouro.housesitter")).data[0].id;
const state = (await apple(`builds?filter[app]=${app}&filter[version]=${encodeURIComponent(build)}&include=buildBetaDetail`)).included?.[0]?.attributes.internalBuildState ?? "not there";
if (state !== "IN_BETA_TESTING") stop(`build ${build} isn't with testers yet (${state}): add it to a group, then run this again`);

const gh = (...args) => execFileSync("gh", ["api", ...args], { encoding: "utf8" }).trim();
const id = gh("repos/{owner}/{repo}/deployments?environment=testflight-builds&per_page=100", "--jq", `[.[] | select(.description == "iPhone build ${Number(build)}")][0].id // empty`);
if (!id) stop(`build ${build} has no record of its commit, which app/ship.sh ${build} upload makes`);
gh(`repos/{owner}/{repo}/deployments/${id}/statuses`, "-f", "state=success");
console.log(`build ${build} is with testers, and marked as out`);
