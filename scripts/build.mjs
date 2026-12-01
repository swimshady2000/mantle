#!/usr/bin/env node
// Bundles every extension context with esbuild and assembles dist/.
import { build, context } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist');
const watch = process.argv.includes('--watch');
const prod = process.argv.includes('--prod');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = {
  bundle: true,
  target: 'chrome116',
  sourcemap: prod ? false : 'linked',
  minify: prod,
  logLevel: 'info',
  legalComments: 'none',
};

const configs = [
  // Extension pages and the service worker are ES modules.
  {
    ...common,
    format: 'esm',
    entryPoints: {
      background: 'src/background/index.ts',
      offscreen: 'src/offscreen/index.ts',
      popup: 'src/popup/popup.ts',
      blocked: 'src/pages/blocked.ts',
    },
    outdir: out,
  },
  // Content scripts must be classic scripts.
  {
    ...common,
    format: 'iife',
    entryPoints: { content: 'src/content/index.ts', 'content-main': 'src/content/main-world.ts' },
    loader: { '.css': 'text' },
    outdir: out,
  },
];

/** rules/blocked-domains.txt -> declarativeNetRequest static ruleset. */
function compileRules() {
  const domains = readFileSync(join(root, 'rules/blocked-domains.txt'), 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(domains)];
  const rules = [
    {
      id: 1,
      priority: 1,
      action: { type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
      condition: { requestDomains: unique, resourceTypes: ['main_frame'] },
    },
    {
      id: 2,
      priority: 1,
      action: { type: 'block' },
      condition: {
        requestDomains: unique,
        resourceTypes: ['sub_frame', 'image', 'media', 'script', 'stylesheet', 'xmlhttprequest', 'object', 'other', 'font', 'ping', 'websocket'],
      },
    },
  ];
  mkdirSync(join(out, 'rules'), { recursive: true });
  writeFileSync(join(out, 'rules/adult_domains.json'), JSON.stringify(rules));
  return unique.length;
}

function copyStatic() {
  cpSync(join(root, 'public'), out, { recursive: true, filter: (src) => !src.endsWith('.gitkeep') });
  for (const f of ['offscreen.html', 'popup.html', 'popup.css']) {
    const src = existsSync(join(root, 'src/popup', f)) ? join(root, 'src/popup', f) : join(root, 'src/offscreen', f);
    if (existsSync(src)) copyFileSync(src, join(out, f));
  }
  copyFileSync(join(root, 'src/pages/blocked.html'), join(out, 'blocked.html'));
  copyFileSync(join(root, 'src/content/blackout.css'), join(out, 'content.css'));
  console.log(`declarativeNetRequest: ${compileRules()} blocked domains`);
  // ONNX Runtime Web: only the WASM binary the WebGPU/WASM bundle actually loads.
  const ortDist = join(root, 'node_modules/onnxruntime-web/dist');
  mkdirSync(join(out, 'ort'), { recursive: true });
  for (const f of readdirSync(ortDist)) {
    if (/^ort-wasm-simd-threaded\.asyncify\.(wasm|mjs)$/.test(f)) copyFileSync(join(ortDist, f), join(out, 'ort', f));
  }
  if (!existsSync(join(out, 'models/vision.json'))) {
    console.warn('\n⚠  No vision model in public/models/. Images will stay blacked out (fail-closed).');
    console.warn('   Run `npm run model:download` (real model) or `npm run model:test` (synthetic test model).\n');
  }
}

if (watch) {
  copyStatic();
  for (const c of configs) await (await context(c)).watch();
  console.log('watching…');
} else {
  await Promise.all(configs.map((c) => build(c)));
  copyStatic();
  console.log(`built → ${out}`);
}
