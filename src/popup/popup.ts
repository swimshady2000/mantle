import type { FilterToggles, PerfSnapshot, PopupState, RuntimeRequest, RuntimeResponse, Settings, ShieldMode } from '../shared/types';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const MODE_HELP: Record<ShieldMode, string> = {
  smooth: 'Hides clear nudity and gore; mutes only the flagged words.',
  strict: 'Reveals images only when confidently safe; mutes flagged words.',
  vault: 'Zero-miss: anything uncertain stays black, whole caption lines are muted.',
};

let state: PopupState | null = null;
let activeHost: string | null = null;
let activeTabId: number | undefined;

async function send<T>(req: RuntimeRequest): Promise<RuntimeResponse<T>> {
  try {
    return (await chrome.runtime.sendMessage(req)) as RuntimeResponse<T>;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// PIN dialog
// ---------------------------------------------------------------------------

function askPin(title: string, help: string, confirmNew = false): Promise<string | null> {
  const dialog = $<HTMLDialogElement>('pin-dialog');
  const input = $<HTMLInputElement>('pin-input');
  const input2 = $<HTMLInputElement>('pin-input2');
  const error = $('pin-error');
  $('pin-title').textContent = title;
  $('pin-help').textContent = help;
  input.value = '';
  input2.value = '';
  input2.hidden = !confirmNew;
  input2.required = confirmNew;
  input.placeholder = confirmNew ? 'New PIN (4–8 digits)' : 'PIN';
  error.hidden = true;
  dialog.showModal();
  input.focus();
  return new Promise((resolve) => {
    const form = $<HTMLFormElement>('pin-form');
    const done = (v: string | null) => {
      form.onsubmit = null;
      $('pin-cancel').onclick = null;
      dialog.close();
      resolve(v);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!/^\d{4,8}$/.test(input.value)) {
        error.textContent = 'Use 4 to 8 digits.';
        error.hidden = false;
        return;
      }
      if (confirmNew && input.value !== input2.value) {
        error.textContent = 'The two PINs don’t match.';
        error.hidden = false;
        return;
      }
      done(input.value);
    };
    $('pin-cancel').onclick = () => done(null);
  });
}

function showBanner(text: string | null): void {
  const b = $('banner');
  b.hidden = !text;
  b.textContent = text ?? '';
}

// ---------------------------------------------------------------------------
// Settings updates (PIN-gated when they loosen protection)
// ---------------------------------------------------------------------------

async function update(patch: Partial<Settings>): Promise<void> {
  let res = await send<Settings>({ t: 'updateSettings', patch });
  if (!res.ok && res.error === 'pin_required') {
    const pin = await askPin('PIN required', 'Lowering protection needs the accountability PIN.');
    if (pin) res = await send<Settings>({ t: 'updateSettings', patch, pin });
  }
  if (!res.ok) {
    if (res.error === 'pin_required') showBanner('Wrong PIN. Nothing was changed.');
    else if (res.error === 'pin_cooldown') showBanner('Too many wrong PINs. Try again in a minute.');
    else showBanner(`Couldn’t save: ${res.error}`);
  } else {
    showBanner(modelBanner());
  }
  await refresh();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function modelBanner(): string | null {
  if (!state) return null;
  if (!state.modelInstalled) return 'No vision model installed, so every image stays black. Run `npm run model:download` and rebuild.';
  if (state.perf?.modelError) return `Vision model failed to load: ${state.perf.modelError}`;
  return null;
}

function renderPerf(p: PerfSnapshot | null): void {
  const dl = $('perf');
  dl.replaceChildren();
  const rows: Array<[string, string]> = p
    ? [
        ['Backend', p.backend],
        ['Model', p.modelId ?? '–'],
        ['Inference', `${p.avgMs} ms avg · ${p.p95Ms} ms p95 · ${p.inferences} runs`],
        ['Cache', `${p.cacheHits}/${p.cacheHits + p.cacheMisses} hits`],
        ['Queue', `${p.queueDepth} waiting · ${p.inFlight} running`],
        ['ML host heap', p.heapMb == null ? '–' : `${p.heapMb} MB`],
        ['Errors', String(p.errors)],
      ]
    : [['ML host', 'not running yet']];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
}

function render(): void {
  if (!state) return;
  const s = state.settings;
  const allow = activeHost ? s.allowlist.some((h) => activeHost === h || activeHost!.endsWith(`.${h}`)) : false;
  $<HTMLInputElement>('enabled').checked = s.enabled;
  $('status').textContent = !s.enabled ? 'Shield is off' : allow ? 'Off on this site' : `On · ${s.mode[0]!.toUpperCase()}${s.mode.slice(1)} mode`;
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === s.mode)));
  $('mode-help').textContent = MODE_HELP[s.mode];
  document.querySelectorAll<HTMLInputElement>('[data-filter]').forEach((cb) => {
    cb.checked = s.filters[cb.dataset.filter as keyof FilterToggles];
  });
  document.querySelectorAll<HTMLInputElement>('input[name="bmode"]').forEach((r) => {
    r.checked = r.value === s.blasphemyMode;
    r.disabled = !s.filters.blasphemy;
  });
  const custom = $<HTMLTextAreaElement>('custom');
  if (document.activeElement !== custom) custom.value = s.customWords.join('\n');
  $<HTMLInputElement>('domainBlocking').checked = s.domainBlocking;
  $<HTMLInputElement>('debugOverlay').checked = s.debugOverlay;
  $<HTMLSelectElement>('musicMode').value = s.musicMode;
  document.querySelectorAll<HTMLInputElement>('input[name="mstyle"]').forEach((r) => {
    r.checked = r.value === s.musicStyle;
    r.disabled = s.musicMode === 'off' || s.mode === 'vault';
  });
  $('mstyle-help').textContent = s.mode === 'vault' ? 'Vault mode always uses a clean drop-out: side-panned vocals survive vocal removal.' : '';
  $<HTMLInputElement>('lyricsLookup').checked = s.lyricsLookup;
  $<HTMLInputElement>('commercialShield').checked = s.commercialShield;
  $<HTMLSelectElement>('commercialStyle').value = s.commercialStyle;
  $<HTMLSelectElement>('commercialStyle').disabled = !s.commercialShield;
  $<HTMLInputElement>('sponsorBlock').checked = s.sponsorBlock;
  $<HTMLInputElement>('sponsorBlock').disabled = !s.commercialShield;
  const pill = $('music-pill');
  const ms = state.musicStatus;
  pill.hidden = !ms;
  if (ms) {
    pill.dataset.status = ms;
    pill.textContent =
      ms === 'synced' ? '🎵 Radio-edit active (synced lyrics)'
      : ms === 'captions' ? '🎵 Radio-edit active (captions only)'
      : s.mode === 'vault' ? '⚠️ Unindexed track (no lyrics found): muted in Vault mode'
      : '⚠️ Unindexed track (no lyrics found)';
  }

  $('s-words').textContent = String(state.stats.wordsMuted);
  $('s-images').textContent = String(state.stats.imagesShielded);
  $('s-video').textContent = String(state.stats.videoBlackouts);

  $('site-host').textContent = activeHost ?? 'No web page';
  const siteBtn = $<HTMLButtonElement>('site-toggle');
  siteBtn.disabled = !activeHost;
  siteBtn.textContent = allow ? 'Turn back on here' : 'Turn off here';

  $('pin-state').textContent = state.locked
    ? 'Locked. Lowering protection, turning filters off and peeking at blocked images need the PIN.'
    : 'No PIN set. Anyone using this browser can change these settings.';
  $('pin-set').textContent = state.locked ? 'Change PIN' : 'Set PIN';
  $('pin-clear').hidden = !state.locked;
  renderPerf(state.perf);
}

