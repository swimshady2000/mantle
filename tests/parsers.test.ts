// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { detectFormat, parseCaptionPayload, parseClock, parseTtmlTime } from '../src/audio/parsers';

describe('time parsing', () => {
  it('parses clock and TTML expressions', () => {
    expect(parseClock('01:02:03.456')).toBe(3_723_456);
    expect(parseClock('02:03.5')).toBe(123_500);
    expect(parseClock('00:00:01,200')).toBe(1200);
    const timing = { tickRate: 10_000_000, frameRate: 25 };
    expect(parseTtmlTime('15000000t', timing)).toBe(1500);
    expect(parseTtmlTime('2.5s', timing)).toBe(2500);
    expect(parseTtmlTime('00:00:01:05', timing)).toBe(1200);
  });
});

describe('YouTube json3', () => {
  it('extracts per-word offsets', () => {
    const body = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 5000, id: 1, wpWinPosId: 1 },
        { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'what' }, { utf8: ' the', tOffsetMs: 300 }, { utf8: ' hell', tOffsetMs: 600 }] },
        { tStartMs: 4000, dDurationMs: 10, aAppend: 1, segs: [{ utf8: '\n' }] },
      ],
    });
    const t = parseCaptionPayload('https://www.youtube.com/api/timedtext?v=x&fmt=json3', 'application/json', body)!;
    expect(t.granularity).toBe('word');
    expect(t.cues).toHaveLength(1);
    expect(t.cues[0]!.words).toEqual([
      { startMs: 1000, endMs: 1300, text: 'what' },
      { startMs: 1300, endMs: 1600, text: 'the' },
      { startMs: 1600, endMs: 4000, text: 'hell' },
    ]);
  });
  it('manual captions are cue-level', () => {
    const body = JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello world' }] }] });
    expect(parseCaptionPayload('u', '', body)!.granularity).toBe('cue');
  });
});

describe('WebVTT / SRT', () => {
  it('parses cues, strips tags and entities', () => {
    const vtt = 'WEBVTT\n\nNOTE x\n\n1\n00:00:01.000 --> 00:00:03.500 align:start\n<v Bob>Oh &amp; <i>damn</i></v>\nsecond line\n\n00:04.000 --> 00:05.000\nok\n';
    const t = parseCaptionPayload('https://x/sub.vtt', 'text/vtt', vtt)!;
    expect(t.format).toBe('vtt');
    expect(t.cues).toEqual([
      { startMs: 1000, endMs: 3500, text: 'Oh & damn second line' },
      { startMs: 4000, endMs: 5000, text: 'ok' },
    ]);
  });
  it('reads YouTube inline word timestamps', () => {
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nwell<00:00:01.500><c> oh</c><00:00:02.000><c> crap</c>\n';
    const t = parseCaptionPayload('u.vtt', 'text/vtt', vtt)!;
    expect(t.granularity).toBe('word');
    expect(t.cues[0]!.words!.map((w) => [w.text, w.startMs, w.endMs])).toEqual([
      ['well', 1000, 1500], ['oh', 1500, 2000], ['crap', 2000, 3000],
    ]);
  });
  it('parses SRT', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nHi there\n\n2\n00:00:02,500 --> 00:00:04,000\nShit.\n';
    const t = parseCaptionPayload('x.srt', 'text/plain', srt)!;
    expect(t.format).toBe('srt');
    expect(t.cues[1]).toEqual({ startMs: 2500, endMs: 4000, text: 'Shit.' });
  });
});

describe('TTML / DFXP and YouTube XML', () => {
  it('parses Netflix-style tick TTML with <br/> and spans', () => {
    const ttml = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:tickRate="10000000">
 <body><div>
  <p begin="10000000t" end="25000000t"><span>Oh my</span><br/>God.</p>
  <p begin="30000000t" dur="10000000t">Fine.</p>
 </div></body></tt>`;
    const t = parseCaptionPayload('https://ipv4-c001.nflxvideo.net/?o=1', 'text/xml', ttml)!;
    expect(t.format).toBe('ttml');
    expect(t.cues).toEqual([
      { startMs: 1000, endMs: 2500, text: 'Oh my God.' },
      { startMs: 3000, endMs: 4000, text: 'Fine.' },
    ]);
  });
  it('parses srv3 with word segments and srv1', () => {
    const srv3 = '<timedtext format="3"><body><p t="1000" d="2000"><s>what</s><s t="400"> the</s><s t="800"> hell</s></p></body></timedtext>';
    const t3 = parseCaptionPayload('https://www.youtube.com/api/timedtext?fmt=srv3', 'text/xml', srv3)!;
    expect(t3.granularity).toBe('word');
    expect(t3.cues[0]!.words![2]).toEqual({ startMs: 1800, endMs: 3000, text: 'hell' });
    const srv1 = '<transcript><text start="1.5" dur="2">it&amp;#39;s damn cold</text></transcript>';
    expect(parseCaptionPayload('https://www.youtube.com/api/timedtext', 'text/xml', srv1)!.cues[0]).toEqual({
      startMs: 1500, endMs: 3500, text: "it's damn cold",
    });
  });
  it('ignores non-caption payloads', () => {
    expect(detectFormat('https://x/api.json', 'application/json', '{"a":1}')).toBeNull();
    expect(parseCaptionPayload('https://x/feed.xml', 'text/xml', '<rss><channel/></rss>')).toBeNull();
  });
});
