import { decide, decideOnError } from '../shared/decision';
import type { ScanResult, Settings, TimelineEvent, Verdict, VisionBackend } from '../shared/types';
import type { BackgroundLink } from './link';
import { lumaOf, meanLumaDiff } from './luma';
import { muteControllerFor } from './mute-controller';

const SAMPLE_MS = 250; // 4 Hz luma sampling
const HEARTBEAT_MS = 1000; // scan at least this often while playing
const BLOCKED_HEARTBEAT_MS = 500; // re-check faster while blacked out
const WASM_CUT_GAP_MS = 500;
const SCENE_CUT = 18; // mean |Δluma| on a 0-255 scale over a 16x16 thumbnail
const CLEAR_SAFE_FRAMES = 2;
const CLEAR_MIN_MS = 1500;
const FRAME_SIZE = 224;
const MIN_VIDEO_PX = 80;

type State = 'pending' | 'clear' | 'blocked';

interface Guard {
  video: HTMLVideoElement;
  state: State;
  reason: string | null;
  timer: ReturnType<typeof setInterval> | null;
  prevLuma: Float32Array | null;
  lastScanAt: number;
  inflight: string | null;
  safeStreak: number;
  lastUnsafeAt: number;
  tainted: boolean;
  /** Tainted + flagged: captures would only see our own overlay, so hold until the source changes. */
  latched: boolean;
  overlay: HTMLDivElement | null;
  timelineBlocked: boolean;
  cutPending: boolean;
}

/** Tiny shared canvases: one 16x16 for luma, one 224x224 for model frames. */
const lumaCanvas = document.createElement('canvas');
lumaCanvas.width = lumaCanvas.height = 16;
const lumaCtx = lumaCanvas.getContext('2d', { willReadFrequently: true })!;
const frameCanvas = document.createElement('canvas');
frameCanvas.width = frameCanvas.height = FRAME_SIZE;
const frameCtx = frameCanvas.getContext('2d')!;

function isDrm(video: HTMLVideoElement): boolean {
  return !!(video as HTMLVideoElement & { mediaKeys?: unknown }).mediaKeys;
}

/** SPEC.md Module C — non-DRM real-time frame shield with a CPU scene-cut gate. */
export class VideoShield {
  private guards = new Map<HTMLVideoElement, Guard>();
  private mo: MutationObserver;
  private backend: VisionBackend = 'none';
  private active = true;
  private overlayLoop = false;
  private timeline: TimelineEvent[] = [];
  private timelineLoop = false;

  constructor(
    private readonly link: BackgroundLink,
    private settings: Settings,
  ) {
    this.mo = new MutationObserver((records) => {
      for (const r of records)
        r.addedNodes.forEach((n) => {
          if (n instanceof HTMLVideoElement) this.attach(n);
          else if (n instanceof Element && n.firstElementChild) for (const v of n.getElementsByTagName('video')) this.attach(v);
        });
    });
  }

  start(): void {
    this.mo.observe(document, { childList: true, subtree: true });
    for (const v of document.getElementsByTagName('video')) this.attach(v);
    document.addEventListener('fullscreenchange', () => this.repositionOverlays(true));
    setInterval(() => this.gc(), 5000);
  }

  updateSettings(s: Settings): void {
    this.settings = s;
  }

  setActive(active: boolean): void {
    this.active = active;
    for (const g of this.guards.values()) {
      if (!active) {
        this.stopSampling(g);
        this.setState(g, 'clear', null);
      } else {
        this.setState(g, 'pending', null);
        this.evaluate(g);
      }
    }
  }

  /** Part 2 hook: exact-millisecond blackouts from a DRM timestamp index. */
  setTimeline(events: TimelineEvent[]): void {
    this.timeline = [...events].sort((a, b) => a.startMs - b.startMs);
    this.runTimeline();
  }

  stats() {
    let clear = 0;
    let blocked = 0;
    for (const g of this.guards.values()) g.state === 'blocked' ? blocked++ : g.state === 'clear' && clear++;
    return { videos: this.guards.size, clear, blocked, backend: this.backend };
  }

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------

  private attach(video: HTMLVideoElement): void {
    if (this.guards.has(video)) return;
    const g: Guard = {
      video, state: 'pending', reason: null, timer: null, prevLuma: null, lastScanAt: 0, inflight: null,
      safeStreak: 0, lastUnsafeAt: 0, tainted: false, latched: false, overlay: null, timelineBlocked: false, cutPending: false,
    };
    this.guards.set(video, g);
    video.setAttribute('data-aegis-video', 'pending');
    const reset = () => {
      g.prevLuma = null;
      g.tainted = false;
      g.latched = false;
      g.safeStreak = 0;
      if (this.active) this.setState(g, 'pending', null);
      this.evaluate(g);
    };
    video.addEventListener('loadeddata', reset);
    video.addEventListener('emptied', reset);
    video.addEventListener('play', () => this.startSampling(g));
    video.addEventListener('playing', () => this.startSampling(g));
    video.addEventListener('pause', () => this.stopSampling(g));
    video.addEventListener('ended', () => this.stopSampling(g));
    video.addEventListener('seeked', () => this.scan(g, true));
    this.evaluate(g);
    if (!video.paused) this.startSampling(g);
  }

