# Real checkouts whose Rust `target` is a link to a build kept elsewhere, and one ordinary build as the control.
import json, os, shutil, subprocess, time
def sh(*a, **k): return subprocess.run(a, capture_output=True, text=True, **k)
CARGO = shutil.which('cargo') or os.path.expanduser('~/.cargo/bin/cargo')
print('cargo:', sh(CARGO, '--version').stdout.strip() if os.path.exists(CARGO) else 'none')
OLD = time.time() - 5 * 3600

def age(p, at=OLD):
    if os.path.isdir(p) and not os.path.islink(p):
        for n in os.listdir(p): age(os.path.join(p, n), at)
    os.utime(p, (at, at), follow_symlinks=False)

def try_it(mode, floor):
    print(f'\n################ {mode} (floor {floor} GiB)')
    home = os.path.expanduser('~/see-' + mode); main = home + '/code/app'; cache = home + '/.cache/app-target'
    env = {**os.environ, 'HOME': home, 'CARGO_HOME': os.path.expanduser('~/.cargo'), 'RUSTUP_HOME': os.path.expanduser('~/.rustup'), 'GIT_OPTIONAL_LOCKS': '0'}
    def git(cwd, *a):
        r = sh('git', '-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', *a, env=env)
        if r.returncode: raise SystemExit('git ' + ' '.join(a) + ': ' + r.stderr)
    os.makedirs(main + '/engine/src'); os.makedirs(cache); os.makedirs(home + '/.config/housesitter')
    json.dump({'disk_prune': {'floor_gib': floor}}, open(home + '/.config/housesitter/config.json', 'w'))
    open(main + '/engine/Cargo.toml', 'w').write('[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n')
    open(main + '/engine/src/main.rs', 'w').write('fn main() { println!("hello"); }\n')
    open(main + '/engine/.gitignore', 'w').write('target\n')
    git(main, 'init', '-q', '-b', 'main'); sh(CARGO, 'generate-lockfile', '--offline', cwd=main + '/engine', env=env); git(main, 'add', '.'); git(main, 'commit', '-qm', 'init')
    def checkout(n):
        d = f'{home}/lanes/{n}'; git(main, 'worktree', 'add', '-q', '-b', n, d); return d
    def cargo(d):
        r = sh(CARGO, 'build', '--offline', cwd=d + '/engine', env=env); return r.returncode, r.stderr.strip().split('\n')[-1]
    where, links = {}, {}
    def linked(n, relative=False, two_steps=False, ready=True, tag=True):
        # Cargo writes CACHEDIR.TAG only into a folder it makes itself. A project that starts a build from a finished one copies the tag too.
        d = checkout(n); b = f'{cache}/wt-{n}'; to = b
        if tag: sh(CARGO, 'build', '--offline', '--target-dir', b, cwd=d + '/engine', env=env)
        else: os.makedirs(b)
        if two_steps: to = f'{cache}/by-{n}'; os.symlink(b, to)
        os.symlink(os.path.relpath(to, d + '/engine') if relative else to, d + '/engine/target')
        code, why = cargo(d)
        if code: print('cargo', n, why)
        open(b + '/.tandem-checkout', 'w').write(d + '\n')
        if ready: open(b + '/.tandem-ready', 'w').close()
        where[n] = b; links[n] = d; return d, b
    ordinary = checkout('ordinary'); cargo(ordinary); where['ordinary'] = ordinary + '/engine/target'
    linked('idle'); linked('idle-no-tag', tag=False); linked('idle-relative', relative=True); linked('idle-unmarked', ready=False); linked('idle-two-links-deep', two_steps=True)
    linked('newest'); linked('in-use'); linked('shared'); linked('not-build-output'); linked('fresh'); linked('ignored-as-folder'); gone, _ = linked('checkout-gone')
    # Not build output: a folder of the person's own files.
    b = where['not-build-output']; shutil.rmtree(b); os.makedirs(b + '/debug'); open(b + '/debug/app', 'w').write('my own notes'); 
    os.symlink(where['shared'], checkout('sharer') + '/engine/target')
    open(links['ignored-as-folder'] + '/engine/.gitignore', 'w').write('target/\n')
    git(main, 'worktree', 'remove', '--force', gone)
    age(home)
    age(where['newest'], OLD + 3600)
    # Git's own record of when each checkout was made, which the cleaner may read too.
    for r, _, fs in os.walk(main + '/.git'):
        for f in fs:
            p = os.path.join(r, f)
            if '/logs/' in p:
                t = open(p).read().split('\n'); t = [__import__('re').sub(r'> \d+ ', f'> {int(OLD)} ', l) for l in t]; open(p, 'w').write('\n'.join(t)); os.utime(p, (OLD, OLD))
    age(main + '/.git')
    os.utime(where['fresh'] + '/debug/app')
    busy = subprocess.Popen(['/usr/bin/tail', '-f', where['in-use'] + '/debug/app'], stdout=subprocess.DEVNULL); time.sleep(1)
    def whole(n): return os.path.exists(where[n] + '/debug/app')
    print('every build there before:', all(whole(n) for n in where), [n for n in where if not whole(n)])
    tags = {n: os.path.exists(where[n] + '/CACHEDIR.TAG') for n in where}
    def size(): return sh('du', '-sk', home).stdout.split()[0]
    s0 = size()
    dry = sh('housesitter', 'build-sweep', '--dry-run', env=env, timeout=1500); print('$ housesitter build-sweep --dry-run\n' + dry.stdout[:3500] + dry.stderr[:800])
    print('a dry run removed nothing:', all(whole(n) for n in where))
    r = sh('housesitter', 'build-sweep', '--now', '--why', 'a check of the released fix on a throwaway runner', env=env, timeout=1500); print(f'$ housesitter build-sweep --now -> exit {r.returncode}\n' + r.stdout[:3500] + r.stderr[:800])
    for n in where:
        note = ''
        if n in links and os.path.isdir(links[n]): note = f'tag before: {tags[n]}; link leads to a folder: ' + str(os.path.isdir(links[n] + '/engine/target'))
        print(f'   {n:22} {"stays" if whole(n) else "GONE":6} {note}')
    print('home before and after, KB:', s0, size())
    busy.kill()
    if not whole('idle'):
        print('the next build in the idle checkout:', cargo(links['idle']), 'made it again:', whole('idle'), 'with a tag:', os.path.exists(where['idle'] + '/CACHEDIR.TAG'))
        # That second build goes idle too. An hourly clean-up has to take it as it took the first.
        for p in (where['idle'], links['idle'], main + '/.git'): age(p)
        r = sh('housesitter', 'build-sweep', '--now', '--why', 'a check of the released fix on a throwaway runner', env=env, timeout=1500); print(f'$ housesitter build-sweep --now, once the second build is idle -> exit {r.returncode}\n' + r.stdout[:2500] + r.stderr[:800])
        print('   the second build:', 'stays' if whole('idle') else 'GONE')

try_it('under-the-floor', 100000)
try_it('enough-space', 1)
