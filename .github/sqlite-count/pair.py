"""Never-merged Ubuntu probe, separate from the required suite and demo.
Both arms share one install. Times include tracing.
"""
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time
import urllib.request

REPO = 'ourostack/housesitter'
BRANCH = 'arimendelow-probe-sqlite-1564'
TREES = {
    'base': ('ae4419042a9f828e4b923d741cddf5862f2ff34d', 'c29702bb3333dc85193ebce7e8d8ad424f4b9d7f'),
    'candidate': ('9fc96019e9108dfd8b1099c03ba7d0ac73b09f35', 'd536c307e51614544b4e5e72100fc3b6ad64cbca'),
}
ADDED = 'the fake app reads the current database without starting processes and refuses writes'
CALIBRATION = ['node', '-e', """
    const {spawn,spawnSync}=require('node:child_process');
    const file='/usr/bin/sqlite3';
    if(spawnSync(file,['-version']).status!==0) process.exitCode=1;
    if(spawnSync('/usr/bin/true').status!==0) process.exitCode=1;
    if(spawnSync('/nonexistent/sqlite3',['-version']).error?.code!=='ENOENT') process.exitCode=1;
    spawn(file,['-version'],{detached:true,stdio:'ignore'}).on('close',c=>{if(c!==0) process.exitCode=1});
"""]


def require(ok, reason):
    if not ok:
        raise SystemExit(reason)


def execs(text):
    rows = re.findall(r'^\s*(\d+)[ \t]+(?:(\d+)[ \t]+)?(execve(?:at)?|total)[ \t]*$', text, re.M)
    total = [int(c) - int(e or 0) for c, e, name in rows if name == "total"]
    success = sum(int(c) - int(e or 0) for c, e, name in rows if name != "total")
    require(total == [success], "unrecognized or incomplete strace summary")
    return success


def outcomes(lines, summary):
    cases = collections.Counter()
    seen = set()
    for line in lines:
        m = re.fullmatch(r'(not ok|ok) \d+ - (.+?)(?: # (SKIP|TODO)(?: .*)?)?', line)
        if m:
            status, title, directive = m.groups()
            require(title not in seen, 'ambiguous duplicate TAP title')
            seen.add(title)
            cases[(directive or ('PASS' if status == 'ok' else 'FAIL'), title)] += 1
    require(len(summary) == 6 and cases.total() == summary['tests'] > 0
            and summary['fail'] == summary['cancelled'] == 0, 'incomplete or unsuccessful TAP')
    totals = collections.Counter()
    for (status, _), n in cases.items():
        totals[status] += n
    require(totals == collections.Counter(PASS=summary['pass'], SKIP=summary['skipped'], TODO=summary['todo']),
            'case outcomes disagree with TAP totals')
    return cases


def compare(before, after):
    require(not any(name == ADDED for _, name in before)
            and after == before + collections.Counter({('PASS', ADDED): 1}),
            'case identity or outcome changed, or the new regression did not pass once')


def measure(root, label, command, calibration=False):
    out = root / (label + ".counts")
    hook = Path(__file__).resolve().with_name('count.cjs')
    env = dict(PATH=os.environ['PATH'], HOME=str(root/'home'), TMPDIR=str(root/'tmp'),
               LANG='C.UTF-8', CI='true', NODE_OPTIONS=f'--require="{hook}"', SQLITE_COUNTS_ONLY='1')
    trace = ['strace', '-f', '-qq', '--seccomp-bpf', '-c', '-U', 'calls,errors,name',
             '-e', 'trace=execve,execveat', '-P', '/usr/bin/sqlite3', '-P', '/bin/sqlite3', '-o', str(out)]
    started = time.monotonic()
    proc = sp.Popen([*trace, *command], env=env, cwd=root/'source', stdout=sp.PIPE, stderr=sp.STDOUT, text=True, errors='replace')
    totals, by_file, by_site = {}, collections.Counter(), collections.Counter()
    results = []
    for line in proc.stdout:
        line = line.rstrip('\n')
        if line.startswith(('ok ', 'not ok ')):
            results.append(line)
        if m := re.fullmatch(r'# (tests|pass|fail|cancelled|skipped|todo) (\d+)', line):
            totals[m[1]] = int(m[2])
        if m := re.fullmatch(r'(?:# )?SQLITE_TRACE (.+)', line):
            data = json.loads(m[1])
            if data['starts']:
                require(data['file'] == 'parent' or re.fullmatch(r'[\w.-]+\.test\.mjs', data['file']), 'unexpected caller name')
                by_file[data['file']] += data['starts']
                by_site.update(data['counts'])
    status = proc.wait()
    elapsed = round(time.monotonic() - started, 3)
    require(out.is_file(), 'strace summary missing')
    count = execs(out.read_text())
    require(status == 0 and sum(by_file.values()) == sum(by_site.values()) == count, 'suite or attribution failed')
    if calibration:
        require(count == 2, 'expected one synchronous and one detached start')
    return (None if calibration else outcomes(results, totals),
            dict(arm=label, traced_seconds=elapsed, sqlite3_execs=count, node_counts=by_file,
                 sources=by_site, exit_code=status, **totals))


def git(*args, cwd=None):
    return sp.check_output(['git', *args], cwd=cwd, stderr=sp.DEVNULL, text=True).strip()


def check_trees():
    for rev, tree in TREES.values():
        require(git('rev-parse', '--verify', rev + '^{tree}') == tree, 'reviewed tree missing or changed')
        require(git('rev-parse', rev + ':package.json') == git('hash-object', 'package.json'), 'install inputs changed')
    require(git('show', '-s', '--format=%P', TREES['candidate'][0]) == TREES['base'][0], 'unexpected candidate parent')


