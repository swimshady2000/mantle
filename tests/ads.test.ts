// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { AD_THRESHOLD, CaptionAdScorer } from '../src/ads/captions';
import { adapterFor } from '../src/ads/platforms';
import { HlsTimeline, inBreak, isoDurationSec, parseDashBreaks } from '../src/ads/scte';
import { detectScorebug, fingerprint, FP_H, FP_W, GRID_H, GRID_W, ScorebugLock, similarity } from '../src/ads/scorebug';

const vod = (body: string, seq = 0) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${seq}\n${body}`;
const segs = (from: number, n: number) => Array.from({ length: n }, (_, i) => `#EXTINF:2.0,\nseg${from + i}.ts`).join('\n');

describe('SCTE-35: HLS', () => {
  it('maps CUE-OUT / CUE-IN onto the media timeline', () => {
    const tl = new HlsTimeline();
    const b = tl.ingest(vod(`${segs(0, 3)}\n#EXT-X-CUE-OUT:4.0\n${segs(3, 2)}\n#EXT-X-CUE-IN\n${segs(5, 3)}\n#EXT-X-ENDLIST`));
    expect(b).toEqual([{ startSec: 6, endSec: 10, source: 'hls' }]);
    expect(inBreak(b, 5.9)).toBeNull();
    expect(inBreak(b, 6)).not.toBeNull();
    expect(inBreak(b, 10)).toBeNull();
  });
  it('uses DURATION when no CUE-IN is in the window, and closes open breaks from a later live window', () => {
    const tl = new HlsTimeline();
    expect(tl.ingest(vod(`${segs(100, 2)}\n#EXT-X-CUE-OUT:DURATION=30\n${segs(102, 1)}`, 100))).toEqual([{ startSec: 4, endSec: 34, source: 'hls' }]);
    const tl2 = new HlsTimeline();
    expect(tl2.ingest(vod(`${segs(100, 2)}\n#EXT-X-CUE-OUT\n${segs(102, 2)}`, 100))[0]!.endSec).toBe(Infinity);
    // Sliding window: seq 101.. now, cue-in after seq 104 -> break ends at 10 s.
    const after = tl2.ingest(vod(`${segs(101, 4)}\n#EXT-X-CUE-IN\n${segs(105, 1)}`, 101));
    expect(after).toEqual([{ startSec: 4, endSec: 10, source: 'hls' }]);
  });
  it('reads EXT-X-DATERANGE SCTE35-OUT and HLS interstitials; ignores master playlists', () => {
    const tl = new HlsTimeline();
    const b = tl.ingest(vod(`${segs(0, 1)}\n#EXT-X-DATERANGE:ID="ad1",START-DATE="2026-01-01T00:00:02Z",PLANNED-DURATION=15,SCTE35-OUT=0xFC30\n${segs(1, 2)}`));
    expect(b).toEqual([{ startSec: 2, endSec: 17, source: 'hls' }]);
    const i = new HlsTimeline().ingest(vod(`${segs(0, 2)}\n#EXT-X-DATERANGE:ID="i",CLASS="com.apple.hls.interstitial",DURATION=10\n${segs(2, 1)}`));
    expect(i[0]).toMatchObject({ startSec: 4, endSec: 14 });
    expect(new HlsTimeline().ingest('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8')).toEqual([]);
  });
});

describe('SCTE-35: DASH', () => {
  it('parses ISO durations', () => {
    expect(isoDurationSec('PT1M30.5S')).toBe(90.5);
    expect(isoDurationSec('PT1H')).toBe(3600);
  });
  it('finds scte35 EventStreams and ad Periods', () => {
    const mpd = `<MPD><Period id="content-1" start="PT0S" duration="PT60S">
        <EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="90000">
          <Event presentationTime="1800000" duration="2700000" id="1"><Signal/></Event>
        </EventStream>
      </Period>
      <Period id="dai-ad-break-2" duration="PT15S"></Period>
      <Period id="content-2" duration="PT60S"></Period>
      <Period id="download" duration="PT5S"></Period></MPD>`;
    expect(parseDashBreaks(mpd)).toEqual([
      { startSec: 20, endSec: 50, source: 'dash' },
      { startSec: 60, endSec: 75, source: 'dash' },
    ]);
  });
});

