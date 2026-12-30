import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const runtime = process.env.PLAYWRIGHT_MODULE || path.join(
  process.env.HOME, '.cache', 'ouro-check', process.env.OURO_TAG, 'node_modules', 'playwright', 'index.mjs',
);
const { [process.env.FAILOVER_BROWSER || 'chromium']: browserType } = await import(pathToFileURL(runtime));
const evidence = process.env.FAILOVER_EVIDENCE;
if (evidence) fs.mkdirSync(evidence, { recursive: true });
const origins = Object.fromEntries(['studio', 'mini'].map((name) => [name, `https://${name}.example.ts.net:8443`]));

async function capture(page, label) {
  if (process.env.OURO_FEEL_PROBE) {
    const report = await page.evaluate(() => ({
      layout: window.handoffLayout.stop(),
      feel: window.ouroFeel.stop(true),
    }));
    if (evidence) fs.writeFileSync(path.join(evidence, `${label}-feel.json`), JSON.stringify(report, null, 2));
    assert.equal(report.feel.measures.opaqueScrollShelf, 0, JSON.stringify(report.feel.evidence.opaqueScrollShelf));
    assert.ok(report.layout.measures.textOverSkeleton === 0 || report.layout.unmeasured?.textOverSkeleton,
      JSON.stringify(report.layout));
  }
  if (evidence) await page.screenshot({ path: path.join(evidence, `${label}.png`), fullPage: true });
}

async function fixture(t) {
  const servers = {};
  for (const name of Object.keys(origins)) {
    const child = spawn(process.env.PYTHON || 'python3', ['-B', 'test/fixtures/failover-page.py', name], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(async () => {
      if (child.exitCode === null) {
        const exited = once(child, 'exit');
        try {
          await fetch(`${servers[name]}/sample/stop`);
          await exited;
        } finally {
          if (child.exitCode === null) child.kill();
        }
      }
    });
    servers[name] = String((await once(child.stdout, 'data'))[0]).trim();
  }
  const sample = async (name, action) => (await fetch(`${servers[name]}/sample/${action}`)).json();
  const browser = await browserType.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE && { executablePath: process.env.BROWSER_EXECUTABLE }) });
  t.after(() => browser.close());
  const open = async (viewport = { width: 390, height: 844 }, options = {}) => {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
    t.after(() => context.close());
    if (process.env.OURO_FEEL_PROBE) {
      await context.addInitScript({
        content: fs.readFileSync(process.env.OURO_FEEL_PROBE, 'utf8') + `
          window.handoffLayout = window.ouroFeel.layoutStability();
          addEventListener('DOMContentLoaded', () => window.ouroFeel.watch({
            case: 'browser-handoff', scroller: '#talk .ouro-messages', rows: '.ouro-message, .ouro-message-note'
          }), { once: true });
        `,
      });
    }
    const requests = [];
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const name = Object.keys(origins).find((key) => origins[key] === url.origin);
      assert.ok(name, `No external service is allowed: ${url}`);
      if (url.pathname === '/api/talk') requests.push({ name, method: request.method(), body: request.postData() });
      if (options.blockOther && name === 'mini' && request.headers().origin === origins.studio) return route.abort();
      if (options.refuseChat && name === 'mini' && url.pathname === '/api/talk' && request.headers().origin === origins.studio) {
        return route.fulfill({ status: 403, headers: { 'access-control-allow-origin': origins.studio }, json: { error: 'Cross-KVM chat refused' } });
      }
      const response = await route.fetch({
        url: servers[name] + url.pathname + url.search,
        headers: {
          ...request.headers(), 'x-forwarded-host': url.host,
          'tailscale-user-login': options.refuseOther && name === 'mini' ? 'guest@example.com' : 'owner@example.com',
          'x-forwarded-for': 'phone',
        },
      });
      if (options.loseAcceptance && request.method() === 'POST' && url.pathname === '/api/talk') {
        await sample(name, 'up/false');
        return route.abort();
      }
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    await page.goto(origins.studio + '/#talk');
    await page.getByRole('heading', { name: 'Housesitter', exact: true }).waitFor();
    return { page, context, requests };
  };
  return { sample, open };
}

