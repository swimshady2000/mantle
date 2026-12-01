import { MODE_RANK, type DailyStats, type FilterToggles, type Settings } from './types';

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  mode: 'strict',
  filters: {
    profanityMild: true,
    profanityHard: true,
    blasphemy: true,
    nudity: true,
    suggestive: true,
    gore: true,
    customWords: true,
  },
  blasphemyMode: 'phrases',
  customWords: [],
  domainBlocking: true,
  debugOverlay: false,
  allowlist: [],
  musicMode: 'auto',
  musicStyle: 'beat-keep',
  lyricsLookup: true,
  commercialShield: false,
  commercialStyle: 'gameday',
  sponsorBlock: false,
};

export const STORAGE_KEYS = {
  settings: 'settings',
  pin: 'pin',
  stats: 'stats',
} as const;

export function mergeSettings(stored: Partial<Settings> | undefined): Settings {
  const s = stored ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    filters: { ...DEFAULT_SETTINGS.filters, ...(s.filters ?? {}) },
    customWords: Array.isArray(s.customWords) ? s.customWords : [],
    allowlist: Array.isArray(s.allowlist) ? s.allowlist : [],
  };
}

export function applyPatch(current: Settings, patch: Partial<Settings>): Settings {
  return mergeSettings({
    ...current,
    ...patch,
    filters: { ...current.filters, ...(patch.filters ?? {}) },
  });
}

/**
 * True when `next` protects less than `prev` — these changes need the PIN
 * when a lock is set (SPEC.md Module E).
 */
export function isLoosening(prev: Settings, next: Settings): boolean {
  if (prev.enabled && !next.enabled) return true;
  if (MODE_RANK[next.mode] < MODE_RANK[prev.mode]) return true;
  for (const k of Object.keys(prev.filters) as (keyof FilterToggles)[]) {
    if (prev.filters[k] && !next.filters[k]) return true;
  }
  if (prev.blasphemyMode === 'strict' && next.blasphemyMode === 'phrases') return true;
  if (prev.domainBlocking && !next.domainBlocking) return true;
  const nextWords = new Set(next.customWords.map((w) => w.toLowerCase()));
  if (prev.customWords.some((w) => !nextWords.has(w.toLowerCase()))) return true;
  if (prev.musicMode !== 'off' && next.musicMode === 'off') return true;
  if (prev.musicMode === 'always' && next.musicMode === 'auto') return true;
  if (prev.musicStyle === 'drop-out' && next.musicStyle === 'beat-keep') return true;
  if (prev.lyricsLookup && !next.lyricsLookup) return true;
  if (prev.commercialShield && !next.commercialShield) return true;
  if (prev.commercialStyle !== 'mute-only' && next.commercialStyle === 'mute-only') return true;
  if (prev.sponsorBlock && !next.sponsorBlock) return true;
  const prevAllow = new Set(prev.allowlist);
  if (next.allowlist.some((h) => !prevAllow.has(h))) return true;
  return false;
}

export function todayKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function emptyStats(date = todayKey()): DailyStats {
  return { date, wordsMuted: 0, imagesShielded: 0, videoBlackouts: 0, imagesScanned: 0 };
}

export async function loadSettings(): Promise<Settings> {
  const got = await chrome.storage.local.get(STORAGE_KEYS.settings);
  return mergeSettings(got[STORAGE_KEYS.settings] as Partial<Settings> | undefined);
}

export function onSettingsChanged(cb: (s: Settings) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const c = changes[STORAGE_KEYS.settings];
    if (c) cb(mergeSettings(c.newValue as Partial<Settings> | undefined));
  });
}

export function isHostAllowlisted(settings: Settings, hostname: string): boolean {
  const h = hostname.toLowerCase();
  return settings.allowlist.some((a) => h === a || h.endsWith(`.${a}`));
}
