# adopt, then status, against a pretend KVM with a LAN address and a tailnet name, each a real sshd on this machine.
import json, os, shutil, subprocess, sys, time
MAC = sys.platform == 'darwin'
HERE = os.path.dirname(os.path.abspath(__file__))
S, LAN, TS, NAME = '/tmp/see', '192.168.77.10', '100.64.0.9', 'housesitter.example.ts.net'
BEFORE = ['node', os.path.expanduser('~/before/bin/housesitter.mjs')]
def sh(*a, **k): return subprocess.run(a, capture_output=True, text=True, **k)
def sudo(*a, **k): return sh('sudo', *a, **k)

os.makedirs(S + '/state', exist_ok=True)
sh('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3', '-subj', '/CN=pretend', '-keyout', S + '/key.pem', '-out', S + '/cert.pem')
open(S + '/cert.sha', 'w').write(sh('openssl', 'x509', '-in', S + '/cert.pem', '-noout', '-fingerprint', '-sha256').stdout.split('=')[1].strip())
for k in ('own', 'other'): sh('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', f'{S}/{k}')
shutil.copy(HERE + '/kvm-answers.py', S + '/answers.py'); os.chmod(S + '/answers.py', 0o755)
def conf(name, key, addrs):
    open(f'{S}/{name}.conf', 'w').write('Port 22\n' + ''.join(f'ListenAddress {a}\n' for a in addrs) + f'HostKey {S}/{key}\nAuthorizedKeysFile {S}/state/authorized_keys\nPermitRootLogin yes\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\nStrictModes no\nUsePAM yes\nPidFile {S}/{name}.pid\nForceCommand {S}/answers.py\n')
conf('lan', 'own', [LAN]); conf('same', 'own', [TS]); conf('different', 'other', [TS])
if MAC:
    sudo('launchctl', 'bootout', 'system/com.openssh.sshd'); print('root password:', sudo('dscl', '.', '-passwd', '/Users/root', 'pretend-pass'))
else:
    sudo('systemctl', 'stop', 'ssh.socket', 'ssh.service'); sudo('mkdir', '-p', '/run/sshd')
    print('root password:', sudo('chpasswd', input='root:pretend-pass\n').returncode)
open(S + '/ssh.log', 'w').close(); os.chmod(S + '/ssh.log', 0o666)
subprocess.run(['sudo', 'tee', '-a', '/etc/hosts'], input=f'{TS} {NAME}\n', text=True, stdout=subprocess.DEVNULL)

def net(lan=True, name='same'):
    """Which of the KVM's two addresses answer, and with which host key. name: same, different or none."""
    for n in ('lan', 'same', 'different'):
        if os.path.exists(f'{S}/{n}.pid'): sudo('kill', open(f'{S}/{n}.pid').read().strip())
    time.sleep(1)
    for n in ('lan', 'same', 'different'): sudo('rm', '-f', f'{S}/{n}.pid')
    if MAC:
        sudo('ifconfig', 'lo0', 'alias', TS, '255.255.255.255')
        sudo('ifconfig', 'lo0', *( ['alias', LAN, '255.255.255.255'] if lan else ['-alias', LAN]))
    else:
        sudo('ip', 'addr', 'replace', TS + '/32', 'dev', 'lo')
        sudo('ip', 'addr', 'replace' if lan else 'del', LAN + '/32', 'dev', 'lo')
    time.sleep(1)
    for n in (['lan'] if lan else []) + ([name] if name != 'none' else []):
        r = sudo('/usr/sbin/sshd', '-f', f'{S}/{n}.conf', '-E', f'{S}/{n}.log')
        if r.returncode: print('sshd', n, r.stderr)
    time.sleep(1)
    print(f'   [KVM: LAN {"answers" if lan else "gone"}, tailnet name {name} host key]')

def fresh(home):
    h = os.path.expanduser('~/see-' + home); os.makedirs(h + '/.config/housesitter')
    json.dump({'macs': {'studio': {'unlock': False, 'kvm': {'admin_password': 'env:KVM_ADMIN'}}}}, open(h + '/.config/housesitter/config.json', 'w'))
    sudo('rm', '-f', S + '/state/config.json', S + '/state/authorized_keys', S + '/state/not-joined')
    print(f'\n################ {home}')
    return h
def run(h, *a, cmd=('housesitter',)):
    r = sh(*cmd, *a, env={**os.environ, 'HOME': h, 'KVM_ADMIN': 'pretend-pass', 'HOUSESITTER_CONFIG': h + '/.config/housesitter/config.json'}, timeout=400)
    return r
def adopt(h, *a, cmd=('housesitter',)):
    r = run(h, 'adopt', 'studio', *a, cmd=cmd)
    lines = r.stdout.split('\n')
    keep = []
    for i, l in enumerate(lines):
        if l[:1] in '✗…' and l or 'tailnet, tagged' in l: keep += [l, lines[i + 1][:420] if i + 1 < len(lines) else '']
    print(f'$ {"(v0.6.231) " if cmd != ("housesitter",) else ""}housesitter adopt studio {" ".join(a)}  -> exit {r.returncode}\n   ' + '\n   '.join(keep) + (('\n   stderr: ' + r.stderr[-500:]) if r.stderr else ''))
