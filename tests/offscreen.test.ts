import { describe, expect, it } from 'vitest';
import { LruCache, hashString } from '../src/shared/lru';
import { rgbaToTensorData } from '../src/offscreen/preprocess';
import { CancelledError, Mutex, QueueFullError, ScanQueue } from '../src/offscreen/scan-queue';

describe('LruCache', () => {
  it('evicts least recently used and counts hits', () => {
    const c = new LruCache<string, number>(2);
    c.set('a', 1);
    c.set('b', 2);
    c.get('a');
    c.set('c', 3);
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe(1);
    expect(c.hits).toBe(2);
    expect(c.misses).toBe(1);
    expect(c.size).toBe(2);
  });

  it('hashes deterministically', () => {
    expect(hashString('https://x/y.png')).toBe(hashString('https://x/y.png'));
    expect(hashString('a')).not.toBe(hashString('b'));
  });
});

describe('rgbaToTensorData', () => {
  const cfg = { layout: 'NCHW' as const, rescale: 1 / 255, mean: [0.5, 0.5, 0.5] as [number, number, number], std: [0.5, 0.5, 0.5] as [number, number, number], channelOrder: 'RGB' as const };
  it('normalises into planar CHW', () => {
    const px = new Uint8ClampedArray([255, 0, 255, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const t = rgbaToTensorData(px, 2, cfg);
    expect(Array.from(t.slice(0, 4))).toEqual([1, -1, -1, 1]); // R plane
    expect(Array.from(t.slice(4, 8))).toEqual([-1, 1, -1, 1]); // G plane
  });
  it('supports NHWC and BGR', () => {
    const px = new Uint8ClampedArray([255, 0, 0, 255]);
    const t = rgbaToTensorData(px, 1, { ...cfg, layout: 'NHWC', channelOrder: 'BGR' });
    expect(Array.from(t)).toEqual([-1, -1, 1]);
  });
});

describe('ScanQueue', () => {
  const deferred = () => {
    let resolve!: (v: string) => void;
    const p = new Promise<string>((r) => (resolve = r));
    return { p, resolve };
  };

  it('respects concurrency and priority', async () => {
    const q = new ScanQueue<string>(1, 10);
    const order: string[] = [];
    const first = deferred();
    const a = q.push('a', 0, () => first.p);
    const b = q.push('b', 1, async () => (order.push('b'), 'b'));
    const c = q.push('c', 5, async () => (order.push('c'), 'c'));
    expect(q.inFlight).toBe(1);
    first.resolve('a');
    await Promise.all([a, b, c]);
    expect(order).toEqual(['c', 'b']);
  });

  it('evicts lowest priority beyond max depth and supports cancel', async () => {
    const q = new ScanQueue<string>(1, 2);
    const block = deferred();
    void q.push('running', 0, () => block.p);
    const low = q.push('low', 1, async () => 'low');
    const mid = q.push('mid', 5, async () => 'mid');
    const high = q.push('high', 9, async () => 'high');
    await expect(low).rejects.toBeInstanceOf(QueueFullError);
    expect(q.cancel('mid')).toBe(true);
    await expect(mid).rejects.toBeInstanceOf(CancelledError);
    block.resolve('x');
    await expect(high).resolves.toBe('high');
  });
});

describe('Mutex', () => {
  it('serialises work', async () => {
    const m = new Mutex();
    let active = 0;
    let max = 0;
    const job = () => m.run(async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    await Promise.all([job(), job(), job()]);
    expect(max).toBe(1);
  });
});
