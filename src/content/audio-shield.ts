import { compileMatcher, optionsFromSettings, type Matcher } from '../audio/matcher';
import { parseCaptionPayload } from '../audio/parsers';
import { findActiveInterval, mergeIntervals, resolveIntervals } from '../audio/resolver';
import { resolveMusicSources, type LrcCandidate } from '../music/waterfall';
import type { CaptionCue, CaptionTrack, MusicStatus, MuteInterval, Settings } from '../shared/types';
import { isBridgeMessage } from './bridge';
import type { BackgroundLink } from './link';
import { muteControllerFor, type DuckStyle } from './mute-controller';

/** Start ducking slightly before the padded window so the 15 ms ramp has finished. */
const LEAD_MS = 30;
/** Tab-level muting (Spotify) goes through the service worker: start earlier. */
const TAB_MUTE_LEAD_MS = 150;
export const CAPTION_SELECTORS = [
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
/** SPEC_MUSIC §5 lyric panels (YouTube Music, Spotify). These can be long. */
const LYRIC_SELECTORS = [
  '.description.ytmusic-description-shelf-renderer',
  'ytmusic-description-shelf-renderer',
  '[data-testid="lyrics-line"]',
  '[data-testid="fullscreen-lyric"]',
].join(',');
const ALL_REDACT_SELECTORS = `${CAPTION_SELECTORS},${LYRIC_SELECTORS}`;

/** Music context handed over by the MusicShield. */
export interface MusicContext {
  active: boolean;
  lrc: LrcCandidate | null;
  /** Spotify: the playing track, so lyrics fetched for other tracks are ignored. */
  trackId?: string | null;
  /** Human-readable "artist – title · lookup result" for the debug overlay. */
  label?: string;
}

export interface AudioDebugStats {
  intervals: number;
  tracks: number;
  granularity: 'word' | 'cue' | 'none';
  muting: boolean;
  path: 'gain' | 'muted' | 'tab' | 'idle';
  media: number;
  nextMuteInMs: number | null;
  /** How late (ms) the mute engaged relative to the padded window start, for natural crossings. */
  syncSamples: number;
  syncMeanMs: number;
  syncMaxMs: number;
  lastMatched: string | null;
  music: MusicStatus | null;
  introOffsetMs: number | null;
  musicLabel: string | null;
  musicSources: string;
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
  private target: HTMLMediaElement | null = null;
  private attached = new Set<HTMLMediaElement>();
  private music: MusicContext = { active: false, lrc: null };
  private musicStatus: MusicStatus | null = null;
  private introOffsetMs: number | null = null;
  private musicSources = '';
  /** Called whenever the radio-edit status changes (null = not a music page). */
  onMusicStatus: ((s: MusicStatus | null) => void) | null = null;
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

  /** SPEC_MUSIC: music detection + LRCLIB candidate from the MusicShield. */
  setMusicContext(ctx: MusicContext): void {
    this.music = ctx;
    if (ctx.active) this.ensureRedactor();
    this.rebuild();
  }

  /** Drop-out outside music; on music, the user's style (Vault always drops out). */
  private duckStyle(): DuckStyle {
    if (!this.music.active || this.settings.mode === 'vault') return 'drop-out';
    return this.settings.musicStyle;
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
      media: document.querySelectorAll('video, audio').length,
      music: this.musicStatus,
      introOffsetMs: this.introOffsetMs,
      musicLabel: this.music.active ? (this.music.label ?? null) : null,
      musicSources: this.musicSources,
    };
  }

  // ---------------------------------------------------------------------
  // Tracks -> intervals
  // ---------------------------------------------------------------------

  private addTrack(key: string, track: CaptionTrack): void {
    this.tracks.delete(key); // re-insert so the newest track is last
    this.tracks.set(key, track);
    this.rebuild();
    this.ensureRedactor();
  }

  private rebuild(): void {
    const all: MuteInterval[] = [...this.extraIntervals];
    let tracks = [...this.tracks.values()];
    let status: MusicStatus | null = null;
    this.introOffsetMs = null;
    if (this.music.active) {
      tracks = this.currentPlatformLyrics(tracks);
      const res = resolveMusicSources(tracks, this.music.lrc, this.settings.mode);
      this.musicSources = res.tracks.map((t) => `${t.format}${t.lyrics ? '' : ' captions'}`).join(' + ') || 'none';
      tracks = res.tracks;
      status = res.status;
      this.introOffsetMs = res.introOffsetMs;
    }
    if (status !== this.musicStatus) {
      this.musicStatus = status;
      this.onMusicStatus?.(status);
    }
    for (const t of tracks) all.push(...resolveIntervals(t, this.matcher, this.settings.mode));
    this.intervals = mergeIntervals(all);
    this.activeIdx = -1;
    if (this.intervals.length) this.kick();
  }

  /**
   * Music players keep lyrics for several songs around (Spotify prefetches).
   * Keep only the playing track's: matched by id when known, else the newest.
   */
  private currentPlatformLyrics(tracks: CaptionTrack[]): CaptionTrack[] {
    const platform = tracks.filter((t) => t.source === 'platform-lyrics');
    if (platform.length <= 1 && !this.music.trackId) return tracks;
    const id = this.music.trackId;
    const keep = id ? platform.filter((t) => t.sourceUrl?.includes(id)) : platform.slice(-1);
    return tracks.filter((t) => t.source !== 'platform-lyrics' || keep.includes(t));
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
        if (parsed.length) this.addTrack(`tt:${j}:${tt.label}:${tt.language}`, { format: 'texttrack', granularity: 'cue', cues: parsed, source: 'captions' });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Frame-accurate mute loop
  // ---------------------------------------------------------------------

  private onPlay(e: Event): void {
    if (e.target instanceof HTMLMediaElement) this.kick();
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

  /** The playing media element: the largest video, else any playing <audio> (music sites). */
  private pickVideo(): HTMLMediaElement | null {
    let best: HTMLMediaElement | null = null;
    let bestArea = -1;
    const media = document.querySelectorAll<HTMLMediaElement>('video, audio');
    for (let i = 0; i < media.length; i++) {
      const v = media[i]!;
      if (v.paused || v.ended) continue;
      const area = v instanceof HTMLVideoElement ? v.clientWidth * v.clientHeight : 0;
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
    const lead = location.hostname === 'open.spotify.com' ? TAB_MUTE_LEAD_MS : LEAD_MS;
    const idx = findActiveInterval(this.intervals, t, lead);
    muteControllerFor(video).set('caption', idx >= 0, this.duckStyle());
    if (idx >= 0 && idx !== this.activeIdx) {
      const iv = this.intervals[idx]!;
      this.lastMatched = iv.matchedText;
      this.link.stat('wordsMuted', Math.max(1, iv.matchedText.split(', ').length));
      // A natural crossing (not a seek): measure how late we engaged.
      if (this.lastT >= 0 && this.lastT < iv.startMs - lead && t - this.lastT < 250) {
        this.syncSamples.push(t - (iv.startMs - lead));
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
        const box = node?.closest(ALL_REDACT_SELECTORS);
        if (box && !seen.has(box)) {
          seen.add(box);
          this.redactElement(box);
        }
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== Node.ELEMENT_NODE) return;
          const el = n as Element;
          if (el.matches(ALL_REDACT_SELECTORS)) this.redactElement(el);
          else el.querySelectorAll(ALL_REDACT_SELECTORS).forEach((c) => this.redactElement(c));
        });
      }
    });
    this.redactorMo.observe(document.documentElement, { childList: true, characterData: true, subtree: true });
    document.querySelectorAll(ALL_REDACT_SELECTORS).forEach((c) => this.redactElement(c));
  }

  private redactElement(el: Element): void {
    // Skip big page regions that happen to match [class*=caption]; lyric panels may be long.
    const cap = el.matches(LYRIC_SELECTORS) ? 20_000 : 600;
    if ((el.textContent?.length ?? 0) > cap) return;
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
    // Spotify keeps playing across in-app navigation (e.g. opening /lyrics):
    // the page isn't the unit there, the track is (see currentPlatformLyrics).
    if (u.hostname === 'open.spotify.com') return u.origin;
    const v = u.searchParams.get('v');
    return `${u.origin}${u.pathname}${v ? `?v=${v}` : ''}`;
  } catch {
    return href;
  }
}
