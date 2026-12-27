"""Does sharing free real disk space, and leave every file as it was? Made-up repository and worktrees only."""
import fcntl, hashlib, json, os, shutil, struct, subprocess, sys, time
HOME = os.path.expanduser("~"); ON = sys.argv[1] == "on"; MIB = 1048576
REPO = f"{HOME}/code/made-up"; POOL = f"{HOME}/code/made-up-trees"
IDLE = ["a", "b", "c"]; ALL = IDLE + ["dirty", "late-writer", "in-use", "recent"]
BIG = [f"big/f{i}.bin" for i in range(8)]

def run(*a, **k): return subprocess.run(a, capture_output=True, text=True, **k)
OLD = {**os.environ, "GIT_AUTHOR_DATE": f"{int(time.time()) - 5*86400} +0000", "GIT_COMMITTER_DATE": f"{int(time.time()) - 5*86400} +0000"}
def git(d, *a, env=None):
    r = run("git", "-C", d, *a, env=env)
    if r.returncode: sys.exit(f"git {a}: {r.stderr}")
    return r.stdout
def free():
    os.sync(); s = os.statvfs("/System/Volumes/Data"); return s.f_bavail * s.f_frsize
def settle(label, n=6, gap=10):
    xs = []
    for _ in range(n): xs.append(free()); time.sleep(gap)
    print(f"FREE {label}: " + ", ".join(f"{x/MIB:.0f}" for x in xs) + " MiB", flush=True); return sorted(xs)[len(xs)//2]
def blocks(p):
    """The file's (device offset, length) runs, from the file system itself."""
    out = []; fd = os.open(p, os.O_RDONLY)
    try:
        size, off = os.fstat(fd).st_size, 0
        while off < size:
            r = fcntl.fcntl(fd, 65, struct.pack("=Iqq", 0, size - off, off))
            _, n, dev = struct.unpack("=Iqq", r)
            if n <= 0: break
            out.append((dev, min(n, size - off))); off += n
    finally: os.close(fd)
    return out
def cover(runs):
    """Distinct bytes on disk covered by these runs."""
    total, end = 0, -1
    for s, n in sorted(runs):
        total += max(0, s + n - max(s, end)); end = max(end, s + n)
    return total
def distinct(trees): return cover([x for t in trees for f in BIG for x in blocks((REPO if t == "main" else f"{POOL}/{t}") + "/" + f)])
def shot(t):
    """Everything a person could notice about each file, except its inode."""
    out = {}; root = f"{POOL}/{t}"
    for d, ds, fs in os.walk(root):
        ds.sort()
        for n in fs + ds:
            p = os.path.join(d, n); s = os.lstat(p); rel = os.path.relpath(p, root)
            body = os.readlink(p) if os.path.islink(p) else hashlib.sha256(open(p, "rb").read()).hexdigest() if os.path.isfile(p) else "dir"
            out[rel] = (body, oct(s.st_mode), s.st_mtime_ns)
    return out
def age(root, days=5):
    t = time.time() - days * 86400
    for d, _, fs in os.walk(root, topdown=False):
        for n in fs: os.utime(os.path.join(d, n), (t, t), follow_symlinks=False)
        os.utime(d, (t, t))

print("macOS", run("sw_vers", "-productVersion").stdout.strip(), "snapshots:", run("tmutil", "listlocalsnapshots", "/").stdout.strip())
os.makedirs(f"{REPO}/big"); git(REPO, "init", "-q", "-b", "main")
git(REPO, "config", "user.name", "Made Up"); git(REPO, "config", "user.email", "made-up@example.com")
for f in BIG: open(f"{REPO}/{f}", "wb").write(os.urandom(128 * MIB))
open(f"{REPO}/small.txt", "w").write("small\n" * 100)
open(f"{REPO}/tool.sh", "w").write("#!/bin/sh\n" + "# filler\n" * 5000); os.chmod(f"{REPO}/tool.sh", 0o755)
open(f"{REPO}/log.txt", "w").write("start\n" * 5000)
os.symlink("small.txt", f"{REPO}/link"); git(REPO, "add", "-A"); git(REPO, "commit", "-qm", "made up", env=OLD)
for t in ALL: git(REPO, "worktree", "add", "-q", "-b", t, f"{POOL}/{t}", env=None if t == "recent" else OLD)
with open(f"{POOL}/dirty/{BIG[0]}", "r+b") as f: f.write(b"unsaved edit")
for t in ALL: git(f"{POOL}/{t}", "status", "--porcelain")
for t in ALL:
    if t != "recent": age(f"{POOL}/{t}"); age(f"{REPO}/.git/worktrees/{t}")
sitter = subprocess.Popen(["sleep", "3000"], cwd=f"{POOL}/in-use")

conf = {"disk_prune": {"floor_gib": 1, **({"share_worktree_files": True} if ON else {})}}
os.makedirs(f"{HOME}/.config/housesitter", exist_ok=True)
json.dump(conf, open(f"{HOME}/.config/housesitter/config.json", "w")); print("config", json.dumps(conf))
before = {t: shot(t) for t in ALL}; inode = lambda t: {f: os.stat(f"{POOL}/{t}/{f}").st_ino for f in BIG}
inodes = {t: inode(t) for t in ALL}
print(f"BLOCKS before: a+b+c hold {distinct(IDLE)/MIB:.0f} MiB of distinct blocks; main and all seven {distinct(ALL + ['main'])/MIB:.0f}")

def prune(*extra):
    t = time.time(); r = run("housesitter", "restart-copilot", "--disk-prune", "--now", *extra)
    print(f"\n$ housesitter restart-copilot --disk-prune --now {' '.join(extra)}\nexit {r.returncode} in {time.time()-t:.0f}s\n{(r.stdout + r.stderr)[-6000:]}", flush=True); return r
r = prune("--dry-run")
if "stopped:" in r.stdout + r.stderr:
    print("!! the preview stopped; making the state folder and asking again")
    os.makedirs(f"{HOME}/Library/Caches/housesitter/restart-copilot", exist_ok=True); prune("--dry-run")
print("after the preview, all trees as they were:", {t: shot(t) for t in ALL} == before, "same inodes:", {t: inode(t) for t in ALL} == inodes)
cache = f"{HOME}/Library/Caches/housesitter/restart-copilot"
print("state folder exists after a preview on a fresh Mac:", os.path.isdir(cache))

settle("while the machine settles", 24); free0 = settle("before the pass", 12)
# A program that starts saving to a worktree once the pass has begun to swap files in it.
writer = subprocess.Popen([sys.executable, "-I", "-c", """
import os,sys,time
big,log,old=sys.argv[1],sys.argv[2],int(sys.argv[3]); end=time.time()+900; n=ref=0
while time.time()<end and os.stat(big).st_ino==old and not os.path.exists(log+'.stop'): time.sleep(0.002)
go=time.time()+20
while os.stat(big).st_ino!=old and time.time()<go:
    try:
        with open(log,'a') as f: f.write('line %d\\n'%n)
        n+=1
    except PermissionError: ref+=1
    time.sleep(0.002)
print(n,ref)""", f"{POOL}/late-writer/{BIG[0]}", f"{POOL}/late-writer/log.txt", str(inodes["late-writer"][BIG[0]])], stdout=subprocess.PIPE, text=True)
prune("--why", "trying the release on a throwaway machine")
stop = f"{POOL}/late-writer/log.txt.stop"; open(stop, "w").close(); wrote = writer.communicate()[0].split(); os.rename(stop, f"{HOME}/stop-marker")

free1 = settle("after the pass", 18)
print(f"\nRESULT free space changed by {(free1-free0)/MIB:+.0f} MiB")
print(f"BLOCKS after: a+b+c hold {distinct(IDLE)/MIB:.0f} MiB of distinct blocks; main and all seven {distinct(ALL + ['main'])/MIB:.0f}")
for t in ALL:
    now = shot(t); diff = [k for k in sorted(set(now) | set(before[t])) if now.get(k) != before[t].get(k)]
    swapped = sum(inode(t)[f] != inodes[t][f] for f in BIG)
    print(f"  {t}: {swapped}/8 big files swapped; changed names, contents, modes or dates: {diff or 'none'}; git status: {git(f'{POOL}/{t}', 'status', '--porcelain').split() or 'clean'}")
lines = [l for l in open(f"{POOL}/late-writer/log.txt").read().split("\n") if l.startswith("line ")]
print("late writer (saved, refused):", wrote, "lines in the file:", len(lines), "in order:", lines == [f"line {i}" for i in range(len(lines))])
logs = [p for p in run("find", cache, HOME + "/Library/Logs/housesitter", "-name", "disk-prune-passes.jsonl").stdout.split()]
for p in logs:
    for l in open(p).read().splitlines(): print("LOG sharedFiles", json.dumps(json.loads(l).get("sharedFiles")))

print("\nEdit 1 MiB of one file in a: b and c must keep theirs")
f = f"{POOL}/a/{BIG[1]}"; new = os.urandom(MIB)
with open(f, "r+b") as h: h.write(new)
same = all(hashlib.sha256(open(f"{POOL}/{t}/{BIG[1]}", "rb").read()).hexdigest() == before[t][BIG[1]][0] for t in ("b", "c"))
print("a has the edit:", open(f, "rb").read(MIB) == new, "| b and c unchanged:", same, f"| a+b+c now {distinct(IDLE)/MIB:.0f} MiB")
prune("--why", "a second pass")
print("after a second pass b and c unchanged:", all(shot(t) == {**before[t]} for t in ("b", "c")), "a keeps the edit:", open(f, "rb").read(MIB) == new)
sitter.terminate()