def check_delta(head):
    require(git('rev-parse', 'HEAD') == head and git('show', '-s', '--format=%P', head) == TREES['candidate'][0],
            'probe must be one commit directly on the reviewed candidate')
    require(not git('status', '--porcelain', '--untracked-files=all'), 'unclean diagnostic checkout')
    paths = ['.github/sqlite-count/count.cjs', '.github/sqlite-count/pair.py', '.github/workflows/ci.yml']
    delta = git('diff', '--no-renames', '--name-status', TREES['candidate'][0], head).splitlines()
    require(delta == [op + '\t' + path for op, path in zip('AAM', paths)], 'unexpected diagnostic delta')
    digest = hashlib.sha256()
    for path in paths:
        require(git('ls-tree', head, '--', path).startswith('100644 blob '), 'unexpected diagnostic mode')
        data = Path(path).read_bytes()
        if path.endswith('ci.yml'):
            # Mask only the embedded digest itself, so the job definition is also covered.
            field = b'REVIEWED_DELTA: ' + os.environ['REVIEWED_DELTA'].encode()
            require(data.count(field) == 1, 'missing diagnostic digest')
            data = data.replace(field, b'REVIEWED_DELTA: ' + b'0' * 64)
        digest.update(path.encode() + b'\0' + hashlib.sha256(data).digest())
    require(digest.hexdigest() == os.environ['REVIEWED_DELTA'], 'unreviewed diagnostic content')


def probe(pr, head):
    require(pr['state'] == 'open' and pr['draft'] is False and pr['auto_merge'] is None
            and pr['base']['repo']['full_name'] == pr['head']['repo']['full_name'] == REPO
            and pr['base']['ref'] == 'main' and pr['head']['ref'] == BRANCH and pr['head']['sha'] == head,
            'requires the open same-repository probe with auto-merge off')
    return any(label['name'] == 'probe' for label in pr['labels'])


def preflight():
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text())
    head = git('rev-parse', 'HEAD')
    probe(event['pull_request'], head)
    check_trees()
    check_delta(head)
    # gh may attach the label just after opening. Read public metadata, never a token or the PR body as code.
    number = int(event['number'])
    for attempt in range(2):
        if attempt:
            time.sleep(60)
        with urllib.request.urlopen(f'https://api.github.com/repos/{REPO}/pulls/{number}', timeout=10) as response:
            current = json.load(response)
        require(current['number'] == number, 'wrong probe number')
        if probe(current, head):
            return
    raise SystemExit('missing probe label')


def check_install():
    packages = json.loads(Path('node_modules/.package-lock.json').read_text())['packages']
    expected = {'hackamore': '7c8f36425e9921360a55eca4acd63d09a8e7f6d9', 'shepherd': '97594d39773df756bf30a4ec1334287434c016ea'}
    for name, commit in expected.items():
        require(packages['node_modules/@ouro.bot/' + name]['resolved'].endswith('#' + commit), 'dependency differs')


def run():
    require(sys.platform == 'linux' and os.getenv('RUNNER_ENVIRONMENT') == 'github-hosted'
            and os.getenv('GITHUB_EVENT_NAME') == 'pull_request'
            and os.getenv('GITHUB_REPOSITORY') == REPO, 'requires reviewed, isolated Ubuntu PR CI')
    if sys.argv[1:] == ['--preflight']:
        return preflight()
    require(sys.argv[1:] == [], 'unexpected arguments')
    node = sp.check_output(['node', '-p', 'process.versions.node'], text=True).strip()
    require((22, 18, 0) <= tuple(map(int, node.split('.'))) < (23,) and sys.version_info[:2] == (3, 12),
            'requires Node 22.18+ on 22.x and Python 3.12')
    check_trees()
    check_install()
    require(shutil.which('strace') and Path('/usr/bin/sqlite3').is_file(), 'need preinstalled strace and SQLite')
    require(sp.check_output(['/usr/bin/sqlite3', '-json', ':memory:', 'SELECT 1 AS n'], stderr=sp.DEVNULL).strip() == b'[{"n":1}]', 'SQLite lacks JSON')
    with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP']) as tmp:
        root = Path(tmp)
        for name in ('home', 'tmp', 'source'):
            (root/name).mkdir()
        _, calibration = measure(root, 'calibration', CALIBRATION, True)
        arms = []
        for label, (rev, tree) in TREES.items():
            dest = root/'source'
            archive = root/'source.tar'
            git('archive', '-o', str(archive), rev)
            sp.run(['tar', '-xf', str(archive), '-C', str(dest)], check=True, stderr=sp.DEVNULL)
            # The plugin test compares its bundle with git ls-files.
            git('init', '-q', cwd=dest)
            git('add', '-f', '.', cwd=dest)
            require(git('write-tree', cwd=dest) == tree, 'extracted tree differs from review')
            shutil.copytree('node_modules', dest/'node_modules', symlinks=True)
            arms.append(measure(root, label, ['bash', '-c', 'exec node --test test/*.test.mjs']))
            for name in ('source', 'home', 'tmp'):
                (root/name).rename(root/f'{label}-{name}')
                (root/name).mkdir()
        compare(arms[0][0], arms[1][0])
        print(json.dumps(dict(platform='ubuntu', node=node, python=sys.version.split()[0], trees=TREES,
                              calibration=calibration, results=[row for _, row in arms],
                              unchanged_outcomes=True, added_pass=1)))


if __name__ == '__main__':
    try:
        run()
    except (OSError, sp.SubprocessError, ValueError, KeyError) as error:
        raise SystemExit('measurement setup or execution failed: ' + type(error).__name__) from None
