/**
 * SPEC_ADS Layer 1: per-platform player-state adapters. Each is a host test
 * plus a predicate over the DOM; site changes are one-line fixes here.
 */
export interface AdAdapter {
  name: string;
  host: RegExp;
  isAd(doc: Document): boolean;
}

const any = (doc: Document, sel: string) => doc.querySelector(sel) !== null;

export const AD_ADAPTERS: AdAdapter[] = [
  {
    name: 'youtube-tv',
    host: /^tv\.youtube\.com$/,
    isAd: (d) => any(d, 'ytlr-ad-badge, .ad-info-badge, ytu-ad-badge, [aria-label="Ad Info"], .ytu-ad-pod-indicator') || hasVisibleText(d, '.ytp-ad-text, .ad-badge', /^(sponsored|ad)\b/i),
  },
  {
    name: 'youtube',
    host: /(^|\.)youtube\.com$/,
    isAd: (d) =>
      any(d, '#movie_player.ad-showing, #movie_player.ad-interrupting, .html5-video-player.ad-showing, .ytp-ad-player-overlay, .ytp-ad-player-overlay-layout'),
  },
  { name: 'hulu', host: /(^|\.)hulu\.com$/, isAd: (d) => any(d, '.AdCountdown, [class*="AdUnitView"], [data-testid*="ad-countdown"], .ad-container:not(:empty)') },
  { name: 'peacock', host: /(^|\.)peacocktv\.com$/, isAd: (d) => any(d, '[data-testid*="ad-countdown"], [class*="ad-countdown" i], [class*="AdCountdown"], .ad-indicator') },
  { name: 'paramount', host: /(^|\.)paramountplus\.com$/, isAd: (d) => any(d, '.ad-countdown, [class*="ad-countdown" i], [data-testid*="ad-countdown"], .aw-ad-container:not(:empty)') },
  { name: 'prime', host: /(^|\.)(amazon\.[a-z.]+|primevideo\.com)$/, isAd: (d) => any(d, '.atvwebplayersdk-adtimeindicator-text, [class*="adtimeindicator"], .atvwebplayersdk-ad-timer') },
  { name: 'twitch', host: /(^|\.)twitch\.tv$/, isAd: (d) => any(d, '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"], [data-test-selector="ad-banner-default-text"]') },
  { name: 'tubi', host: /(^|\.)tubitv\.com$/, isAd: (d) => any(d, '[data-test-id*="ad-countdown" i], [class*="AdCountdown"], [class*="ad-countdown" i]') },
];

function hasVisibleText(doc: Document, sel: string, re: RegExp): boolean {
  for (const el of doc.querySelectorAll<HTMLElement>(sel)) if (re.test(el.textContent?.trim() ?? '')) return true;
  return false;
}

/** First match wins, so more specific hosts (tv.youtube.com) are listed first. */
export function adapterFor(hostname: string): AdAdapter | null {
  return AD_ADAPTERS.find((a) => a.host.test(hostname)) ?? null;
}
