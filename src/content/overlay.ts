/**
 * Fullscreen-safe overlay placement shared by the video shield (SPEC.md
 * Module C) and the Commercial Shield (SPEC_ADS §4). Overlays are fixed-
 * position siblings glued to the media rect; in fullscreen they're moved
 * inside the fullscreen element, since only its subtree is painted.
 */
export function placeOver(el: HTMLElement, target: Element, reparent = false): void {
  const fs = document.fullscreenElement;
  const host = fs && fs !== target ? fs : document.documentElement;
  if (reparent || el.parentNode !== host) host.appendChild(el);
  const r = target.getBoundingClientRect();
  el.style.left = `${r.left}px`;
  el.style.top = `${r.top}px`;
  el.style.width = `${r.width}px`;
  el.style.height = `${r.height}px`;
}
