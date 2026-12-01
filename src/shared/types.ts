/**
 * Shared type contracts between every extension context.
 *
 * Keep these stable: Part 2 modules (DRM timestamp index, live ASR, licensing)
 * plug into `MuteInterval`, `TimelineEvent` and the message unions below.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ShieldMode = 'smooth' | 'strict' | 'vault';

export const MODE_RANK: Record<ShieldMode, number> = { smooth: 0, strict: 1, vault: 2 };

export type BlasphemyMode = 'phrases' | 'strict';

export interface FilterToggles {
  profanityMild: boolean;
  profanityHard: boolean;
  blasphemy: boolean;
  nudity: boolean;
  suggestive: boolean;
  gore: boolean;
  customWords: boolean;
}

export interface Settings {
  /** Master shield switch. */
  enabled: boolean;
  mode: ShieldMode;
  filters: FilterToggles;
  blasphemyMode: BlasphemyMode;
  customWords: string[];
  /** Pre-block known adult/gore domains via declarativeNetRequest. */
  domainBlocking: boolean;
  /** Developer overlay with live perf numbers. */
  debugOverlay: boolean;
  /** Hostnames the user explicitly excluded (requires PIN to add when locked). */
  allowlist: string[];
  /** SPEC_MUSIC: when the radio-edit engine runs. */
  musicMode: MusicMode;
  /** SPEC_MUSIC §4.2: beat-keep (vocal removal) or full drop-out. Vault always drops out. */
  musicStyle: MusicStyle;
  /** SPEC_MUSIC §3 Source 2: send artist/title/duration to LRCLIB for synced lyrics. */
  lyricsLookup: boolean;
  /** SPEC_ADS: Commercial Shield master toggle (opt-in). */
  commercialShield: boolean;
  commercialStyle: CommercialStyle;
  /** SPEC_ADS Layer 1 option: also cover YouTube creator sponsor reads via SponsorBlock. */
  sponsorBlock: boolean;
}

export type MusicMode = 'auto' | 'always' | 'off';
export type MusicStyle = 'beat-keep' | 'drop-out';
export type CommercialStyle = 'blackout' | 'gameday' | 'mute-only';
/** Popup status pill (SPEC_MUSIC §5). */
export type MusicStatus = 'synced' | 'captions' | 'unindexed';

export interface PinRecord {
  /** base64 salt */
  salt: string;
  /** base64 PBKDF2-SHA-256 derived key */
  hash: string;
  iterations: number;
}

export interface DailyStats {
  /** YYYY-MM-DD in the user's local time zone */
  date: string;
  wordsMuted: number;
  imagesShielded: number;
  videoBlackouts: number;
  imagesScanned: number;
}

// ---------------------------------------------------------------------------
// Vision
// ---------------------------------------------------------------------------

/** Canonical class probabilities every vision model is mapped onto. */
export interface ClassScores {
  safe: number;
  explicit_nudity: number;
  suggestive: number;
  gore: number;
}

export type CanonicalClass = keyof ClassScores;

export type VisionBackend = 'webgpu' | 'wasm' | 'none';

export type ImageSource =
  | { kind: 'url'; url: string }
  /** JPEG/PNG data URL produced by the content script (video frames, blob: images). */
  | { kind: 'dataUrl'; dataUrl: string };

export type ScanErrorCode =
  | 'model_unavailable'
  | 'fetch_failed'
  | 'decode_failed'
  | 'timeout'
  | 'cancelled'
  | 'queue_full'
  | 'inference_failed';

export type ScanResult =
  | { ok: true; scores: ClassScores; ms: number; cached: boolean; backend: VisionBackend }
  | { ok: false; error: ScanErrorCode; detail?: string };

export type Verdict = 'safe' | 'blocked';

// ---------------------------------------------------------------------------
// Audio / captions
// ---------------------------------------------------------------------------

export type MuteCategory = 'profanity' | 'blasphemy' | 'custom';

/** Unified mute interval (SPEC.md Module D.1). Sorted by startMs, non-overlapping after merge. */
export interface MuteInterval {
  startMs: number;
  endMs: number;
  category: MuteCategory;
  matchedText: string;
}

export interface CaptionWord {
  startMs: number;
  endMs: number;
  text: string;
}

export interface CaptionCue {
  startMs: number;
  endMs: number;
  text: string;
  /** Present when the source gives per-word timing (YouTube json3). */
  words?: CaptionWord[];
}