async function refresh(): Promise<void> {
  const res = await send<PopupState>({ t: 'getState', tabId: activeTabId });
  if (res.ok) state = res.data;
  render();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function wire(): void {
  $<HTMLInputElement>('enabled').addEventListener('change', (e) => void update({ enabled: (e.target as HTMLInputElement).checked }));
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) =>
    b.addEventListener('click', () => void update({ mode: b.dataset.mode as ShieldMode })),
  );
  document.querySelectorAll<HTMLInputElement>('[data-filter]').forEach((cb) =>
    cb.addEventListener('change', () => void update({ filters: { [cb.dataset.filter!]: cb.checked } as unknown as FilterToggles })),
  );
  document.querySelectorAll<HTMLInputElement>('input[name="bmode"]').forEach((r) =>
    r.addEventListener('change', () => void update({ blasphemyMode: r.value as Settings['blasphemyMode'] })),
  );
  $<HTMLTextAreaElement>('custom').addEventListener('change', (e) => {
    const words = (e.target as HTMLTextAreaElement).value
      .split('\n')
      .map((w) => w.trim())
      .filter(Boolean);
    void update({ customWords: [...new Set(words)] });
  });
  $<HTMLInputElement>('domainBlocking').addEventListener('change', (e) => void update({ domainBlocking: (e.target as HTMLInputElement).checked }));
  $<HTMLSelectElement>('musicMode').addEventListener('change', (e) => void update({ musicMode: (e.target as HTMLSelectElement).value as Settings['musicMode'] }));
  document.querySelectorAll<HTMLInputElement>('input[name="mstyle"]').forEach((r) =>
    r.addEventListener('change', () => void update({ musicStyle: r.value as Settings['musicStyle'] })),
  );
  $<HTMLInputElement>('commercialShield').addEventListener('change', (e) => void update({ commercialShield: (e.target as HTMLInputElement).checked }));
  $<HTMLSelectElement>('commercialStyle').addEventListener('change', (e) => void update({ commercialStyle: (e.target as HTMLSelectElement).value as Settings['commercialStyle'] }));
  $<HTMLInputElement>('sponsorBlock').addEventListener('change', (e) => void update({ sponsorBlock: (e.target as HTMLInputElement).checked }));
  $<HTMLInputElement>('lyricsLookup').addEventListener('change', (e) => void update({ lyricsLookup: (e.target as HTMLInputElement).checked }));
  $<HTMLInputElement>('debugOverlay').addEventListener('change', (e) => void update({ debugOverlay: (e.target as HTMLInputElement).checked }));

  $('site-toggle').addEventListener('click', () => {
    if (!state || !activeHost) return;
    const host = activeHost.replace(/^www\./, '');
    const list = state.settings.allowlist;
    const on = list.some((h) => activeHost === h || activeHost!.endsWith(`.${h}`));
    void update({ allowlist: on ? list.filter((h) => !(activeHost === h || activeHost!.endsWith(`.${h}`))) : [...list, host] });
  });

  $('pin-set').addEventListener('click', async () => {
    let currentPin: string | undefined;
    if (state?.locked) {
      currentPin = (await askPin('Current PIN', 'Enter the current PIN to change it.')) ?? undefined;
      if (!currentPin) return;
    }
    const pin = await askPin('New PIN', 'Pick 4 to 8 digits. Keep it somewhere safe.', true);
    if (!pin) return;
    const res = await send({ t: 'setPin', pin, currentPin });
    showBanner(res.ok ? null : res.error === 'pin_required' ? 'Current PIN was wrong.' : `Couldn’t set PIN: ${res.error}`);
    await refresh();
  });
  $('pin-clear').addEventListener('click', async () => {
    const pin = await askPin('Remove PIN', 'Enter the PIN to remove the lock.');
    if (!pin) return;
    const res = await send({ t: 'clearPin', pin });
    showBanner(res.ok ? null : 'Wrong PIN.');
    await refresh();
  });
}

async function init(): Promise<void> {
  wire();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url ? new URL(tab.url) : null;
    activeHost = url && /^https?:$/.test(url.protocol) ? url.hostname : null;
    activeTabId = tab?.id;
  } catch {
    activeHost = null;
  }
  await refresh();
  showBanner(modelBanner());
  setInterval(() => void refresh(), 2000);
}

void init();