test('original failure: an unavailable local agent leaves a cold visitor without a page handoff', {
  skip: !process.env.FAILOVER_BASELINE_SOURCE,
}, async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  const { page, requests } = await open({ width: 320, height: 568 });
  await page.getByText("It isn't answering.", { exact: false }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#said a').count(), 0);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
  await capture(page, '320-original-failure');
});

test('a cold visitor follows one verified page link, sends once and gets one answer, phone first', async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  let answered = 0;
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const { page, context, requests } = await open(viewport);
    const link = page.getByRole('link', { name: 'Open the other page' });
    await link.waitFor();
    assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
    assert.equal(await page.locator('#said a').count(), 1);
    await page.getByRole('textbox', { name: 'Message Housesitter' }).fill('A draft left here');
    assert.match(await page.locator('#said').innerText(), /Messages and drafts stay on this page/);
    const bounds = await link.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
    await capture(page, `${viewport.width}-handoff`);
    await link.click();
    await page.waitForURL(origins.mini + '/#talk');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await page.waitForFunction(() => !document.querySelector('#write button').disabled);
    assert.equal(await page.getByRole('textbox', { name: 'Message Housesitter' }).inputValue(), '');
    await page.getByRole('textbox', { name: 'Message Housesitter' }).fill(`Are the synthetic Macs well at ${viewport.width}?`);
    await send.click();
    await page.waitForFunction((count) => [...document.querySelectorAll('#said .ouro-message:not([data-from="me"])')]
      .filter((node) => node.textContent.includes('Synthetic answer: the Macs are well.')).length === count, ++answered);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
    assert.equal(requests.find((r) => r.method === 'POST').name, 'mini');
    assert.equal(requests.filter((r) => r.name === 'studio' && r.method === 'POST').length, 0);
    await capture(page, `${viewport.width}-answer`);
    await page.goto(origins.studio + '/#talk');
    await link.waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Message Housesitter' }).inputValue(), 'A draft left here');
    await context.close();
  }
  assert.equal((await sample('studio', 'state')).posts.length, 0);
  const other = await sample('mini', 'state');
  assert.equal(other.events.filter((e) => e.type === 'assistant_delivery').length, 3);
});

test('healthy sending is unchanged; uncertain acceptance never offers a handoff or replays', async (t) => {
  const { sample, open } = await fixture(t);
  const { page, requests } = await open(undefined, { loseAcceptance: true });
  await page.waitForFunction(() => !document.querySelector('#write button').disabled);
  await page.getByRole('textbox', { name: 'Message Housesitter' }).fill('One synthetic question');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Checking whether this was sent.', { exact: false }).waitFor();
  await page.waitForTimeout(1800);
  assert.equal(await page.locator('#said a').count(), 0);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
  assert.equal((await sample('mini', 'state')).posts.length, 0);
  await sample('studio', 'up/true');
  await page.getByText('Synthetic answer: the Macs are well.', { exact: false }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#write button').disabled);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
  assert.equal((await sample('studio', 'state')).events.filter((e) => e.type === 'assistant_delivery').length, 1);
});

test('unverified, unrelated and non-owner pages are not offered; the original recovers with its draft', async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  for (const options of [{ refuseOther: true }, { blockOther: true }, {}]) {
    if (!Object.keys(options).length) await sample('mini', 'identity/off');
    const { page, context } = await open(undefined, options);
    await page.getByText("It isn't answering.", { exact: false }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('#said a').count(), 0);
    await page.getByRole('textbox', { name: 'Message Housesitter' }).fill('Keep this draft');
    await sample('studio', 'up/true');
    await page.waitForFunction(() => !document.querySelector('#write button').disabled, null, { timeout: 12000 });
    assert.equal(await page.getByRole('textbox', { name: 'Message Housesitter' }).inputValue(), 'Keep this draft');
    assert.equal(await page.locator('#said a').count(), 0);
    await context.close();
    await sample('studio', 'up/false');
  }
});

