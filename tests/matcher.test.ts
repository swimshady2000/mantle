import { describe, expect, it } from 'vitest';
import { compileMatcher, type MatcherOptions } from '../src/audio/matcher';

const ALL: MatcherOptions = { profanityMild: true, profanityHard: true, blasphemy: true, blasphemyStrict: false, customWords: [] };
const m = compileMatcher(ALL);
const hits = (text: string, matcher = m) => matcher.findAll(text).map((x) => x.text.toLowerCase());

describe('matcher: false friends never match', () => {
  it.each([
    'hello there', 'a classic film', 'the grass is green', 'shell game', 'scrap metal', 'assassin', 'passage',
    'bass guitar', 'cockpit', 'shiitake', 'Dickens', 'title', 'scunthorpe', 'Gosh, golly', 'goodness gracious',
    'the godfather', 'Hellenic', 'glasses', 'assume', 'pitch black', 'snigger', 'documents', 'sheet music',
  ])('%s', (t) => expect(hits(t)).toEqual([]));
});

describe('matcher: catches profanity and variants', () => {
  it('handles inflections and compounds', () => {
    expect(hits('What the fuck, he was fucking around')).toEqual(['fuck', 'fucking']);
    expect(hits('Motherfucker!')).toEqual(['motherfucker']);
    expect(hits('this is bullshit')).toEqual(['bullshit']);
    expect(hits('damned if I do')).toEqual(['damned']);
  });
  it('catches censored subtitle spellings', () => {
    expect(hits('what the f*** is this')).toEqual(['f***']);
    expect(hits('oh s**t')).toEqual(['s**t']);
    expect(hits('sh*t happens')).toEqual(['sh*t']);
    expect(hits('he said [ __ ] again')).toEqual(['[ __ ]']);
  });
  it('treats mild and hard separately', () => {
    const hardOnly = compileMatcher({ ...ALL, profanityMild: false, blasphemy: false });
    expect(hits('damn this crap, fuck', hardOnly)).toEqual(['fuck']);
  });
});

describe('matcher: blasphemy', () => {
  it('matches phrases across punctuation and curly quotes', () => {
    expect(hits('Oh, my God!')).toEqual(['oh, my god']);
    expect(hits('For God’s sake.')).toEqual(['for god’s sake']);
    expect(hits('Jesus Christ, man')).toEqual(['jesus christ']);
    expect(m.findAll('God damn it')[0]!.category).toBe('blasphemy');
  });
  it('single words only in strict mode', () => {
    expect(hits('Jesus, that was close')).toEqual([]);
    const strict = compileMatcher({ ...ALL, blasphemyStrict: true });
    expect(hits('Jesus, that was close', strict)).toEqual(['jesus']);
    expect(hits('gosh darn it', strict)).toEqual([]);
  });
});

describe('matcher: custom words and redaction', () => {
  it('supports custom words and phrases', () => {
    const c = compileMatcher({ ...ALL, customWords: ['frak', 'smeg head'] });
    expect(c.findAll('frak this smeg head').map((x) => x.category)).toEqual(['custom', 'custom']);
  });
  it('redacts in place', () => {
    expect(m.redact('Well, shit. Hello again.')).toBe('Well, ••••. Hello again.');
  });
  it('empty when everything is off', () => {
    const off = compileMatcher({ profanityMild: false, profanityHard: false, blasphemy: false, blasphemyStrict: false, customWords: [] });
    expect(off.empty).toBe(true);
    expect(off.findAll('fuck')).toEqual([]);
  });
});
