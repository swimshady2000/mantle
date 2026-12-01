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
}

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

export type CaptionFormat = 'json3' | 'vtt' | 'srt' | 'ttml' | 'yt-xml' | 'texttrack';

export interface CaptionTrack {
  format: CaptionFormat;
  granularity: 'word' | 'cue';
  cues: CaptionCue[];
  sourceUrl?: string;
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
  | { t: 'getState' }
  | { t: 'updateSettings'; patch: Partial<Settings>; pin?: string }
  | { t: 'setPin'; pin: string; currentPin?: string }
  | { t: 'clearPin'; pin: string }
  | { t: 'verifyPin'; pin: string }
  | { t: 'peekAllowed' }
  | { t: 'getPerf' };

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
}

export type RuntimeResponse<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
