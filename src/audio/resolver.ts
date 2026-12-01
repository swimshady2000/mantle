import type { CaptionCue, CaptionTrack, MuteInterval, ShieldMode } from '../shared/types';
import type { Matcher } from './matcher';

export const WORD_PAD_MS = 90;
export const CUE_PAD_VAULT_MS = 50;
export const CUE_ESTIMATE_PAD_MS = 450;
/** Last word of an ASR event has no "next word" to bound it. */
const MAX_WORD_MS = 1200;

/**
 * Turns caption text + timing into mute intervals (SPEC.md Module D.2):
 *  - word timing  -> [wordStart - 90, wordEnd + 90]
 *  - cue timing   -> Vault: whole cue ±50; Smooth/Strict: character-ratio
 *                    estimate ±450, clamped to the cue.
 */
export function resolveIntervals(track: CaptionTrack, matcher: Matcher, mode: ShieldMode): MuteInterval[] {
  if (matcher.empty) return [];
  const out: MuteInterval[] = [];
  for (const cue of track.cues) {
    if (cue.words?.length) resolveWordCue(cue, cue.words, matcher, out);
    else resolveSentenceCue(cue, matcher, mode, out);
  }
  return mergeIntervals(out);
}

function resolveWordCue(cue: CaptionCue, words: NonNullable<CaptionCue['words']>, matcher: Matcher, out: MuteInterval[]): void {
  // Join words with single spaces and remember where each starts in the joined string.
  const offsets: number[] = [];
  let text = '';
  for (const w of words) {
    if (text) text += ' ';
    offsets.push(text.length);
    text += w.text.trim();
  }
  for (const m of matcher.findAll(text)) {
    let first = -1;
    let last = -1;
    for (let i = 0; i < words.length; i++) {
      const ws = offsets[i]!;
      const we = ws + words[i]!.text.trim().length;
      if (we > m.start && ws < m.end) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) continue;
    const wFirst = words[first]!;
    const wLast = words[last]!;
    const end = Math.min(wLast.endMs, wLast.startMs + MAX_WORD_MS);
    out.push({
      startMs: Math.max(0, wFirst.startMs - WORD_PAD_MS),
      endMs: end + WORD_PAD_MS,
      category: m.category,
      matchedText: m.text,
    });
  }
}

function resolveSentenceCue(cue: CaptionCue, matcher: Matcher, mode: ShieldMode, out: MuteInterval[]): void {
  const matches = matcher.findAll(cue.text);
  if (!matches.length) return;
  if (mode === 'vault') {
    out.push({
      startMs: Math.max(0, cue.startMs - CUE_PAD_VAULT_MS),
      endMs: cue.endMs + CUE_PAD_VAULT_MS,
      category: matches[0]!.category,
      matchedText: matches.map((m) => m.text).join(', '),
    });
    return;
  }
  const len = Math.max(1, cue.text.length);
  const dur = cue.endMs - cue.startMs;
  for (const m of matches) {
    const t0 = cue.startMs + (m.start / len) * dur;
    const t1 = cue.startMs + (m.end / len) * dur;
    out.push({
      startMs: Math.max(cue.startMs, t0 - CUE_ESTIMATE_PAD_MS),
      endMs: Math.min(cue.endMs, t1 + CUE_ESTIMATE_PAD_MS),
      category: m.category,
      matchedText: m.text,
    });
  }
}

/** Sort and merge overlapping/touching windows. */
export function mergeIntervals(list: MuteInterval[]): MuteInterval[] {
  const sorted = [...list].sort((a, b) => a.startMs - b.startMs);
  const out: MuteInterval[] = [];
  for (const iv of sorted) {
    const prev = out[out.length - 1];
    if (prev && iv.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, iv.endMs);
      if (!prev.matchedText.includes(iv.matchedText)) prev.matchedText += `, ${iv.matchedText}`;
    } else {
      out.push({ ...iv });
    }
  }
  return out;
}

/**
 * Binary search for the interval containing `tMs` (with `leadMs` lookahead so
 * the gain ramp finishes before the word starts). Returns its index or -1.
 */
export function findActiveInterval(intervals: readonly MuteInterval[], tMs: number, leadMs = 0): number {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const iv = intervals[mid]!;
    if (tMs < iv.startMs - leadMs) hi = mid - 1;
    else if (tMs >= iv.endMs) lo = mid + 1;
    else return mid;
  }
  return -1;
}