  private gc(): void {
    for (const [v, g] of this.guards) {
      if (!v.isConnected) {
        this.stopSampling(g);
        g.overlay?.remove();
        muteControllerFor(v).set('video', false);
        this.guards.delete(v);
      }
    }
  }

  /** Initial decision for a (re)loaded video: inspect a frame, the poster, or apply the DRM policy. */
  private evaluate(g: Guard): void {
    if (!this.active) return this.setState(g, 'clear', null);
    const v = g.video;
    if (isDrm(v)) {
      // Widevine frames read back black. Vault keeps DRM covered; other modes
      // rely on the timeline hook (Part 2 DRM index).
      return this.settings.mode === 'vault'
        ? this.setState(g, 'blocked', 'Protected video can’t be inspected on-device (Vault mode)')
        : this.setState(g, 'clear', null);
    }
    if (v.readyState >= 2) return this.scan(g, true);
    if (v.poster) {
      const jobId = this.link.nextId('p');
      void this.link.scan(jobId, { kind: 'url', url: v.poster }, 60).then((r) => {
        if (g.state === 'pending' && v.readyState < 2) this.applyResult(g, r);
      });
    }
  }

  // ---------------------------------------------------------------------
  // Sampling: 16x16 luma diff gate -> model scan
  // ---------------------------------------------------------------------

  private startSampling(g: Guard): void {
    if (g.timer || !this.active) return;
    g.timer = setInterval(() => this.sample(g), SAMPLE_MS);
    this.sample(g);
    if (this.timeline.length) this.runTimeline();
  }

  private stopSampling(g: Guard): void {
    if (g.timer) clearInterval(g.timer);
    g.timer = null;
  }

  private sample(g: Guard): void {
    const v = g.video;
    if (v.paused || v.readyState < 2 || isDrm(v)) return;
    if (v.clientWidth < MIN_VIDEO_PX && v.clientHeight < MIN_VIDEO_PX) {
      if (g.state === 'pending') this.setState(g, 'clear', null);
      return;
    }
    const now = performance.now();
    const heartbeat = g.state === 'blocked' ? BLOCKED_HEARTBEAT_MS : HEARTBEAT_MS;
    // On the WASM fallback the heartbeat stays at 1 Hz and scene-cut scans are
    // spaced ≥500 ms apart, keeping laptop fans quiet.
    const minGap = this.backend === 'wasm' ? WASM_CUT_GAP_MS : SAMPLE_MS;
    let cut = false;
    if (!g.tainted) {
      try {
        lumaCtx.drawImage(v, 0, 0, 16, 16);
        const luma = lumaOf(lumaCtx.getImageData(0, 0, 16, 16).data);
        cut = !g.prevLuma || meanLumaDiff(luma, g.prevLuma) > SCENE_CUT;
        g.prevLuma = luma;
      } catch {
        g.tainted = true; // cross-origin without CORS
      }
    }
    // Remember a cut until we can act on it (a scan may be in flight).
    if (cut) g.cutPending = true;
    const due = now - g.lastScanAt >= heartbeat;
    if ((g.cutPending && now - g.lastScanAt >= minGap) || due) this.scan(g, false);
  }

  private scan(g: Guard, force: boolean): void {
    if (!this.active || g.inflight || (g.latched && !force)) return;
    const v = g.video;
    if (v.readyState < 2) return;
    g.lastScanAt = performance.now();
    g.cutPending = false;
    const jobId = this.link.nextId('v');
    g.inflight = jobId;

    if (!g.tainted) {
      try {
        frameCtx.drawImage(v, 0, 0, FRAME_SIZE, FRAME_SIZE);
        const dataUrl = frameCanvas.toDataURL('image/jpeg', 0.8);
        void this.link.scan(jobId, { kind: 'dataUrl', dataUrl }, 90, true).then((r) => this.onScan(g, jobId, r));
        return;
      } catch {
        g.tainted = true;
      }
    }
    this.scanTainted(g, jobId);
  }

  /**
   * Cross-origin video we can't read. Vault/Strict keep it covered; Smooth
   * reveals it and inspects screenshots of the visible tab instead.
   */
  private scanTainted(g: Guard, jobId: string): void {
    if (this.settings.mode !== 'smooth') {
      g.inflight = null;
      this.setState(g, 'blocked', 'This video can’t be inspected on-device');
      return;
    }
    if (g.state === 'pending') this.setState(g, 'clear', null);
    if (g.state === 'blocked') {
      g.inflight = null;
      return; // latched
    }
    const r = g.video.getBoundingClientRect();
    void this.link
      .captureFrame(jobId, { x: r.left, y: r.top, w: r.width, h: r.height, dpr: devicePixelRatio })
      .then((res) => {
        this.onScan(g, jobId, res);
        if (g.state === 'blocked') g.latched = true;
      });
  }

