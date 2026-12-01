import type { CaptionTrack } from '../shared/types';

/** SPEC_MUSIC §3 Source 3: auto intro-offset alignment between YouTube captions and LRCLIB lyrics. */
export const ANCHOR_WORDS = 5;
export const MIN_AGREEING = 3;
export const AGREE_MS = 600;

interface TimedWord {
  word: string;
  t: number;
}

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '').replace(/'/g, '');

/** Word onsets: exact when word-timed, else estimated by character position in the line. */
function timedWords(track: CaptionTrack): TimedWord[] {
  const out: TimedWord[] = [];
  for (const cue of track.cues) {
    if (cue.words?.length) {
      for (const w of cue.words) out.push({ word: norm(w.text), t: w.startMs });
      continue;
    }
    const len = Math.max(1, cue.text.length);
    const dur = cue.endMs - cue.startMs;
    for (const m of cue.text.matchAll(/\S+/g)) out.push({ word: norm(m[0]), t: cue.startMs + ((m.index ?? 0) / len) * dur });
  }
  return out.filter((w) => w.word);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Returns the ms to ADD to LRCLIB timestamps, or null when fewer than 3 of the
 * first 5 distinctive (>4 char) lyric words agree within ±600 ms.
 */
export function computeIntroOffset(captions: CaptionTrack, lrc: CaptionTrack): number | null {
  const yt = timedWords(captions);
  const lyr = timedWords(lrc).filter((w) => w.word.length > 4);
  const deltas: number[] = [];
  let from = 0;
  for (const lw of lyr) {
    if (deltas.length >= ANCHOR_WORDS) break;
    const idx = yt.findIndex((w, i) => i >= from && w.word === lw.word);
    if (idx < 0) continue;
    deltas.push(yt[idx]!.t - lw.t);
    from = idx + 1;
  }
  if (deltas.length < MIN_AGREEING) return null;
  const m = median(deltas);
  const agreeing = deltas.filter((d) => Math.abs(d - m) <= AGREE_MS).length;
  return agreeing >= MIN_AGREEING ? Math.round(m) : null;
}

export function shiftTrack(track: CaptionTrack, offsetMs: number): CaptionTrack {
  return {
    ...track,
    cues: track.cues.map((c) => ({
      ...c,
      startMs: c.startMs + offsetMs,
      endMs: c.endMs + offsetMs,
      words: c.words?.map((w) => ({ ...w, startMs: w.startMs + offsetMs, endMs: w.endMs + offsetMs })),
    })),
  };
}
