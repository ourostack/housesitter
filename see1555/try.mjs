// Runs the installed housesitter against a pretend KVM, a pretend sitter and a pretend GitHub, all on this machine. The CLI is unchanged.
// Usage: try.mjs <drawn screens> <installed package folder>
import fs from 'node:fs'; import http from 'node:http'; import https from 'node:https'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
const [screens, pkg] = process.argv.slice(2), W = '/tmp/see', KEY = 'fake-admin-pw'
if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('only on a GitHub machine')
const dims = (f) => execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', f], { encoding: 'utf8' }).match(/\d+$/gm).join('x')
const st = { screen: 'clear', cap: 0, old: false, name: '', log: [] }, small = new Map()
const picture = (width) => { // what the KVM's own sitter makes: at most as wide as asked and as its cap, by its own shrinking code
  const k = `${st.screen}-${Math.min(width, st.cap || 1e9)}`
  if (!small.has(k)) { const o = `${W}/${k}.jpg`; execFileSync('python3', ['see1555/comet.py', `${screens}/${st.screen}.jpg`, String(Math.min(width, st.cap || 1e9)), o]); small.set(k, fs.readFileSync(o)) }
  return small.get(k)
}
const real = () => { const [width, height] = dims(`${screens}/${st.screen}.jpg`).split('x').map(Number); return { width, height } }
function sitter(op, args = {}) {
  st.log.push(`${op}${args.width ? ` ${args.width}` : ''}`)
  if (op === 'status') return { ok: true, result: { name: st.name, state: 'up', at: Date.now(), secrets: { mac: true }, setup: { mac: st.name } } }
  if (op === 'observe_screen' && st.old) return { ok: false, code: 'action-unavailable', result: 'unknown op observe_screen' }
  if (op === 'observe_screen' || op === 'screenshot') {
    const jpg = picture(Math.max(320, Math.min(Number(args.width ?? 1280), 3840))), file = `${st.name}.screen.jpg.b64`
    return { ok: true, result: { bytes: jpg.length, file, real: real(), frame: `f2.${Date.now()}.${'A'.repeat(43)}.live.tag` }, files: { [file]: jpg.toString('base64') } }
  }
  return { ok: true, result: 'done' }
}
// ---- the sitter over SSH: this machine's own sshd hands each command here
http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d }).on('end', () => { const m = /sitter\.py do (\w+)(?: '(.*)')?$/s.exec(b.trim()); if (!m) { st.log.push(`ssh ${b.slice(0, 80)}`); return r.end('') } r.end(`${JSON.stringify(sitter(m[1], m[2] ? JSON.parse(m[2]) : {}))}\n`) }) }).listen(9000, '127.0.0.1')
// ---- GitHub's gists, which cut a file off after its first megabyte
const tls = { key: fs.readFileSync(`${W}/key.pem`), cert: fs.readFileSync(`${W}/cert.pem`) }, gists = { out: {}, in: {} }, MB = 1 << 20
https.createServer(tls, (q, r) => {
  let b = ''; q.on('data', (d) => { b += d }).on('end', () => {
    const u = new URL(q.url, 'https://x'), id = u.pathname.split('/')[2]
    if (u.pathname.startsWith('/raw/')) { st.log.push('raw file'); return r.end(gists[id]?.[decodeURIComponent(u.pathname.split('/')[3])]?.at(-1) ?? '') }
    if (!gists[id]) { r.statusCode = 404; return r.end('{}') }
    if (q.method === 'PATCH') {
      for (const [k, v] of Object.entries(JSON.parse(b).files)) {
        gists[id][k] = [v.content]
        if (id === 'in' && k.endsWith('.cmd.json')) { const c = JSON.parse(v.content), { files = {}, ...a } = sitter(c.op, c.args); gists.out[`${st.name}.reply.json`] = [JSON.stringify({ v: 1, re: c.id, ...a })]; for (const [f, x] of Object.entries(files)) gists.out[f] = [x] }
      }
    }
    r.setHeader('etag', `"${crypto.randomUUID()}"`); r.setHeader('content-type', 'application/json')
    r.end(JSON.stringify({ id, files: Object.fromEntries(Object.entries(gists[id]).map(([k, [v]]) => [k, { filename: k, size: v.length, truncated: v.length > MB, raw_url: `https://gist.githubusercontent.com/raw/${id}/${k}`, content: v.slice(0, MB) }])) }))
  })
}).listen(443, '0.0.0.0')
// ---- kvmd: on 8443 like a GL-RM1PE at 2560x1440, which answers a snapshot with raw H.264; on 8444 with a JPEG
const kvmd = (jpeg) => https.createServer(tls, (q, r) => {
  const p = new URL(q.url, 'https://x').pathname, ok = (result) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, result })) }; q.resume()
  if (p === '/api/info') return ok({ hw: { platform: { model: 'pretend' } }, system: { kvmd: { version: '4' } } })
  if (p === '/api/hid') return ok({ keyboard: { online: true }, mouse: { online: true } })
  if (p === '/api/streamer') return ok({ streamer: { source: { online: true, resolution: real() } } })
  if (p === '/api/streamer/snapshot') { st.log.push('snapshot'); return r.end(jpeg ? fs.readFileSync(`${screens}/${st.screen}.jpg`) : Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x33])) }
  if (p === '/api/auth/login') { r.setHeader('set-cookie', 'auth_token=x'); return ok({}) }
  st.log.push(`404 ${p}`); r.statusCode = 404; r.end('{}')
})
kvmd(false).listen(8443, '127.0.0.1'); kvmd(true).listen(8444, '127.0.0.1')
// ---- the owner's config: one Mac for each way a picture reaches the CLI
const pin = crypto.createHash('sha256').update(new crypto.X509Certificate(tls.cert).raw).digest('hex').toUpperCase().match(/.{2}/g).join(':')
const kvm = (port) => ({ endpoints: [{ label: 'pretend', url: `https://127.0.0.1:${port}` }], tls_sha256: pin, admin_password: 'env:KVM_PW', ssh_key: `${W}/id` })
fs.writeFileSync(`${W}/config.json`, JSON.stringify({ macs: { gist: { outbox: { gist: 'out', inbox: 'in', token: 'env:FAKE_TOKEN' } }, kvm: { kvm: kvm(8443) }, direct: { kvm: kvm(8444) } } }))
const env = { ...process.env, HOUSESITTER_CONFIG: `${W}/config.json`, HOUSESITTER_ACTION_LOG: `${W}/actions.jsonl`, HOUSESITTER_ACTOR: 'see', KVM_PW: KEY, FAKE_TOKEN: 'fake', NODE_EXTRA_CA_CERTS: `${W}/cert.pem`, NO_COLOR: '1' }
const run = (args) => new Promise((done) => { const c = spawn('housesitter', args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); let o = '', e = ''; c.stdout.on('data', (d) => { o += d }); c.stderr.on('data', (d) => { e += d }); const t = setTimeout(() => c.kill('SIGKILL'), 400000); c.on('close', (code) => { clearTimeout(t); done({ code, o, e }) }) })
const version = JSON.parse(fs.readFileSync(`${pkg}/package.json`)).version, all = []
async function one(cmd, name, screen, more = {}) {
  Object.assign(st, { screen, cap: 0, old: false, name, log: [] }, more); gists.out = {}; gists.in = {}
  const r = await run([cmd, name, '--json', ...(cmd === 'set-up' ? ['--why', 'a test on a pretend KVM'] : [])]); let j = null; try { j = JSON.parse(r.o) } catch { try { j = JSON.parse(r.o.trim().split('\n').at(-1)) } catch { /* said below */ } }
  const file = j?.file && fs.existsSync(j.file) ? j.file : null, asked = [...new Set(st.log)].join(', ')
  const said = cmd === 'screen-clear' ? (j ? `${j.clear === true ? 'CLEAR' : j.clear === false ? 'NOT CLEAR' : 'UNKNOWN'} | ${(j.reasons ?? []).join('; ')} | ${(j.dialogs ?? []).map((d) => d.text).join(' / ')}` : '') : (j ? `${j.ok ? 'AT A DESKTOP' : 'STOPPED'} | ${j.at ?? ''} | ${j.why ?? ''}` : '')
  const row = { version, cmd, name, screen, ...more, mac: Object.values(real()).join('x'), asked, got: file ? dims(file) : 'no picture', code: r.code, said: said || `no answer: ${(r.e || r.o).trim().slice(0, 300)}`, full: j, err: r.e.slice(0, 2000) }; all.push(row)
  console.log(`RESULT ${version} | ${cmd} ${name} | ${screen}${more.cap ? ` cut to ${more.cap}` : ''}${more.old ? ' old sitter' : ''} | Mac ${row.mac} | asked: ${asked} | got ${row.got} | exit ${r.code} | ${row.said.slice(0, 420)}`)
  fs.writeFileSync(`${W}/out/results.json`, JSON.stringify(all, null, 1))
}
fs.mkdirSync(`${W}/out`, { recursive: true })
const sc = (...a) => one('screen-clear', ...a), su = (...a) => one('set-up', ...a)
for (let i = 0; i < 3; i++) await sc('gist', 'prompt')
for (let i = 0; i < 3; i++) await sc('kvm', 'prompt')
await sc('direct', 'prompt')
for (const s of ['keychain', 'admin', 'note', 'clear', 'black', 'blurred', 'prompt-1080', 'clear-1080', 'prompt-4k', 'clear-4k', 'prompt-4k-large']) { await sc('gist', s); await sc('kvm', s) }
for (const n of ['gist', 'kvm']) { await sc(n, 'prompt', { cap: 1280 }); await sc(n, 'clear', { cap: 1280 }); await sc(n, 'prompt', { old: true }) }
for (let i = 1; i <= 8; i++) { await sc('gist', `place-${i}`); await sc('kvm', `place-${i}`) }
for (let i = 0; i < 2; i++) for (const p of ['place-5', 'place-7']) { await sc('gist', p); await sc('kvm', p) }
for (const p of ['place-5', 'place-7']) await sc('direct', p)
for (const s of ['photo-4k', 'photo-4k-clear']) { await sc('gist', s); await sc('kvm', s) }
await sc('gist', 'prompt-photo'); await sc('kvm', 'prompt-photo'); await sc('gist', 'clear-photo'); await sc('kvm', 'clear-photo')
await su('kvm', 'clear'); await su('kvm', 'prompt'); await su('kvm', 'account'); await su('kvm', 'clear', { cap: 1280 }); await su('kvm', 'prompt', { cap: 1280 }); await su('kvm', 'account', { cap: 1280 }); await su('kvm', 'blurred'); await su('kvm', 'black')
process.exit(0)
