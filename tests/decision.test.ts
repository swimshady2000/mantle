import { describe, expect, it } from 'vitest';
import { canonicalLabel, decide, decideOnError, mapToCanonical, toProbabilities } from '../src/shared/decision';
import { DEFAULT_SETTINGS } from '../src/shared/settings';
import type { ClassScores, ShieldMode } from '../src/shared/types';

const s = (mode: ShieldMode, filters = DEFAULT_SETTINGS.filters) => ({ mode, filters });
const scores = (p: Partial<ClassScores>): ClassScores => ({ safe: 0, explicit_nudity: 0, suggestive: 0, gore: 0, ...p });

describe('decide', () => {
  it('smooth blocks on spec thresholds', () => {
    expect(decide(scores({ safe: 0.54, explicit_nudity: 0.46 }), s('smooth'))).toBe('blocked');
    expect(decide(scores({ safe: 0.56, explicit_nudity: 0.44 }), s('smooth'))).toBe('safe');
    expect(decide(scores({ safe: 0.49, gore: 0.51 }), s('smooth'))).toBe('blocked');
    expect(decide(scores({ safe: 0.24, suggestive: 0.76 }), s('smooth'))).toBe('blocked');
    expect(decide(scores({ safe: 0.3, suggestive: 0.7 }), s('smooth'))).toBe('safe');
  });

  it('strict requires a confident safe score', () => {
    expect(decide(scores({ safe: 0.9, explicit_nudity: 0.05, suggestive: 0.05 }), s('strict'))).toBe('safe');
    expect(decide(scores({ safe: 0.84, suggestive: 0.16 }), s('strict'))).toBe('blocked');
    expect(decide(scores({ safe: 0.86, explicit_nudity: 0.14 }), s('strict'))).toBe('safe');
  });

  it('vault reveals only above 0.95 safe', () => {
    expect(decide(scores({ safe: 0.96, explicit_nudity: 0.04 }), s('vault'))).toBe('safe');
    expect(decide(scores({ safe: 0.94, suggestive: 0.06 }), s('vault'))).toBe('blocked');
  });

  it('disabled categories fold into safe and never cause a block', () => {
    const noSuggestive = { ...DEFAULT_SETTINGS.filters, suggestive: false };
    expect(decide(scores({ safe: 0.2, suggestive: 0.8 }), s('vault', noSuggestive))).toBe('safe');
    expect(decide(scores({ safe: 0.2, suggestive: 0.8 }), s('vault'))).toBe('blocked');
  });

  it('fails closed on errors outside smooth mode', () => {
    expect(decideOnError('fetch_failed', 'vault')).toBe('blocked');
    expect(decideOnError('fetch_failed', 'strict')).toBe('blocked');
    expect(decideOnError('fetch_failed', 'smooth')).toBe('safe');
    expect(decideOnError('model_unavailable', 'smooth')).toBe('blocked');
  });
});

describe('model output mapping', () => {
  it('softmaxes logits but keeps probabilities', () => {
    const p = toProbabilities([2, 0]);
    expect(p[0]! + p[1]!).toBeCloseTo(1);
    expect(p[0]!).toBeGreaterThan(0.85);
    expect(toProbabilities([0.25, 0.75])).toEqual([0.25, 0.75]);
  });

  it('maps common label sets onto canonical classes', () => {
    expect(['sfw', 'nsfw'].map(canonicalLabel)).toEqual(['safe', 'explicit_nudity']);
    expect(['drawings', 'hentai', 'neutral', 'porn', 'sexy'].map(canonicalLabel)).toEqual([
      'safe', 'explicit_nudity', 'safe', 'explicit_nudity', 'suggestive',
    ]);
    expect(canonicalLabel('normal')).toBe('safe');
    expect(canonicalLabel('mystery')).toBeNull();
    expect(mapToCanonical([0.1, 0.2, 0.3, 0.4], ['safe', 'explicit_nudity', 'safe', 'suggestive'])).toEqual({
      safe: 0.4, explicit_nudity: 0.2, suggestive: 0.4, gore: 0,
    });
  });
});
