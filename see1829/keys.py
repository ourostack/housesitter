# Does doctor notice which Macs' signing keys a KVM holds? Four containers: a pretend KVM running the release's own sitter
# as its real service, and three Macs that reach it and each other over real SSH. Only the Keychain command and kvmd are made up.
import json, os, re, subprocess, sys, time
RUN, OLD, NEW = os.environ['RUN'], os.environ['OLD'], os.environ['NEW']
D = '/etc/kvmd/user/housesitter'
MACS = ['mac-a', 'mac-b', 'mac-c']
def sh(*a, input=None, check=False, timeout=300):
    r = subprocess.run(a, capture_output=True, text=True, input=input, timeout=timeout)
    if check and r.returncode: sys.exit(f'TEST BROKE: {a[:6]} -> {r.returncode} {r.stdout[-500:]} {r.stderr[-1500:]}')
    return r
def on(box, cmd, input=None, check=True): return sh('docker', 'exec', '-i', box, 'sh', '-c', cmd, input=input, check=check)

sh('docker', 'network', 'create', '--internal', 'see', check=True)
for b in ['kvm'] + MACS: sh('docker', 'run', '-d', '--name', b, '--hostname', b, '--network', 'see', 'see1829', check=True)
time.sleep(2)
sh('docker', 'exec', '-d', 'kvm', 'node', '/kvm-web.mjs', check=True)
fp = on('kvm', 'openssl x509 -in /tmp/see/cert.pem -noout -fingerprint -sha256').stdout.split('=')[1].strip()
for m in MACS:
    on(m, 'mkdir -p -m 700 /root/.ssh /root/.config/housesitter && ssh-keygen -q -t ed25519 -N "" -f /root/.ssh/id_ed25519 && ssh-keygen -q -t ecdsa -N "" -f /root/.ssh/housesitter-studio-ecdsa && ssh-keyscan -t ed25519 kvm > /root/.ssh/housesitter-studio-known_hosts 2>/dev/null')
    on('kvm', 'mkdir -p -m 700 /root/.ssh && cat >> /root/.ssh/authorized_keys', on(m, 'cat /root/.ssh/housesitter-studio-ecdsa.pub').stdout)
    on(m, 'cat > /root/keychain.json', json.dumps({'housesitter/studio-kvm-admin': 'pretend-pass'}))
for m in MACS:
    for o in MACS:
        if o != m: on(o, 'cat >> /root/.ssh/authorized_keys', on(m, 'cat /root/.ssh/id_ed25519.pub').stdout); on(m, f'ssh-keyscan -t ed25519 {o} >> /root/.ssh/known_hosts 2>/dev/null')
print(on('mac-a', 'readlink -f "$(which housesitter)"; echo WHICH COPY $(housesitter --version); cd "$(npm root -g)/@ouro.bot/housesitter" && sha256sum bin/housesitter.mjs src/doctor.mjs src/kvm-access.mjs device/sitter.py').stdout)

def config(macs):
    for m in MACS: on(m, 'cat > /root/.config/housesitter/config.json', json.dumps({'macs': {'studio': {'unlock': False, 'controllers': macs, 'kvm': {'endpoints': [{'label': 'LAN', 'url': 'https://kvm'}], 'tls_sha256': fp, 'admin_password': 'keychain:housesitter/studio-kvm-admin'}}}}))
def use(box, v): on(box, f'ln -sf /rel/{v}/bin/housesitter.mjs /usr/local/bin/housesitter && chmod 755 /rel/{v}/bin/housesitter.mjs')
def stop_sitter(): on('kvm', "pkill -f '[s]itter.py run'; sleep 1; true")
def start_sitter(v=RUN):
    """The release's own sitter as the KVM's service, and wait for its next report."""
    stop_sitter(); t = time.time() * 1000
    on('kvm', f'cp /rel/{v}/device/sitter.py {D}/sitter.py')
    sh('docker', 'exec', '-d', 'kvm', 'sh', '-c', f'exec python3 {D}/sitter.py run > /tmp/sitter.log 2>&1', check=True)
    for _ in range(120):
        s = on('kvm', f'cat {D}/status.json', check=False).stdout
        if s and (json.loads(s).get('at') or 0) > t: return
        time.sleep(1)
    print('TEST BROKE: no report from the sitter', on('kvm', 'tail -30 /tmp/sitter.log', check=False).stdout)
def fresh(macs, v=RUN):
    stop_sitter(); on('kvm', f'rm -rf {D} && mkdir -p {D} && cat > {D}/config.json', json.dumps({'name': 'studio', 'unlock': False, 'interval_sec': 5, 'boot_watch': False}))
    on('kvm', f'cp /rel/{v}/device/sitter.py {D}/sitter.py'); config(macs)
    for m in MACS: on(m, 'rm -f /root/.config/housesitter/peer-key.json')
def seal(m, kid=None):
    """What `controller add` has that Mac do: seal its own signing key on the KVM."""
    if kid: on(m, 'cat > /root/.config/housesitter/peer-key.json', json.dumps({'kid': kid, 'key': os.urandom(32).hex()}))
    r = on(m, f'housesitter controller add studio {m} --receive --json', '{"peerKey": true}')
    p = json.loads(r.stdout.strip().split('\n')[-1])['peer']; assert p['ok'], p; print(f'   {m} sealed key {p["kid"]}; the KVM lists {p["keys"]}')
