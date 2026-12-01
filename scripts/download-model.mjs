#!/usr/bin/env node
/**
 * Downloads an open-source NSFW image classifier (ONNX) into public/models/
 * and writes the matching models/vision.json descriptor. Weights are never
 * committed to git.
 *
 *   npm run model:download                       # default preset
 *   npm run model:download -- --preset falconsai
 *   npm run model:download -- --repo owner/name [--file onnx/model_quantized.onnx]
 *
 * Any Hugging Face image-classification repo that ships ONNX weights works:
 * labels, input size and normalisation are read from its config.json and
 * preprocessor_config.json. After download the model is smoke-tested with a
 * real inference through onnxruntime-web (WASM) in Node.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public/models');
const HF = process.env.HF_ENDPOINT ?? 'https://huggingface.co';

const PRESETS = {
  // ViT-B/16 fine-tuned for sfw/nsfw; transformers.js-compatible ONNX export (INT8 quantized ≈ 90 MB).
  adamcodd: { repo: 'AdamCodd/vit-base-nsfw-detector' },
  // ViT-B/16 224px, normal/nsfw.
  falconsai: { repo: 'Falconsai/nsfw_image_detection' },
};
const ONNX_CANDIDATES = [
  'onnx/model_quantized.onnx',
  'onnx/model_int8.onnx',
  'onnx/model_uint8.onnx',
  'onnx/model_q8.onnx',
  'onnx/model.onnx',
  'model_quantized.onnx',
  'model.onnx',
];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function exists(url) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
  return res.ok;
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${res.status} downloading ${url}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  let done = 0;
  let last = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => {
    done += c.length;
    if (total && Date.now() - last > 500) {
      last = Date.now();
      process.stdout.write(`\r  ${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
    }
  });
  await pipeline(body, createWriteStream(dest));
  process.stdout.write('\n');
}

function toConfig(id, hfConfig, pre) {
  const id2label = hfConfig.id2label ?? {};
  const labels = Object.keys(id2label)
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => id2label[k]);
  const size = pre?.size?.height ?? pre?.size?.shortest_edge ?? (typeof pre?.size === 'number' ? pre.size : 224);
  return {
    id,
    file: 'vision.onnx',
    inputSize: size,
    layout: 'NCHW',
    rescale: pre?.do_rescale === false ? 1 : pre?.rescale_factor ?? 1 / 255,
    mean: pre?.do_normalize === false ? [0, 0, 0] : pre?.image_mean ?? [0.5, 0.5, 0.5],
    std: pre?.do_normalize === false ? [1, 1, 1] : pre?.image_std ?? [0.5, 0.5, 0.5],
    channelOrder: 'RGB',
    labels,
  };
}

async function smokeTest(config) {
  const ort = await import('onnxruntime-web');
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(readFileSync(join(outDir, config.file)));
  const n = config.inputSize;
  const input = new ort.Tensor('float32', new Float32Array(3 * n * n), [1, 3, n, n]);
  const t0 = performance.now();
  const out = await session.run({ [session.inputNames[0]]: input });
  const ms = performance.now() - t0;
  const logits = out[session.outputNames[0]];
  if (logits.dims.at(-1) !== config.labels.length) {
    throw new Error(`model outputs ${logits.dims} but config has ${config.labels.length} labels`);
  }
  console.log(`  smoke test OK: input ${session.inputNames[0]} [1,3,${n},${n}] -> ${logits.dims} in ${ms.toFixed(0)} ms (WASM, 1 thread)`);
}

async function main() {
  const preset = PRESETS[arg('preset') ?? 'adamcodd'];
  const repo = arg('repo') ?? preset?.repo;
  if (!repo) throw new Error(`unknown preset; choose one of ${Object.keys(PRESETS).join(', ')} or pass --repo`);
  mkdirSync(outDir, { recursive: true });
  const base = `${HF}/${repo}/resolve/main`;
  console.log(`Model: ${repo}`);

  const [hfConfig, pre] = await Promise.all([
    getJson(`${base}/config.json`),
    getJson(`${base}/preprocessor_config.json`).catch(() => null),
  ]);

  let file = arg('file');
  if (!file) {
    for (const c of ONNX_CANDIDATES) {
      if (await exists(`${base}/${c}`)) {
        file = c;
        break;
      }
    }
  }
  if (!file) throw new Error(`no ONNX weights found in ${repo} (tried ${ONNX_CANDIDATES.join(', ')})`);

  const dest = join(outDir, 'vision.onnx');
  console.log(`  downloading ${file}`);
  await download(`${base}/${file}`, dest);
  console.log(`  saved ${(statSync(dest).size / 1048576).toFixed(1)} MB -> public/models/vision.onnx`);

  const config = toConfig(`${repo}@${file}`, hfConfig, pre);
  console.log(`  labels: ${config.labels.join(', ')} · input ${config.inputSize}px`);
  writeFileSync(join(outDir, 'vision.json'), JSON.stringify(config, null, 2));
  await smokeTest(config);
  console.log('Done. Run `npm run build` and reload the extension.');
}

main().catch((err) => {
  console.error(`\nModel download failed: ${err.message}`);
  if (existsSync(join(outDir, 'vision.json'))) console.error('(an older model is still in place)');
  process.exit(1);
});
