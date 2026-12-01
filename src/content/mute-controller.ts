/**
 * Per-<video> mute arbitration. Several features (caption muting, video
 * blackout, DRM timeline) can each hold a "reason"; audio is ducked while any
 * reason is active.
 *
 * Preferred path: Web Audio GainNode with a 15 ms exponential ramp to 0.0001
 * (no clicks). Fallback: `video.muted`, tracking the user's own mute so we
 * never unmute a video they muted themselves.
 */
let sharedCtx: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (sharedCtx) return sharedCtx.state === 'running' ? sharedCtx : null;
  // Creating a context before user activation leaves it suspended, and a
  // suspended context would silence the element entirely.
  const ua = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  if (ua && !ua.hasBeenActive) return null;
  try {
    sharedCtx = new AudioContext({ latencyHint: 'interactive' });
    if (sharedCtx.state !== 'running') void sharedCtx.resume();
    return sharedCtx.state === 'running' ? sharedCtx : null;
  } catch {
    return null;
  }
}

function canRouteThroughWebAudio(video: HTMLMediaElement): boolean {
  // Cross-origin media without CORS makes MediaElementSource output silence,
  // and EME (DRM) media can't be tapped. Both must use the muted fallback.
  if ((video as HTMLMediaElement & { mediaKeys?: unknown }).mediaKeys) return false;
  const src = video.currentSrc || video.src;
  if (!src) return false;
  if (src.startsWith('blob:') || src.startsWith('data:')) return true;
  try {
    const u = new URL(src, location.href);
    return u.origin === location.origin || video.crossOrigin != null;
  } catch {
    return false;
  }
}

const RAMP_S = 0.015;
const FLOOR = 0.0001;

export class MuteController {
  private reasons = new Set<string>();
  private gain: GainNode | null = null;
  private webAudioTried = false;
  private weMuted = false;
  private settingMuted = false;

  constructor(readonly video: HTMLMediaElement) {
    video.addEventListener('volumechange', () => {
      if (this.settingMuted) return;
      // The user unmuted while we held a mute: they win until the next reason edge.
      if (this.weMuted && !video.muted) this.weMuted = false;
    });
  }

  get muted(): boolean {
    return this.reasons.size > 0;
  }

  get path(): 'gain' | 'muted' | 'idle' {
    return this.gain ? 'gain' : this.weMuted ? 'muted' : 'idle';
  }

  set(reason: string, on: boolean): void {
    const before = this.reasons.size > 0;
    if (on) this.reasons.add(reason);
    else this.reasons.delete(reason);
    const after = this.reasons.size > 0;
    if (before !== after) this.apply(after);
  }

  private ensureGain(): GainNode | null {
    if (this.gain || this.webAudioTried) return this.gain;
    if (!canRouteThroughWebAudio(this.video)) return null;
    const ctx = audioContext();
    if (!ctx) return null; // retry on a later edge, once the page has had a gesture
    this.webAudioTried = true;
    try {
      const src = ctx.createMediaElementSource(this.video);
      const gain = ctx.createGain();
      src.connect(gain).connect(ctx.destination);
      this.gain = gain;
    } catch {
      this.gain = null; // already routed elsewhere: use the fallback
    }
    return this.gain;
  }

  private apply(mute: boolean): void {
    const gain = this.ensureGain();
    // Observable state for the debug overlay and the e2e suite.
    if (mute) this.video.setAttribute('data-aegis-ducked', gain ? 'gain' : 'muted');
    else this.video.removeAttribute('data-aegis-ducked');
    if (gain) {
      const ctx = gain.context;
      const t = ctx.currentTime;
      const g = gain.gain;
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(g.value, FLOOR), t);
      g.exponentialRampToValueAtTime(mute ? FLOOR : 1, t + RAMP_S);
      // A mute taken earlier via the fallback (before Web Audio was available).
      if (!mute && this.weMuted) {
        this.setMuted(false);
        this.weMuted = false;
      }
      return;
    }
    if (mute) {
      if (!this.video.muted) {
        this.setMuted(true);
        this.weMuted = true;
      }
    } else if (this.weMuted) {
      this.setMuted(false);
      this.weMuted = false;
    }
  }

  private setMuted(v: boolean): void {
    this.settingMuted = true;
    this.video.muted = v;
    // volumechange fires asynchronously; clear the guard after it lands.
    setTimeout(() => (this.settingMuted = false), 0);
  }

  release(): void {
    this.reasons.clear();
    this.apply(false);
  }
}

const controllers = new WeakMap<HTMLMediaElement, MuteController>();

export function muteControllerFor(video: HTMLMediaElement): MuteController {
  let c = controllers.get(video);
  if (!c) {
    c = new MuteController(video);
    controllers.set(video, c);
  }
  return c;
}