test('the verified link stays focused during retries and fits even when the destination name is unbroken', async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  await sample('mini', 'long-name/true');
  for (const width of [320, 390]) {
    const { page, context } = await open({ width, height: 844 });
    const link = page.getByRole('link', { name: 'Open the other page' });
    await link.waitFor();
    await link.focus();
    await page.waitForTimeout(9000);
    assert.ok(await link.evaluate((node) => node === document.activeElement));
    const bounds = await link.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    if (evidence) await page.screenshot({ path: path.join(evidence, `${width}-focused-handoff.png`), fullPage: true });
    await sample('mini', 'up/false');
    await link.waitFor({ state: 'detached', timeout: 12000 });
    await sample('mini', 'up/true');
    await context.close();
  }
});

test('known active work and permission requests never move to another page during an outage', async (t) => {
  const { sample, open } = await fixture(t);
  for (const mode of ['working', 'permission', 'waiting']) {
    await sample('studio', 'up/true');
    const { page, context, requests } = await open();
    await page.waitForFunction(() => !document.querySelector('#write button').disabled);
    await page.route('**/api/talk', async (route) => {
      if (route.request().method() !== 'GET' || new URL(route.request().url()).origin !== origins.studio) return route.fallback();
      return route.fulfill({ json: {
        said: mode === 'waiting' ? [{ id: 'synthetic-waiting', from: 'me', text: 'Synthetic queued question', state: 'waiting' }] : [],
        working: mode === 'working',
        asks: mode === 'permission' ? [{ id: 'synthetic-permission', text: 'Check the synthetic Mac' }] : [],
      } });
    });
    await page.waitForTimeout(8500);
    if (mode === 'working') await page.getByText('Housesitter is working on it', { exact: false }).waitFor();
    if (mode === 'permission') await page.getByRole('button', { name: 'Allow once', exact: true }).waitFor();
    if (mode === 'waiting') await page.getByText('Not read yet', { exact: true }).waitFor();
    await page.unroute('**/api/talk');
    await sample('studio', 'up/false');
    await page.getByText("It isn't answering.", { exact: false }).waitFor({ timeout: 12000 });
    assert.equal(await page.locator('#said a').count(), 0);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
    assert.equal((await sample('mini', 'state')).posts.length, 0);
    if (mode === 'permission') assert.equal(await page.getByRole('button', { name: 'Allow once', exact: true }).isDisabled(), true);
    await context.close();
  }
});

test('checking another page leaves its unread-answer notification intact', async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  const { page, requests } = await open({ width: 320, height: 568 });
  await page.getByRole('link', { name: 'Open the other page' }).waitFor();
  assert.equal((await sample('mini', 'state')).read, 0);
  assert.equal((await sample('mini', 'notify')).notifications.length, 1);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
});

test('a same-origin destination answers once even when cross-origin chat is refused', async (t) => {
  const { sample, open } = await fixture(t);
  await sample('studio', 'up/false');
  let answered = 0;
  for (const width of [320, 390]) {
    const { page, context, requests } = await open({ width, height: 844 }, { refuseChat: true });
    const link = page.getByRole('link', { name: 'Open the other page' });
    await link.waitFor();
    assert.match(await page.locator('#said').innerText(), /another KVM page you can try/);
    assert.doesNotMatch(await page.locator('#said').innerText(), /answers on another/);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
    await capture(page, `${width}-cross-origin-refused`);
    await link.click();
    await page.waitForURL(origins.mini + '/#talk');
    await page.waitForFunction(() => !document.querySelector('#write button').disabled);
    await page.getByRole('textbox', { name: 'Message Housesitter' }).fill(`One same-origin synthetic question at ${width}`);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction((count) => [...document.querySelectorAll('#said .ouro-message:not([data-from="me"])')]
      .filter((node) => node.textContent.includes('Synthetic answer: the Macs are well.')).length === count, ++answered);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
    assert.equal(requests.find((r) => r.method === 'POST').name, 'mini');
    await capture(page, `${width}-same-origin-answer`);
    await context.close();
  }
  assert.equal((await sample('studio', 'state')).posts.length, 0);
  assert.equal((await sample('mini', 'state')).events.filter((e) => e.type === 'assistant_delivery').length, 2);
});
