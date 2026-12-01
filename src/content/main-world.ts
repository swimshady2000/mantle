/**
 * MAIN-world script (document_start). Runs in the page's JS context, so it
 * stays tiny and never touches extension APIs.
 *
 *  1. Shadow DOM shim: manifest CSS does not pierce shadow roots, so every new
 *     open shadow root gets the blackout sheet before it has any content.
 *  2. Caption sniffer (Milestone 2): see installCaptionSniffer().
 */
import blackoutCss from './blackout.css';
import { CHANNEL } from './bridge';
import { installCaptionSniffer } from './sniffer';

(() => {
  const w = window as Window & { __aegisMain?: boolean };
  if (w.__aegisMain) return;
  w.__aegisMain = true;

  // ---- 1. Shadow DOM shim -------------------------------------------------
  let sheet: CSSStyleSheet | null = null;
  try {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(blackoutCss.replaceAll('html:not([data-aegis-off]) ', ''));
  } catch {
    sheet = null;
  }
  const origAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit): ShadowRoot {
    const root = origAttach.call(this, init);
    if (init.mode === 'open' && sheet && !document.documentElement.hasAttribute('data-aegis-off')) {
      try {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        this.dispatchEvent(new CustomEvent(`${CHANNEL}:shadow`, { bubbles: true, composed: true }));
      } catch {
        /* ignore */
      }
    }
    return root;
  };

  // ---- 2. Captions --------------------------------------------------------
  installCaptionSniffer();
})();