full = [True]
def look(who='mac-a'):
    r = on(who, 'housesitter doctor studio', check=False)
    if full[0] or 'TEST' in r.stdout: print(r.stdout, r.stderr[-600:])
    full[0] = False
    print(f'$ housesitter doctor studio  (on {who})  -> exit {r.returncode}')
    for l in (r.stdout + r.stderr).split('\n'):
        if re.search(r'sign|root key|controller|sitter:|no word|could not|update', l, re.I): print('   |' + l.rstrip()[:420])
    s = on(who, 'housesitter status studio', check=False)
    print(f'$ housesitter status studio -> exit {s.returncode}; signing keys: ' + (' / '.join(l.strip()[:300] for l in s.stdout.split('\n') if 'sign' in l.lower() and 'key' in l.lower()) or 'says nothing'))
    j = on(who, 'housesitter doctor studio --json', check=False)
    try: d = json.loads(j.stdout.strip().split('\n')[-1]); print(f'$ housesitter doctor studio --json -> exit {j.returncode}; signing: {json.dumps(d.get("signing"))[:700]}')
    except ValueError: print('   --json gave no JSON', j.stdout[-300:], j.stderr[-300:])
    return r.stdout
def case(name, fn):
    print(f'\n################ {name}')
    try: fn()
    except Exception as e: print('   TEST BROKE:', type(e).__name__, str(e)[:600])
    except SystemExit as e: print(e)
    on('kvm', 'true')

def covered(): fresh(MACS[:2]); seal('mac-a'); seal('mac-b'); start_sitter(); look()
def one_key():
    fresh(MACS[:2]); seal('mac-a'); start_sitter(); look(); print('-- and asked from the Mac whose key is missing'); look('mac-b')
def remedy():
    fresh(MACS[:2]); seal('mac-a'); start_sitter()
    r = on('mac-a', 'housesitter controller add studio mac-b', check=False); print(f'$ housesitter controller add studio mac-b -> exit {r.returncode}\n' + '\n'.join('   ' + l[:200] for l in r.stdout.split('\n') if 'sign' in l or 'sealed' in l or '✗' in l), r.stderr[-300:])
    print('-- straight away'); look(); time.sleep(15); print('-- after the sitter\'s next look'); look()
def unreadable():
    fresh(MACS[:2]); seal('mac-a'); seal('mac-b'); on('kvm', f'printf "hs1:bm90IGEga2V5IGF0IGFsbCBub3QgYSBrZXkgYXQgYWxsIG5vdCBhIGtleSBhdCBhbGwgbm90IGEga2V5" > {D}/peer-mac-mac-b.cred; ls {D}'); start_sitter(); look()
def file_gone(): fresh(MACS[:2]); seal('mac-a'); seal('mac-b'); on('kvm', f'rm {D}/peer-mac-mac-b.cred'); start_sitter(); look()
def none(): fresh(MACS[:2]); start_sitter(); look()
def one_listed(): fresh(['mac-a']); seal('mac-a'); start_sitter(); look()
def down(sealed):
    def f():
        fresh(MACS); [seal(m) for m in MACS if sealed or m != 'mac-b']; start_sitter()
        sh('docker', 'stop', '-t', '1', 'mac-b', check=True); look(); sh('docker', 'start', 'mac-b', check=True); time.sleep(2)
    return f
def stale():
    fresh(MACS[:2]); seal('mac-a'); seal('mac-b'); start_sitter(); stop_sitter()
    s = on('kvm', f'cat {D}/status.json').stdout; now = time.time() * 1000
    on('kvm', f'cat > {D}/status.json', re.sub(r'\b1\d{12}\b', lambda m: str(int(m[0]) - 3 * 3600000) if abs(int(m[0]) - now) < 1200000 else m[0], s)); look()
def renamed(): fresh(MACS[:2]); seal('mac-a'); seal('mac-b', 'mac-attic'); start_sitter(); look()
def renamed_since():
    fresh(MACS[:2]); seal('mac-a'); seal('mac-b', 'mac-attic')
    on('kvm', f"sed -i 's/\"mac\": \"mac-b\"/\"mac\": \"attic\"/' {D}/peer-trust.json; cat {D}/peer-trust.json"); start_sitter(); look()
def same_id(): fresh(MACS[:2]); seal('mac-a', 'mac-mini'); seal('mac-b', 'mac-mini'); start_sitter(); look()
def old_sitter(): fresh(MACS[:2], OLD); seal('mac-a'); seal('mac-b'); start_sitter(OLD); look()
def old_other():
    fresh(MACS[:2]); seal('mac-a'); seal('mac-b'); start_sitter(); use('mac-b', OLD); look(); use('mac-b', RUN)

for n, f in [('both keys on the KVM', covered), ("only one Mac's key (the report)", one_key), ('then the command it names', remedy), ('the second key is there but does not open', unreadable), ("the second key's file is gone", file_gone), ('no keys', none), ('one Mac listed', one_listed),
             ('a listed Mac is down, its key is on the KVM', down(True)), ('a listed Mac is down, its key is not', down(False)), ("the sitter's report is three hours old", stale), ('a Mac whose key keeps an older name', renamed), ('and the KVM recorded that older name too', renamed_since), ('two Macs with one key name', same_id)]: case(n, f)
if RUN == NEW: case(f'the KVM still runs {OLD}\'s sitter', old_sitter); case(f'the other Mac still runs {OLD}', old_other)
print('\nsitter log, last lines:\n' + on('kvm', 'tail -8 /tmp/sitter.log', check=False).stdout)
