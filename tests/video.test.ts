import { describe, expect, it } from 'vitest';
import { lumaOf, meanLumaDiff } from '../src/content/luma';
import { parseTimelineEvents, timelineMuteIntervals } from '../src/content/timeline';

const solid = (r: number, g: number, b: number) => {
  const px = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < px.length; i += 4) px.set([r, g, b, 255], i);
  return px;
};

describe('scene-cut luma gate', () => {
  it('flags a hard cut but not compression noise', () => {
    const green = lumaOf(solid(20, 200, 40));
    const red = lumaOf(solid(220, 30, 30));
    const noisy = lumaOf(solid(22, 198, 41));
    expect(meanLumaDiff(green, red)).toBeGreaterThan(18);
    expect(meanLumaDiff(green, noisy)).toBeLessThan(3);
  });
});

describe('DRM timeline hook', () => {
  it('accepts the Part 2 index payload and drops junk', () => {
    const events = parseTimelineEvents({
      platform: 'netflix',
      events: [
        { startMs: 142100, endMs: 142900, type: 'audio', category: 'blasphemy_christian', action: 'mute' },
        { startMs: 891000, endMs: 924500, type: 'visual', category: 'explicit_nudity', action: 'blackout_and_mute' },
        { startMs: 5, endMs: 1, type: 'visual', category: 'gore', action: 'blackout' },
        { startMs: 1, endMs: 2, type: 'smell', action: 'mute' },
        'nope',
      ],
    });
    expect(events).toHaveLength(2);
    expect(timelineMuteIntervals(events)).toEqual([
      { startMs: 142100, endMs: 142900, category: 'blasphemy', matchedText: '[index:blasphemy_christian]' },
      { startMs: 891000, endMs: 924500, category: 'profanity', matchedText: '[index:explicit_nudity]' },
    ]);
  });
});
