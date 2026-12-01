/**
 * Per-media-element mute arbitration. Several features (caption muting, video
 * blackout, DRM timeline, music radio-edit, Commercial Shield) each hold a
 * "reason" with a style; audio is ducked while any reason is active, and
 * releasing one reason never lifts another (SPEC_ADS §4 priority stack).
 *
 * Preferred path: the SPEC_MUSIC §4 Web Audio graph. `drop-out` ramps the dry
 * path to silence; `beat-keep` crossfades to a centre-vocal-cancelled wet path
 * that keeps bass and stereo instruments. Fallback: `video.muted` (cross-origin
 * media, EME/DRM, Spotify), tracking the user's own mute so we never unmute
 * media they muted themselves, and never touching their volume level.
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
  // Spotify is Widevine: createMediaElementSource would output silence (SPEC_MUSIC §4.3).
  if (location.hostname === 'open.spotify.com') return false;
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

export type DuckStyle = 'drop-out' | 'beat-keep';
export type DuckState = 'normal' | DuckStyle;

/** SPEC_MUSIC §4.1 crossfade times. */
export const ONSET_S = 0.018;
export const RELEASE_S = 0.025;
const SPLIT_HZ = 220;
const SIDE_GAIN = 0.707;

export interface DuckGraph {
  dry: GainNode;
  wet: GainNode;
}

/**
 * SPEC_MUSIC §4 "Keep the Beat Playing" graph:
 *   src ─► dry ─────────────────────────────────────────────► out
 *   src ─► upmix(2ch) ─┬► lowpass 220 ──────────────────┬► wetBus ─► wet ─► out
 *                      └► highpass 220 ─► split ─ L·+.707 ┐
 *                                               └ R·-.707 ┴► peak 1.2k −6 dB ─┘
 * The upmix gain forces mono sources to stereo so the splitter always sees L/R
 * (on mono L−R is silence above 220 Hz, as the spec intends).
 */
export function buildDuckGraph(ctx: BaseAudioContext, src: AudioNode, out: AudioNode): DuckGraph {
  const dry = ctx.createGain();
  dry.gain.value = 1;
  src.connect(dry).connect(out);

  const upmix = ctx.createGain();
  upmix.channelCount = 2;
  upmix.channelCountMode = 'explicit';
  upmix.channelInterpretation = 'speakers';
  src.connect(upmix);

  const wetBus = ctx.createGain();
  const lowpass = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: SPLIT_HZ, Q: 0.707 });
  upmix.connect(lowpass).connect(wetBus);

  const highpass = new BiquadFilterNode(ctx, { type: 'highpass', frequency: SPLIT_HZ, Q: 0.707 });
  const splitter = ctx.createChannelSplitter(2);
  upmix.connect(highpass).connect(splitter);
  const left = new GainNode(ctx, { gain: SIDE_GAIN });
  const right = new GainNode(ctx, { gain: -SIDE_GAIN });
  const notch = new BiquadFilterNode(ctx, { type: 'peaking', frequency: 1200, gain: -6, Q: 1 });
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  left.connect(notch);
  right.connect(notch);
  notch.connect(wetBus);

  const wet = ctx.createGain();
  wet.gain.value = 0;
  wetBus.connect(wet).connect(out);
  return { dry, wet };
}

/** Zero-click linear crossfade to `state` starting at `now` (SPEC_MUSIC §4.1). */
export function scheduleDuck(g: DuckGraph, state: DuckState, now: number): void {
  const dryTarget = state === 'normal' ? 1 : 0;
  const wetTarget = state === 'beat-keep' ? 1 : 0;
  const ducking = state !== 'normal';
  for (const [param, target] of [
    [g.dry.gain, dryTarget],
    [g.wet.gain, wetTarget],
  ] as const) {
    const current = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(current, now);
    // Each path ramps with its own direction: fading in uses the release time
    // when un-ducking, the onset time when ducking.
    param.linearRampToValueAtTime(target, now + (ducking ? ONSET_S : RELEASE_S));
  }
}

/**
 * Spotify: the player keeps its own volume/mute state and is Widevine, so
 * element-level muting isn't reliable there. Mute the whole tab from the
 * service worker instead; it can't be overridden by the page, and the user's
 * own volume is untouched. (Phase 2 tabCapture brings beat-keep here too.)
 */
function usesTabMute(): boolean {
  return location.hostname === 'open.spotify.com';
}

export class MuteController {
  private reasons = new Map<string, DuckStyle>();
  private tabMuted = false;
  private graph: DuckGraph | null = null;
  private webAudioTried = false;
  private weMuted = false;
  private settingMuted = false;
  private state: DuckState = 'normal';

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

  get path(): 'gain' | 'muted' | 'tab' | 'idle' {
    return this.graph ? 'gain' : this.tabMuted ? 'tab' : this.weMuted ? 'muted' : 'idle';
  }

  has(reason: string): boolean {
    return this.reasons.has(reason);
  }

  /** Hold or release one reason. Drop-out wins over beat-keep when both are held. */
  set(reason: string, on: boolean, style: DuckStyle = 'drop-out'): void {
    if (on) this.reasons.set(reason, style);
    else this.reasons.delete(reason);
    let next: DuckState = 'normal';
    for (const s of this.reasons.values()) {
      next = s;
      if (s === 'drop-out') break;
    }
    if (next !== this.state) this.apply(next);
  }

  private ensureGraph(): DuckGraph | null {
    if (this.graph || this.webAudioTried) return this.graph;
    if (!canRouteThroughWebAudio(this.video)) return null;
    const ctx = audioContext();
    if (!ctx) return null; // retry on a later edge, once the page has had a gesture
    this.webAudioTried = true;
    try {
      const src = ctx.createMediaElementSource(this.video);
      this.graph = buildDuckGraph(ctx, src, ctx.destination);
    } catch {
      this.graph = null; // already routed elsewhere: use the fallback
    }
    return this.graph;
  }

  private apply(state: DuckState): void {
    this.state = state;
    const mute = state !== 'normal';
    if (usesTabMute()) {
      if (mute) this.video.setAttribute('data-aegis-ducked', 'tab');
      else this.video.removeAttribute('data-aegis-ducked');
      this.tabMuted = mute;
      void chrome.runtime.sendMessage({ t: 'tabMute', muted: mute }).catch(() => undefined);
      return;
    }
    const graph = this.ensureGraph();
    // Observable state for the debug overlay and the e2e suite.
    if (mute) {
      this.video.setAttribute('data-aegis-ducked', graph ? 'gain' : 'muted');
      this.video.setAttribute('data-aegis-duck-style', graph ? state : 'drop-out');
    } else {
      this.video.removeAttribute('data-aegis-ducked');
      this.video.removeAttribute('data-aegis-duck-style');
    }
    if (graph) {
      scheduleDuck(graph, state, graph.dry.context.currentTime);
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
    this.apply('normal');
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
