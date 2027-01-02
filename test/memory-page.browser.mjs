import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const runtime = path.join(os.homedir(), '.cache', 'ouro-check', process.env.OURO_TAG, 'node_modules', 'playwright', 'index.mjs');
const { chromium } = await import(pathToFileURL(runtime));
const origin = 'http://127.0.0.1:4188';
const evidence = process.env.MEMORY_EVIDENCE;
fs.mkdirSync(evidence, { recursive: true });

test('phone-first real Mac page agrees with the synthetic notice, including unavailable, closed and filling states', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1280, height: 900 }]) {
      for (const colorScheme of ['light', 'dark']) {
        for (const mode of ['open', 'unavailable', 'closed', 'table', 'system', 'system-history', 'system-normal']) {
          const context = await browser.newContext({ viewport, colorScheme, reducedMotion: 'reduce', serviceWorkers: 'block' });
          try {
            const refused = [];
            await context.route('**/*', (route) => {
              const request = route.request();
              if (new URL(request.url()).origin !== origin || request.method() !== 'GET' || /\/api\/(do|screen|hands)/.test(request.url())) {
                refused.push(request.url());
                return route.abort();
              }
              return route.continue();
            });
            const fixture = await (await context.request.get(`${origin}/sample/${mode}`)).json();
            const page = await context.newPage();
            await page.goto(origin);
            const about = page.getByRole('region', { name: 'Studio' });
            await about.waitFor({ state: 'visible' });
            const text = await about.innerText();
            assert.ok(fixture.record.problems.every((line) => text.includes(line[0].toUpperCase() + line.slice(1))), text);
            if (mode === 'open') {
              assert.match(text, /Most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
              assert.match(fixture.notice, /Most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
            } else if (mode === 'unavailable') {
              assert.match(text, /Per-program memory usage could not be read/);
              assert.match(fixture.notice, /Most memory now: unavailable/);
            } else if (mode === 'table') {
              assert.match(text, /Its compressed memory is 82% full \(at \d\d:\d\d\); when it is full, macOS stops programs and the Mac can restart/);
              assert.match(text, /Most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
              assert.match(fixture.notice, /table of compressed memory was 82% full \(820 of 1000 segments\)[\s\S]*Most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
            } else if (mode === 'system' || mode === 'system-history') {
              assert.match(text, /Fseventsd \(PID 42\) held 8\.2 GB \(6\.3 GB of it compressed\)/);
              assert.match(fixture.notice, /fseventsd \(PID 42\) held 8\.2 GB \(6\.3 GB of it compressed\)/);
              assert.match(text, /earlier size and onset unknown/);
              assert.match(text, /Restart safety is untested; this report takes no action/);
              if (mode === 'system-history') assert.match(text, /3 samples at or above 1\.0 GB since /);
              assert.doesNotMatch(text, /unknown\.\./);
              assert.doesNotMatch(text + fixture.notice, /14\.5 GB|fseventsd caused|memory box/);
            } else {
              assert.doesNotMatch(text, /Most memory now|is open|could not be read/);
              if (mode === 'system-normal') {
                assert.doesNotMatch(text, /Fseventsd/);
                assert.equal(fixture.notice, undefined);
              }
            }
            if (mode !== 'table' && !mode.startsWith('system')) assert.match(fixture.notice, /same group total can appear beside several apps/);
            assert.doesNotMatch(text + (fixture.notice ?? ''), /44\.4|undefined|NaN|\[object Object\]/);
            const stem = `${viewport.width}-${colorScheme}-${mode}`;
            fs.writeFileSync(path.join(evidence, `${stem}.json`), JSON.stringify({ fixture, visible: text }, null, 2));
            for (const zoom of [100, 200]) {
              await page.evaluate((percent) => { document.documentElement.style.fontSize = `${percent}%`; }, zoom);
              const layout = await about.evaluate((node) => {
                const bounds = node.getBoundingClientRect();
                return { width: node.clientWidth, content: node.scrollWidth, left: bounds.left, right: bounds.right, screen: innerWidth };
              });
              assert.ok(layout.content <= layout.width + 1 && layout.left >= 0 && layout.right <= layout.screen + 1, JSON.stringify(layout));
              await page.keyboard.press(zoom === 100 ? 'Tab' : 'Shift+Tab');
              assert.ok(await page.getByRole('button', { name: 'Back to Macs', exact: true }).evaluate((node) => node === document.activeElement));
              const edge = await about.evaluate((node) => ({
                x: node.getBoundingClientRect().left,
                y: document.querySelector('#mac > header').getBoundingClientRect().bottom + 8,
                width: 2,
                height: 32,
              }));
              const unfocused = await page.screenshot({ clip: edge });
              await page.keyboard.press('Tab');
              assert.ok(await about.evaluate((node) => node === document.activeElement && node.matches(':focus-visible')));
              const ring = await about.evaluate((node) => {
                const style = getComputedStyle(node);
                return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset, color: style.outlineColor };
              });
              assert.equal(ring.style, 'solid');
              assert.ok(parseFloat(ring.width) >= 2 && parseFloat(ring.offset) <= -2, JSON.stringify(ring));
              assert.notDeepEqual(await page.screenshot({ clip: edge }), unfocused, `No painted focus at ${stem}-${zoom}`);
              await page.keyboard.press('Home');
              await page.waitForFunction(() => document.getElementById('about').scrollTop === 0);
              if (await about.evaluate((node) => node.scrollHeight > node.clientHeight)) {
                await page.keyboard.press('ArrowDown');
                await page.waitForFunction(() => document.getElementById('about').scrollTop > 0);
              }
              await page.keyboard.press('End');
              await page.waitForFunction(() => {
                const node = document.getElementById('about');
                return node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
              });
              if (mode.startsWith('system') && zoom === 200) await page.screenshot({ path: path.join(evidence, `${stem}-${zoom}-bottom.png`), fullPage: true });
              await page.keyboard.press('Home');
              await page.waitForFunction(() => document.getElementById('about').scrollTop === 0);
              assert.ok(await about.evaluate((node) => node === document.activeElement && node.matches(':focus-visible')));
              fs.writeFileSync(path.join(evidence, `${stem}-${zoom}-focus.json`), JSON.stringify({ layout, edge, ring, keyboardScroll: 'top and bottom reached' }, null, 2));
              await page.screenshot({ path: path.join(evidence, `${stem}-${zoom}.png`), fullPage: true });
            }
            assert.deepEqual(refused, []);
          } finally {
            await context.close();
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
});
