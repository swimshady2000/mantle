import { compileMatcher, optionsFromSettings, type Matcher } from '../audio/matcher';
import { parseCaptionPayload } from '../audio/parsers';
import { findActiveInterval, mergeIntervals, resolveIntervals } from '../audio/resolver';
import type { CaptionCue, CaptionTrack, MuteInterval, Settings } from '../shared/types';
import { isBridgeMessage } from './bridge';
import type { BackgroundLink } from './link';
import { muteControllerFor } from './mute-controller';

/** Start ducking slightly before the padded window so the 15 ms ramp has finished. */
const LEAD_MS = 30;
const CAPTION_SELECTORS = [
  '.ytp-caption-segment',
  '.captions-text',
  '.player-timedtext',
  '.player-timedtext-text-container',
  '.atvwebplayersdk-captions-text',
  '.dss-subtitle-renderer-line',
  '.vjs-text-track-cue',
  '.jw-text-track-cue',
  '.shaka-text-container',
  '[data-testid="CueBoxContainer"]',
  '[class*="caption-window"]',
  '[class*="subtitle" i]',
  '[class*="captions" i]',
].join(',');

export interface AudioDebugStats {
  intervals: number;
  tracks: number;
  granularity: 'word' | 'cue' | 'none';
  muting: boolean;
  path: 'gain' | 'muted' | 'idle';
  nextMuteInMs: number | null;
  /** How late (ms) the mute engaged relative to the padded window start, for natural crossings. */
  syncSamples: number;
  syncMeanMs: number;
  syncMaxMs: number;
  lastMatched: string | null;
}

/** SPEC.md Module D — caption-driven, frame-accurate muting and on-screen redaction. */
export class AudioShield {
  private matcher: Matcher;
  private tracks = new Map<string, CaptionTrack>();
  private intervals: MuteInterval[] = [];
  private pageKey = pageKeyOf(location.href);
  private loopRunning = false;
  private activeIdx = -1;
  private lastT = -1;
  private target: HTMLVideoElement | null = null;
  private attached = new Set<HTMLVideoElement>();
  private syncSamples: number[] = [];
  private lastMatched: string | null = null;
  private active = true;
  private redactorMo: MutationObserver | null = null;
  private trackScanTimer: ReturnType<typeof setInterval> | null = null;
  private originalCueText = new WeakMap<TextTrackCue, string>();
  private ttSizes = new WeakMap<TextTrack, number>();
  private extraIntervals: MuteInterval[] = [];

  constructor(
    private readonly link: BackgroundLink,
    private settings: Settings,
  ) {
    this.matcher = compileMatcher(optionsFromSettings(settings));
  }

