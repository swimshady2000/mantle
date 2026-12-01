import { CaptionAdScorer } from '../ads/captions';
import { adapterFor, type AdAdapter } from '../ads/platforms';
import { HlsTimeline, inBreak, parseDashBreaks, type AdBreak } from '../ads/scte';
import { DEFAULT_ROI, detectScorebug, fingerprint, FP_H, FP_W, GRID_H, GRID_W, ScorebugLock, similarity, type Fingerprint, type Roi } from '../ads/scorebug';
import type { RuntimeResponse, Settings, SponsorSegment } from '../shared/types';
import { CAPTION_SELECTORS } from './audio-shield';
import { isBridgeMessage } from './bridge';
import { muteControllerFor } from './mute-controller';
import { placeOver } from './overlay';

const TICK_MS = 100;
const SCOREBUG_MS = 500;
const AUTO_CALIBRATE_MS = 12_000;
const MANUAL_CALIBRATE_MS = 3_000;

type Layer = 'dom' | 'scte' | 'captions' | 'scorebug' | 'sponsor';

export interface CommercialDebug {
  engaged: boolean;
  layers: Layer[];
  manual: boolean;
  breaks: number;
  scorebug: 'off' | 'calibrating' | 'locked';
  similarity: number | null;
}

/**
 * SPEC_ADS Module K. Never blocks or alters ad requests: the ad keeps playing
 * underneath while we mute (via the shared MuteController, so a profanity or
 * safety mute is never lifted by us) and cover the player (below the safety
 * blackout overlay, which always stays on top).
 */
export class CommercialShield {
  private enabled = false;
  private active = false;
  private adapter: AdAdapter | null = adapterFor(location.hostname);
  private domAd = false;
  private domDirty = true;
  private mo: MutationObserver | null = null;
  private hls = new Map<string, HlsTimeline>();
  private dashBreaks = new Map<string, AdBreak[]>();
  private sponsor: { videoId: string; segs: SponsorSegment[] } | null = null;
  private scorer = new CaptionAdScorer();
  private lastCaption = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private target: HTMLMediaElement | null = null;

  // Scorebug
  private sbCanvas: HTMLCanvasElement | null = null;
  private sbRoi: Roi | null = null;
  private sbRef: Fingerprint | null = null;
  private sbLock = new ScorebugLock();
  private sbFrames: Uint8ClampedArray[] = [];
  private sbCalibrateUntil = 0;
  private sbManual = false;
  private sbLastAt = 0;
  private sbSim: number | null = null;
  private sbTainted = new WeakSet<HTMLMediaElement>();
  private autoTried = new WeakSet<HTMLMediaElement>();

  // Engagement
  private prevLayers = new Set<Layer>();
  private manual = false;
  /** "End Shield Now" / manual disengage: ignore auto layers until they all clear. */
  private suppressed = false;
  /** "Show Video (Keep Muted)" for the current break. */
  private revealVideo = false;
  private engagedAt = 0;
  private engaged = false;
  private layers: Layer[] = [];

  private overlay: HTMLDivElement | null = null;
  private hud: HTMLDivElement | null = null;

  constructor(private settings: Settings) {}

  start(): void {
    window.addEventListener('message', (e) => {
      if (e.source !== window || !isBridgeMessage(e.data) || e.data.kind !== 'manifest' || !this.enabled) return;
      this.ingestManifest(e.data.url, e.data.body);
    });
    chrome.runtime.onMessage.addListener((m: { t?: string }) => {
      if (m?.t === 'commercialToggle' && this.enabled && this.pickVideo()) this.toggleManual();
    });
    document.addEventListener('fullscreenchange', () => this.place(true));
    document.addEventListener('mousemove', (e) => this.onMouse(e), { passive: true });
  }

  updateSettings(s: Settings): void {
    this.settings = s;
    this.apply();
  }

  setActive(on: boolean): void {
    this.active = on;
    this.apply();
  }

  debug(): CommercialDebug {
    return {
      engaged: this.engaged,
      layers: this.layers,
      manual: this.manual,
      breaks: this.allBreaks().length,
      scorebug: this.sbRef ? 'locked' : this.sbCalibrateUntil ? 'calibrating' : 'off',
      similarity: this.sbSim == null ? null : Math.round(this.sbSim * 100) / 100,
    };
  }

