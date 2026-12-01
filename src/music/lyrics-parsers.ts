import type { CaptionCue, CaptionTrack, CaptionWord } from '../shared/types';

/** SPEC_MUSIC §3: a lyric line never lasts longer than this. */
export const MAX_LINE_MS = 6000;

/** "[mm:ss.xx]" / "<mm:ss.xx>" body -> ms */
function lrcTime(mm: string, ss: string, frac = ''): number {
  return (+mm * 60 + +ss) * 1000 + Math.round(+`0.${frac || '0'}` * 1000);
}

/** Close each line at the next line's start (capped at 6 s); last words end with their line. */
function closeLines(cues: CaptionCue[], fallbackEndMs?: number): CaptionCue[] {
  cues.sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i]!;
    const next = cues[i + 1]?.startMs ?? (fallbackEndMs && fallbackEndMs > c.startMs ? fallbackEndMs : c.startMs + MAX_LINE_MS);
    c.endMs = c.startMs + Math.max(1, Math.min(next - c.startMs, MAX_LINE_MS));
    if (c.words?.length) {
      const last = c.words[c.words.length - 1]!;
      if (last.endMs <= last.startMs) last.endMs = Math.max(last.startMs + 1, c.endMs);
    }
  }
  return cues;
}

const WORD_TAG = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/;

/** Line-synced LRC and enhanced (word-level "<mm:ss.xx> word") LRC. */
export function parseLrc(body: string): CaptionTrack | null {
  const cues: CaptionCue[] = [];
  let wordLevel = false;
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const stamps: number[] = [];
    let m: RegExpExecArray | null;
    let rest = raw;
    // A line can carry several timestamps ("[00:12.00][01:30.00]chorus").
    while ((m = /^\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest))) {
      stamps.push(lrcTime(m[1]!, m[2]!, m[3]));
      rest = rest.slice(m[0].length);
    }
    if (!stamps.length) continue; // metadata ([ar:...]) or blank
    const body = rest.trim();
    for (const startMs of stamps) {
      if (WORD_TAG.test(body)) {
        const parts = body.split(/<(\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?)>/);
        const words: CaptionWord[] = [];
        let t = startMs;
        for (let i = 0; i < parts.length; i++) {
          if (i % 2 === 1) {
            const [mm, sec] = parts[i]!.split(':');
            const [ss, frac] = sec!.split(/[.:]/);
            t = lrcTime(mm!, ss!, frac);
            continue;
          }
          for (const w of parts[i]!.trim().split(/\s+/).filter(Boolean)) words.push({ startMs: t, endMs: t, text: w });
        }
        // Each word ends where the next begins; the last one is closed with the line.
        words.forEach((w, i) => (w.endMs = i + 1 < words.length ? Math.max(w.startMs + 1, words[i + 1]!.startMs) : w.startMs));
        if (words.length) {
          wordLevel = true;
          cues.push({ startMs, endMs: startMs, text: words.map((w) => w.text).join(' '), words });
        }
        continue;
      }
      if (body) cues.push({ startMs, endMs: startMs, text: body });
    }
  }
  if (!cues.length) return null;
  return { format: 'lrc', granularity: wordLevel ? 'word' : 'cue', cues: closeLines(cues), source: 'lrclib', lyrics: true };
}

/** Spotify Web Player `color-lyrics/v2/track/...` JSON. */
export function parseSpotifyLyrics(body: string): CaptionTrack | null {
  let data: { lyrics?: { syncType?: string; lines?: Array<{ startTimeMs?: string; words?: string; endTimeMs?: string }> } };
  try {
    data = JSON.parse(body) as typeof data;
  } catch {
    return null;
  }
  const lines = data.lyrics?.lines;
  if (!Array.isArray(lines) || data.lyrics?.syncType === 'UNSYNCED') return null;
  const cues = lines
    .map((l) => ({ startMs: Number(l.startTimeMs ?? NaN), endMs: Number(l.endTimeMs ?? 0), text: (l.words ?? '').replace(/♪/g, '').trim() }))
    .filter((c) => Number.isFinite(c.startMs));
  // Instrumental "♪" lines still bound the previous line, then drop out.
  const closed = closeLines(cues).filter((c) => c.text);
  return closed.length ? { format: 'spotify', granularity: 'cue', cues: closed, source: 'platform-lyrics', lyrics: true } : null;
}

/** Recursively find the first `timedLyricsData` array in a YouTube Music browse/next response. */
function findTimedLyrics(node: unknown, depth = 0): unknown[] | null {
  if (!node || typeof node !== 'object' || depth > 40) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const r = findTimedLyrics(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  const o = node as Record<string, unknown>;
  if (Array.isArray(o.timedLyricsData)) return o.timedLyricsData;
  for (const v of Object.values(o)) {
    const r = findTimedLyrics(v, depth + 1);
    if (r) return r;
  }
  return null;
}

/** YouTube Music timed lyrics (`timedLyricsData` with `cueRange`). */
export function parseYtmLyrics(body: string): CaptionTrack | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const list = findTimedLyrics(data) as Array<{ lyricLine?: string; cueRange?: { startTimeMilliseconds?: string; endTimeMilliseconds?: string } }> | null;
  if (!list) return null;
  const cues: CaptionCue[] = [];
  for (const l of list) {
    const s = Number(l.cueRange?.startTimeMilliseconds);
    const en = Number(l.cueRange?.endTimeMilliseconds);
    const text = (l.lyricLine ?? '').replace(/♪/g, '').trim();
    if (Number.isFinite(s) && text) cues.push({ startMs: s, endMs: Number.isFinite(en) && en > s ? en : s, text });
  }
  if (!cues.length) return null;
  cues.sort((a, b) => a.startMs - b.startMs);
  // Keep the platform's end times when present, else close like LRC.
  cues.forEach((c, i) => {
    if (c.endMs <= c.startMs) c.endMs = Math.min(cues[i + 1]?.startMs ?? c.startMs + MAX_LINE_MS, c.startMs + MAX_LINE_MS);
  });
  return { format: 'ytm-lyrics', granularity: 'cue', cues, source: 'platform-lyrics', lyrics: true };
}
