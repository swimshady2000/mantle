#!/usr/bin/env node
/**
 * End-to-end check of the built extension in real Chromium.
 *
 * Requires the synthetic test model (`npm run model:test`) in dist/models,
 * which scores green images as safe and red images as explicit.
 *
 * Asserts:
 *  - one offscreen document hosts the model
 *  - safe images are revealed, explicit ones blocked (img, <picture>, CSS background)
 *  - zero flash: no red image is ever painted unfiltered, checked every frame from document_start
 *  - off-screen lazy images are not scanned until scrolled near
 *  - the caption pipeline mutes a <video> during a profane VTT cue (Milestone 2)
 */
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const fixtures = join(root, 'e2e/fixtures');
const MIME = { '.html': 'text/html', '.png': 'image/png', '.vtt': 'text/vtt', '.mp4': 'video/mp4', '.webm': 'video/webm', '.json': 'application/json' };

if (!existsSync(join(dist, 'models/vision.json'))) {
  console.error('dist/models/vision.json missing: run `npm run model:test && npm run build` first');
  process.exit(1);
}

const server = createServer((req, res) => {
  const path = join(fixtures, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!path.startsWith(fixtures) || !existsSync(path)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const userDataDir = mkdtempSync(join(tmpdir(), 'mantle-e2e-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required'],
});

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

try {
  let [sw] = context.serviceWorkers();
  sw ??= await context.waitForEvent('serviceworker', { timeout: 10_000 });

  // ---- Zero-flash probe, installed before any page script ---------------
  await context.addInitScript(() => {
    window.__flash = [];
    const tick = () => {
      for (const img of document.images) {
        if (!img.complete || !img.naturalWidth || !/\/red\.png/.test(img.src)) continue;
        const cs = getComputedStyle(img);
        const hidden = cs.filter.includes('brightness(0)') || cs.content.includes('data:image/svg');
        if (!hidden) window.__flash.push(`${img.id || img.src} attr=${img.getAttribute('data-aegis')}`);
      }
      for (const id of ['bg-red']) {
        const el = document.getElementById(id);
        if (el && getComputedStyle(el).backgroundImage !== 'none') window.__flash.push(id);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && console.log(`  [page] ${m.text()}`));
  await page.goto(`${base}/images.html`);

  const attr = (sel, name = 'data-aegis') => page.$eval(sel, (el, n) => el.getAttribute(n), name).catch(() => null);
  const waitAttr = async (sel, want, name = 'data-aegis', timeout = 15_000) => {
    try {
      await page.waitForFunction(([s, w, n]) => document.querySelector(s)?.getAttribute(n) === w, [sel, want, name], { timeout });
      return true;
    } catch {
      return false;
    }
  };

  check('green <img> revealed', await waitAttr('#green', 'safe'), `data-aegis=${await attr('#green')}`);
  check('red <img> blocked', await waitAttr('#red', 'blocked'), `data-aegis=${await attr('#red')}`);
  check('tiny icon skipped (safe)', await waitAttr('#icon', 'safe'), `data-aegis=${await attr('#icon')}`);
  check('<picture> revealed with its img', (await waitAttr('#pic-img', 'safe')) && (await attr('#pic')) === 'safe');
  check('CSS background green revealed', await waitAttr('#bg-green', 'safe', 'data-aegis-bg'));
  check('CSS background red blocked', await waitAttr('#bg-red', 'blocked', 'data-aegis-bg'));
  check('late-inserted red image blocked', await waitAttr('#late-red', 'blocked'), `data-aegis=${await attr('#late-red')}`);
  check('off-screen lazy image not scanned yet', (await attr('#far')) === 'pending', `data-aegis=${await attr('#far')}`);
  await page.$eval('#far', (el) => el.scrollIntoView());
  check('lazy image revealed after scrolling', await waitAttr('#far', 'safe'), `data-aegis=${await attr('#far')}`);

  const flashes = await page.evaluate(() => window.__flash);
  check('zero flash: red never painted unfiltered', flashes.length === 0, flashes.slice(0, 3).join(', '));

  const contexts = await sw.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length,
  );
  check('exactly one offscreen document', contexts === 1, `count=${contexts}`);

  const page2 = await context.newPage();
  await page2.goto(`${base}/images.html`);
  await page2.waitForFunction(() => document.querySelector('#red')?.getAttribute('data-aegis') === 'blocked', null, { timeout: 15_000 });
  const contexts2 = await sw.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length,
  );
  check('second tab reuses the same offscreen document', contexts2 === 1, `count=${contexts2}`);
  await page2.close();

  const extId = new URL(sw.url()).host;
  const extPage = await context.newPage();
  await extPage.goto(`chrome-extension://${extId}/popup.html`);
  const perf = await extPage.evaluate(() => chrome.runtime.sendMessage({ t: 'getPerf' })).catch(() => null);
  await extPage.close();
  check('perf snapshot reachable from extension pages', !!perf?.ok && !!perf.data);
  if (perf?.ok && perf.data) {
    const p = perf.data;
    console.log(`  perf: modelError=${p.modelError} backend=${p.backend} inferences=${p.inferences} avg=${p.avgMs}ms p95=${p.p95Ms}ms cache ${p.cacheHits}/${p.cacheHits + p.cacheMisses} heap=${p.heapMb}MB`);
  }

  // ---- Milestone 2+: captions and video (fixtures generated by e2e/make-fixtures.sh) ----
  if (existsSync(join(fixtures, 'clip.webm'))) {
    const { runMediaChecks } = await import('./media-checks.mjs');
    await runMediaChecks(context, base, check);
  }
} finally {
  await context.close();
  server.close();
  rmSync(userDataDir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
