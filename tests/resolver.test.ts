import { describe, expect, it } from 'vitest';
import { compileMatcher } from '../src/audio/matcher';
import { findActiveInterval, mergeIntervals, resolveIntervals } from '../src/audio/resolver';
import type { CaptionTrack } from '../src/shared/types';

const matcher = compileMatcher({ profanityMild: true, profanityHard: true, blasphemy: true, blasphemyStrict: false, customWords: [] });

const wordTrack: CaptionTrack = {
  format: 'json3',
  granularity: 'word',
  cues: [{
    startMs: 1000, endMs: 3000, text: 'well oh shit there',
    words: [
      { startMs: 1000, endMs: 1300, text: 'well' },
      { startMs: 1300, endMs: 1500, text: 'oh' },
      { startMs: 1500, endMs: 1900, text: 'shit' },
      { startMs: 1900, endMs: 3000, text: 'there' },
    ],
  }],
};

const cueTrack: CaptionTrack = {
  format: 'vtt',
  granularity: 'cue',
  cues: [{ startMs: 10_000, endMs: 14_000, text: 'I told you this was a damn bad idea, friend.' }],
};

describe('resolveIntervals', () => {
  it('word timing pads ±90 ms', () => {
    expect(resolveIntervals(wordTrack, matcher, 'strict')).toEqual([
      { startMs: 1410, endMs: 1990, category: 'profanity', matchedText: 'shit' },
    ]);
  });

  it('vault mutes the whole cue ±50 ms', () => {
    const [iv] = resolveIntervals(cueTrack, matcher, 'vault');
    expect(iv).toMatchObject({ startMs: 9950, endMs: 14_050 });
  });

  it('smooth/strict estimate by character ratio ±450 ms, clamped to the cue', () => {
    const [iv] = resolveIntervals(cueTrack, matcher, 'strict');
    const text = cueTrack.cues[0]!.text;
    const a = text.indexOf('damn');
    const center0 = 10_000 + (a / text.length) * 4000;
    expect(iv!.startMs).toBeCloseTo(center0 - 450, 0);
    expect(iv!.endMs - iv!.startMs).toBeLessThan(1500);
    const edge = resolveIntervals({ ...cueTrack, cues: [{ startMs: 0, endMs: 1000, text: 'damn' }] }, matcher, 'smooth');
    expect(edge[0]).toMatchObject({ startMs: 0, endMs: 1000 });
  });

  it('phrases spanning words cover every word', () => {
    const t: CaptionTrack = {
      format: 'json3', granularity: 'word',
      cues: [{ startMs: 0, endMs: 2000, text: 'oh my god', words: [
        { startMs: 0, endMs: 200, text: 'oh' }, { startMs: 200, endMs: 400, text: 'my' }, { startMs: 400, endMs: 900, text: 'god' },
      ] }],
    };
    expect(resolveIntervals(t, matcher, 'smooth')).toEqual([{ startMs: 0, endMs: 990, category: 'blasphemy', matchedText: 'oh my god' }]);
  });
});

describe('interval utilities', () => {
  it('merges overlaps', () => {
    const merged = mergeIntervals([
      { startMs: 500, endMs: 900, category: 'profanity', matchedText: 'b' },
      { startMs: 0, endMs: 600, category: 'profanity', matchedText: 'a' },
      { startMs: 2000, endMs: 2100, category: 'blasphemy', matchedText: 'c' },
    ]);
    expect(merged.map((m) => [m.startMs, m.endMs])).toEqual([[0, 900], [2000, 2100]]);
  });

  it('binary-searches with lookahead', () => {
    const ivs = [
      { startMs: 100, endMs: 200, category: 'profanity' as const, matchedText: 'x' },
      { startMs: 500, endMs: 600, category: 'profanity' as const, matchedText: 'y' },
    ];
    expect(findActiveInterval(ivs, 50)).toBe(-1);
    expect(findActiveInterval(ivs, 80, 30)).toBe(0);
    expect(findActiveInterval(ivs, 199)).toBe(0);
    expect(findActiveInterval(ivs, 200)).toBe(-1);
    expect(findActiveInterval(ivs, 550)).toBe(1);
  });
});
