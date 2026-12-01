import { createPinRecord, isValidPin, verifyPin } from '../shared/pin';
import {
  STORAGE_KEYS,
  applyPatch,
  emptyStats,
  isLoosening,
  loadSettings,
  todayKey,
} from '../shared/settings';
import {
  PORT_CONTENT,
  PORT_OFFSCREEN,
  type BgToContent,
  type BgToOffscreen,
  type ContentToBg,
  type DailyStats,
  type OffscreenToBg,
  type PerfSnapshot,
  type PinRecord,
  type PopupState,
  type RuntimeRequest,
  type RuntimeResponse,
  type MusicStatus,
  type Settings,
} from '../shared/types';
import { captureVideoFrame } from './frame-capture';
import { lookupLyrics } from './lyrics';
import { sponsorSegments } from './sponsorblock';
import { ensureOffscreenDocument } from './offscreen-manager';

const DNR_RULESET = 'adult_domains';

// ---------------------------------------------------------------------------
// Offscreen link
// ---------------------------------------------------------------------------

let offscreenPort: chrome.runtime.Port | null = null;
const outbox: BgToOffscreen[] = [];
let lastPerf: PerfSnapshot | null = null;
const perfWaiters: Array<(p: PerfSnapshot | null) => void> = [];

function toOffscreen(msg: BgToOffscreen): void {
  if (offscreenPort) {
    try {
      offscreenPort.postMessage(msg);
      return;
    } catch {
      offscreenPort = null;
    }
  }
  outbox.push(msg);
  void ensureOffscreenDocument();
}

function onOffscreenConnect(port: chrome.runtime.Port): void {
  offscreenPort = port;
  for (const m of outbox.splice(0)) port.postMessage(m);
  port.onMessage.addListener((m: OffscreenToBg) => {
    if (m.t === 'result') routeResult(m.jobId, m.result);
    else if (m.t === 'perf') {
      lastPerf = m.perf;
      for (const w of perfWaiters.splice(0)) w(m.perf);
    }
  });
  port.onDisconnect.addListener(() => {
    if (offscreenPort === port) offscreenPort = null;
  });
}

function requestPerf(): Promise<PerfSnapshot | null> {
  return new Promise((resolve) => {
    perfWaiters.push(resolve);
    toOffscreen({ t: 'perf' });
    setTimeout(() => resolve(lastPerf), 500);
  });
}

// ---------------------------------------------------------------------------
// Content ports and job routing
// ---------------------------------------------------------------------------

/** global job id -> content port */
const jobs = new Map<string, chrome.runtime.Port>();

function prefixFor(port: chrome.runtime.Port): string {
  return `${port.sender?.tab?.id ?? -1}:${port.sender?.frameId ?? 0}:${port.sender?.documentId ?? ''}:`;
}

function routeResult(globalId: string, result: Extract<BgToContent, { t: 'result' }>['result']): void {
  const port = jobs.get(globalId);
  jobs.delete(globalId);
  if (!port) return;
  const localId = globalId.slice(globalId.lastIndexOf('|') + 1);
  try {
    port.postMessage({ t: 'result', jobId: localId, result } satisfies BgToContent);
  } catch {
    /* tab went away */
  }
}

function onContentConnect(port: chrome.runtime.Port): void {
  const prefix = prefixFor(port);
  void ensureOffscreenDocument();
  port.onMessage.addListener((m: ContentToBg) => void onContentMessage(port, prefix, m));
  port.onDisconnect.addListener(() => {
    // Navigation or tab close: drop every pending job for this document.
    for (const id of jobs.keys()) if (id.startsWith(prefix)) jobs.delete(id);
    toOffscreen({ t: 'cancelPrefix', prefix });
  });
}

