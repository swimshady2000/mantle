import { parseSpotifyLyrics, parseYtmLyrics } from '../../music/lyrics-parsers';
import type { CaptionCue, CaptionFormat, CaptionTrack, CaptionWord } from '../../shared/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function clean(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** "01:02:03.456", "02:03.456", "01:02:03,456" -> ms */
export function parseClock(ts: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(ts.trim());
  if (!m) return NaN;
  const [, h = '0', mm = '0', ss = '0', frac = '0'] = m;
  return ((+h * 60 + +mm) * 60 + +ss) * 1000 + Math.round(+frac.padEnd(3, '0'));
}

// ---------------------------------------------------------------------------
// YouTube json3 (per-word tOffsetMs for auto captions)
// ---------------------------------------------------------------------------

interface Json3 {
  events?: Array<{
    tStartMs?: number;
    dDurationMs?: number;
    aAppend?: number;
    segs?: Array<{ utf8?: string; tOffsetMs?: number }>;
  }>;
}

export function parseJson3(body: string | Json3): CaptionTrack | null {
  let data: Json3;
  try {
    data = typeof body === 'string' ? (JSON.parse(body) as Json3) : body;
  } catch {
    return null;
  }
  if (!Array.isArray(data.events)) return null;
  const cues: CaptionCue[] = [];
  let wordLevel = false;
  for (const ev of data.events) {
    if (!ev.segs?.length || ev.tStartMs == null) continue;
    const start = ev.tStartMs;
    const end = start + (ev.dDurationMs ?? 0);
    const segs = ev.segs.filter((s) => s.utf8 && s.utf8.trim() && s.utf8 !== '\n');
    if (!segs.length) continue;
    const hasOffsets = segs.length > 1 || segs.some((s) => s.tOffsetMs != null);
    if (hasOffsets) {
      wordLevel = true;
      const words: CaptionWord[] = segs.map((s, i) => {
        const ws = start + (s.tOffsetMs ?? 0);
        const next = segs[i + 1];
        const we = next ? start + (next.tOffsetMs ?? 0) : Math.max(end, ws + 1);
        return { startMs: ws, endMs: Math.max(we, ws + 1), text: s.utf8!.trim() };
      });
      cues.push({ startMs: start, endMs: Math.max(end, words[words.length - 1]!.endMs), text: words.map((w) => w.text).join(' '), words });
    } else {
      cues.push({ startMs: start, endMs: end, text: segs.map((s) => s.utf8).join('').replace(/\s+/g, ' ').trim() });
    }
  }
  return { format: 'json3', granularity: wordLevel ? 'word' : 'cue', cues };
}

// ---------------------------------------------------------------------------
// WebVTT (incl. YouTube's inline <00:00:01.234> word timestamps) and SRT
// ---------------------------------------------------------------------------

