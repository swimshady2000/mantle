import { describe, expect, it } from 'vitest';
import { compileMatcher } from '../src/audio/matcher';
import { parseCaptionPayload } from '../src/audio/parsers';
import { resolveIntervals } from '../src/audio/resolver';
import { pickSearchResult } from '../src/background/lyrics';
import { computeIntroOffset } from '../src/music/align';
import { parseLrc, parseSpotifyLyrics, parseYtmLyrics } from '../src/music/lyrics-parsers';
import { cleanTrackName, sanitizeTitle } from '../src/music/title';
import { resolveMusicSources } from '../src/music/waterfall';
import type { CaptionTrack } from '../src/shared/types';

const matcher = compileMatcher({ profanityMild: true, profanityHard: true, blasphemy: true, blasphemyStrict: false, customWords: [] });

describe('title sanitizer', () => {
  it.each([
    ['Artist - Song Name (Official Music Video) [4K Remaster] ft. Guest', '', 'Artist', 'Song Name'],
    ['Daft Punk – Get Lucky (Official Audio) ft. Pharrell Williams', '', 'Daft Punk', 'Get Lucky'],
    ['Song Title (Lyrics)', 'Some Band - Topic', 'Some Band', 'Song Title'],
    ['Track Name | Album Edition', 'ArtistVEVO', 'Artist', 'Track Name'],
    ['Band - Tune (Remix)', '', 'Band', 'Tune (Remix)'],
    ['Big Hit feat. Someone [Official Video]', 'Singer', 'Singer', 'Big Hit'],
    ['Lead ft. Other - Duet (Visualizer)', '', 'Lead', 'Duet'],
  ])('%s', (title, channel, artist, track) => {
    expect(sanitizeTitle(title, channel)).toEqual({ artist, track });
  });
});

describe('music-site track names (Spotify / YouTube Music)', () => {
  it.each([
    ['Here Comes the Sun - Remastered 2019', 'Here Comes the Sun'],
    ['Song - Live at Wembley', 'Song'],
    ['Twenty-One - Single Version', 'Twenty-One'],
    ['Big Hit (feat. Someone)', 'Big Hit'],
    ['Tune (Remix)', 'Tune (Remix)'],
    ['Hyphen - Ated Title', 'Hyphen - Ated Title'],
  ])('%s', (title, track) => expect(cleanTrackName(title)).toBe(track));
});

describe('lyrics parsers', () => {
  it('parses line LRC, closing lines at the next line (≤6 s)', () => {
    const t = parseLrc('[ar:x]\n[00:01.00]first line\n[00:03.50]damn this\n[00:20.00]last')!;
    expect(t).toMatchObject({ lyrics: true, source: 'lrclib', granularity: 'cue' });
    expect(t.cues.map((c) => [c.startMs, c.endMs])).toEqual([[1000, 3500], [3500, 9500], [20000, 26000]]);
  });
  it('expands repeated timestamps', () => {
    const t = parseLrc('[00:05.00][01:05.00]chorus line')!;
    expect(t.cues.map((c) => c.startMs)).toEqual([5000, 65000]);
  });
  it('parses enhanced LRC word stamps; the last word ends with its line', () => {
    const t = parseLrc('[00:10.00] <00:10.00> oh <00:10.40> shit <00:10.90> yeah')!;
    expect(t.granularity).toBe('word');
    expect(t.cues[0]!.words!.map((w) => [w.text, w.startMs, w.endMs])).toEqual([
      ['oh', 10000, 10400], ['shit', 10400, 10900], ['yeah', 10900, 16000],
    ]);
  });
  it('parses Spotify color-lyrics and YouTube Music timed lyrics', () => {
    const sp = parseSpotifyLyrics(JSON.stringify({ lyrics: { syncType: 'LINE_SYNCED', lines: [
      { startTimeMs: '1000', words: 'hello' }, { startTimeMs: '2500', words: '♪' }, { startTimeMs: '4000', words: 'bye' },
    ] } }))!;
    expect(sp.source).toBe('platform-lyrics');
    expect(sp.cues.map((c) => [c.text, c.startMs, c.endMs])).toEqual([['hello', 1000, 2500], ['bye', 4000, 10000]]);
    const ytm = parseYtmLyrics(JSON.stringify({ a: { b: [{ timedLyricsData: [
      { lyricLine: 'one', cueRange: { startTimeMilliseconds: '500', endTimeMilliseconds: '1500' } },
    ] }] } }))!;
    expect(ytm.cues[0]).toMatchObject({ startMs: 500, endMs: 1500, text: 'one' });
  });
  it('routes platform lyric URLs before generic caption detection', () => {
    const body = JSON.stringify({ lyrics: { syncType: 'LINE_SYNCED', lines: [{ startTimeMs: '0', words: 'hi' }] } });
    expect(parseCaptionPayload('https://spclient.wg.spotify.com/color-lyrics/v2/track/abc/image/x?format=json', 'application/json', body)?.format).toBe('spotify');
    expect(parseCaptionPayload('https://www.youtube.com/api/timedtext?v=x&fmt=json3', 'application/json', '{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"hi"}]}]}')?.source).toBe('captions');
  });
});