async function onContentMessage(port: chrome.runtime.Port, prefix: string, m: ContentToBg): Promise<void> {
  switch (m.t) {
    case 'scan': {
      const gid = `${prefix}|${m.jobId}`;
      jobs.set(gid, port);
      toOffscreen({ ...m, jobId: gid });
      break;
    }
    case 'cancel': {
      const gid = `${prefix}|${m.jobId}`;
      jobs.delete(gid);
      toOffscreen({ t: 'cancel', jobId: gid });
      break;
    }
    case 'captureFrame': {
      const gid = `${prefix}|${m.jobId}`;
      const tabId = port.sender?.tab?.id;
      // captureVisibleTab grabs whatever tab is active in the window, so only
      // honour requests from the tab the user is actually looking at.
      const tab = tabId == null ? null : await chrome.tabs.get(tabId).catch(() => null);
      const dataUrl =
        tab?.active && port.sender?.frameId === 0
          ? await captureVideoFrame(tab.windowId, m.rect).catch(() => null)
          : null;
      if (!dataUrl) {
        port.postMessage({ t: 'result', jobId: m.jobId, result: { ok: false, error: 'fetch_failed' } } satisfies BgToContent);
        return;
      }
      jobs.set(gid, port);
      toOffscreen({ t: 'scan', jobId: gid, source: { kind: 'dataUrl', dataUrl }, priority: 100, noCache: true });
      break;
    }
    case 'stat':
      bumpStat(m.key, m.delta);
      break;
    case 'perf': {
      const perf = await requestPerf();
      if (perf) port.postMessage({ t: 'perf', perf } satisfies BgToContent);
      break;
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PORT_OFFSCREEN) onOffscreenConnect(port);
  else if (port.name === PORT_CONTENT) onContentConnect(port);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const prefix = `${tabId}:`;
  for (const id of jobs.keys()) if (id.startsWith(prefix)) jobs.delete(id);
  toOffscreen({ t: 'cancelPrefix', prefix });
});

// ---------------------------------------------------------------------------
// Stats (batched writes)
// ---------------------------------------------------------------------------

let statsDirty: Partial<Record<keyof Omit<DailyStats, 'date'>, number>> = {};
let statsTimer: ReturnType<typeof setTimeout> | null = null;

async function readStats(): Promise<DailyStats> {
  const got = await chrome.storage.local.get(STORAGE_KEYS.stats);
  const s = got[STORAGE_KEYS.stats] as DailyStats | undefined;
  return s && s.date === todayKey() ? s : emptyStats();
}

function bumpStat(key: keyof Omit<DailyStats, 'date'>, delta: number): void {
  statsDirty[key] = (statsDirty[key] ?? 0) + delta;
  statsTimer ??= setTimeout(() => void flushStats(), 1000);
}

async function flushStats(): Promise<void> {
  statsTimer = null;
  const dirty = statsDirty;
  statsDirty = {};
  const s = await readStats();
  for (const [k, v] of Object.entries(dirty) as [keyof Omit<DailyStats, 'date'>, number][]) s[k] += v;
  await chrome.storage.local.set({ [STORAGE_KEYS.stats]: s });
}

// ---------------------------------------------------------------------------
// Settings, PIN, declarativeNetRequest
// ---------------------------------------------------------------------------

let failedPinAttempts = 0;
let pinLockedUntil = 0;

async function getPin(): Promise<PinRecord | null> {
  const got = await chrome.storage.local.get(STORAGE_KEYS.pin);
  return (got[STORAGE_KEYS.pin] as PinRecord | undefined) ?? null;
}

async function checkPin(pin: string | undefined): Promise<boolean> {
  const record = await getPin();
  if (!record) return true;
  if (Date.now() < pinLockedUntil) return false;
  if (!pin) return false;
  const ok = await verifyPin(pin, record);
  if (ok) failedPinAttempts = 0;
  else if (++failedPinAttempts >= 5) {
    pinLockedUntil = Date.now() + 60_000;
    failedPinAttempts = 0;
  }
  return ok;
}

async function syncNetworkRules(settings: Settings): Promise<void> {
  const on = settings.enabled && settings.domainBlocking;
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    on ? { enableRulesetIds: [DNR_RULESET] } : { disableRulesetIds: [DNR_RULESET] },
  );
  // Allowlisted hosts get a higher-priority allow rule.
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const addRules: chrome.declarativeNetRequest.Rule[] = settings.allowlist.length
    ? [
        {
          id: 1,
          priority: 100,
          action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
          condition: { requestDomains: settings.allowlist },
        },
      ]
    : [];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules });
}

async function modelInstalled(): Promise<boolean> {
  try {
    const res = await fetch(chrome.runtime.getURL('models/vision.json'));
    return res.ok;
  } catch {
    return false;
  }
}

/** Radio-edit status per tab (top frame), for the popup pill. */
const musicStatusByTab = new Map<number, MusicStatus>();
chrome.tabs.onRemoved.addListener((tabId) => musicStatusByTab.delete(tabId));

