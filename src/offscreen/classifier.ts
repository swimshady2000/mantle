import { mapToCanonical, toProbabilities } from '../shared/decision';
import type { ClassScores, ImageSource } from '../shared/types';
import { loadModel, ort, type LoadedModel } from './model-loader';
import { rgbaToTensorData } from './preprocess';
import { Mutex } from './scan-queue';

export class FetchFailedError extends Error {}
export class DecodeFailedError extends Error {}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Owns the single ORT session, one reused OffscreenCanvas and the
 * fetch -> decode -> tensor -> infer pipeline. Every ImageBitmap and Tensor is
 * released in a finally block (SPEC.md §4 memory rules).
 */
export class Classifier {
  private model: LoadedModel | null = null;
  private loading: Promise<LoadedModel> | null = null;
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private inputBuffer: Float32Array | null = null;
  private readonly inferLock = new Mutex();

  get backend() {
    return this.model?.backend ?? 'none';
  }

  get modelId() {
    return this.model?.config.id ?? null;
  }

  async ensureModel(): Promise<LoadedModel> {
    if (this.model) return this.model;
    this.loading ??= loadModel('webgpu')
      .then((m) => {
        this.model = m;
        return m;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /** Recreate the session on WASM after a WebGPU failure (device lost, OOM). */
  private async degradeToWasm(): Promise<void> {
    const old = this.model;
    this.model = null;
    await old?.session.release().catch(() => undefined);
    this.model = await loadModel('wasm');
  }

  async classify(source: ImageSource, signal: AbortSignal): Promise<ClassScores> {
    const model = await this.ensureModel();
    const size = model.config.inputSize;
    const bitmap = await this.decode(source, size, signal);
    let pixels: Uint8ClampedArray;
    try {
      pixels = this.rasterize(bitmap, size);
    } finally {
      bitmap.close();
    }
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    // The input buffer is shared, so fill it only while holding the inference lock.
    return this.inferLock.run(() => {
      const reuse = this.inputBuffer?.length === size * size * 3 ? this.inputBuffer : undefined;
      this.inputBuffer = rgbaToTensorData(pixels, size, model.config, reuse);
      return this.infer(this.inputBuffer, size);
    });
  }

  private async infer(data: Float32Array, size: number, retried = false): Promise<ClassScores> {
    const model = await this.ensureModel();
    const dims = model.config.layout === 'NCHW' ? [1, 3, size, size] : [1, size, size, 3];
    const input = new ort.Tensor('float32', data, dims);
    let outputs: ort.InferenceSession.OnnxValueMapType | null = null;
    try {
      outputs = await model.session.run({ [model.inputName]: input });
      const out = outputs[model.outputName];
      if (!out) throw new Error('missing output');
      const raw = (await out.getData()) as Float32Array;
      return mapToCanonical(toProbabilities(raw), model.canonical);
    } catch (err) {
      if (model.backend === 'webgpu' && !retried) {
        console.warn('[aegis] WebGPU inference failed; degrading to WASM', err);
        await this.degradeToWasm();
        return this.infer(data, size, true);
      }
      throw err;
    } finally {
      input.dispose();
      if (outputs) for (const t of Object.values(outputs)) t.dispose();
    }
  }

  private rasterize(bitmap: ImageBitmap, size: number): Uint8ClampedArray {
    if (!this.canvas || this.canvas.width !== size) {
      this.canvas = new OffscreenCanvas(size, size);
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    }
    const ctx = this.ctx;
    if (!ctx) throw new DecodeFailedError('2d context unavailable');
    ctx.clearRect(0, 0, size, size);
    // Fill black first so transparent PNGs are judged on their visible pixels.
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(bitmap, 0, 0, size, size);
    return ctx.getImageData(0, 0, size, size).data;
  }

  private async decode(source: ImageSource, size: number, signal: AbortSignal): Promise<ImageBitmap> {
    const blob = await this.fetchBlob(source, signal);
    try {
      return await createImageBitmap(blob, { resizeWidth: size, resizeHeight: size, resizeQuality: 'medium' });
    } catch {
      // SVG and a few exotic formats can't go through createImageBitmap(blob);
      // the offscreen *document* can still decode them with an <img>.
      return this.decodeViaImageElement(blob, size);
    }
  }

  private async fetchBlob(source: ImageSource, signal: AbortSignal): Promise<Blob> {
    const url = source.kind === 'url' ? source.url : source.dataUrl;
    let res: Response;
    try {
      // host_permissions <all_urls> lets the extension origin read cross-origin
      // bytes, so we never touch a tainted page canvas.
      res = await fetch(url, { signal, credentials: 'include', cache: 'force-cache', referrerPolicy: 'no-referrer' });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new FetchFailedError(String(err));
    }
    if (!res.ok) throw new FetchFailedError(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_IMAGE_BYTES) throw new FetchFailedError('too large');
    return res.blob();
  }

  private async decodeViaImageElement(blob: Blob, size: number): Promise<ImageBitmap> {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image(size, size);
      img.src = url;
      await img.decode();
      return await createImageBitmap(img, { resizeWidth: size, resizeHeight: size });
    } catch (err) {
      throw new DecodeFailedError(String(err));
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
