import {
  PORT_CONTENT,
  type BgToContent,
  type ContentToBg,
  type ImageSource,
  type PerfSnapshot,
  type ScanResult,
} from '../shared/types';

interface PendingScan {
  msg: Extract<ContentToBg, { t: 'scan' | 'captureFrame' }>;
  resolve: (r: ScanResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CLIENT_TIMEOUT_MS = 15_000;

/**
 * Long-lived port to the service worker. MV3 workers get recycled, so the link
 * reconnects transparently and replays in-flight jobs.
 */
export class BackgroundLink {
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<string, PendingScan>();
  private seq = 0;
  private dead = false;
  onPerf: ((p: PerfSnapshot) => void) | null = null;

  private ensurePort(): chrome.runtime.Port | null {
    if (this.port || this.dead) return this.port;
    try {
      const port = chrome.runtime.connect({ name: PORT_CONTENT });
      port.onMessage.addListener((m: BgToContent) => this.onMessage(m));
      port.onDisconnect.addListener(() => {
        this.port = null;
        if (!chrome.runtime?.id) {
          // Extension was reloaded/uninstalled: this content script is orphaned.
          this.dead = true;
          return;
        }
        setTimeout(() => this.replay(), 100);
      });
      this.port = port;
    } catch {
      this.dead = true;
    }
    return this.port;
  }

  private replay(): void {
    const port = this.ensurePort();
    if (!port) return;
    for (const p of this.pending.values()) port.postMessage(p.msg);
  }

  private onMessage(m: BgToContent): void {
    if (m.t === 'result') {
      const p = this.pending.get(m.jobId);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(m.jobId);
      p.resolve(m.result);
    } else if (m.t === 'perf') {
      this.onPerf?.(m.perf);
    }
  }

  private send(msg: ContentToBg): void {
    const port = this.ensurePort();
    try {
      port?.postMessage(msg);
    } catch {
      this.port = null;
    }
  }

  nextId(prefix: string): string {
    return `${prefix}${++this.seq}`;
  }

  private track(msg: PendingScan['msg']): Promise<ScanResult> {
    return new Promise<ScanResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(msg.jobId);
        resolve({ ok: false, error: 'timeout' });
      }, CLIENT_TIMEOUT_MS);
      this.pending.set(msg.jobId, { msg, resolve, timer });
      this.send(msg);
    });
  }

  scan(jobId: string, source: ImageSource, priority: number, noCache = false): Promise<ScanResult> {
    return this.track({ t: 'scan', jobId, source, priority, noCache });
  }

  captureFrame(jobId: string, rect: { x: number; y: number; w: number; h: number; dpr: number }): Promise<ScanResult> {
    return this.track({ t: 'captureFrame', jobId, rect });
  }

  cancel(jobId: string): void {
    const p = this.pending.get(jobId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(jobId);
    p.resolve({ ok: false, error: 'cancelled' });
    this.send({ t: 'cancel', jobId });
  }

  stat(key: Extract<ContentToBg, { t: 'stat' }>['key'], delta = 1): void {
    this.send({ t: 'stat', key, delta });
  }

  requestPerf(): void {
    this.send({ t: 'perf' });
  }
}