describe('lyric interval padding (SPEC_MUSIC §3)', () => {
  const track = parseLrc('[00:10.00]well damn it all\n[00:13.00]next')!;
  it('smooth/strict: ±400 ms around the estimated word, clamped to [lineStart − 100, lineEnd]', () => {
    const [iv] = resolveIntervals(track, matcher, 'strict');
    // 'damn' sits ~31–56% through the 3 s line: ≈10.94–11.69 s, padded ±400 ms.
    expect(iv!.startMs).toBeGreaterThan(10400);
    expect(iv!.endMs).toBeLessThan(12200);
    const early = resolveIntervals(parseLrc('[00:10.00]damn\n[00:13.00]x')!, matcher, 'strict')[0]!;
    expect(early.startMs).toBe(9900);
  });
  it('vault: whole line ±80 ms', () => {
    expect(resolveIntervals(track, matcher, 'vault')[0]).toMatchObject({ startMs: 9920, endMs: 13080 });
  });
});

describe('intro-offset alignment', () => {
  // LRCLIB lyrics start at 0 s; the music video has a 20 s skit first.
  const lrc = parseLrc([
    '[00:01.00]Walking through the midnight streets',
    '[00:05.00]Thinking about yesterday again',
    '[00:09.00]Nothing ever changes here',
    '[00:13.00]Damn these empty pockets',
  ].join('\n'))!;
  // Word-timed captions: each lyric line sung 20 s later, words spread over
  // ~3.5 s with ±150 ms of human jitter (what YouTube auto-captions look like).
  const jitter = [120, -150, 60, 0, -90, 140, -40, 100, -130, 30, 80, -60, 10, -110, 150, -20];
  let j = 0;
  const sung = (lineStartMs: number, text: string) => {
    const words = text.split(' ');
    return words.map((w, i) => {
      const t = lineStartMs + 20000 + Math.round((i / words.length) * 3500) + jitter[j++ % jitter.length]!;
      return { startMs: t, endMs: t + 300, text: w.toLowerCase() };
    });
  };
  const captions: CaptionTrack = {
    format: 'json3', granularity: 'word', source: 'captions',
    cues: [
      { startMs: 3000, endMs: 6000, text: 'skit talking', words: [{ startMs: 3000, endMs: 3300, text: 'skit' }, { startMs: 3300, endMs: 3600, text: 'talking' }] },
      ...lrc.cues.slice(0, 3).map((c) => ({ startMs: c.startMs + 20000, endMs: c.endMs + 20000, text: '', words: sung(c.startMs, c.text) })),
    ],
  };
  it('finds the 20 s offset within ±250 ms', () => {
    const off = computeIntroOffset(captions, lrc)!;
    expect(Math.abs(off - 20000)).toBeLessThanOrEqual(250);
  });
  it('refuses when fewer than 3 anchors agree', () => {
    const few = { ...captions, cues: [{ ...captions.cues[1]!, words: captions.cues[1]!.words!.slice(0, 2) }] };
    expect(computeIntroOffset(few, lrc)).toBeNull();
  });
  it('waterfall: aligned LRCLIB wins in strict, union in vault, skipped without anchor or duration match', () => {
    const strict = resolveMusicSources([captions], { track: lrc, durationMatch: false }, 'strict');
    expect(strict.status).toBe('synced');
    expect(strict.tracks).toHaveLength(1);
    expect(Math.abs(strict.tracks[0]!.cues[0]!.startMs - 21000)).toBeLessThanOrEqual(250);
    expect(resolveMusicSources([captions], { track: lrc, durationMatch: false }, 'vault').tracks).toHaveLength(2);
    expect(resolveMusicSources([], { track: lrc, durationMatch: false }, 'strict')).toMatchObject({ status: 'unindexed', tracks: [] });
    expect(resolveMusicSources([], { track: lrc, durationMatch: true }, 'strict').status).toBe('synced');
    expect(resolveMusicSources([captions], null, 'smooth').status).toBe('captions');
  });
  it('the shifted lyrics mute the profane line at its real time', () => {
    const res = resolveMusicSources([captions], { track: lrc, durationMatch: false }, 'vault');
    const ivs = res.tracks.flatMap((t) => resolveIntervals(t, matcher, 'vault'));
    // "Damn these empty pockets" is at 13 s in LRCLIB -> ~33 s in the video.
    expect(ivs.some((iv) => Math.abs(iv.startMs - 32920) <= 250)).toBe(true);
  });
  it('platform lyrics beat everything outside vault', () => {
    const platform: CaptionTrack = { format: 'spotify', granularity: 'cue', source: 'platform-lyrics', lyrics: true, cues: [{ startMs: 0, endMs: 1, text: 'x' }] };
    const r = resolveMusicSources([captions, platform], { track: lrc, durationMatch: true }, 'strict');
    expect(r.tracks).toEqual([platform]);
  });
});

describe('LRCLIB search selection', () => {
  it('prefers synced results within ±4 s of the media duration', () => {
    const pick = pickSearchResult([
      { duration: 200, syncedLyrics: 'a' },
      { duration: 231, syncedLyrics: 'b' },
      { duration: 230, syncedLyrics: null },
    ], 229);
    expect(pick).toMatchObject({ rec: { syncedLyrics: 'b' }, durationMatch: true });
    expect(pickSearchResult([{ duration: 180, syncedLyrics: 'a' }], 229)!.durationMatch).toBe(false);
    expect(pickSearchResult([{ duration: 229, syncedLyrics: 'a', instrumental: true }], 229)).toBeNull();
  });
});