const TIMING_RE = /^\s*((?:\d+:)?\d{1,2}:\d{1,2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{1,2}[.,]\d{1,3})/;

export function parseVttOrSrt(body: string, format: 'vtt' | 'srt'): CaptionTrack | null {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const cues: CaptionCue[] = [];
  let wordLevel = false;
  for (let i = 0; i < lines.length; i++) {
    const timing = TIMING_RE.exec(lines[i]!);
    if (!timing) continue;
    const startMs = parseClock(timing[1]!);
    const endMs = parseClock(timing[2]!);
    const textLines: string[] = [];
    while (i + 1 < lines.length && lines[i + 1]!.trim() !== '') textLines.push(lines[++i]!);
    const raw = textLines.join(' ');
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

    // Karaoke-style inline timestamps: "<00:00:01.200><c> word</c>"
    if (/<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>/.test(raw)) {
      const words: CaptionWord[] = [];
      const parts = raw.split(/<((?:\d+:)?\d{1,2}:\d{2}\.\d{3})>/);
      let t = startMs;
      for (let p = 0; p < parts.length; p++) {
        if (p % 2 === 1) {
          t = parseClock(parts[p]!);
          continue;
        }
        const text = clean(parts[p]!);
        for (const w of text.split(' ').filter(Boolean)) words.push({ startMs: t, endMs: t, text: w });
      }
      for (let w = 0; w < words.length; w++) {
        const next = words[w + 1];
        words[w]!.endMs = Math.max(words[w]!.startMs + 1, next && next.startMs > words[w]!.startMs ? next.startMs : endMs);
      }
      if (words.length) {
        wordLevel = true;
        cues.push({ startMs, endMs, text: words.map((w) => w.text).join(' '), words });
        continue;
      }
    }
    const text = clean(raw);
    if (text) cues.push({ startMs, endMs, text });
  }
  if (!cues.length) return null;
  // YouTube VTT repeats the previous line in each rolling cue; drop exact dupes.
  const seen = new Set<string>();
  const unique = cues.filter((c) => {
    const k = `${c.startMs}|${c.endMs}|${c.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { format, granularity: wordLevel ? 'word' : 'cue', cues: unique };
}

// ---------------------------------------------------------------------------
// TTML / DFXP (Netflix, Prime, Hulu, Disney) and YouTube timedtext XML
// ---------------------------------------------------------------------------

interface TtmlTiming {
  tickRate: number;
  frameRate: number;
}

/** TTML time expressions: clock (with frames), offset (h|m|s|ms|f|t). */
export function parseTtmlTime(expr: string | null, timing: TtmlTiming): number {
  if (!expr) return NaN;
  const e = expr.trim();
  const off = /^([\d.]+)(h|m|s|ms|f|t)$/.exec(e);
  if (off) {
    const v = parseFloat(off[1]!);
    switch (off[2]) {
      case 'h': return v * 3_600_000;
      case 'm': return v * 60_000;
      case 's': return v * 1000;
      case 'ms': return v;
      case 'f': return (v / timing.frameRate) * 1000;
      case 't': return (v / timing.tickRate) * 1000;
    }
  }
  const frames = /^(\d+):(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(e);
  if (frames) {
    const [, h, m, s, f] = frames;
    return ((+h! * 60 + +m!) * 60 + +s!) * 1000 + (parseFloat(f!) / timing.frameRate) * 1000;
  }
  return parseClock(e);
}

function nodeText(el: Element): string {
  let out = '';
  el.childNodes.forEach((n) => {
    if (n.nodeType === 3) out += n.textContent ?? '';
    else if (n.nodeType === 1) {
      const name = (n as Element).localName;
      out += name === 'br' ? ' ' : nodeText(n as Element);
    }
  });
  return out;
}

export function parseXmlCaptions(body: string): CaptionTrack | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(body, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return null;
  const root = doc.documentElement;

  // YouTube srv1: <transcript><text start="1.2" dur="3.4">…</text></transcript>
  if (root.localName === 'transcript') {
    const cues: CaptionCue[] = [];
    for (const t of Array.from(root.getElementsByTagName('text'))) {
      const s = parseFloat(t.getAttribute('start') ?? '');
      const d = parseFloat(t.getAttribute('dur') ?? '0');
      const text = clean(decodeEntities(t.textContent ?? ''));
      if (Number.isFinite(s) && text) cues.push({ startMs: s * 1000, endMs: (s + d) * 1000, text });
    }
    return cues.length ? { format: 'yt-xml', granularity: 'cue', cues } : null;
  }

  // YouTube srv3: <timedtext><body><p t="ms" d="ms"><s t="offset">word</s>…</p>
  if (root.localName === 'timedtext') {
    const cues: CaptionCue[] = [];
    let wordLevel = false;
    for (const p of Array.from(root.getElementsByTagName('p'))) {
      const start = parseInt(p.getAttribute('t') ?? '', 10);
      const end = start + parseInt(p.getAttribute('d') ?? '0', 10);
      if (!Number.isFinite(start)) continue;
      const segs = Array.from(p.getElementsByTagName('s'));
      if (segs.length) {
        const words: CaptionWord[] = segs
          .map((s) => ({ startMs: start + parseInt(s.getAttribute('t') ?? '0', 10), endMs: end, text: (s.textContent ?? '').trim() }))
          .filter((w) => w.text);
        words.forEach((w, i) => (w.endMs = Math.max(w.startMs + 1, words[i + 1]?.startMs ?? end)));
        if (words.length) {
          wordLevel = true;
          cues.push({ startMs: start, endMs: end, text: words.map((w) => w.text).join(' '), words });
        }
      } else {
        const text = clean(p.textContent ?? '');
        if (text) cues.push({ startMs: start, endMs: end, text });
      }
    }
    return cues.length ? { format: 'yt-xml', granularity: wordLevel ? 'word' : 'cue', cues } : null;
  }

  // TTML / DFXP
  if (root.localName === 'tt') {
    const attr = (name: string) =>
      root.getAttribute(`ttp:${name}`) ?? root.getAttributeNS('http://www.w3.org/ns/ttml#parameter', name);
    const timing: TtmlTiming = {
      tickRate: parseFloat(attr('tickRate') ?? '') || 10_000_000,
      frameRate: (parseFloat(attr('frameRate') ?? '') || 30) * (parseFrameMultiplier(attr('frameRateMultiplier')) ?? 1),
    };
    const cues: CaptionCue[] = [];
    // Match by localName so prefixed documents (<tt:p>) work too.
    const paragraphs = Array.from(root.getElementsByTagName('*')).filter((el) => el.localName === 'p');
    for (const p of paragraphs) {
      const start = parseTtmlTime(p.getAttribute('begin'), timing);
      let end = parseTtmlTime(p.getAttribute('end'), timing);
      if (!Number.isFinite(end)) end = start + parseTtmlTime(p.getAttribute('dur'), timing);
      const text = nodeText(p).replace(/\s+/g, ' ').trim();
      if (Number.isFinite(start) && Number.isFinite(end) && text) cues.push({ startMs: start, endMs: end, text });
    }
    cues.sort((a, b) => a.startMs - b.startMs);
    return cues.length ? { format: 'ttml', granularity: 'cue', cues } : null;
  }
  return null;
}

function parseFrameMultiplier(v: string | null): number | null {
  if (!v) return null;
  const [a, b] = v.split(/\s+/).map(Number);
  return a && b ? a / b : null;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export function detectFormat(url: string, contentType: string, body: string): CaptionFormat | null {
  const head = body.trimStart().slice(0, 200);
  if (head.startsWith('{') && body.includes('"events"')) return 'json3';
  if (head.startsWith('WEBVTT')) return 'vtt';
  if (head.startsWith('<')) {
    if (/<tt[\s>]|<tt:tt/.test(body.slice(0, 2000))) return 'ttml';
    if (/<transcript|<timedtext/.test(body.slice(0, 2000))) return 'yt-xml';
    return null;
  }
  if (/-->/.test(head) || /^\d+\s*\n\d{1,2}:\d{2}:\d{2},\d{3}/.test(body.trimStart())) {
    return /\d{2}:\d{2}:\d{2},\d{3}/.test(body.slice(0, 500)) ? 'srt' : 'vtt';
  }
  if (/vtt/i.test(contentType) || /\.vtt(\?|$)/i.test(url)) return 'vtt';
  return null;
}

/** Platform lyric endpoints (SPEC_MUSIC §3 Source 1), checked before generic captions. */
export function isSpotifyLyricsUrl(url: string): boolean {
  return /\/color-lyrics\/v\d+\/track\//.test(url);
}
export function isYtmLyricsUrl(url: string): boolean {
  return /music\.youtube\.com\/youtubei\/v1\/(?:browse|next)/.test(url);
}

export function parseCaptionPayload(url: string, contentType: string, body: string): CaptionTrack | null {
  if (isSpotifyLyricsUrl(url)) return withUrl(parseSpotifyLyrics(body), url);
  if (isYtmLyricsUrl(url)) return withUrl(parseYtmLyrics(body), url);
  const format = detectFormat(url, contentType, body);
  let track: CaptionTrack | null = null;
  switch (format) {
    case 'json3': track = parseJson3(body); break;
    case 'vtt': track = parseVttOrSrt(body, 'vtt'); break;
    case 'srt': track = parseVttOrSrt(body, 'srt'); break;
    case 'ttml':
    case 'yt-xml': track = parseXmlCaptions(body); break;
    default: return null;
  }
  if (!track || !track.cues.length) return null;
  track.source = 'captions';
  return withUrl(track, url);
}

function withUrl(track: CaptionTrack | null, url: string): CaptionTrack | null {
  if (!track || !track.cues.length) return null;
  track.sourceUrl = url;
  return track;
}
