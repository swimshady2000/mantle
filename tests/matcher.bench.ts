import { bench, describe, expect } from 'vitest';
import { compileMatcher } from '../src/audio/matcher';

// ~2 hours of dialogue: ~1,600 cues, ~14,000 words.
const lines = [
  'I told you we should have left before the storm hit the coast.',
  'Hello? Is anybody there? The classic car is parked on the grass.',
  'Oh my God, what the hell happened here?',
  'That assassin passed through the passage without a sound.',
  'Damn it, Jake, we are running out of time.',
  'Fine. Let us go then, before it gets dark.',
];
const transcript = Array.from({ length: 1600 }, (_, i) => lines[i % lines.length]).join('\n');
const matcher = compileMatcher({ profanityMild: true, profanityHard: true, blasphemy: true, blasphemyStrict: true, customWords: ['frak'] });

describe('dictionary matcher', () => {
  bench('full 2-hour transcript (spec budget < 10 ms)', () => {
    const hits = matcher.findAll(transcript);
    expect(hits.length).toBeGreaterThan(500);
  });
  bench('compile all dictionaries', () => {
    compileMatcher({ profanityMild: true, profanityHard: true, blasphemy: true, blasphemyStrict: true, customWords: ['frak'] });
  });
});
