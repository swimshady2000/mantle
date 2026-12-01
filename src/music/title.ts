/** SPEC_MUSIC §2: turn messy YouTube titles into clean { artist, track } for lyric lookup. */
export interface TrackMeta {
  artist: string;
  track: string;
}

const NOISE =
  /official|video|audio|lyrics?|visuali[sz]er|explicit|remaster(?:ed)?|\b(?:hd|hq|4k|8k|uhd|mv|m\/v)\b|music video|clean version|dirty version/i;

/** "Some Band - Topic" -> "Some Band", "ArtistVEVO" -> "Artist". */
export function cleanChannelName(channel: string): string {
  return channel
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s*VEVO$/i, '')
    .replace(/\s*\(official\)$/i, '')
    .trim();
}

function stripFeat(s: string): string {
  return s.replace(/\s*[([]?\s*\b(?:ft\.?|feat\.?|featuring)\s.*$/i, '').trim();
}

function tidy(s: string): string {
  return s.replace(/\s{2,}/g, ' ').replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '').replace(/^["“'](.*)["”']$/, '$1').trim();
}

export function sanitizeTitle(rawTitle: string, channelName = ''): TrackMeta {
  let t = rawTitle
    // [anything] is always noise on YouTube ([4K Remaster], [Official Video], [Explicit]).
    .replace(/\[[^\]]*\]/g, ' ')
    // (Official Music Video), (Lyrics), (HD) ... but keep (Remix), (Live), (Acoustic).
    .replace(/\(([^)]*)\)/g, (m, inner: string) => (NOISE.test(inner) ? ' ' : m))
    // "Song | Album Edition" -> "Song"
    .replace(/\s+\|.*$/, '');
  t = tidy(t);

  const split = /\s+[-–—]\s+/.exec(t);
  if (split) {
    const artist = tidy(stripFeat(t.slice(0, split.index)));
    const track = tidy(stripFeat(t.slice(split.index + split[0].length)));
    if (artist && track) return { artist, track };
  }
  return { artist: cleanChannelName(channelName), track: tidy(stripFeat(t)) };
}

/**
 * Music sites (Spotify, YouTube Music) already give a clean track title, so
 * don't split on " - ": that would turn "Song - Remastered 2011" into
 * artist "Song". Only drop version suffixes, noise brackets and features.
 */
export function cleanTrackName(title: string): string {
  const t = title
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\(([^)]*)\)/g, (m, inner: string) => (NOISE.test(inner) ? ' ' : m))
    .replace(/\s+[-–—]\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|live|mono|stereo|single version|album version|radio edit|explicit|bonus track|demo)\b.*$/i, '');
  return tidy(stripFeat(t));
}
