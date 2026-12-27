// Draws the made-up screens with Chrome and the Mac's own fonts. Usage: screens.mjs <folder>. No real screen is ever read.
import fs from 'node:fs'; import { execFileSync } from 'node:child_process'
const out = process.argv[2]; fs.mkdirSync(out, { recursive: true })
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const bar = '<div class=bar><b>Safari</b><span>File</span><span>Edit</span><span>View</span><span>History</span><span>Bookmarks</span><span>Window</span><span>Help</span><i>Thu 24 Dec 15:11</i></div>'
const work = `${bar}<div class=win style="left:7%;top:9%;width:44%;height:62%"><h3>Garden plan</h3>${['Move the tomatoes to the south bed in April.', 'Order twelve bags of compost from the farm shop.', 'The green gate needs new hinges and a coat of paint.', 'Water the seedlings every second morning.', 'Ask the neighbours about their apple tree.'].map((t) => `<p>${t}</p>`).join('')}</div><div class=win style="left:56%;top:30%;width:38%;height:55%"><h3>Train times</h3><p>Northbound 08:12, platform 2</p><p>Northbound 08:42, platform 1</p><p>Southbound 09:05, platform 3</p></div>`
const alert = (title, body, buttons, at = 'left:50%;top:44%', extra = '') => `<div class=alert style="${at}"><div class=icon></div><h4>${title}</h4><p>${body}</p>${extra}<div class=row>${buttons.map((b) => `<button>${b}</button>`).join('')}</div></div>`
const network = (at) => alert('Allow “Housesitter” to find devices on local networks?', 'This will allow the app to discover, connect to, and collect data from devices on your networks.', ['Don’t Allow', 'Allow'], at)
const prompt = network('left:50.6%;top:45%') + network()
const S = {
  clear: work, prompt: work + prompt,
  keychain: work + alert('node wants to use your confidential information stored in “studio” in your keychain.', 'To allow this, enter the “login” keychain password.', ['Always Allow', 'Deny', 'Allow'], undefined, '<input>'),
  admin: work + alert('Installer is trying to install new software.', 'Enter your password to allow this.', ['Cancel', 'Install Software'], undefined, '<input value=Robin><input>'),
  note: `${work}<div class=note><b>App Background Activity</b><br>“Lantern” added items that can run in the background.</div>`,
  black: '<div style="position:fixed;inset:0;background:#000"></div>',
  account: '<div class=win style="left:28%;top:26%;width:44%;height:46%;background:#f6f6f6"><div style="position:absolute;left:12%;top:8%;font:600 26px system-ui">Create a Mac Account</div><div style="position:absolute;left:12%;top:34%">Full Name</div><div style="position:absolute;left:12%;top:42%">Account Name</div><div style="position:absolute;left:12%;top:50%">Password</div><button style="position:absolute;right:6%;bottom:5%">Continue</button></div>',
}
const css = `*{box-sizing:border-box}body{margin:0;height:100vh;overflow:hidden;font:13px system-ui;background:linear-gradient(160deg,#274a78,#9a6f8d 60%,#d8a27a);color:#222}
.bar{position:absolute;top:0;left:0;right:0;height:24px;background:#eee;padding:4px 14px}.bar span{margin-left:16px}.bar i{position:absolute;right:14px;font-style:normal}
.win{position:absolute;background:#fff;border-radius:10px;padding:14px 26px;box-shadow:0 10px 40px #0006}.alert{position:absolute;transform:translate(-50%,-50%);width:260px;background:#ececec;border-radius:14px;padding:18px 16px;text-align:center;box-shadow:0 12px 40px #0008,0 0 0 1px #0003}
.icon{width:56px;height:56px;border-radius:13px;background:#3a7bd5;margin:0 auto 12px}h4{font:600 13px system-ui;margin:0 0 8px}.alert p{font-size:11px;margin:0 0 12px}.row{display:flex;gap:8px}.row button{flex:1}button{font:13px system-ui;height:28px;border:0;border-radius:6px;background:#d5d5d8}input{width:100%;height:22px;margin-bottom:8px;border:1px solid #bbb;background:#fff}
.note{position:absolute;right:16px;top:40px;width:340px;background:#f2f2f2ee;border-radius:16px;padding:12px 16px;box-shadow:0 6px 24px #0005}`
const noise = '<svg style="position:fixed;inset:0;width:100%;height:100%"><filter id=n><feTurbulence type=fractalNoise baseFrequency=.55 numOctaves=4 /></filter><rect width=100% height=100% filter="url(#n)"/></svg>'
const shot = (name, body, w, h, scale = 1, blur = 0) => {
  const html = `${out}/${name}.html`, png = `${out}/${name}.png`
  fs.writeFileSync(html, `<!doctype html><meta charset=utf-8><style>${css}</style><body${blur ? ` style="filter:blur(${blur}px)"` : ''}>${body}`)
  for (let t = 0; !fs.existsSync(png); t++) try { execFileSync(CHROME, ['--headless=new', '--no-first-run', '--hide-scrollbars', `--user-data-dir=/tmp/see-chrome/${name}-${t}`, `--force-device-scale-factor=${scale}`, `--window-size=${w},${h}`, `--screenshot=${png}`, `file://${html}`], { stdio: 'ignore', timeout: 90000 }) } catch (e) { if (t === 4) throw e }
  execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', png, '--out', `${out}/${name}.jpg`], { stdio: 'ignore' }); fs.rmSync(png)
  console.log('drew', name, execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', `${out}/${name}.jpg`], { encoding: 'utf8' }).replace(/[^\d\n]/g, ' ').trim().split(/\s+/).slice(-2).join('x'), fs.statSync(`${out}/${name}.jpg`).size, 'bytes')
}
for (const k of Object.keys(S)) shot(k, S[k], 2560, 1440)
shot('blurred', S.prompt, 2560, 1440, 1, 5)
shot('prompt-1080', S.prompt, 1920, 1080); shot('clear-1080', S.clear, 1920, 1080)
shot('prompt-4k', S.prompt, 3840, 2160); shot('clear-4k', S.clear, 3840, 2160); shot('prompt-4k-large', S.prompt, 1920, 1080, 2)
shot('prompt-photo', noise + S.prompt, 2560, 1440); shot('clear-photo', noise + S.clear, 2560, 1440)

// The same prompt a pixel or two away: the KVM keeps every second pixel, so where the text falls decides how it reads.
for (const [i, [x, y]] of [[0, 0], [1, 0], [0, 1], [1, 1], [101, 60], [102, 61], [-203, 90], [-302, 31]].entries()) { const at = (dx) => `left:${1280 + x + dx}px;top:${640 + y + dx}px`; shot(`place-${i + 1}`, work + network(at(15)) + network(at(0)), 2560, 1440) }
shot('photo-4k', noise + S.prompt, 3840, 2160); shot('photo-4k-clear', noise + S.clear, 3840, 2160)
