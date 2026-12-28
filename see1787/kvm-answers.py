#!/usr/bin/python3
# The pretend KVM's shell: sshd runs this for every command and it answers as a KVM would.
import json, os, re, sys, time
S = '/tmp/see/state'
cmd = os.environ.get('SSH_ORIGINAL_COMMAND', '')
data = '' if sys.stdin.isatty() else sys.stdin.read()
at = os.environ.get('SSH_CONNECTION', '? ? ? ?').split()[2]
known = True
def done(out='', code=0):
    with open('/tmp/see/ssh.log', 'a') as f: f.write(json.dumps({'at': at, 'cmd': cmd[:90], 'known': known}) + '\n')
    if out: print(out if isinstance(out, str) else json.dumps(out))
    sys.exit(code)
cfg = S + '/config.json'
if cmd == 'true': done()
if 'print(p.read_text())' in cmd:
    if not os.path.exists(cfg): done(code=44)
    done(open(cfg).read())
if 'config.json.new && mv' in cmd: open(cfg, 'w').write(data); done()
if cmd.startswith('tailscale status'):
    if os.path.exists(S + '/not-joined'): done({'BackendState': 'NeedsLogin'})
    done({'BackendState': 'Running', 'Self': {'DNSName': 'housesitter.example.ts.net.', 'Tags': ['tag:kvm'], 'TailscaleIPs': ['100.64.0.9']}})
m = re.search(r'sitter\.py store-secret (\w+)$', cmd)
if m: done({'stored': m.group(1), 'bound_to': 'hardware'})
if 'peer-trust add' in cmd: a = json.loads(data or '{}'); done({'kid': a.get('kid'), 'keys': [a.get('kid')], 'standing_auth': None})
if cmd.startswith('if test -d /run/systemd/system; then echo'): done('busybox')
if 'cron-heal install' in cmd: done({'installed': True, 'available': True, 'changed': True, 'detail': 'read back'})
if cmd.startswith('python3 -IB -'): done({'state': 'missing'})
if 'sitter.py fingerprint' in cmd: done({'sha256': open('/tmp/see/cert.sha').read().strip()})
if 'sitter.py secrets' in cmd: done(json.dumps({'mac': False, 'kvmd': True, 'outbox': False}) + '\n' + json.dumps({'state': 'healthy', 'can': {}}))
if 'sitter.py eyes' in cmd: done({'mode': [1920, 1080], 'ocr': None, 'frame': 'desktop', 'size': [1920, 1080]})
if 'sitter.py harden' in cmd: done({'gl_cloud': 'off (read back)', 'ingress': 'read back'})
if re.search(r'sitter\.py password$', cmd): done({'trust': 'unverified'})
if 'mac.cred' in cmd: done(code=44)
if '/dev/rknpu' in cmd: done(code=1)
if 'sitter.py do status' in cmd: done({'ok': False, 'result': 'pretend KVM: no sitter'}, 1)
known = False
done()
