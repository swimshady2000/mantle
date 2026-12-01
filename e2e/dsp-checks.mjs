/** SPEC_MUSIC §6 checks 1–2: beat-keep separation and zero-click crossfades. */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function dspChecks(browserOrContext, check) {
  const out = await build({ entryPoints: [join(root, 'e2e/dsp-harness.ts')], bundle: true, format: 'iife', write: false, target: 'chrome116' });
  const page = await browserOrContext.newPage();
  try {
    await page.setContent('<!doctype html><title>dsp</title>');
    await page.addScriptTag({ content: out.outputFiles[0].text });
    const r = await page.evaluate(() => window.runDsp());
    const f = (x) => x.toFixed(1);
    check('beat-keep: centred vocal drops > 18 dB', r.vocalBeatKeepDb < -18, `${f(r.vocalBeatKeepDb)} dB`);
    check('beat-keep: bass kept (< 3 dB loss)', r.bassBeatKeepDb > -3, `${f(r.bassBeatKeepDb)} dB`);
    check('beat-keep: stereo instrument stays audible (< 10 dB loss)', r.guitarBeatKeepDb > -10, `${f(r.guitarBeatKeepDb)} dB`);
    check('drop-out: silence (> 60 dB)', r.vocalDropOutDb < -60, `${f(r.vocalDropOutDb)} dB`);
    // A click is a sample-to-sample jump bigger than the signal's own slope.
    check('zero-click: 10 rapid beat-keep dips', r.clickMaxStep <= r.sineOwnStep * 1.05, `max step ${r.clickMaxStep.toFixed(4)} vs sine ${r.sineOwnStep.toFixed(4)}`);
    check('zero-click: 10 rapid drop-out dips', r.clickDropOutMaxStep <= r.sineOwnStep * 1.05, `max step ${r.clickDropOutMaxStep.toFixed(4)}`);
  } finally {
    await page.close();
  }
}

// Standalone: node e2e/dsp-checks.mjs
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  let failures = 0;
  await dspChecks(browser, (name, ok, detail = '') => {
    console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
  });
  await browser.close();
  process.exit(failures ? 1 : 0);
}