  private onScan(g: Guard, jobId: string, r: ScanResult): void {
    if (g.inflight === jobId) g.inflight = null;
    this.applyResult(g, r);
  }

  private applyResult(g: Guard, r: ScanResult): void {
    if (!this.active) return;
    let verdict: Verdict;
    if (r.ok) {
      this.backend = r.backend;
      verdict = decide(r.scores, this.settings);
    } else {
      if (r.error === 'cancelled' || r.error === 'queue_full' || r.error === 'timeout') return;
      verdict = decideOnError(r.error, this.settings.mode);
    }
    const now = performance.now();
    if (verdict === 'blocked') {
      g.safeStreak = 0;
      g.lastUnsafeAt = now;
      if (g.state !== 'blocked') this.link.stat('videoBlackouts');
      this.setState(g, 'blocked', 'Mantle shielded this scene');
      return;
    }
    if (g.state === 'blocked') {
      // Hysteresis: 2 consecutive safe frames and ≥1.5 s since the last unsafe one.
      g.safeStreak++;
      if (g.safeStreak >= CLEAR_SAFE_FRAMES && now - g.lastUnsafeAt >= CLEAR_MIN_MS && !g.timelineBlocked) {
        this.setState(g, 'clear', null);
      }
    } else {
      this.setState(g, 'clear', null);
    }
  }

  // ---------------------------------------------------------------------
  // Blackout: attribute (CSS filter) + fixed overlay + mute
  // ---------------------------------------------------------------------

  private setState(g: Guard, state: State, reason: string | null): void {
    g.state = state;
    g.reason = reason;
    g.video.setAttribute('data-aegis-video', state);
    muteControllerFor(g.video).set('video', state === 'blocked');
    if (state === 'blocked') this.showOverlay(g);
    else this.hideOverlay(g);
  }

  private showOverlay(g: Guard): void {
    if (!g.overlay) {
      const div = document.createElement('div');
      div.className = 'aegis-video-overlay';
      div.setAttribute('aria-hidden', 'true');
      g.overlay = div;
    }
    g.overlay.textContent = g.reason ?? '';
    g.overlay.dataset.visible = '1';
    g.overlay.style.display = 'flex';
    this.placeOverlay(g);
    if (!this.overlayLoop) {
      this.overlayLoop = true;
      const loop = () => {
        const any = this.repositionOverlays(false);
        if (any) requestAnimationFrame(loop);
        else this.overlayLoop = false;
      };
      requestAnimationFrame(loop);
    }
  }

  private hideOverlay(g: Guard): void {
    if (!g.overlay) return;
    g.overlay.dataset.visible = '0';
    g.overlay.style.display = 'none';
  }

  /** Keeps overlays glued to their videos (scroll, resize, fullscreen). Returns whether any is visible. */
  private repositionOverlays(reparent: boolean): boolean {
    let any = false;
    for (const g of this.guards.values()) {
      if (g.overlay?.dataset.visible !== '1') continue;
      any = true;
      this.placeOverlay(g, reparent);
    }
    return any;
  }

  private placeOverlay(g: Guard, reparent = false): void {
    const ov = g.overlay!;
    // In fullscreen only descendants of the fullscreen element are painted.
    const host = document.fullscreenElement && document.fullscreenElement !== g.video ? document.fullscreenElement : document.documentElement;
    if (reparent || ov.parentNode !== host) host.appendChild(ov);
    const r = g.video.getBoundingClientRect();
    ov.style.left = `${r.left}px`;
    ov.style.top = `${r.top}px`;
    ov.style.width = `${r.width}px`;
    ov.style.height = `${r.height}px`;
  }

  // ---------------------------------------------------------------------
  // DRM timeline hook (SPEC.md Module C note, SPEC_PART2 §7)
  // ---------------------------------------------------------------------

  private runTimeline(): void {
    if (this.timelineLoop || !this.timeline.length) return;
    this.timelineLoop = true;
    const step = () => {
      let playing = false;
      for (const g of this.guards.values()) {
        if (g.video.paused) continue;
        playing = true;
        const t = g.video.currentTime * 1000;
        const ev = this.timeline.find((e) => e.type === 'visual' && t >= e.startMs && t < e.endMs);
        if (ev && !g.timelineBlocked) {
          g.timelineBlocked = true;
          this.setState(g, 'blocked', 'Mantle shielded this scene');
          this.link.stat('videoBlackouts');
          if (ev.action === 'skip_or_blackout' && this.settings.mode === 'vault') g.video.currentTime = ev.endMs / 1000;
        } else if (!ev && g.timelineBlocked) {
          g.timelineBlocked = false;
          this.setState(g, 'clear', null);
        }
      }
      if (playing && this.timeline.length) requestAnimationFrame(step);
      else this.timelineLoop = false;
    };
    requestAnimationFrame(step);
  }
}
