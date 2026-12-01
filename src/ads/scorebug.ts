/**
 * SPEC_ADS Layer 4: "Scorebug Lock". Pure pixel math on tiny buffers so it
 * runs in a content script at 2 Hz for well under 1% CPU.
 */
export const FP_W = 64;
export const FP_H = 24;
export const GRID_W = 160;
export const GRID_H = 90;
export const ENTER_SIM = 0.45;
export const EXIT_SIM = 0.65;
export const ENTER_MS = 3000;
export const EXIT_MS = 1000;

/** Normalised rectangle (0..1) in video coordinates. */
export interface Roi {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Fingerprint {
  /** Mean RGB per 8x3 cell (coarse colour layout of the bar, digits averaged away). */
  cells: Float32Array;
  /** Mean vertical gradient per row (horizontal border edges). */
  rows: Float32Array;
}

const CELLS_X = 8;
const CELLS_Y = 3;

/** Fingerprint of a 64x24 RGBA buffer. */
export function fingerprint(rgba: Uint8ClampedArray, w = FP_W, h = FP_H): Fingerprint {
  const cells = new Float32Array(CELLS_X * CELLS_Y * 3);
  const counts = new Float32Array(CELLS_X * CELLS_Y);
  const luma = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const cy = Math.min(CELLS_Y - 1, Math.floor((y * CELLS_Y) / h));
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const cx = Math.min(CELLS_X - 1, Math.floor((x * CELLS_X) / w));
      const c = cy * CELLS_X + cx;
      cells[c * 3]! += rgba[p]!;
      cells[c * 3 + 1]! += rgba[p + 1]!;
      cells[c * 3 + 2]! += rgba[p + 2]!;
      counts[c]!++;
      luma[y * w + x] = 0.299 * rgba[p]! + 0.587 * rgba[p + 1]! + 0.114 * rgba[p + 2]!;
    }
  }
  for (let c = 0; c < counts.length; c++) for (let k = 0; k < 3; k++) cells[c * 3 + k]! /= Math.max(1, counts[c]!);
  const rows = new Float32Array(h - 1);
  for (let y = 0; y < h - 1; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) s += Math.abs(luma[(y + 1) * w + x]! - luma[y * w + x]!);
    rows[y] = s / w;
  }
  return { cells, rows };
}

/** 0..1, 1 = identical. Colour layout weighs 60%, edge profile 40%. */
export function similarity(a: Fingerprint, b: Fingerprint): number {
  let d = 0;
  for (let i = 0; i < a.cells.length; i++) d += Math.abs(a.cells[i]! - b.cells[i]!);
  const colour = Math.max(0, 1 - d / a.cells.length / 96);
  // Edge profile: shape (Pearson correlation, so uniformly busy footage scores 0) times strength ratio.
  const n = a.rows.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a.rows[i]!;
    mb += b.rows[i]!;
  }
  ma /= n;
  mb /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a.rows[i]! - ma;
    const db = b.rows[i]! - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  const shape = va < 1e-6 || vb < 1e-6 ? 0 : cov / Math.sqrt(va * vb);
  const strength = Math.max(ma, mb) < 1e-6 ? 1 : Math.min(ma, mb) / Math.max(ma, mb);
  const edge = shape * strength;
  return 0.6 * colour + 0.4 * Math.max(0, edge);
}

export type ScorebugState = 'game' | 'commercial';

/** Hysteresis: <0.45 for 3 s -> commercial; >0.65 for 1 s -> game. */
export class ScorebugLock {
  state: ScorebugState = 'game';
  private since: number | null = null;

  update(sim: number, tMs: number): ScorebugState {
    if (this.state === 'game') {
      if (sim < ENTER_SIM) {
        this.since ??= tMs;
        if (tMs - this.since >= ENTER_MS) {
          this.state = 'commercial';
          this.since = null;
        }
      } else this.since = null;
    } else if (sim > EXIT_SIM) {
      this.since ??= tMs;
      if (tMs - this.since >= EXIT_MS) {
        this.state = 'game';
        this.since = null;
      }
    } else this.since = null;
    return this.state;
  }

  reset(): void {
    this.state = 'game';
    this.since = null;
  }
}

/**
 * Auto-detect: given ≥8 RGBA frames at 160x90, find a high-contrast block
 * that stays still while the rest of the picture moves, inside the bottom 20%
 * or the top-left / top-right corners. Returns null when nothing qualifies.
 */
export function detectScorebug(frames: Uint8ClampedArray[], w = GRID_W, h = GRID_H): Roi | null {
  if (frames.length < 8) return null;
  const n = w * h;
  const mean = new Float32Array(n);
  const sq = new Float32Array(n);
  for (const f of frames) {
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const l = 0.299 * f[p]! + 0.587 * f[p + 1]! + 0.114 * f[p + 2]!;
      mean[i]! += l;
      sq[i]! += l * l;
    }
  }
  const variance = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const m = mean[i]! / frames.length;
    variance[i] = sq[i]! / frames.length - m * m;
  }
  // "Still" is relative to how much the footage moves: downscaling averages
  // grain away, so a fixed threshold misses bars over low-texture footage.
  const median = [...variance].sort((a, b) => a - b)[n >> 1]!;
  const threshold = Math.min(40, Math.max(2, median * 0.3));
  const stable = new Uint8Array(n);
  for (let i = 0; i < n; i++) stable[i] = variance[i]! < threshold ? 1 : 0;
  // Contrast within the stable mask: local gradient of the mean image.
  const edgy = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!stable[i]) continue;
      const g = Math.abs(mean[i + 1]! - mean[i - 1]!) + Math.abs(mean[i + w]! - mean[i - w]!);
      edgy[i] = g / frames.length > 30 ? 1 : 0;
    }
  }
  const regions: Array<[number, number, number, number]> = [
    [0, Math.floor(h * 0.8), w, h], // bottom 20%
    [0, 0, Math.floor(w * 0.35), Math.floor(h * 0.2)], // top-left
    [Math.floor(w * 0.65), 0, w, Math.floor(h * 0.2)], // top-right
  ];
  let best: { roi: Roi; score: number } | null = null;
  for (const [x0, y0, x1, y1] of regions) {
    let minX = w, minY = h, maxX = -1, maxY = -1, edges = 0, stableCount = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * w + x;
        if (!stable[i]) continue;
        stableCount++;
        if (!edgy[i]) continue;
        edges++;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    const area = (x1 - x0) * (y1 - y0);
    // Mostly-static regions (a static shot) don't tell a scorebug apart.
    if (edges < 12 || stableCount > area * 0.9) continue;
    const roi = { x: minX / w, y: minY / h, w: (maxX - minX + 1) / w, h: (maxY - minY + 1) / h };
    if (roi.w < 0.05 || roi.h < 0.02) continue;
    if (!best || edges > best.score) best = { roi, score: edges };
  }
  return best?.roi ?? null;
}

/** Fallback lock region when auto-detect finds nothing: the bottom 15% band. */
export const DEFAULT_ROI: Roi = { x: 0, y: 0.85, w: 1, h: 0.15 };