export type CaptionFormat = 'json3' | 'vtt' | 'srt' | 'ttml' | 'yt-xml' | 'texttrack' | 'lrc' | 'spotify' | 'ytm-lyrics';

/** Where a track came from, for the SPEC_MUSIC lyrics waterfall. */
export type CaptionSource = 'captions' | 'platform-lyrics' | 'lrclib';

export interface CaptionTrack {
  format: CaptionFormat;
  granularity: 'word' | 'cue';
  cues: CaptionCue[];
  sourceUrl?: string;
  source?: CaptionSource;
  /** Song lyrics (line-timed): resolved with the SPEC_MUSIC §3 lyric pads. */
  lyrics?: boolean;
}

/** LRCLIB lookup result handed from the background to the content script. */
export interface LyricsResult {
  syncedLyrics: string;
  durationSec: number;
  /** Within ±4 s of the media duration; otherwise usable only with an alignment anchor. */
  durationMatch: boolean;
}

/**
 * Timeline event contract, identical to the Part 2 DRM index API (SPEC_PART2 §7).
 * Phase 1 exposes a hook that executes these locally; Phase 2 fetches them.
 */
export interface TimelineEvent {
  startMs: number;
  endMs: number;
  type: 'audio' | 'visual';
  category: string;
  action: 'mute' | 'blackout' | 'blackout_and_mute' | 'skip_or_blackout';
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

export const PORT_CONTENT = 'aegis-content';
export const PORT_OFFSCREEN = 'aegis-offscreen';

/** content -> background over the long-lived content port */
export type ContentToBg =
  | { t: 'scan'; jobId: string; source: ImageSource; priority: number; noCache?: boolean }
  | { t: 'cancel'; jobId: string }
  | { t: 'captureFrame'; jobId: string; rect: { x: number; y: number; w: number; h: number; dpr: number } }
  | { t: 'stat'; key: keyof Omit<DailyStats, 'date'>; delta: number }
  | { t: 'perf' };

/** background -> content */
export type BgToContent =
  | { t: 'result'; jobId: string; result: ScanResult }
  | { t: 'perf'; perf: PerfSnapshot };

/** background -> offscreen */
export type BgToOffscreen =
  | { t: 'scan'; jobId: string; source: ImageSource; priority: number; noCache?: boolean }
  | { t: 'cancel'; jobId: string }
  | { t: 'cancelPrefix'; prefix: string }
  | { t: 'perf' };

/** offscreen -> background */
export type OffscreenToBg =
  | { t: 'result'; jobId: string; result: ScanResult }
  | { t: 'ready'; backend: VisionBackend; modelId: string | null }
  | { t: 'perf'; perf: PerfSnapshot };

/** one-shot runtime messages (popup <-> background, content -> background) */
export type RuntimeRequest =
  | { t: 'getState'; tabId?: number }
  | { t: 'updateSettings'; patch: Partial<Settings>; pin?: string }
  | { t: 'setPin'; pin: string; currentPin?: string }
  | { t: 'clearPin'; pin: string }
  | { t: 'verifyPin'; pin: string }
  | { t: 'peekAllowed' }
  | { t: 'getPerf' }
  | { t: 'lyricsLookup'; artist: string; track: string; durationSec: number }
  | { t: 'musicStatus'; status: MusicStatus | null }
  | { t: 'sponsorSegments'; videoId: string }
  | { t: 'tabMute'; muted: boolean };

/** SponsorBlock segment in seconds. */
export interface SponsorSegment {
  startSec: number;
  endSec: number;
  category: string;
}

export interface PerfSnapshot {
  backend: VisionBackend;
  modelId: string | null;
  inferences: number;
  avgMs: number;
  p95Ms: number;
  cacheHits: number;
  cacheMisses: number;
  queueDepth: number;
  inFlight: number;
  /** JS heap of the offscreen document in MB, when the browser exposes it. */
  heapMb: number | null;
  errors: number;
  /** Why the model is not loaded, if it isn't. */
  modelError: string | null;
}

export interface PopupState {
  settings: Settings;
  locked: boolean;
  stats: DailyStats;
  perf: PerfSnapshot | null;
  modelInstalled: boolean;
  /** Radio-edit status of the active tab, when it is playing music. */
  musicStatus: MusicStatus | null;
}

export type RuntimeResponse<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
