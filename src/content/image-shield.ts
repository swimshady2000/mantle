import { decide, decideOnError } from '../shared/decision';
import type { ClassScores, ImageSource, ScanResult, Settings, Verdict } from '../shared/types';
import type { BackgroundLink } from './link';

type ElState = 'pending' | 'scanning' | 'safe' | 'blocked';

interface Tracked {
  id: number;
  kind: 'img' | 'bg';
  url: string | null;
  state: ElState;
  jobId: string | null;
  scores: ClassScores | null;
  intersecting: boolean;
}

const ICON_PX = 40;
const SMALL_SVG_BYTES = 2048;
const AVATAR_HINT = /avatar|profile|thumb|photo|media|gallery|grid|story|post/i;
const BG_URL_RE = /url\((['"]?)(.*?)\1\)/;

/** SPEC.md Module B — fail-closed shield for <img>, <picture> and CSS backgrounds. */
export class ImageShield {
  private readonly tracked = new WeakMap<Element, Tracked>();
  private readonly live = new Set<WeakRef<Element>>();
  private readonly verdictByUrl = new Map<string, ClassScores>();
  private readonly inflightByUrl = new Map<string, Promise<ScanResult>>();
  private readonly io: IntersectionObserver;
  private readonly mo: MutationObserver;
  private nextId = 0;
  private peekAllowed: boolean | null = null;
  private active = true;

  constructor(
    private readonly link: BackgroundLink,
    private settings: Settings,
  ) {
    this.io = new IntersectionObserver((entries) => this.onIntersect(entries), { rootMargin: '300px' });
    this.mo = new MutationObserver((records) => this.onMutations(records));
  }

  start(): void {
    this.mo.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'style', 'class'],
    });
    this.sweep(document.documentElement);
    document.addEventListener('DOMContentLoaded', () => this.sweep(document.documentElement), { once: true });
    window.addEventListener('load', () => this.sweep(document.documentElement), { once: true });
    document.addEventListener('load', (e) => this.onImageLoad(e), true);
    this.installPeek();
  }

  /** Watch an open shadow root (reported by the MAIN-world shim). */
  observeRoot(root: ShadowRoot): void {
    this.mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'style', 'class'] });
    for (const el of root.querySelectorAll('*')) this.consider(el);
  }

  /**
   * When the shield is off (or the site is allowlisted) nothing is scanned and
   * elements are marked safe, so shadow-root sheets added early don't leave
   * images black. Turning it back on re-arms every tracked element.
   */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    for (const ref of this.live) {
      const el = ref.deref();
      if (!el) {
        this.live.delete(ref);
        continue;
      }
      const t = this.tracked.get(el);
      if (!t) continue;
      if (active) {
        if (t.kind === 'img' && el instanceof HTMLImageElement) this.resetImage(el);
        else {
          t.state = 'pending';
          t.scores = null;
          el.setAttribute(t.kind === 'bg' ? 'data-aegis-bg' : 'data-aegis', 'pending');
          this.io.unobserve(el);
          this.io.observe(el);
        }
      } else {
        if (t.jobId) this.link.cancel(t.jobId);
        t.jobId = null;
        this.apply(el, t, 'safe', false);
      }
    }
  }

  updateSettings(s: Settings): void {
    const modeChanged = s.mode !== this.settings.mode || JSON.stringify(s.filters) !== JSON.stringify(this.settings.filters);
    this.settings = s;
    this.peekAllowed = null;
    if (!modeChanged) return;
    for (const ref of this.live) {
      const el = ref.deref();
      if (!el) {
        this.live.delete(ref);
        continue;
      }
      const t = this.tracked.get(el);
      if (t?.scores) this.apply(el, t, decide(t.scores, s));
    }
  }

  // ---------------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------------

  private sweep(root: Element | null): void {
    if (!root) return;
    this.consider(root);
    const all = root.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) this.consider(all[i]!);
  }

  private onMutations(records: MutationRecord[]): void {
    for (const r of records) {
      if (r.type === 'childList') {
        r.addedNodes.forEach((n) => {
          if (n.nodeType === Node.ELEMENT_NODE) this.sweep(n as Element);
        });
      } else if (r.type === 'attributes' && r.target.nodeType === Node.ELEMENT_NODE) {
        const el = r.target as Element;
        if (el instanceof HTMLImageElement && (r.attributeName === 'src' || r.attributeName === 'srcset')) {
          this.resetImage(el);
        } else if (r.attributeName === 'style' || r.attributeName === 'class') {
          this.considerBackground(el);
        }
      }
    }
  }

  private consider(el: Element): void {
    if (el instanceof HTMLImageElement) this.registerImage(el);
    else if (el instanceof HTMLInputElement && el.type === 'image') this.registerImage(el);
    else this.considerBackground(el);
  }

  private registerImage(el: HTMLImageElement | HTMLInputElement): void {
    if (this.tracked.has(el)) return;
    const t: Tracked = { id: ++this.nextId, kind: 'img', url: null, state: 'pending', jobId: null, scores: null, intersecting: false };
    this.tracked.set(el, t);
    this.live.add(new WeakRef(el));
    el.setAttribute('data-aegis', 'pending');
    this.io.observe(el);
  }

  private considerBackground(el: Element): void {
    if (!(el instanceof HTMLElement) || el instanceof HTMLImageElement) return;
    const existing = this.tracked.get(el);
    // Our own pending/blocked rule forces background-image:none, so read the
    // page's real value with the attribute lifted. All synchronous: no paint
    // can happen in between.
    const ours = el.getAttribute('data-aegis-bg');
    if (ours === 'pending' || ours === 'blocked') el.removeAttribute('data-aegis-bg');
    const bg = getComputedStyle(el).backgroundImage;
    if (ours === 'pending' || ours === 'blocked') el.setAttribute('data-aegis-bg', ours);
    const m = bg && bg !== 'none' ? BG_URL_RE.exec(bg) : null;
    const url = m?.[2] ?? null;
    if (!url || url.startsWith('data:image/svg')) {
      if (existing && existing.kind === 'bg' && !url) {
        el.removeAttribute('data-aegis-bg');
        this.tracked.delete(el);
      }
      return;
    }
    if (existing && existing.url === url) return;
    if (existing?.jobId) this.link.cancel(existing.jobId);
    const t: Tracked = { id: existing?.id ?? ++this.nextId, kind: 'bg', url, state: 'pending', jobId: null, scores: null, intersecting: false };
    this.tracked.set(el, t);
    this.live.add(new WeakRef(el));
    el.setAttribute('data-aegis-bg', 'pending');
    this.io.unobserve(el);
    this.io.observe(el);
  }

  private resetImage(el: HTMLImageElement): void {
    const t = this.tracked.get(el);
    if (!t) return this.registerImage(el);
    if (t.jobId) this.link.cancel(t.jobId);
    Object.assign(t, { url: null, state: 'pending', jobId: null, scores: null });
    el.setAttribute('data-aegis', 'pending');
    el.parentElement instanceof HTMLPictureElement && el.parentElement.setAttribute('data-aegis', 'pending');
    // Re-observing forces a fresh intersection callback.
    this.io.unobserve(el);
    this.io.observe(el);
  }

  private onImageLoad(e: Event): void {
    const el = e.target;
    if (!(el instanceof HTMLImageElement)) return;
    const t = this.tracked.get(el);
    if (!t) return;
    // srcset swaps and lazy loaders can change currentSrc without an attribute mutation.
    const url = el.currentSrc || el.src;
    if (t.url && url && url !== t.url) this.resetImage(el);
    else if (t.state === 'pending' && t.intersecting) this.scanElement(el, t);
  }

  // ---------------------------------------------------------------------
  // Scanning
  // ---------------------------------------------------------------------

  private onIntersect(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const el = entry.target;
      const t = this.tracked.get(el);
      if (!t) continue;
      t.intersecting = entry.isIntersecting;
      if (entry.isIntersecting) {
        if (t.state === 'pending') this.scanElement(el, t, entry);
      } else if (t.state === 'scanning' && t.jobId) {
        // Scrolled past before we got to it: free the queue slot, stay black.
        this.link.cancel(t.jobId);
        t.jobId = null;
        t.state = 'pending';
      }
    }
  }

  private resolveUrl(el: Element, t: Tracked): string | null {
    if (t.kind === 'bg') return t.url;
    if (el instanceof HTMLImageElement) return el.currentSrc || el.src || null;
    if (el instanceof HTMLInputElement) return el.src || null;
    return null;
  }

  private isTinyIcon(el: Element, entry?: IntersectionObserverEntry): boolean {
    const rect = entry?.boundingClientRect ?? el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false; // not laid out yet
    if (rect.width >= ICON_PX || rect.height >= ICON_PX) return false;
    const ctx = `${el.className} ${el.getAttribute('alt') ?? ''} ${el.parentElement?.className ?? ''}`;
    return !AVATAR_HINT.test(ctx);
  }

  private scanElement(el: Element, t: Tracked, entry?: IntersectionObserverEntry): void {
    if (!this.active) return this.apply(el, t, 'safe', false);
    const url = this.resolveUrl(el, t);
    if (!url) return; // wait for src/load
    if (url.startsWith('data:image/svg') && url.length < SMALL_SVG_BYTES * 1.4) return this.apply(el, t, 'safe');
    if (this.isTinyIcon(el, entry)) return this.apply(el, t, 'safe');

    const known = this.verdictByUrl.get(url);
    if (known) {
      t.url = url;
      t.scores = known;
      return this.apply(el, t, decide(known, this.settings));
    }

    t.url = url;
    t.state = 'scanning';
    const rect = entry?.intersectionRect;
    const visible = !!rect && rect.width * rect.height > 0 && entry?.rootBounds
      ? rect.top < entry.rootBounds.bottom && rect.bottom > entry.rootBounds.top
      : false;
    const priority = (visible ? 50 : 10) + Math.min(40, Math.round(((rect?.width ?? 0) * (rect?.height ?? 0)) / 20000));

    let p = this.inflightByUrl.get(url);
    if (!p) {
      const jobId = this.link.nextId('i');
      t.jobId = jobId;
      p = this.toSource(url).then((source) =>
        source ? this.link.scan(jobId, source, priority) : ({ ok: false, error: 'fetch_failed' } as ScanResult),
      );
      this.inflightByUrl.set(url, p);
      void p.finally(() => this.inflightByUrl.delete(url));
    }
    void p.then((result) => this.onResult(el, t, url, result));
  }

  /** blob: URLs belong to the page's origin, so convert them here; everything else is fetched by the offscreen doc. */
  private async toSource(url: string): Promise<ImageSource | null> {
    if (!url.startsWith('blob:')) return { kind: 'url', url };
    try {
      const blob = await (await fetch(url)).blob();
      const bmp = await createImageBitmap(blob, { resizeWidth: 256, resizeHeight: 256 });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      canvas.getContext('2d')?.drawImage(bmp, 0, 0);
      bmp.close();
      return { kind: 'dataUrl', dataUrl: canvas.toDataURL('image/jpeg', 0.85) };
    } catch {
      return null;
    }
  }

  private onResult(el: Element, t: Tracked, url: string, result: ScanResult): void {
    if (t.url !== url) return; // element moved on to another src
    t.jobId = null;
    if (result.ok) {
      this.verdictByUrl.set(url, result.scores);
      if (this.verdictByUrl.size > 2000) this.verdictByUrl.delete(this.verdictByUrl.keys().next().value!);
      t.scores = result.scores;
      if (!result.cached) this.link.stat('imagesScanned');
      this.apply(el, t, decide(result.scores, this.settings));
      return;
    }
    if (result.error === 'cancelled' || result.error === 'queue_full' || result.error === 'timeout') {
      t.state = 'pending';
      if (t.intersecting) {
        // Back in view (or never left): retry shortly.
        setTimeout(() => t.state === 'pending' && t.intersecting && this.scanElement(el, t), 250);
      }
      return;
    }
    this.apply(el, t, decideOnError(result.error, this.settings.mode));
  }

  private apply(el: Element, t: Tracked, verdict: Verdict, count = true): void {
    const prev = t.state;
    t.state = verdict;
    if (t.kind === 'bg') {
      el.setAttribute('data-aegis-bg', verdict === 'safe' ? 'safe' : 'blocked');
    } else {
      el.setAttribute('data-aegis', verdict);
      const pic = el.parentElement;
      if (pic instanceof HTMLPictureElement) pic.setAttribute('data-aegis', verdict);
    }
    if (count && verdict === 'blocked' && prev !== 'blocked') this.link.stat('imagesShielded');
  }

  // ---------------------------------------------------------------------
  // Hold to peek (only when no PIN lock)
  // ---------------------------------------------------------------------

  private installPeek(): void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let peeking: Element | null = null;
    const end = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (peeking) {
        peeking.setAttribute('data-aegis', 'blocked');
        peeking = null;
      }
    };
    document.addEventListener(
      'pointerdown',
      (e) => {
        const el = e.target;
        if (!(el instanceof HTMLImageElement) || el.getAttribute('data-aegis') !== 'blocked') return;
        timer = setTimeout(async () => {
          if (this.peekAllowed === null) {
            const res = (await chrome.runtime.sendMessage({ t: 'peekAllowed' }).catch(() => null)) as
              | { ok: boolean; data: boolean }
              | null;
            this.peekAllowed = !!res?.ok && res.data;
          }
          if (this.peekAllowed && timer) {
            peeking = el;
            el.setAttribute('data-aegis', 'peek');
          }
        }, 450);
      },
      true,
    );
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
  }
}
