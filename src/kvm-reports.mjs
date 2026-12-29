import fs from 'node:fs';

export const REPORTS_COMMAND = '/userdata/ouro/node/bin/node --input-type=module';
const states = ['not-installed', 'missing', 'untrusted', 'malformed', 'empty', 'unknown'];

export async function readKvmReports(ssh) {
  const unknown = { state: 'unknown' };
  if (!ssh) return unknown;
  try {
    const script = fs.readFileSync(new URL('../device/kvm-reports.mjs', import.meta.url), 'utf8');
    const result = await ssh(REPORTS_COMMAND, `${script}\nconsole.log(JSON.stringify(await failureRecipients()));\n`);
    if (result.status !== 0) return unknown;
    const report = JSON.parse(result.stdout);
    if (states.includes(report?.state)) return { state: report.state };
    if (report?.state === 'configured' && Number.isSafeInteger(report.count) && report.count > 0) return { state: report.state, count: report.count };
    return unknown;
  } catch {
    return unknown;
  }
}

export const reportsBlocked = (report) => ['missing', 'untrusted', 'malformed', 'empty'].includes(report?.state);

export function reportsItem(report, name) {
  const setup = 'docs/agent-setup.md#failure-report-recipient';
  const prefix = `${name}'s KVM agent failure reports`;
  if (report.state === 'not-installed') return null;
  if (report.state === 'configured') return { dot: 'ok', text: `${prefix}: ${report.count} recipient${report.count === 1 ? '' : 's'} configured; delivery not tested` };
  if (report.state === 'missing' || report.state === 'empty') return {
    dot: 'bad', text: `${prefix}: nobody receives them (${report.state === 'missing' ? 'no escalation grant file' : 'no active escalation holder'}). Ask the owner who should receive them; follow ${setup}. Doctor granted nothing`,
  };
  if (report.state === 'untrusted') return {
    dot: 'bad', text: `${prefix}: grant file unreadable, malformed or not trusted; not a missing choice. Have the KVM administrator inspect it with ouro a2a escalation list --agent <kvm-agent>. Doctor granted nothing`,
  };
  if (report.state === 'malformed') return {
    dot: 'bad', text: `${prefix}: malformed entries in the grant file; recipient coverage unknown. Keep existing choices and have the KVM administrator inspect the file before any grant. Doctor granted nothing`,
  };
  return { dot: 'off', text: `${prefix}: recipient unknown; could not read the installed Ouro grant rules, environment, agent or friends. Check Ouro on the KVM and ${setup}. Doctor granted nothing` };
}
