/**
 * SPEC_ADS Layer 3: live-caption commercial heuristic. A rolling 8 s window of
 * caption text is scored; "game return" phrases reset it instantly.
 */
export const WINDOW_MS = 8000;
export const AD_THRESHOLD = 3;
/** Safety valve: lift if nothing ad-like has been seen for this long. */
export const MAX_QUIET_HOLD_MS = 180_000;

const CTA: Array<[RegExp, number]> = [
  [/ask your doctor/, 2],
  [/side effects/, 2],
  [/call now/, 2],
  [/1-?800/, 2],
  [/\b[a-z0-9-]+\.com\b/, 1],
  [/\bvisit\s/, 1],
  [/terms apply/, 2],
  [/void where prohibited/, 2],
  [/gambling problem/, 2],
  [/starting at \$/, 2],
  [/offer ends/, 2],
  [/brought to you by/, 2],
];
const HANDOFF = /we'?ll be right back|after these messages|stay tuned|word from our sponsors/;
const GAME_RETURN =
  /welcome back|back here at|first down|second down|third down|fourth down|yard line|touchdown|kickoff|snaps the ball|timeout|\bfoul\b|free throw|\bpitch\b|inning|power play/;

interface Entry {
  t: number;
  score: number;
}

export class CaptionAdScorer {
  private entries: Entry[] = [];
  private musicSince: number | null = null;
  private engaged = false;
  private lastAdAt = 0;

  /** Feed one caption line seen at time `tMs` (wall clock). */
  push(rawText: string, tMs: number): void {
    const text = rawText.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (GAME_RETURN.test(text)) {
      this.entries = [];
      this.musicSince = null;
      this.engaged = false;
      return;
    }
    let score = 0;
    for (const [re, w] of CTA) if (re.test(text)) score += w;
    if (HANDOFF.test(text)) score += 3;
    // Music-only captions lasting > 3 s.
    if (/^[♪♫\s]+$/.test(text)) {
      this.musicSince ??= tMs;
      if (tMs - this.musicSince > 3000) score += 1;
    } else {
      this.musicSince = null;
    }
    if (score) {
      this.entries.push({ t: tMs, score });
      this.lastAdAt = tMs;
    }
    this.evaluate(tMs);
  }

  /** Current adScore over the last 8 s. */
  score(tMs: number): number {
    this.entries = this.entries.filter((e) => tMs - e.t <= WINDOW_MS);
    return this.entries.reduce((a, e) => a + e.score, 0);
  }

  /** Whether Layer 3 says a commercial is on. Sticky until a game-return cue. */
  isAd(tMs: number): boolean {
    this.evaluate(tMs);
    return this.engaged;
  }

  reset(): void {
    this.entries = [];
    this.musicSince = null;
    this.engaged = false;
  }

  private evaluate(tMs: number): void {
    if (this.score(tMs) >= AD_THRESHOLD) this.engaged = true;
    else if (this.engaged && tMs - this.lastAdAt > MAX_QUIET_HOLD_MS) this.engaged = false;
  }
}
