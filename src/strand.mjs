// `housesitter strand <mac> [--from <other mac>]`: Housesitter lives on this Mac's KVM too, on ouro-v2, or moves there from the
// old engine. There is one Housesitter: on a new KVM he gets his memory, his vault's unlock and his own git from a KVM he already
// lives on, and from then on the copies share the work by themselves (ouro-v2, "One agent on several machines").
// device/ouro-agent/set-up.sh does the work on the KVM. Run again, it finishes what an earlier run began.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const HOME = '/userdata/ouro';
// What one strand takes from another. His git comes along because the firmware has none.
const OWN = ['git', 'secrets/github-token', 'secrets/git-credentials', 'home/.gitconfig', 'home/.ouro-cli/vault-unlock'];
const FACTS = `. ${HOME}/env.sh; B=$(ls -d "$HOME"/AgentBundles/*.ouro | head -1); [ -n "$B" ] || { echo "Housesitter doesn't live there" >&2; exit 3; }
[ -x /etc/init.d/S99ouro-v2 ] && [ -f ${HOME}/records-on-v2 ] || { echo "he is still on the old engine there, which would answer what the new one answers. Move him first: housesitter strand, with that Mac's name" >&2; exit 3; }
umask 077; {
echo "AGENT=$(basename "$B" .ouro)"; echo "BUNDLE_REMOTE=$(git -C "$B" remote get-url origin)"
[ -z "$HOUSESITTER_PEER_IN" ] || echo "PEER_IN=$HOUSESITTER_PEER_IN"; [ -z "$HOUSESITTER_PEER_OUT" ] || echo "PEER_OUT=$HOUSESITTER_PEER_OUT"; } > ${HOME}/strand.env`;

// The scripts and the plugin of this release, as one archive. No Apple attributes: BusyBox's tar unpacks them as files.
export function kit(run = spawnSync) {
  const tar = (args) => {
    const r = run('tar', args, { maxBuffer: 64 << 20, env: { ...process.env, COPYFILE_DISABLE: '1' } });
    if (r.status !== 0) throw new Error(`could not pack Housesitter's files: ${String(r.stderr).trim()}`);
    return r.stdout.toString('base64');
  };
  return { scripts: tar(['-cf', '-', '-C', path.join(ROOT, 'device/ouro-agent'), '.']), plugin: tar(['-cf', '-', '-C', path.join(ROOT, 'plugins/housesitter'), '.']) };
}

const said = (r) => String(r.stderr || r.stdout || '').trim().slice(-400) || 'the KVM did not answer over SSH';

export async function strand({ name, host, ssh, from = null, dryRun = false, pack = kit, say = () => {} }) {
  const here = await ssh('[ -x /etc/init.d/S99ouro-v2 ] && echo v2; [ -x /etc/init.d/S99ouro ] && echo old; ls -d /userdata/ouro/home/AgentBundles/*.ouro 2>/dev/null | head -1; true');
  if (here.status !== 0) return { ok: false, text: `${name}'s KVM: ${said(here)}. Nothing was changed` };
  const lives = /\.ouro$/m.test(here.stdout), engine = /^v2$/m.test(here.stdout) ? 'v2' : /^old$/m.test(here.stdout) ? 'old' : null;
  if (!lives && !from) return { ok: false, text: `Housesitter doesn't live on ${name}'s KVM yet, and he is one agent, so he comes from a KVM he already lives on: housesitter strand ${name} --from <that Mac>` };
  const what = lives ? (engine === 'v2' ? 'look over his strand there' : 'move him from the old engine to ouro-v2 there, keeping the old one installed') : `bring him there from ${from.name}'s KVM`;
  const waits = lives ? (await ssh(`python3 - ${HOME}/housesitter waiting`, fs.readFileSync(path.join(ROOT, 'device/ouro-agent/drill.py'), 'utf8'))).stdout.trim() : '';
  if (waits) say(`· ${waits}`);
  const waiting = waits ? { waiting: waits } : {};
  if (dryRun) return { ok: true, engine, ...waiting, text: `would ${what}. The sitter is not touched` };
  if (!lives) {
    const facts = await from.ssh(`${FACTS} && cd ${HOME} && { tar cf - strand.env ${OWN.join(' ')}; echo $? > strand.rc; } | base64; rc=$(cat ${HOME}/strand.rc); rm -f ${HOME}/strand.env ${HOME}/strand.rc; [ "$rc" = 0 ]`);
    if (facts.status !== 0 || !facts.stdout.trim()) return { ok: false, text: `${from.name}'s KVM: ${said(facts)}. Nothing was changed on ${name}'s` };
    say(`· his memory's address, sign-ins and git, from ${from.name}'s KVM`);
    const put = await ssh(`umask 077; mkdir -p ${HOME} && cd ${HOME} && base64 -d | tar xf -`, facts.stdout);
    if (put.status !== 0) return { ok: false, text: `${name}'s KVM: ${said(put)}` };
  }
  const { scripts, plugin } = pack();
  for (const [folder, archive] of [['kit', scripts], ['kit/plugin', plugin]]) {
    const r = await ssh(`mkdir -p ${HOME}/${folder} && cd ${HOME}/${folder} && base64 -d | tar xf -`, archive);
    if (r.status !== 0) return { ok: false, text: `${name}'s KVM: ${said(r)}` };
  }
  const r = await ssh(`sh ${HOME}/kit/set-up.sh '${host.replaceAll("'", '')}' 2>&1`);
  for (const l of r.stdout.split('\n').filter((l) => l.startsWith('·'))) say(l);
  const last = r.stdout.trim().split('\n').at(-1) || said(r);
  return { ok: r.status === 0, engine: r.status === 0 ? 'v2' : engine, ...waiting, text: r.status === 0 ? last.replace(/^✓ /, '') : `${name}'s KVM: ${last.replace(/^✗ /, '')}` };
}
