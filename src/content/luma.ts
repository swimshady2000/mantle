/** Rec.601 luma per pixel from RGBA. */
export function lumaOf(rgba: Uint8ClampedArray, out = new Float32Array(rgba.length / 4)): Float32Array {
  for (let i = 0, p = 0; p < rgba.length; i++, p += 4) out[i] = 0.299 * rgba[p]! + 0.587 * rgba[p + 1]! + 0.114 * rgba[p + 2]!;
  return out;
}

/** Mean absolute luma difference between two equally sized thumbnails (0-255 scale). */
export function meanLumaDiff(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}