  private apply(): void {
    const on = this.active && this.settings.commercialShield;
    this.enabled = on;
    if (on && !this.timer) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
      this.observeDom();
    } else if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.mo?.disconnect();
      this.mo = null;
      this.setEngaged(false, []);
      this.hud?.remove();
      this.hud = null;
    }
    if (this.engaged) this.setEngaged(true, this.layers); // restyle
  }

  // ---------------------------------------------------------------------
  // Layer 1: platform DOM
  // ---------------------------------------------------------------------

  private observeDom(): void {
    if (!this.adapter || this.mo) return;
    this.mo = new MutationObserver(() => {
      if (this.domDirty) return;
      this.domDirty = true;
      requestAnimationFrame(() => this.tick());
    });
    const go = () => this.mo?.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-a-target', 'data-testid', 'aria-label'] });
    if (document.documentElement) go();
  }

  // ---------------------------------------------------------------------
  // Layer 2: SCTE-35
  // ---------------------------------------------------------------------

  private ingestManifest(url: string, body: string): void {
    const key = url.split('?')[0]!;
    if (body.includes('#EXTM3U')) {
      let tl = this.hls.get(key);
      if (!tl) this.hls.set(key, (tl = new HlsTimeline()));
      tl.ingest(body);
    } else {
      this.dashBreaks.set(key, parseDashBreaks(body));
    }
    this.tick();
  }

  private allBreaks(): AdBreak[] {
    const out: AdBreak[] = [];
    for (const tl of this.hls.values()) out.push(...tl.breaks);
    for (const b of this.dashBreaks.values()) out.push(...b);
    if (this.sponsor) for (const s of this.sponsor.segs) out.push({ startSec: s.startSec, endSec: s.endSec, source: 'hls' });
    return out;
  }

  // ---------------------------------------------------------------------
  // Sponsor reads (optional)
  // ---------------------------------------------------------------------

  private syncSponsor(): void {
    if (!this.settings.sponsorBlock || !/(^|\.)youtube\.com$/.test(location.hostname)) {
      this.sponsor = null;
      return;
    }
    const v = new URL(location.href).searchParams.get('v');
    if (!v || this.sponsor?.videoId === v) return;
    this.sponsor = { videoId: v, segs: [] };
    void (chrome.runtime.sendMessage({ t: 'sponsorSegments', videoId: v }) as Promise<RuntimeResponse<SponsorSegment[]>>)
      .then((r) => {
        if (r?.ok && this.sponsor?.videoId === v) this.sponsor.segs = r.data;
      })
      .catch(() => undefined);
  }

  // ---------------------------------------------------------------------
  // Layer 3: live captions
  // ---------------------------------------------------------------------

  private feedCaptions(video: HTMLMediaElement, now: number): void {
    const parts: string[] = [];
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      const cues = tracks[i]!.activeCues;
      if (cues) for (let j = 0; j < cues.length; j++) parts.push((cues[j] as VTTCue).text ?? '');
    }
    document.querySelectorAll(CAPTION_SELECTORS).forEach((el) => {
      const t = el.textContent ?? '';
      if (t.length < 300) parts.push(t);
    });
    const text = parts.join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    // Music-only captions count by duration, so re-feed them each tick.
    if (text && (text !== this.lastCaption || /^[♪♫\s]+$/.test(text))) this.scorer.push(text, now);
    this.lastCaption = text;
  }

  // ---------------------------------------------------------------------
  // Layer 4: scorebug lock
  // ---------------------------------------------------------------------

  private grab(video: HTMLVideoElement, roi: Roi | null, w: number, h: number): Uint8ClampedArray | null {
    if (this.sbTainted.has(video) || !video.videoWidth) return null;
    this.sbCanvas ??= document.createElement('canvas');
    const c = this.sbCanvas;
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (roi) ctx.drawImage(video, roi.x * vw, roi.y * vh, roi.w * vw, roi.h * vh, 0, 0, w, h);
      else ctx.drawImage(video, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h).data;
    } catch {
      // Cross-origin or DRM: pixels are unreadable (SPEC_ADS: Layer 4 needs tabCapture there).
      this.sbTainted.add(video);
      return null;
    }
  }

  /** Start collecting 160x90 frames; when done, lock onto the detected bar. */
  private calibrate(manual: boolean): void {
    this.sbFrames = [];
    this.sbRef = null;
    this.sbRoi = null;
    this.sbLock.reset();
    this.sbManual = manual;
    this.sbCalibrateUntil = performance.now() + (manual ? MANUAL_CALIBRATE_MS : AUTO_CALIBRATE_MS);
    this.renderHud();
  }

  private unlock(): void {
    this.sbRef = null;
    this.sbRoi = null;
    this.sbCalibrateUntil = 0;
    this.sbLock.reset();
    this.sbSim = null;
    this.renderHud();
  }

  private runScorebug(video: HTMLMediaElement, now: number): void {
    if (!(video instanceof HTMLVideoElement) || video.paused) return;
    // 2 Hz while watching the game (SPEC_ADS); 4 Hz while calibrating (12 frames in a
    // 3 s manual lock); every tick during a break, so the game comes back as soon as
    // the 1 s confirmation hold allows (one 64x24 read per tick is negligible).
    const gap = this.sbCalibrateUntil ? SCOREBUG_MS / 2 : this.sbLock.state === 'commercial' ? 0 : SCOREBUG_MS;
    if (now - this.sbLastAt < gap - 20) return;
    this.sbLastAt = now;
    // Live streams calibrate themselves; anything else waits for the HUD button.
    if (!this.sbRef && !this.sbCalibrateUntil && video.duration === Infinity && !this.autoTried.has(video)) {
      this.autoTried.add(video);
      this.calibrate(false);
    }
    if (this.sbCalibrateUntil) {
      const f = this.grab(video, null, GRID_W, GRID_H);
      if (!f) {
        this.sbCalibrateUntil = 0;
        this.renderHud();
        return;
      }
      this.sbFrames.push(new Uint8ClampedArray(f));
      if (now < this.sbCalibrateUntil) return;
      const roi = detectScorebug(this.sbFrames) ?? (this.sbManual ? DEFAULT_ROI : null);
      this.sbFrames = [];
      this.sbCalibrateUntil = 0;
      if (roi) {
        const px = this.grab(video, roi, FP_W, FP_H);
        if (px) {
          this.sbRoi = roi;
          this.sbRef = fingerprint(px);
        }
      }
      this.renderHud();
      return;
    }
    if (!this.sbRef || !this.sbRoi) return;
    const px = this.grab(video, this.sbRoi, FP_W, FP_H);
    if (!px) return;
    this.sbSim = similarity(this.sbRef, fingerprint(px));
    this.sbLock.update(this.sbSim, now);
  }

  // ---------------------------------------------------------------------
  // Engagement
  // ---------------------------------------------------------------------

  private pickVideo(): HTMLMediaElement | null {
    let best: HTMLMediaElement | null = null;
    let area = -1;
    for (const v of document.getElementsByTagName('video')) {
      if (v.ended || (v.paused && v !== this.target)) continue;
      const a = v.clientWidth * v.clientHeight;
      if (a > area) {
        best = v;
        area = a;
      }
    }
    return best;
  }

  private tick(): void {
    if (!this.enabled) return;
    const now = performance.now();
    const video = this.pickVideo();
    if (video !== this.target) {
      if (this.target) muteControllerFor(this.target).set('commercial', false);
      this.target = video;
      this.scorer.reset();
      this.unlock();
      this.renderHud();
    }
    if (!video) {
      this.setEngaged(false, []);
      return;
    }
    if (this.domDirty) {
      this.domDirty = false;
      this.domAd = this.adapter?.isAd(document) ?? false;
    }
    this.syncSponsor();
    const live = video.duration === Infinity;
    if (live) this.feedCaptions(video, now);
    this.runScorebug(video, now);

    const layers: Layer[] = [];
    if (this.domAd) layers.push('dom');
    const t = video.currentTime;
    const b = inBreak(this.allBreaks(), t);
    if (b) layers.push(this.sponsor?.segs.some((s) => t >= s.startSec && t < s.endSec) ? 'sponsor' : 'scte');
    if (live && this.scorer.isAd(Date.now())) layers.push('captions');
    if (this.sbRef && this.sbLock.state === 'commercial') layers.push('scorebug');

    // A layer going from "ad" to "game" lifts a manual engage (SPEC_ADS §3 shortcut).
    for (const l of this.prevLayers) if (!layers.includes(l)) this.manual = false;
    this.prevLayers = new Set(layers);
    if (!layers.length) {
      this.suppressed = false;
      if (!this.manual) this.revealVideo = false;
    }
    const auto = layers.length > 0 && !this.suppressed;
    this.setEngaged(auto || this.manual, layers);
  }

  private toggleManual(): void {
    if (this.engaged) {
      this.manual = false;
      if (this.prevLayers.size) this.suppressed = true;
    } else {
      this.manual = true;
      this.suppressed = false;
    }
    this.tick();
  }

  private setEngaged(on: boolean, layers: Layer[]): void {
    this.layers = layers;
    if (on !== this.engaged) {
      this.engaged = on;
      this.engagedAt = performance.now();
      if (!on) this.revealVideo = false;
    }
    const style = this.settings.commercialStyle;
    if (this.target) muteControllerFor(this.target).set('commercial', on, 'drop-out');
    this.target?.toggleAttribute('data-aegis-commercial', on);
    const cover = on && style !== 'mute-only' && !this.revealVideo;
    if (cover) this.renderOverlay();
    else if (this.overlay) this.overlay.style.display = 'none';
    if (cover || this.hud) this.place(false);
  }

  // ---------------------------------------------------------------------
  // UI: overlay + mini HUD
  // ---------------------------------------------------------------------

  private renderOverlay(): void {
    if (!this.target) return;
    if (!this.overlay) {
      const div = document.createElement('div');
      div.className = 'aegis-ad-overlay';
      this.overlay = div;
    }
    const ov = this.overlay;
    const gameday = this.settings.commercialStyle === 'gameday';
    ov.dataset.style = this.settings.commercialStyle;
    if (gameday && !ov.querySelector('.aegis-ad-title')) {
      ov.replaceChildren();
      const panel = document.createElement('div');
      panel.className = 'aegis-ad-panel';
      const title = document.createElement('div');
      title.className = 'aegis-ad-title';
      title.textContent = 'Commercial Shield Active';
      const timer = document.createElement('div');
      timer.className = 'aegis-ad-timer';
      const status = document.createElement('div');
      status.className = 'aegis-ad-status';
      const row = document.createElement('div');
      row.className = 'aegis-ad-actions';
      const show = document.createElement('button');
      show.type = 'button';
      show.textContent = 'Show Video (Keep Muted)';
      show.dataset.action = 'reveal';
      const end = document.createElement('button');
      end.type = 'button';
      end.textContent = 'End Shield Now';
      end.dataset.action = 'end';
      for (const btn of [show, end]) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (btn.dataset.action === 'reveal') this.revealVideo = true;
          else {
            this.manual = false;
            this.suppressed = this.prevLayers.size > 0;
          }
          this.tick();
        });
      }
      row.append(show, end);
      panel.append(title, timer, status, row);
      ov.append(panel);
    } else if (!gameday && ov.firstChild) {
      ov.replaceChildren();
    }
    ov.style.display = 'flex';
    if (gameday) this.updateTimer();
  }

  private updateTimer(): void {
    const ov = this.overlay;
    if (!ov || ov.style.display === 'none') return;
    const s = Math.floor((performance.now() - this.engagedAt) / 1000);
    const timer = ov.querySelector('.aegis-ad-timer');
    if (timer) timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    const status = ov.querySelector('.aegis-ad-status');
    if (status) {
      status.textContent = this.sbRef
        ? 'Waiting for scoreboard / game return…'
        : this.manual
          ? 'Shielded by you. Press Alt+Shift+A to end.'
          : 'Waiting for the game to return…';
    }
  }

  private renderHud(): void {
    const video = this.target;
    if (!this.enabled || !(video instanceof HTMLVideoElement) || this.sbTainted.has(video)) {
      this.hud?.remove();
      this.hud = null;
      return;
    }
    if (!this.hud) {
      const hud = document.createElement('div');
      hud.className = 'aegis-ad-hud';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.sbRef || this.sbCalibrateUntil) this.unlock();
        else this.calibrate(true);
      });
      hud.append(btn);
      this.hud = hud;
    }
    const btn = this.hud.firstElementChild as HTMLButtonElement;
    btn.textContent = this.sbRef ? '🏈 Scoreboard locked (unlock)' : this.sbCalibrateUntil ? '🏈 Finding scoreboard…' : '🏈 Lock Scoreboard';
    this.hud.dataset.state = this.sbRef ? 'locked' : this.sbCalibrateUntil ? 'calibrating' : 'off';
    this.place(false);
  }

  private onMouse(e: MouseEvent): void {
    if (!this.hud || !this.target) return;
    const r = this.target.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    this.hud.dataset.hover = inside ? '1' : '0';
  }

  private place(reparent: boolean): void {
    const video = this.target;
    if (!video) return;
    if (this.overlay && this.overlay.style.display !== 'none') {
      placeOver(this.overlay, video, reparent);
      this.updateTimer();
    }
    if (this.hud) {
      placeOver(this.hud, video, reparent);
      this.hud.style.height = '0px';
    }
  }
}
