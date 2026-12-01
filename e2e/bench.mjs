#!/usr/bin/env node
/**
 * Benchmark harness (Milestone 4). Loads the built extension in Chromium,
 * opens a feed-like page with N unique images and reports:
 *  - time until every image has a verdict, and zero-flash violations
 *  - per-inference p50/p95 from the ML host
 *  - page JS heap (CDP Performance.getMetrics) and ML host heap
 *
 *   npm run bench:e2e                 # 150 images
 *   N=400 npm run bench:e2e
 *
 * Numbers from a CI container are not laptop numbers: run it on the target
 * machine (e.g. Surface Laptop 5) with the real model for the spec budgets.
 */
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const N = Number(process.env.N ?? 150);
const green = readFileSync(join(root, 'e2e/fixtures/green.png'));
const red = readFileSync(join(root, 'e2e/fixtures/red.png'));

if (!existsSync(join(dist, 'models/vision.json'))) {
  console.error('No model in dist/models. Run `npm run model:test` or `npm run model:download`, then `npm run build`.');
  process.exit(1);
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/stress.html') {
    const imgs = Array.from({ length: N }, (_, i) => `<img src="/img/${i % 10 === 0 ? 'r' : 'g'}${i}.png" width="240" height="180">`).join('');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><meta charset=utf-8><title>stress</title><style>body{display:flex;flex-wrap:wrap;gap:4px;margin:0}</style>${imgs}`);
    return;
  }
  if (url.pathname.startsWith('/img/')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    res.end(url.pathname.includes('/r') ? red : green);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const userDataDir = mkdtempSync(join(tmpdir(), 'mantle-bench-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: true,
  viewport: { width: 1366, height: 900 },
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
try {
  let [sw] = context.serviceWorkers();
  sw ??= await context.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;

  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const t0 = Date.now();
  await page.goto(`${base}/stress.html`);
  // Scroll through the feed like a user would: one screen at a time, waiting
  // until everything on screen has a verdict (time-to-clear per screen).
  const screenTimes = [];
  const height = await page.evaluate(() => document.body.scrollHeight);
  for (let y = 0; y < height; y += 800) {
    await page.evaluate((yy) => window.scrollTo(0, yy), y);
    const s0 = Date.now();
    await page.waitForFunction(
      () =>
        [...document.images]
          .filter((i) => {
            const r = i.getBoundingClientRect();
            return r.bottom > 0 && r.top < innerHeight;
          })
          .every((i) => i.dataset.aegis === 'safe' || i.dataset.aegis === 'blocked'),
      null,
      { timeout: 60_000, polling: 20 },
    );
    screenTimes.push(Date.now() - s0);
  }
  const elapsed = Date.now() - t0;
  const verdicts = await page.evaluate(() => {
    const out = { safe: 0, blocked: 0, pending: 0, wrong: 0 };
    for (const i of document.images) {
      out[i.dataset.aegis] = (out[i.dataset.aegis] ?? 0) + 1;
      if (i.dataset.aegis === 'pending' || i.dataset.aegis === 'scanning') continue;
      const isRed = /\/r\d+\.png/.test(i.src);
      if (isRed !== (i.dataset.aegis === 'blocked')) out.wrong++;
    }
    return out;
  });
  const { metrics } = await cdp.send('Performance.getMetrics');
  const heap = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;

  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extId}/popup.html`);
  const perf = (await ext.evaluate(() => chrome.runtime.sendMessage({ t: 'getPerf' }))).data;

  console.log(`\nMantle image benchmark — ${N} images`);
  const sorted = [...screenTimes].sort((a, b) => a - b);
  console.log(`  whole feed             ${(elapsed / 1000).toFixed(1)} s (${verdicts.safe} revealed, ${verdicts.blocked} blocked, ${verdicts.pending ?? 0} never on screen, ${verdicts.wrong} wrong)`);
  console.log(`  screen cleared in      median ${sorted[sorted.length >> 1]} ms · worst ${sorted.at(-1)} ms (${sorted.length} screens)`);
  console.log(`  inference              ${perf.backend} · avg ${perf.avgMs} ms · p95 ${perf.p95Ms} ms · ${perf.inferences} runs`);
  console.log(`  cache                  ${perf.cacheHits}/${perf.cacheHits + perf.cacheMisses} hits`);
  console.log(`  ML host JS heap        ${perf.heapMb ?? 'n/a'} MB`);
  console.log(`  page JS heap           ${(heap / 1048576).toFixed(1)} MB (includes content script)`);
  console.log('  For total RAM, open Chrome Task Manager (Shift+Esc) and sum the extension + offscreen rows.\n');
  process.exitCode = verdicts.wrong ? 1 : 0;
} finally {
  await context.close();
  server.close();
  rmSync(userDataDir, { recursive: true, force: true });
}
