import { CHANNEL, type CaptionPayloadMessage, type ManifestMessage, type MediaMetaMessage } from './bridge';

/**
 * MAIN-world caption sniffer (SPEC.md Module D.1). Observes fetch/XHR
 * responses without altering them and forwards caption-looking payloads to
 * the isolated content script. Only clones responses that look like captions,
 * so video segments are never copied.
 */
const URL_HINT =
  /\/color-lyrics\/v\d+\/track\/|\/api\/timedtext|[?&]fmt=(?:json3|srv[123]|vtt|ttml)|\.(?:vtt|srt|ttml|dfxp)(?:[?#]|$)|subtitle|caption|texttrack|timedtext|\/subs?\//i;
const TYPE_HINT = /text\/vtt|ttml|dfxp|x-subrip|application\/x-subtitle/i;
const BINARY_TYPE = /^(?:video|audio|image|font)\/|octet-stream|mp2t|mp4|webm|mpegurl/i;
const MAX_BYTES = 8 * 1024 * 1024;

/** HLS / DASH manifests (SPEC_ADS Layer 2), read-only. Segments are never cloned. */
const MANIFEST_URL = /\.(?:m3u8|mpd)(?:[?#]|$)/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

export function isManifestCandidate(url: string, contentType: string): boolean {
  return MANIFEST_TYPE.test(contentType) || (MANIFEST_URL.test(url) && !/^(?:video|audio)\//i.test(contentType));
}

function emitManifest(url: string, body: string): void {
  if (!body || body.length > MAX_MANIFEST_BYTES) return;
  if (!/#EXTM3U|<MPD[\s>]/.test(body.slice(0, 4000))) return;
  const msg: ManifestMessage = { channel: CHANNEL, kind: 'manifest', url, body };
  window.postMessage(msg, location.origin === 'null' ? '*' : location.origin);
}

/** YouTube Music lyrics arrive inside generic browse/next responses. */
const YTM_LYRICS_URL = /^https:\/\/music\.youtube\.com\/youtubei\/v1\/(?:browse|next)/;

export function isCaptionCandidate(url: string, contentType: string): boolean {
  if (YTM_LYRICS_URL.test(url)) return true;
  if (BINARY_TYPE.test(contentType) && !TYPE_HINT.test(contentType)) return false;
  if (TYPE_HINT.test(contentType)) return true;
  if (URL_HINT.test(url)) return true;
  // Netflix & co. serve TTML from opaque CDN paths, typed as generic XML.
  return /\bxml\b/i.test(contentType) && /nflxvideo|nflxso|media-amazon|aiv-cdn|hulustream|dssott|bamgrid|disney/i.test(url);
}

/** YouTube: ignore caption fetches for other videos (hover previews, miniplayer). */
function isForOtherYouTubeVideo(url: string): boolean {
  if (!/youtube\.com$/.test(location.hostname)) return false;
  try {
    const v = new URL(url, location.href).searchParams.get('v');
    const page = new URL(location.href).searchParams.get('v') ?? location.pathname.match(/\/shorts\/([\w-]+)/)?.[1];
    return !!v && !!page && v !== page;
  } catch {
    return false;
  }
}

function emit(url: string, contentType: string, body: string): void {
  if (!body || body.length > MAX_BYTES || isForOtherYouTubeVideo(url)) return;
  // Most YTM browse/next responses aren't lyrics; don't ship them across.
  if (YTM_LYRICS_URL.test(url) && !body.includes('timedLyricsData')) return;
  const msg: CaptionPayloadMessage = { channel: CHANNEL, kind: 'caption', url, contentType, body };
  window.postMessage(msg, location.origin === 'null' ? '*' : location.origin);
}

export function installCaptionSniffer(): void {
  const origFetch = window.fetch;
  const patchedFetch = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    const p = origFetch.apply(this, args);
    p.then((res) => {
      try {
        const url = res.url || (args[0] instanceof Request ? args[0].url : String(args[0]));
        const type = res.headers.get('content-type') ?? '';
        const len = Number(res.headers.get('content-length') ?? 0);
        if (res.ok && len <= MAX_MANIFEST_BYTES && isManifestCandidate(url, type)) {
          res
            .clone()
            .text()
            .then((body) => emitManifest(url, body))
            .catch(() => undefined);
          return;
        }
        if (!res.ok || len > MAX_BYTES || !isCaptionCandidate(url, type)) return;
        res
          .clone()
          .text()
          .then((body) => emit(url, type, body))
          .catch(() => undefined);
      } catch {
        /* never break the page */
      }
    }).catch(() => undefined);
    return p;
  };
  // Keep the native-looking surface for sites that sniff fetch.toString().
  Object.defineProperty(patchedFetch, 'name', { value: 'fetch' });
  patchedFetch.toString = () => origFetch.toString();
  window.fetch = patchedFetch as typeof fetch;

  const urls = new WeakMap<XMLHttpRequest, string>();
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    urls.set(this, String(url));
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    this.addEventListener('load', () => {
      try {
        const url = this.responseURL || urls.get(this) || '';
        const type = this.getResponseHeader('content-type') ?? '';
        if (this.status < 200 || this.status >= 300) return;
        const rt = this.responseType;
        if (isManifestCandidate(url, type)) {
          if (rt === '' || rt === 'text') emitManifest(url, this.responseText);
          else if (rt === 'arraybuffer' && this.response) emitManifest(url, new TextDecoder().decode(this.response as ArrayBuffer));
          else if (rt === 'document' && this.responseXML) emitManifest(url, new XMLSerializer().serializeToString(this.responseXML));
          return;
        }
        if (!isCaptionCandidate(url, type)) return;
        if (rt === '' || rt === 'text') emit(url, type, this.responseText);
        else if (rt === 'json') emit(url, type, JSON.stringify(this.response));
        else if (rt === 'arraybuffer' && this.response) emit(url, type, new TextDecoder().decode(this.response as ArrayBuffer));
        else if (rt === 'document' && this.responseXML) emit(url, type, new XMLSerializer().serializeToString(this.responseXML));
        else if (rt === 'blob' && this.response) void (this.response as Blob).text().then((t) => emit(url, type, t));
      } catch {
        /* ignore */
      }
    });
    return origSend.call(this, body);
  };

  installYouTubeAutoFetch(origFetch);
  installDetachedMediaRegistry();
}

/**
 * Spotify (and YouTube Music on some paths) play through media elements that
 * are never inserted into the document, so the isolated world can't find
 * them. Park those in a hidden holder on play; playback is unaffected.
 */
function installDetachedMediaRegistry(): void {
  if (location.hostname !== 'open.spotify.com' && location.hostname !== 'music.youtube.com') return;
  const park = (el: HTMLMediaElement) => {
    try {
      if (el.isConnected || !document.documentElement) return;
      let holder = document.getElementById('__aegis_media');
      if (!holder) {
        holder = document.createElement('div');
        holder.id = '__aegis_media';
        holder.hidden = true;
        document.documentElement.appendChild(holder);
      }
      holder.appendChild(el);
    } catch {
      /* never break playback */
    }
  };
  // Every way a player can start audio: play(), autoplay after load(), or a src/srcObject change.
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    park(this);
    return origPlay.call(this);
  };
  const origLoad = HTMLMediaElement.prototype.load;
  HTMLMediaElement.prototype.load = function (this: HTMLMediaElement) {
    park(this);
    return origLoad.call(this);
  };
  for (const prop of ['src', 'srcObject'] as const) {
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, prop);
    if (!desc?.set) continue;
    Object.defineProperty(HTMLMediaElement.prototype, prop, {
      ...desc,
      set(this: HTMLMediaElement, v: unknown) {
        desc.set!.call(this, v);
        park(this);
      },
    });
  }
  // new Audio(...)
  const OrigAudio = window.Audio;
  const PatchedAudio = function (this: unknown, src?: string) {
    const el = new OrigAudio(src);
    queueMicrotask(() => park(el));
    return el;
  } as unknown as typeof Audio;
  PatchedAudio.prototype = OrigAudio.prototype;
  window.Audio = PatchedAudio;
  // Media elements created but not yet started: park them once the document exists.
  const origCreate = Document.prototype.createElement;
  Document.prototype.createElement = function (this: Document, tag: string, opts?: ElementCreationOptions) {
    const el = origCreate.call(this, tag, opts);
    if (el instanceof HTMLMediaElement) queueMicrotask(() => park(el));
    return el;
  } as typeof Document.prototype.createElement;
}

/**
 * YouTube only fetches captions when CC is on. Try to fetch the track list
 * ourselves (json3 = per-word timing). YouTube may require a proof-of-origin
 * token and return an empty body; then muting needs CC turned on.
 */
function installYouTubeAutoFetch(origFetch: typeof fetch): void {
  if (!/(^|\.)youtube\.com$/.test(location.hostname)) return;
  let lastVideo = '';
  type Track = { baseUrl: string; languageCode?: string; kind?: string };
  const tryFetch = () => {
    const player = document.getElementById('movie_player') as (HTMLElement & { getPlayerResponse?: () => unknown }) | null;
    const resp = (player?.getPlayerResponse?.() ??
      (window as unknown as { ytInitialPlayerResponse?: unknown }).ytInitialPlayerResponse) as
      | {
          videoDetails?: { videoId?: string; title?: string; author?: string; lengthSeconds?: string; isLive?: boolean };
          microformat?: { playerMicroformatRenderer?: { category?: string } };
          captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Track[] } };
        }
      | undefined;
    const details = resp?.videoDetails;
    const videoId = details?.videoId;
    if (!videoId || videoId === lastVideo) return;
    lastVideo = videoId;
    const meta: MediaMetaMessage = {
      channel: CHANNEL,
      kind: 'media-meta',
      videoId,
      title: details.title ?? '',
      author: details.author ?? '',
      category: resp?.microformat?.playerMicroformatRenderer?.category ?? '',
      lengthSeconds: Number(details.lengthSeconds ?? 0) || 0,
      isLive: details.isLive === true,
    };
    window.postMessage(meta, location.origin);
    const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!tracks?.length) return;
    const lang = (navigator.language || 'en').slice(0, 2);
    const sameLang = tracks.filter((t) => t.languageCode?.startsWith(lang));
    const pick = sameLang.find((t) => t.kind === 'asr') ?? sameLang[0] ?? tracks[0]!;
    const url = `${pick.baseUrl}&fmt=json3`;
    origFetch(url, { credentials: 'include' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((body) => body && emit(url, 'application/json', body))
      .catch(() => undefined);
  };
  document.addEventListener('yt-navigate-finish', () => setTimeout(tryFetch, 500));
  window.addEventListener('load', () => setTimeout(tryFetch, 1000));
}