async function handleRequest(req: RuntimeRequest, sender: chrome.runtime.MessageSender): Promise<RuntimeResponse> {
  switch (req.t) {
    case 'getState': {
      const [settings, pin, stats, installed] = await Promise.all([loadSettings(), getPin(), readStats(), modelInstalled()]);
      const perf = await requestPerf();
      const musicStatus = req.tabId != null ? (musicStatusByTab.get(req.tabId) ?? null) : null;
      const state: PopupState = { settings, locked: !!pin, stats, perf, modelInstalled: installed, musicStatus };
      return { ok: true, data: state };
    }
    case 'updateSettings': {
      const prev = await loadSettings();
      const next = applyPatch(prev, req.patch);
      if (isLoosening(prev, next) && !(await checkPin(req.pin))) {
        return { ok: false, error: Date.now() < pinLockedUntil ? 'pin_cooldown' : 'pin_required' };
      }
      await chrome.storage.local.set({ [STORAGE_KEYS.settings]: next });
      await syncNetworkRules(next);
      return { ok: true, data: next };
    }
    case 'setPin': {
      if (!isValidPin(req.pin)) return { ok: false, error: 'pin_invalid' };
      if (!(await checkPin(req.currentPin))) return { ok: false, error: 'pin_required' };
      await chrome.storage.local.set({ [STORAGE_KEYS.pin]: await createPinRecord(req.pin) });
      return { ok: true, data: true };
    }
    case 'clearPin': {
      if (!(await checkPin(req.pin))) return { ok: false, error: 'pin_required' };
      await chrome.storage.local.remove(STORAGE_KEYS.pin);
      return { ok: true, data: true };
    }
    case 'verifyPin':
      return { ok: true, data: await checkPin(req.pin) };
    case 'peekAllowed':
      return { ok: true, data: !(await getPin()) };
    case 'getPerf':
      return { ok: true, data: await requestPerf() };
    case 'lyricsLookup': {
      const settings = await loadSettings();
      if (!settings.lyricsLookup) return { ok: true, data: null };
      return { ok: true, data: await lookupLyrics(req.artist.slice(0, 200), req.track.slice(0, 200), req.durationSec) };
    }
    case 'musicStatus': {
      const tabId = sender.tab?.id;
      if (tabId != null && sender.frameId === 0) {
        if (req.status) musicStatusByTab.set(tabId, req.status);
        else musicStatusByTab.delete(tabId);
      }
      return { ok: true, data: true };
    }
    case 'tabMute': {
      const tabId = sender.tab?.id;
      if (tabId == null) return { ok: false, error: 'no_tab' };
      const tab = await chrome.tabs.get(tabId);
      const ours = tab.mutedInfo?.reason === 'extension' && tab.mutedInfo.extensionId === chrome.runtime.id;
      if (req.muted && !tab.mutedInfo?.muted) await chrome.tabs.update(tabId, { muted: true });
      // Only lift a mute we set: never unmute a tab the user muted.
      else if (!req.muted && ours) await chrome.tabs.update(tabId, { muted: false });
      return { ok: true, data: true };
    }
    case 'sponsorSegments': {
      const settings = await loadSettings();
      if (!settings.commercialShield || !settings.sponsorBlock) return { ok: true, data: [] };
      return { ok: true, data: await sponsorSegments(req.videoId) };
    }
  }
}

/** One-shot requests content scripts may make; everything else is extension pages only. */
const CONTENT_ALLOWED = new Set<RuntimeRequest['t']>(['peekAllowed', 'getPerf', 'lyricsLookup', 'musicStatus', 'sponsorSegments', 'tabMute']);

chrome.runtime.onMessage.addListener((req: RuntimeRequest, sender, sendResponse) => {
  // PIN and settings changes only from our own extension pages, never content scripts.
  const fromExtensionPage = sender.id === chrome.runtime.id && (sender.url ?? '').startsWith(chrome.runtime.getURL(''));
  if (!fromExtensionPage && !CONTENT_ALLOWED.has(req.t)) {
    sendResponse({ ok: false, error: 'forbidden' });
    return false;
  }
  handleRequest(req, sender).then(sendResponse, (err: unknown) => sendResponse({ ok: false, error: String(err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await loadSettings();
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: settings });
  await syncNetworkRules(settings);
  await ensureOffscreenDocument();
});

chrome.runtime.onStartup.addListener(() => {
  void loadSettings().then(syncNetworkRules);
  void ensureOffscreenDocument();
});

// SPEC_ADS: Alt+Shift+A toggles Commercial Shield in the active tab (every frame).
chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-commercial-shield') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) chrome.tabs.sendMessage(tab.id, { t: 'commercialToggle' }).catch(() => undefined);
});
