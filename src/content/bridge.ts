/** window.postMessage contract between the MAIN-world sniffer and the isolated content script. */
export const CHANNEL = '__aegis_v1';

export interface CaptionPayloadMessage {
  channel: typeof CHANNEL;
  kind: 'caption';
  url: string;
  contentType: string;
  body: string;
}

export interface TimelineMessage {
  channel: typeof CHANNEL;
  kind: 'timeline';
  /** Part 2 DRM index events, e.g. injected by a dev tool or a future fetcher. */
  events: unknown;
}

/** YouTube player metadata for music detection (SPEC_MUSIC §2). */
export interface MediaMetaMessage {
  channel: typeof CHANNEL;
  kind: 'media-meta';
  videoId: string;
  title: string;
  author: string;
  category: string;
  lengthSeconds: number;
  isLive: boolean;
}

/** HLS / DASH manifest text for SCTE-35 cue sniffing (SPEC_ADS Layer 2). */
export interface ManifestMessage {
  channel: typeof CHANNEL;
  kind: 'manifest';
  url: string;
  body: string;
}

export type BridgeMessage = CaptionPayloadMessage | TimelineMessage | MediaMetaMessage | ManifestMessage;

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  return typeof data === 'object' && data !== null && (data as { channel?: unknown }).channel === CHANNEL;
}