describe('Layer 3: caption heuristics', () => {
  it('engages on ad copy within 8 s and resets on a game-return cue', () => {
    const s = new CaptionAdScorer();
    s.push('Third and long from the 40 yard line', 0);
    expect(s.isAd(0)).toBe(false);
    s.push("We'll be right back after these messages", 1000);
    expect(s.isAd(1000)).toBe(true);
    s.push('Ask your doctor if it is right for you', 4000);
    expect(s.isAd(30_000)).toBe(true); // sticky through quiet stretches
    s.push('Welcome back to the fourth quarter', 60_000);
    expect(s.isAd(60_000)).toBe(false);
  });
  it('needs enough evidence inside the window', () => {
    const s = new CaptionAdScorer();
    s.push('visit our booth', 0);
    s.push('learn more at example.com', 9000); // first one has aged out
    expect(s.score(9000)).toBeLessThan(AD_THRESHOLD);
    expect(s.isAd(9000)).toBe(false);
  });
  it('counts long music-only captions', () => {
    const s = new CaptionAdScorer();
    for (let t = 0; t <= 6000; t += 500) s.push('♪ ♪', t);
    expect(s.score(6000)).toBeGreaterThanOrEqual(AD_THRESHOLD);
  });
});

// ---------------------------------------------------------------------------
// Scorebug
// ---------------------------------------------------------------------------

function seeded(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

/** 64x24 scorebug: navy bar, white top/bottom borders, two team colour blocks, digits that change. */
function bar(digits: number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(FP_W * FP_H * 4);
  for (let y = 0; y < FP_H; y++) {
    for (let x = 0; x < FP_W; x++) {
      let c = [20, 30, 90];
      if (y < 2 || y >= FP_H - 2) c = [240, 240, 240];
      else if (x < 10) c = [200, 30, 30];
      else if (x >= 54) c = [30, 160, 60];
      else if (x >= 28 && x < 36 && y > 6 && y < 18 && ((x + y + digits) % 3 === 0)) c = [255, 255, 255];
      px.set([...c, 255], (y * FP_W + x) * 4);
    }
  }
  return px;
}

function noise(seed: number, w = FP_W, h = FP_H): Uint8ClampedArray {
  const r = seeded(seed);
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i += 4) px.set([r() * 255, r() * 255, r() * 255, 255], i);
  return px;
}

describe('Layer 4: scorebug lock', () => {
  it('scorebug with changing clock digits stays similar; commercial footage does not', () => {
    const ref = fingerprint(bar(0));
    expect(similarity(ref, fingerprint(bar(1)))).toBeGreaterThan(0.85);
    expect(similarity(ref, fingerprint(noise(7)))).toBeLessThan(0.45);
    const flat = new Uint8ClampedArray(FP_W * FP_H * 4).fill(200);
    expect(similarity(ref, fingerprint(flat))).toBeLessThan(0.45);
  });
  it('hysteresis ignores a 2 s replay wipe, engages after 3 s, lifts after 1 s of scorebug', () => {
    const lock = new ScorebugLock();
    const timeline: Array<[number, number]> = [];
    for (let t = 0; t < 30_000; t += 500) {
      const sim = (t >= 5000 && t < 7000) || (t >= 10_000 && t < 25_000) ? 0.2 : 0.9;
      timeline.push([t, lock.update(sim, t) === 'commercial' ? 1 : 0]);
    }
    const on = timeline.filter(([, c]) => c).map(([t]) => t);
    expect(on.some((t) => t < 10_000)).toBe(false); // replay ignored
    expect(on[0]).toBe(13_000); // ~3.0 s into the break
    expect(on[on.length - 1]).toBeLessThan(26_000); // lifted within 1 s of return
  });
  it('auto-detects a static bar over moving footage in the bottom 20%', () => {
    const frames: Uint8ClampedArray[] = [];
    for (let f = 0; f < 12; f++) {
      const px = noise(100 + f, GRID_W, GRID_H);
      for (let y = 76; y < 86; y++) {
        for (let x = 20; x < 120; x++) {
          const border = y === 76 || y === 85 || x === 20 || x === 119;
          px.set(border ? [250, 250, 250, 255] : [20, 30, 90, 255], (y * GRID_W + x) * 4);
        }
      }
      frames.push(px);
    }
    const roi = detectScorebug(frames)!;
    expect(roi).not.toBeNull();
    expect(roi.x).toBeCloseTo(20 / GRID_W, 1);
    expect(roi.y).toBeGreaterThan(0.8);
    expect(roi.w).toBeGreaterThan(0.5);
  });
});

describe('Layer 1: platform adapters', () => {
  it('picks the right adapter per host', () => {
    expect(adapterFor('tv.youtube.com')!.name).toBe('youtube-tv');
    expect(adapterFor('www.youtube.com')!.name).toBe('youtube');
    expect(adapterFor('www.hulu.com')!.name).toBe('hulu');
    expect(adapterFor('example.com')).toBeNull();
  });
  it('detects YouTube ad state from the player class', () => {
    document.body.innerHTML = '<div id="movie_player" class="html5-video-player"></div>';
    const yt = adapterFor('www.youtube.com')!;
    expect(yt.isAd(document)).toBe(false);
    document.getElementById('movie_player')!.classList.add('ad-showing');
    expect(yt.isAd(document)).toBe(true);
  });
});