def saved(h):
    m = json.load(open(h + '/.config/housesitter/config.json'))['macs']['studio']
    print('   saved addresses:', [e['url'] for e in m['kvm'].get('endpoints', [])])
    kh = h + '/.ssh/housesitter-studio-known_hosts'
    own, other = (open(f'{S}/{k}.pub').read().split()[1] for k in ('own', 'other'))
    rows = [l.split() for l in open(kh)] if os.path.exists(kh) else []
    print('   pinned:', sorted((r[0], "the KVM's own key" if r[2] == own else 'THE OTHER KEY' if r[2] == other else '?') for r in rows if len(r) > 2))
def status(h):
    r = run(h, 'status', 'studio', '--plain')
    out = [l for l in (r.stdout + r.stderr).split('\n') if any(w in l.lower() for w in ('kvm via', 'kvm access', 'verif', 'root', 'not reached', 'sitter:'))]
    print('$ housesitter status studio --plain\n   ' + '\n   '.join(x[:500] for x in out))
    k = h + '/.ssh/housesitter-studio-ecdsa'
    s = sh('/usr/bin/ssh', '-i', k, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', f'UserKnownHostsFile={h}/.ssh/housesitter-studio-known_hosts', '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', f'root@{NAME}', 'true')
    print(f'   plain ssh to the tailnet name with those pins: exit {s.returncode} {s.stderr.strip()[:160]}')

subprocess.Popen(['sudo', shutil.which('node'), HERE + '/kvm-web.mjs']); time.sleep(3)

def case(name, fn):
    h = fresh(name)
    try: fn(h)
    except Exception as e: print('   TEST BROKE:', type(e).__name__, str(e)[:400])

def preflight():
    # Does the stand-in itself take the admin password, as a real KVM does? If not, nothing below says anything about the release.
    net(); open('/tmp/see/ask', 'w').write('#!/bin/sh\necho pretend-pass\n'); os.chmod('/tmp/see/ask', 0o755)
    r = sh('/usr/bin/ssh', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', f'root@{LAN}', 'true', env={**os.environ, 'SSH_ASKPASS': '/tmp/see/ask', 'SSH_ASKPASS_REQUIRE': 'force', 'DISPLAY': ':0'})
    print('stand-in takes the admin password:', r.returncode == 0, r.stderr[-400:])
    if r.returncode: print(sudo('tail', '-20', S + '/lan.log').stdout); sys.exit('the stand-in does not work here')
preflight()
def matching(h):
    net(); adopt(h, '--address', LAN); saved(h); status(h)
    print('-- then away from home'); net(lan=False); status(h)
def different(h):
    net(name='different'); adopt(h, '--address', LAN); saved(h); status(h)
def no_answer(h):
    net(name='none'); adopt(h, '--address', LAN); saved(h); status(h)
    print('-- the name starts to answer'); net(); adopt(h); saved(h); status(h)
def away_first(h):
    net(); adopt(h, '--address', LAN, '--location', 'away'); saved(h); net(lan=False); status(h)
def joins_later(h):
    net(); open(S + '/state/not-joined', 'w').close(); adopt(h, '--address', LAN); saved(h)
    os.remove(S + '/state/not-joined'); print('-- it joins the tailnet'); adopt(h); saved(h); status(h)
def repair_away(h):
    net(); adopt(h, '--address', LAN, cmd=BEFORE); saved(h); status(h)
    print('-- this release, away from home'); net(lan=False); adopt(h); saved(h); status(h)
    print('-- and by its tailnet name'); adopt(h, '--address', NAME); saved(h); status(h)
def repair_home(h):
    net(); adopt(h, '--address', LAN, cmd=BEFORE)
    print('-- this release, at home, by the LAN address'); adopt(h, '--address', LAN); saved(h); status(h)
def repair_wrong_key(h):
    net(); adopt(h, '--address', LAN, cmd=BEFORE)
    print('-- this release, away, and the name now shows a different key'); net(lan=False, name='different'); adopt(h); adopt(h, '--address', NAME); saved(h); status(h)

for n, f in [('matching-key', matching), ('different-key', different), ('no-answer', no_answer), ('away-first', away_first), ('joins-later', joins_later), ('left-by-v0.6.231-away', repair_away), ('left-by-v0.6.231-home', repair_home), ('left-by-v0.6.231-wrong-key', repair_wrong_key)]: case(n, f)
print('\ncommands the pretend KVM did not know:', sorted({json.loads(l)['cmd'][:70] for l in open(S + '/ssh.log') if not json.loads(l)['known']}))
sudo('pkill', '-f', 'kvm-web.mjs')
