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

export type BridgeMessage = CaptionPayloadMessage | TimelineMessage;

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  return typeof data === 'object' && data !== null && (data as { channel?: unknown }).channel === CHANNEL;
}
