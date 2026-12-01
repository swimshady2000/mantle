import type { CaptionTrack, MusicStatus, ShieldMode } from '../shared/types';
import { computeIntroOffset, shiftTrack } from './align';

export interface LrcCandidate {
  track: CaptionTrack;
  /** LRCLIB duration within ±4 s of the media. */
  durationMatch: boolean;
}

export interface MusicResolution {
  tracks: CaptionTrack[];
  status: MusicStatus;
  introOffsetMs: number | null;
}

/**
 * SPEC_MUSIC §3 waterfall. Priority outside Vault:
 *   1. platform timed lyrics (Spotify / YouTube Music)
 *   2. LRCLIB, intro-aligned against captions (or used as-is on a duration match)
 *   3. captions alone
 * Vault takes the union of every usable source.
 */
export function resolveMusicSources(captionTracks: CaptionTrack[], lrc: LrcCandidate | null, mode: ShieldMode): MusicResolution {
  const platform = captionTracks.filter((t) => t.source === 'platform-lyrics');
  const captions = captionTracks.filter((t) => t.source !== 'platform-lyrics');

  let aligned: CaptionTrack | null = null;
  let introOffsetMs: number | null = null;
  if (lrc) {
    const anchor = captions.find((t) => t.granularity === 'word') ?? captions[0];
    introOffsetMs = anchor ? computeIntroOffset(anchor, lrc.track) : null;
    if (introOffsetMs != null) aligned = introOffsetMs === 0 ? lrc.track : shiftTrack(lrc.track, introOffsetMs);
    // No anchor: only trust LRCLIB when its duration matches the media.
    else if (lrc.durationMatch) aligned = lrc.track;
  }

  if (mode === 'vault') {
    const tracks = [...platform, ...(aligned ? [aligned] : []), ...captions];
    const status: MusicStatus = platform.length || aligned ? 'synced' : captions.length ? 'captions' : 'unindexed';
    return { tracks, status, introOffsetMs };
  }
  if (platform.length) return { tracks: platform, status: 'synced', introOffsetMs };
  if (aligned) return { tracks: [aligned], status: 'synced', introOffsetMs };
  if (captions.length) return { tracks: captions, status: 'captions', introOffsetMs };
  return { tracks: [], status: 'unindexed', introOffsetMs };
}
