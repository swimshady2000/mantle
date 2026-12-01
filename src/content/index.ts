import { DEFAULT_SETTINGS, isHostAllowlisted, loadSettings, onSettingsChanged } from '../shared/settings';
import type { Settings } from '../shared/types';
import { CHANNEL, isBridgeMessage } from './bridge';
import { DebugOverlay } from './debug-overlay';
import { AudioShield } from './audio-shield';
import { ImageShield } from './image-shield';
import { BackgroundLink } from './link';
import { MusicShield } from './music-shield';
import { CommercialShield } from './commercial-shield';
import { parseTimelineEvents, timelineMuteIntervals } from './timeline';
import { VideoShield } from './video-shield';

function isActive(s: Settings): boolean {
  return s.enabled && !isHostAllowlisted(s, location.hostname);
}

function setOff(off: boolean): void {
  document.documentElement.toggleAttribute('data-aegis-off', off);
}

async function main(): Promise<void> {
  const g = globalThis as typeof globalThis & { __aegisIsolated?: boolean };
  if (g.__aegisIsolated) return;
  g.__aegisIsolated = true;

  const link = new BackgroundLink();
  // Start observing synchronously at document_start (assume the shield is on),
  // otherwise elements parsed while settings load could paint unchecked.
  const images = new ImageShield(link, DEFAULT_SETTINGS);
  images.start();
  const audio = new AudioShield(link, DEFAULT_SETTINGS);
  audio.start();
  const video = new VideoShield(link, DEFAULT_SETTINGS);
  video.start();
  const music = new MusicShield(audio, DEFAULT_SETTINGS);
  music.start();
  // Opt-in: stays idle until settings load with commercialShield on.
  const commercial = new CommercialShield(DEFAULT_SETTINGS);
  commercial.start();

  // DRM timeline hook: Part 2 will fetch these from the index API; for now a
  // page or dev tool can post { channel, kind: 'timeline', events }.
  window.addEventListener('message', (e) => {
    if (e.source !== window || !isBridgeMessage(e.data) || e.data.kind !== 'timeline') return;
    const events = parseTimelineEvents(e.data.events);
    video.setTimeline(events);
    audio.setExternalIntervals(timelineMuteIntervals(events));
  });

  document.addEventListener(
    `${CHANNEL}:shadow`,
    (e) => {
      const host = e.target;
      if (host instanceof Element && host.shadowRoot) images.observeRoot(host.shadowRoot);
    },
    true,
  );

  let settings = await loadSettings();
  setOff(!isActive(settings));
  images.updateSettings(settings);
  images.setActive(isActive(settings));
  audio.updateSettings(settings);
  audio.setActive(isActive(settings));
  video.updateSettings(settings);
  video.setActive(isActive(settings));
  music.updateSettings(settings);
  music.setActive(isActive(settings));
  commercial.updateSettings(settings);
  commercial.setActive(isActive(settings));
  const debug = new DebugOverlay(link, audio, video);
  const showDebug = (s: Settings) => {
    const go = () => debug.setVisible(s.debugOverlay);
    if (document.body) go();
    else document.addEventListener('DOMContentLoaded', go, { once: true });
  };
  showDebug(settings);

  onSettingsChanged((s) => {
    settings = s;
    setOff(!isActive(s));
    images.updateSettings(s);
    images.setActive(isActive(s));
    audio.updateSettings(s);
    audio.setActive(isActive(s));
    video.updateSettings(s);
    video.setActive(isActive(s));
    music.updateSettings(s);
    music.setActive(isActive(s));
    commercial.updateSettings(s);
    commercial.setActive(isActive(s));
    showDebug(s);
  });
}

void main();
