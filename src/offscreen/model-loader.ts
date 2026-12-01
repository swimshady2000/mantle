import * as ort from 'onnxruntime-web/webgpu';
import { canonicalLabel } from '../shared/decision';
import type { CanonicalClass, VisionBackend } from '../shared/types';

/**
 * Pluggable model description. `scripts/download-model.mjs` writes this to
 * `models/vision.json` next to the weights, so swapping in a fine-tuned
 * 4-class model (SPEC_PART2 §9.2) is a file drop, not a code change.
 */
export interface VisionModelConfig {
  id: string;
  /** File name relative to the extension's models/ folder, or an absolute https URL (Part 2 CDN). */
  file: string;
  inputSize: number;
  layout: 'NCHW' | 'NHWC';
  /** Multiply 0-255 pixels by this before mean/std (HF: 1/255). */
  rescale: number;
  mean: [number, number, number];
  std: [number, number, number];
  channelOrder: 'RGB' | 'BGR';
  /** Raw labels in output order, e.g. ["sfw","nsfw"]. */
  labels: string[];
}

export interface LoadedModel {
  config: VisionModelConfig;
  canonical: CanonicalClass[];
  session: ort.InferenceSession;
  backend: Exclude<VisionBackend, 'none'>;
  inputName: string;
  outputName: string;
}

export class ModelUnavailableError extends Error {}

function configureRuntime(): void {
  ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');
  // Threads need SharedArrayBuffer (cross-origin isolation). Cap at 2 per spec.
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(2, navigator.hardwareConcurrency || 1) : 1;
  ort.env.wasm.simd = true;
  ort.env.logLevel = 'error';
}

export async function loadModelConfig(): Promise<VisionModelConfig> {
  const res = await fetch(chrome.runtime.getURL('models/vision.json')).catch(() => null);
  if (!res || !res.ok) {
    throw new ModelUnavailableError('models/vision.json missing. Run `npm run model:download` and rebuild.');
  }
  return (await res.json()) as VisionModelConfig;
}

async function loadWeights(config: VisionModelConfig): Promise<Uint8Array> {
  const url = /^https:\/\//.test(config.file) ? config.file : chrome.runtime.getURL(`models/${config.file}`);
  const res = await fetch(url).catch(() => null);
  if (!res || !res.ok) throw new ModelUnavailableError(`Model weights not found at ${config.file}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function hasWebGpu(): Promise<boolean> {
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    if (!gpu) return false;
    return (await gpu.requestAdapter()) != null;
  } catch {
    return false;
  }
}

export async function createSession(
  config: VisionModelConfig,
  weights: Uint8Array,
  preferred: 'webgpu' | 'wasm',
): Promise<LoadedModel> {
  configureRuntime();
  const canonical = config.labels.map((l) => {
    const c = canonicalLabel(l);
    if (!c) console.warn(`[aegis] unknown model label "${l}" treated as explicit_nudity (fail-closed)`);
    return c ?? 'explicit_nudity';
  });

  const attempt = async (backend: 'webgpu' | 'wasm'): Promise<LoadedModel> => {
    const session = await ort.InferenceSession.create(weights, {
      executionProviders: [backend],
      graphOptimizationLevel: 'all',
    });
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    if (!inputName || !outputName) throw new Error('model has no inputs/outputs');
    return { config, canonical, session, backend, inputName, outputName };
  };

  if (preferred === 'webgpu' && (await hasWebGpu())) {
    try {
      return await attempt('webgpu');
    } catch (err) {
      console.warn('[aegis] WebGPU session failed, falling back to WASM', err);
    }
  }
  return attempt('wasm');
}

export async function loadModel(preferred: 'webgpu' | 'wasm' = 'webgpu'): Promise<LoadedModel> {
  const config = await loadModelConfig();
  const weights = await loadWeights(config);
  return createSession(config, weights, preferred);
}

export { ort };
