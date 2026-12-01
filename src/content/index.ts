import { DEFAULT_SETTINGS, isHostAllowlisted, loadSettings, onSettingsChanged } from '../shared/settings';
import type { Settings } from '../shared/types';
import { CHANNEL } from './bridge';
import { AudioShield } from './audio-shield';
import { ImageShield } from './image-shield';
import { BackgroundLink } from './link';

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

  onSettingsChanged((s) => {
    settings = s;
    setOff(!isActive(s));
    images.updateSettings(s);
    images.setActive(isActive(s));
    audio.updateSettings(s);
    audio.setActive(isActive(s));
  });
}

void main();
