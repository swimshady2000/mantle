import type { SponsorSegment } from '../shared/types';

/**
 * SPEC_ADS Layer 1 option: SponsorBlock segments for one YouTube video.
 * Sends a 4-character prefix of the SHA-256 of the video id (k-anonymity
 * endpoint), so the server never learns which video is being watched.
 * Only called when the user has turned the option on.
 */
const API = 'https://sponsor.ajay.app/api/skipSegments';
const cache = new Map<string, { at: number; segs: SponsorSegment[] }>();
const TTL_MS = 30 * 60 * 1000;

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sponsorSegments(videoId: string): Promise<SponsorSegment[]> {
  if (!/^[\w-]{6,20}$/.test(videoId)) return [];
  const hit = cache.get(videoId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.segs;
  const prefix = (await sha256Hex(videoId)).slice(0, 4);
  const q = new URLSearchParams({ categories: JSON.stringify(['sponsor', 'selfpromo']) });
  let segs: SponsorSegment[] = [];
  try {
    const res = await fetch(`${API}/${prefix}?${q}`, { credentials: 'omit' });
    if (res.ok) {
      const list = (await res.json()) as Array<{ videoID: string; segments: Array<{ segment: [number, number]; category: string }> }>;
      segs = (list.find((v) => v.videoID === videoId)?.segments ?? []).map((s) => ({ startSec: s.segment[0], endSec: s.segment[1], category: s.category }));
    } else if (res.status !== 404) {
      return [];
    }
  } catch {
    return [];
  }
  cache.set(videoId, { at: Date.now(), segs });
  return segs;
}
