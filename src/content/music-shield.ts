import { parseLrc } from '../music/lyrics-parsers';
import { cleanChannelName, sanitizeTitle, type TrackMeta } from '../music/title';
import type { LyricsResult, MusicStatus, RuntimeResponse, Settings } from '../shared/types';
import type { AudioShield } from './audio-shield';
import { isBridgeMessage, type MediaMetaMessage } from './bridge';
import { muteControllerFor } from './mute-controller';

const POLL_MS = 1000;
/** Vault: how long an unindexed track may play before it is muted outright. */
const UNINDEXED_GRACE_MS = 4000;

function playingMedia(): HTMLMediaElement | null {
  for (const m of document.querySelectorAll<HTMLMediaElement>('video, audio')) if (!m.paused && !m.ended) return m;
  return null;
}

/**
 * SPEC_MUSIC Module J, content side: detects music, extracts clean
 * artist/track metadata, asks the background for LRCLIB lyrics and hands the
 * lyric candidate to the AudioShield, which runs the waterfall, alignment and
 * beat-keep ducking.
 */
export class MusicShield {
  private ytMeta: MediaMetaMessage | null = null;
  private active = false;
  private enabled = true;
  private trackKey = '';
  private status: MusicStatus | null = null;
  private statusSince = 0;
  private lookupSeq = 0;

  constructor(
    private readonly audio: AudioShield,
    private settings: Settings,
  ) {
    audio.onMusicStatus = (s) => this.setStatus(s);
  }

  start(): void {
    window.addEventListener('message', (e) => {
      if (e.source !== window || !isBridgeMessage(e.data) || e.data.kind !== 'media-meta') return;
      this.ytMeta = e.data;
      this.check();
    });
    setInterval(() => this.check(), POLL_MS);
  }

  updateSettings(s: Settings): void {
    const lookupChanged = s.lyricsLookup !== this.settings.lyricsLookup;
    this.settings = s;
    if (lookupChanged) this.trackKey = ''; // re-run lookup
    this.check();
  }

  setActive(on: boolean): void {
    this.enabled = on;
    this.check();
  }

  // ---------------------------------------------------------------------

  private youTubeMeta(): MediaMetaMessage | null {
    const v = new URL(location.href).searchParams.get('v');
    return this.ytMeta && this.ytMeta.videoId === v ? this.ytMeta : null;
  }

  private isMusic(): boolean {
    if (!this.enabled || this.settings.musicMode === 'off') return false;
    if (this.settings.musicMode === 'always') return true;
    const host = location.hostname;
    if (host === 'music.youtube.com' || host === 'open.spotify.com') return true;
    if (/(^|\.)youtube\.com$/.test(host) && location.pathname === '/watch') {
      const meta = this.youTubeMeta();
      if (meta && (meta.category === 'Music' || / - Topic$/.test(meta.author))) return true;
      const ms = navigator.mediaSession?.metadata;
      if (ms && ms.album) return true;
    }
    return false;
  }

  private currentMeta(): (TrackMeta & { durationSec: number }) | null {
    const media = playingMedia();
    const duration = media && Number.isFinite(media.duration) ? media.duration : 0;
    const ms = navigator.mediaSession?.metadata;
    const host = location.hostname;
    // Music sites publish clean artist/title through Media Session.
    if ((host === 'music.youtube.com' || host === 'open.spotify.com') && ms?.title) {
      return { artist: cleanChannelName(ms.artist ?? ''), track: sanitizeTitle(ms.title).track, durationSec: duration };
    }
    if (/(^|\.)youtube\.com$/.test(host)) {
      const meta = this.youTubeMeta();
      const title = meta?.title ?? ms?.title ?? document.title.replace(/\s*-\s*YouTube$/, '');
      const author = meta?.author ?? ms?.artist ?? '';
      return { ...sanitizeTitle(title, author), durationSec: duration || meta?.lengthSeconds || 0 };
    }
    if (ms?.title) return { artist: ms.artist ?? '', track: sanitizeTitle(ms.title).track, durationSec: duration };
    return null;
  }

  private check(): void {
    const music = this.isMusic();
    if (music !== this.active) {
      this.active = music;
      this.trackKey = '';
      this.audio.setMusicContext({ active: music, lrc: null });
      if (!music) this.setStatus(null);
    }
    if (!music) {
      this.enforceVaultUnindexed();
      return;
    }

    const meta = this.currentMeta();
    // Wait for a duration: LRCLIB matching depends on it.
    if (meta && meta.track && meta.durationSec > 0) {
      const key = `${meta.artist}|${meta.track}|${Math.round(meta.durationSec)}`;
      if (key !== this.trackKey) {
        this.trackKey = key;
        this.audio.setMusicContext({ active: true, lrc: null });
        void this.lookup(meta, ++this.lookupSeq);
      }
    }
    this.enforceVaultUnindexed();
  }

  private async lookup(meta: TrackMeta & { durationSec: number }, seq: number): Promise<void> {
    if (!this.settings.lyricsLookup) return;
    let res: RuntimeResponse<LyricsResult | null> | null = null;
    try {
      res = (await chrome.runtime.sendMessage({ t: 'lyricsLookup', artist: meta.artist, track: meta.track, durationSec: meta.durationSec })) as RuntimeResponse<LyricsResult | null>;
    } catch {
      res = null;
    }
    if (seq !== this.lookupSeq || !this.active) return; // track changed meanwhile
    const data = res?.ok ? res.data : null;
    const track = data ? parseLrc(data.syncedLyrics) : null;
    this.audio.setMusicContext({ active: true, lrc: track && data ? { track, durationMatch: data.durationMatch } : null });
  }

  private setStatus(s: MusicStatus | null): void {
    if (s === this.status) return;
    this.status = s;
    this.statusSince = performance.now();
    if (window.top === window) void chrome.runtime.sendMessage({ t: 'musicStatus', status: s }).catch(() => undefined);
    this.enforceVaultUnindexed();
  }

  /** SPEC_MUSIC §5: Vault mode doesn't play unindexed tracks unfiltered. */
  private enforceVaultUnindexed(): void {
    const media = playingMedia();
    if (!media) return;
    const hold =
      this.active &&
      this.settings.mode === 'vault' &&
      this.status === 'unindexed' &&
      performance.now() - this.statusSince > UNINDEXED_GRACE_MS;
    muteControllerFor(media).set('music-unindexed', hold, 'drop-out');
  }
}
