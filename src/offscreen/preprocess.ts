import type { VisionModelConfig } from './model-loader';

/**
 * Converts RGBA pixels into the model's input layout. Pure function so it can
 * be unit-tested without a browser.
 */
export function rgbaToTensorData(
  rgba: Uint8ClampedArray,
  size: number,
  cfg: Pick<VisionModelConfig, 'layout' | 'rescale' | 'mean' | 'std' | 'channelOrder'>,
  out?: Float32Array,
): Float32Array {
  const plane = size * size;
  const data = out ?? new Float32Array(plane * 3);
  const [m0, m1, m2] = cfg.mean;
  const [s0, s1, s2] = cfg.std;
  const bgr = cfg.channelOrder === 'BGR';
  const r = cfg.rescale;
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    let c0 = rgba[p]! * r;
    const c1 = rgba[p + 1]! * r;
    let c2 = rgba[p + 2]! * r;
    if (bgr) [c0, c2] = [c2, c0];
    const v0 = (c0 - m0) / s0;
    const v1 = (c1 - m1) / s1;
    const v2 = (c2 - m2) / s2;
    if (cfg.layout === 'NCHW') {
      data[i] = v0;
      data[plane + i] = v1;
      data[2 * plane + i] = v2;
    } else {
      data[i * 3] = v0;
      data[i * 3 + 1] = v1;
      data[i * 3 + 2] = v2;
    }
  }
  return data;
}
