import type { LyricsResult } from '../shared/types';

/**
 * LRCLIB synced-lyrics lookup (SPEC_MUSIC §3 Source 2). Only artist, track
 * title and duration are sent: never URLs, audio or anything about the page.
 * Results (including misses) are cached in chrome.storage.local for 7 days.
 */
const API = 'https://lrclib.net/api';
const TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_KEY = 'lyricsCache';
const MAX_ENTRIES = 300;
const DURATION_TOLERANCE_S = 4;

export interface LrclibRecord {
  trackName?: string;
  artistName?: string;
  duration?: number;
  instrumental?: boolean;
  syncedLyrics?: string | null;
}

type CacheEntry = { at: number; result: LyricsResult | null };

const inflight = new Map<string, Promise<LyricsResult | null>>();

function cacheKey(artist: string, track: string, durationSec: number): string {
  return `${artist.toLowerCase()}|${track.toLowerCase()}|${Math.round(durationSec)}`;
}

async function readCache(): Promise<Record<string, CacheEntry>> {
  const got = await chrome.storage.local.get(CACHE_KEY);
  return (got[CACHE_KEY] as Record<string, CacheEntry> | undefined) ?? {};
}

async function writeCache(key: string, result: LyricsResult | null): Promise<void> {
  const cache = await readCache();
  cache[key] = { at: Date.now(), result };
  const entries = Object.entries(cache)
    .filter(([, e]) => Date.now() - e.at < TTL_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_ENTRIES);
  await chrome.storage.local.set({ [CACHE_KEY]: Object.fromEntries(entries) });
}

async function getJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { headers: { 'Lrclib-Client': `Mantle Shield v${chrome.runtime.getManifest().version}` }, credentials: 'omit' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
  return (await res.json()) as T;
}

export function pickSearchResult(results: LrclibRecord[], durationSec: number): { rec: LrclibRecord; durationMatch: boolean } | null {
  const synced = results.filter((r) => r.syncedLyrics && !r.instrumental);
  if (!synced.length) return null;
  const close = synced
    .map((r) => ({ r, d: Math.abs((r.duration ?? 0) - durationSec) }))
    .sort((a, b) => a.d - b.d)[0]!;
  // No duration match: still return the best candidate; the content script only
  // uses it if intro alignment against captions succeeds.
  return { rec: close.r, durationMatch: close.d <= DURATION_TOLERANCE_S };
}

async function lookupUncached(artist: string, track: string, durationSec: number): Promise<LyricsResult | null> {
  const q = new URLSearchParams({ artist_name: artist, track_name: track });
  if (durationSec > 0) q.set('duration', String(Math.round(durationSec)));
  const exact = await getJson<LrclibRecord>(`${API}/get?${q}`);
  if (exact?.syncedLyrics && !exact.instrumental) {
    return { syncedLyrics: exact.syncedLyrics, durationSec: exact.duration ?? durationSec, durationMatch: true };
  }
  const results = await getJson<LrclibRecord[]>(`${API}/search?${new URLSearchParams({ q: `${artist} ${track}`.trim() })}`);
  const pick = results ? pickSearchResult(results, durationSec) : null;
  if (!pick) return null;
  return { syncedLyrics: pick.rec.syncedLyrics!, durationSec: pick.rec.duration ?? 0, durationMatch: pick.durationMatch };
}

export async function lookupLyrics(artist: string, track: string, durationSec: number): Promise<LyricsResult | null> {
  if (!track.trim()) return null;
  const key = cacheKey(artist, track, durationSec);
  const cached = (await readCache())[key];
  if (cached && Date.now() - cached.at < TTL_MS) return cached.result;
  let p = inflight.get(key);
  if (!p) {
    p = lookupUncached(artist, track, durationSec)
      .then(async (r) => {
        await writeCache(key, r);
        return r;
      })
      .catch(() => null) // network errors are not cached
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
