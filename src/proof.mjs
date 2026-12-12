// Record what the KVM sees while a Mac restarts: numbered frames, the sitter's state beside each, a timeline, and the
// KVM's own syslog buffer so access lines can be checked against the raw logread output.
import fs from 'node:fs';
import path from 'node:path';
import { Refusal } from './hands.mjs';

export const KVM_ACCESS_COMMAND = "logread | grep 'kvmd: aiohttp.access'";
export const KVM_LOG_UNFILTERED_NOTE = 'syslog.log (logread, the whole in-memory buffer; it holds addresses, so check against it rather than publish it whole)';

export function extractKvmdAccess(raw) {
  const lines = String(raw || '').split('\n').filter((l) => l.includes('kvmd: aiohttp.access'));
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// #27: the KVM's own record of who pressed what, taken now, because BusyBox keeps only about 45 minutes in memory.
// syslog.log is the whole buffer, unfiltered; kvmd-access.log is the extract, made by the command written beside it.
export async function captureKvmLog(dir, ssh) {
  const raw = await ssh('logread').then((r) => (r && (r.status == null || r.status === 0) ? String(r.stdout || '') : '')).catch(() => '');
  if (!raw) return null;
  fs.writeFileSync(path.join(dir, 'syslog.log'), raw);
  fs.writeFileSync(path.join(dir, 'kvmd-access.log'), extractKvmdAccess(raw));
  return { unfiltered: KVM_LOG_UNFILTERED_NOTE, access: 'kvmd-access.log', command: KVM_ACCESS_COMMAND };
}

export async function recordProof({
  mac,
  dir,
  version,
  minutes,
  every,
  allFrames = false,
  sit,
  ssh,
  onSitter,
  say = () => {},
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!sit.routes.some((x) => x.via.startsWith('ssh'))) {
    throw new Refusal('action-unavailable', `proof reads frames on the KVM over SSH, and there is no SSH route to ${mac.name}'s KVM (housesitter adopt sets one up)`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const end = now() + (Number(minutes) || 15) * 60000;
  const everyMs = (Number(every) || 3) * 1000;
  const timeline = [];
  let wentDown = false;
  let backAt = null;
  let kept = 0;
  say(`recording into ${dir} (Ctrl+C to stop). Restart the Mac now (Apple menu > Restart); the sitter does the rest.${allFrames ? ' Recording desktops too (--all-frames).' : ' Desktops are not recorded.'}`);
  for (let n = 1; now() < end; n++) {
    const t = now();
    const [fr, st] = await Promise.all([
      ssh(onSitter(`proof-frame${allFrames ? ' --all-frames' : ''}`)).then((r) => JSON.parse(String(r.stdout).trim().split('\n').at(-1))).catch((e) => ({ error: e.message })),
      sit.status().catch(() => ({})),
    ]);
    const state = st.status?.state || '?';
    const file = fr.jpeg ? `frame-${String(n).padStart(4, '0')}.jpg` : null;
    if (file) { fs.writeFileSync(path.join(dir, file), Buffer.from(fr.jpeg, 'base64')); kept++; }
    const last = st.status?.actions?.map((a) => `${a.kind}: ${a.result}`).join('; ') || '';
    // state is the rules' word: "filevault" means any login, lock or FileVault screen; screen is what the sitter's last look read.
    timeline.push({ at: new Date(t).toISOString(), file, reads_as: fr.reads_as ?? null, hdmi: fr.hdmi ?? null, prompt: fr.prompt ?? null, screen: st.status?.obs?.screen ?? null, state, actions: last || null, error: fr.error || null });
    say(`${new Date(t).toLocaleTimeString()}  ${String(fr.reads_as || '?').padEnd(11)} ${state.padEnd(9)} ${fr.prompt?.visible ? `lesson ${fr.prompt.kind} ${Math.round(fr.prompt.match * 100)}% ` : ''}${file ? '' : fr.withheld ? '(desktop: not recorded) ' : ''}${last}`);
    if (state !== 'healthy' && state !== '?') wentDown = true;
    if (wentDown && state === 'healthy' && !backAt) backAt = t;
    if (backAt && t - backAt > 30000) break;
    await sleep(Math.max(0, everyMs - (now() - t)));
  }
  const kvmLog = await captureKvmLog(dir, ssh);
  fs.writeFileSync(path.join(dir, 'timeline.json'), `${JSON.stringify({ mac: mac.name, recorded_by: `housesitter ${version}`, real: true, desktops: allFrames ? 'recorded' : 'not recorded', kvm_log: kvmLog, timeline }, null, 2)}\n`);
  say(`\n${kept} frames, timeline.json (${timeline.length} looks)${kvmLog ? ", and the KVM's own log (syslog.log, which holds addresses, and kvmd-access.log from it)" : ''} in ${dir}${backAt ? '' : ' (the Mac did not come back while recording)'}.\nA video: ffmpeg -framerate 4 -pattern_type glob -i '${dir}/frame-*.jpg' -vf "scale=1280:-2" -pix_fmt yuv420p ${dir}/proof.mp4`);
  return backAt ? 0 : 1;
}