  start(): void {
    window.addEventListener('message', (e) => {
      if (e.source !== window || !isBridgeMessage(e.data) || e.data.kind !== 'caption') return;
      this.checkPage();
      const track = parseCaptionPayload(e.data.url, e.data.contentType, e.data.body);
      if (track) this.addTrack(e.data.url, track);
    });
    document.addEventListener('play', (e) => this.onPlay(e), true);
    document.addEventListener('playing', (e) => this.onPlay(e), true);
    setInterval(() => this.checkPage(), 1000);
    this.trackScanTimer = setInterval(() => this.scanTextTracks(), 1500);
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) for (const v of this.attached) muteControllerFor(v).set('caption', false);
  }

  updateSettings(s: Settings): void {
    this.settings = s;
    this.matcher = compileMatcher(optionsFromSettings(s));
    this.rebuild();
  }

  /** External mute windows (Part 2 DRM index via the timeline hook). */
  setExternalIntervals(list: MuteInterval[]): void {
    this.extraIntervals = list;
    this.rebuild();
  }

  stats(): AudioDebugStats {
    const s = this.syncSamples;
    const video = this.target;
    let next: number | null = null;
    if (video) {
      const t = video.currentTime * 1000;
      const upcoming = this.intervals.find((iv) => iv.startMs > t);
      next = upcoming ? Math.round(upcoming.startMs - t) : null;
    }
    const gran = [...this.tracks.values()].some((t) => t.granularity === 'word')
      ? 'word'
      : this.tracks.size
        ? 'cue'
        : 'none';
    return {
      intervals: this.intervals.length,
      tracks: this.tracks.size,
      granularity: gran,
      muting: this.activeIdx >= 0,
      path: video ? muteControllerFor(video).path : 'idle',
      nextMuteInMs: next,
      syncSamples: s.length,
      syncMeanMs: s.length ? Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 10) / 10 : 0,
      syncMaxMs: s.length ? Math.round(Math.max(...s) * 10) / 10 : 0,
      lastMatched: this.lastMatched,
    };
  }

  // ---------------------------------------------------------------------
  // Tracks -> intervals
  // ---------------------------------------------------------------------

  private addTrack(key: string, track: CaptionTrack): void {
    this.tracks.set(key, track);
    this.rebuild();
    this.ensureRedactor();
  }

  private rebuild(): void {
    const all: MuteInterval[] = [...this.extraIntervals];
    for (const t of this.tracks.values()) all.push(...resolveIntervals(t, this.matcher, this.settings.mode));
    this.intervals = mergeIntervals(all);
    this.activeIdx = -1;
    if (this.intervals.length) this.kick();
  }

  private checkPage(): void {
    const key = pageKeyOf(location.href);
    if (key === this.pageKey) return;
    this.pageKey = key;
    this.tracks.clear();
    this.extraIntervals = [];
    this.intervals = [];
    this.activeIdx = -1;
    this.syncSamples = [];
    for (const v of this.attached) muteControllerFor(v).set('caption', false);
  }

  /** <track> elements / player-created TextTracks (generic HTML5 players). */
  private scanTextTracks(): void {
    if (!this.active) return;
    const videos = document.getElementsByTagName('video');
    if (videos.length) this.ensureRedactor();
    for (let i = 0; i < videos.length; i++) {
      const video = videos[i]!;
      const list = video.textTracks;
      let armed = false;
      for (let j = 0; j < list.length; j++) {
        const tt = list[j]!;
        if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
        if (tt.mode === 'showing') armed = true;
      }
      for (let j = 0; j < list.length; j++) {
        const tt = list[j]!;
        if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
        // Load cues without displaying them so muting works with CC off.
        if (tt.mode === 'disabled' && !armed) {
          tt.mode = 'hidden';
          armed = true;
        }
        const cues = tt.cues;
        if (!cues || cues.length === this.ttSizes.get(tt)) continue;
        this.ttSizes.set(tt, cues.length);
        const parsed: CaptionCue[] = [];
        for (let k = 0; k < cues.length; k++) {
          const cue = cues[k] as VTTCue;
          const original = this.originalCueText.get(cue) ?? cue.text;
          this.originalCueText.set(cue, original);
          const text = original.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          if (text) parsed.push({ startMs: cue.startTime * 1000, endMs: cue.endTime * 1000, text });
          // Redact the rendered cue too.
          const redacted = this.matcher.redact(original);
          if (redacted !== cue.text && 'text' in cue) cue.text = redacted;
        }
        if (parsed.length) this.addTrack(`tt:${j}:${tt.label}:${tt.language}`, { format: 'texttrack', granularity: 'cue', cues: parsed });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Frame-accurate mute loop
  // ---------------------------------------------------------------------

  private onPlay(e: Event): void {
    if (e.target instanceof HTMLVideoElement || e.target instanceof HTMLAudioElement) this.kick();
  }

  private kick(): void {
    if (this.loopRunning || !this.active || !this.intervals.length) return;
    this.loopRunning = true;
    this.schedule();
  }

  private schedule(): void {
    // rAF doesn't run in hidden tabs, but audible tabs aren't timer-throttled.
    if (document.hidden) setTimeout(() => this.tick(), 16);
    else requestAnimationFrame(() => this.tick());
  }

  private pickVideo(): HTMLVideoElement | null {
    let best: HTMLVideoElement | null = null;
    let bestArea = -1;
    const videos = document.getElementsByTagName('video');
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i]!;
      if (v.paused || v.ended) continue;
      const area = v.clientWidth * v.clientHeight;
      if (area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  private tick(): void {
    const video = this.pickVideo();
    if (!video || !this.active || !this.intervals.length) {
      this.loopRunning = false;
      if (this.target) muteControllerFor(this.target).set('caption', false);
      this.activeIdx = -1;
      this.lastT = -1;
      return;
    }
    if (video !== this.target) {
      if (this.target) muteControllerFor(this.target).set('caption', false);
      this.target = video;
      this.attached.add(video);
      this.lastT = -1;
    }
    const t = video.currentTime * 1000;
    const idx = findActiveInterval(this.intervals, t, LEAD_MS);
    muteControllerFor(video).set('caption', idx >= 0);
    if (idx >= 0 && idx !== this.activeIdx) {
      const iv = this.intervals[idx]!;
      this.lastMatched = iv.matchedText;
      this.link.stat('wordsMuted', Math.max(1, iv.matchedText.split(', ').length));
      // A natural crossing (not a seek): measure how late we engaged.
      if (this.lastT >= 0 && this.lastT < iv.startMs - LEAD_MS && t - this.lastT < 250) {
        this.syncSamples.push(t - (iv.startMs - LEAD_MS));
        if (this.syncSamples.length > 100) this.syncSamples.shift();
      }
    }
    this.activeIdx = idx;
    this.lastT = t;
    this.schedule();
  }

  // ---------------------------------------------------------------------
  // On-screen caption redaction
  // ---------------------------------------------------------------------

  private ensureRedactor(): void {
    if (this.redactorMo) return;
    this.redactorMo = new MutationObserver((records) => {
      if (!this.active || this.matcher.empty) return;
      const seen = new Set<Element>();
      for (const r of records) {
        const node = r.target.nodeType === Node.ELEMENT_NODE ? (r.target as Element) : r.target.parentElement;
        const box = node?.closest(CAPTION_SELECTORS);
        if (box && !seen.has(box)) {
          seen.add(box);
          this.redactElement(box);
        }
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== Node.ELEMENT_NODE) return;
          const el = n as Element;
          if (el.matches(CAPTION_SELECTORS)) this.redactElement(el);
          else el.querySelectorAll(CAPTION_SELECTORS).forEach((c) => this.redactElement(c));
        });
      }
    });
    this.redactorMo.observe(document.documentElement, { childList: true, characterData: true, subtree: true });
    document.querySelectorAll(CAPTION_SELECTORS).forEach((c) => this.redactElement(c));
  }

  private redactElement(el: Element): void {
    // Skip big page regions that happen to match [class*=caption].
    if ((el.textContent?.length ?? 0) > 600) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.nodeValue ?? '';
      if (!text.trim()) continue;
      const redacted = this.matcher.redact(text);
      if (redacted !== text) n.nodeValue = redacted;
    }
  }
}

function pageKeyOf(href: string): string {
  try {
    const u = new URL(href);
    const v = u.searchParams.get('v');
    return `${u.origin}${u.pathname}${v ? `?v=${v}` : ''}`;
  } catch {
    return href;
  }
}
