// device/ouro-agent/boot-start.sh keeps the KVM's storage from filling. Only that part runs here, with a pretend volume.
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = fs.readFileSync(new URL('../device/ouro-agent/boot-start.sh', import.meta.url), 'utf8').split('/etc/init.d/S99housesitter status')[0];
const MB = 1024 * 1024;

// `free` MB are free before anything is cleared; what is cleared comes back.
function run(files, free) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-userdata-'));
  const ouro = path.join(data, 'ouro');
  fs.mkdirSync(path.join(ouro, 'samples'), { recursive: true });
  let total = 0;
  for (const [f, mb] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ouro, f)), { recursive: true });
    fs.writeFileSync(path.join(ouro, f), Buffer.alloc(mb * MB, 'x'));
    total += mb;
  }
  const bin = path.join(data, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'df'), `#!/bin/sh\necho head\necho "fs 0 0 $(( ${(free + total) * 1024} - $(find '${ouro}' -type f -exec du -k {} \\; | awk '{n+=$1} END{print n+0}') )) 0% x"\n`, { mode: 0o755 });
  const r = spawnSync('sh', ['-c', SCRIPT], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOUSESITTER_DATA: data } });
  assert.equal(r.status, 0, r.stderr);
  const sizes = Object.fromEntries(Object.keys(files).map((f) => [f, fs.existsSync(path.join(ouro, f)) ? fs.statSync(path.join(ouro, f)).size / MB : null]));
  fs.rmSync(data, { recursive: true, force: true });
  return sizes;
}

const LOGS = 'home/AgentBundles/Housesitter.ouro/state/daemon/logs';
const files = {
  'home/.ouro-cli/daemon/logs/daemon.ndjson': 20, [`${LOGS}/ouro-bot.ndjson`]: 18, [`${LOGS}/ouro-bot.1.ndjson.gz`]: 30,
  'housesitter/watch.log': 3, 'housesitter/sitter.log': 6, 'home/AgentBundles/Housesitter.ouro/state/sessions/a.archive.ndjson': 40, 'home/AgentBundles/Housesitter.ouro/state/sessions/dialog.json': 32,
};

test('a nearly full KVM clears its largest logs, none of them over 32 MB, and keeps the sitter\'s and watcher\'s logs and session history', () => {
  assert.deepEqual(Object.values(run(files, 50)), [0, 0, null, 3, 6, 40, 32]);
});

test('it stops once enough is free, and does nothing while there is room', () => {
  assert.deepEqual(Object.values(run({ ...files, 'samples/top.log': 60 }, 60)), [20, 18, null, 3, 6, 40, 32, 0]);
  assert.deepEqual(run(files, 70), files);
});

test('the watcher\'s log over 4 MB becomes its one older copy, however much is free', () => {
  assert.deepEqual(Object.values(run({ 'housesitter/watch.log': 5, 'housesitter/watch.log.1': 1 }, 500)), [0, 5]);
});

test('once a day, compile cache nothing has read for 20 days goes', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-userdata-'));
  const cache = path.join(data, 'ouro/home/.ouro-cli/cache/node-compile/v22');
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(path.join(data, 'ouro/samples'), { recursive: true });
  const put = (name, days) => { const at = new Date(Date.now() - days * 86400000); fs.writeFileSync(path.join(cache, name), 'x'); fs.utimesSync(path.join(cache, name), at, at); };
  const pass = () => { assert.equal(spawnSync('sh', ['-c', SCRIPT], { env: { ...process.env, HOUSESITTER_DATA: data } }).status, 0); return fs.readdirSync(cache).sort(); };
  put('stale', 30); put('used', 2);
  assert.deepEqual(pass(), ['used']);
  put('stale', 30);
  assert.deepEqual(pass(), ['stale', 'used'], 'not again the same day');
  fs.utimesSync(path.join(data, 'ouro/samples/compile-cache-cleaned'), new Date(0), new Date(0));
  assert.deepEqual(pass(), ['used']);
  fs.rmSync(data, { recursive: true, force: true });
});

// Dropping the page cache makes every program read its code again. One that merged nothing, minute after minute, helped stall a KVM.
test('the page cache is dropped only for fragmented memory, with memory to spare, and not again soon after it helped nothing', () => {
  const part = fs.readFileSync(new URL('../device/ouro-agent/boot-start.sh', import.meta.url), 'utf8').match(/^FRAG_MIN=[\s\S]*?(?=^M=)/m)[0];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-proc-')), at = (f) => path.join(dir, f);
  fs.mkdirSync(at('sys/vm'), { recursive: true });
  const free = (n) => `Node 0, zone   Normal   900   800   700   600   ${n}   0   0   0   0   0   0\n`;
  // Whether it drops, with `before` large blocks free, `after` once dropped, and `mb` available.
  const drops = (before, after, mb) => {
    fs.writeFileSync(at('buddyinfo'), free(before));
    fs.writeFileSync(at('meminfo'), `MemTotal: 1011524 kB\nMemAvailable: ${mb * 1000} kB\n`);
    fs.writeFileSync(at('sys/vm/drop_caches'), '');
    fs.writeFileSync(at('sync'), `#!/bin/sh\necho '${free(after).trim()}' > '${at('buddyinfo')}'\n`, { mode: 0o755 });
    const r = spawnSync('sh', ['-c', `LOG='${at('log')}'\n${part}`], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOUSESITTER_PROC: dir, HOUSESITTER_RUN: dir } });
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(at('sys/vm/drop_caches'), 'utf8') === '1\n';
  };
  assert.equal(drops(300, 300, 500), false, 'not fragmented');
  assert.equal(drops(20, 180, 280), false, 'too little memory left');
  assert.equal(drops(20, 180, 500), true);
  assert.equal(drops(20, 21, 500), true, 'the last one helped');
  assert.equal(drops(20, 180, 500), false, 'the last one merged nothing');
  const old = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(at('housesitter-cache-drop-no-help'), old, old);
  assert.equal(drops(20, 180, 500), true, 'ten minutes on');
  fs.rmSync(dir, { recursive: true, force: true });
});
