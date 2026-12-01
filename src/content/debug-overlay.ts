import type { PerfSnapshot } from '../shared/types';
import type { AudioShield } from './audio-shield';
import type { BackgroundLink } from './link';
import type { VideoShield } from './video-shield';

/**
 * Developer overlay (SPEC.md Milestone 4): live inference latency, ML host
 * memory, cache hit rate, queue, and caption-mute sync accuracy. Lives in a
 * closed shadow root so page CSS can't touch it (and vice versa).
 */
export class DebugOverlay {
  private host: HTMLDivElement | null = null;
  private body: HTMLPreElement | null = null;
  private text: Text | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private perf: PerfSnapshot | null = null;

  constructor(
    private readonly link: BackgroundLink,
    private readonly audio: AudioShield,
    private readonly video: VideoShield,
  ) {
    link.onPerf = (p) => {
      this.perf = p;
      this.paint();
    };
  }

  setVisible(on: boolean): void {
    if (window.top !== window) return; // top frame only
    if (on && !this.host) this.mount();
    else if (!on && this.host) this.unmount();
  }

  private mount(): void {
    const host = document.createElement('div');
    host.setAttribute('data-aegis', 'safe');
    host.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `pre{margin:0;padding:10px 12px;min-width:250px;background:rgba(12,14,18,.88);color:#d7f5dc;
      font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;border-radius:8px;border:1px solid #2b3b2f;white-space:pre}
      b{color:#7ee787;font-weight:600}`;
    const pre = document.createElement('pre');
    const title = document.createElement('b');
    title.textContent = 'MANTLE DEBUG\n';
    const text = document.createTextNode('');
    pre.append(title, text);
    root.append(style, pre);
    this.text = text;
    (document.body ?? document.documentElement).appendChild(host);
    this.host = host;
    this.body = pre;
    this.link.requestPerf();
    this.timer = setInterval(() => {
      this.link.requestPerf();
      this.paint();
    }, 1000);
    this.paint();
  }

  private unmount(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.host?.remove();
    this.host = null;
    this.body = null;
  }

  private paint(): void {
    if (!this.body) return;
    const p = this.perf;
    const a = this.audio.stats();
    const v = this.video.stats();
    const hitRate = p && p.cacheHits + p.cacheMisses > 0 ? Math.round((100 * p.cacheHits) / (p.cacheHits + p.cacheMisses)) : 0;
    const lines = [
      `vision   ${p ? `${p.backend} · ${p.avgMs} ms avg · ${p.p95Ms} ms p95` : 'ML host not reported yet'}`,
      `runs     ${p?.inferences ?? 0} · errors ${p?.errors ?? 0}${p?.modelError ? ' · MODEL ERROR' : ''}`,
      `cache    ${hitRate}% hits (${p?.cacheHits ?? 0}/${(p?.cacheHits ?? 0) + (p?.cacheMisses ?? 0)})`,
      `queue    ${p?.queueDepth ?? 0} waiting · ${p?.inFlight ?? 0} running`,
      `ram      ML host heap ${p?.heapMb ?? '–'} MB`,
      `video    ${v.videos} guarded · ${v.blocked} blacked out`,
      `captions ${a.tracks} track(s) · ${a.granularity} timing · ${a.intervals} mute windows`,
      `mute     ${a.muting ? 'ON' : 'off'} via ${a.path} · ${a.media} media el.${a.nextMuteInMs != null ? ` · next in ${(a.nextMuteInMs / 1000).toFixed(1)} s` : ''}`,
      ...(a.musicLabel || a.music
        ? [
            `music    ${a.music ?? 'detecting'} · sources: ${a.musicSources || 'none'}${a.introOffsetMs != null ? ` · intro +${(a.introOffsetMs / 1000).toFixed(1)} s` : ''}`,
            `track    ${a.musicLabel ?? 'no title/length yet'}`,
          ]
        : []),
      `sync     ${a.syncSamples ? `${a.syncMeanMs} ms mean · ${a.syncMaxMs} ms worst late (n=${a.syncSamples})` : 'no crossings yet'}`,
    ];
    // textContent only: pages with Trusted Types (e.g. YouTube) reject innerHTML.
    if (this.text) this.text.data = lines.join('\n');
  }
}
